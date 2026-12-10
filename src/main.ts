import { formatUnits, isAddress, parseEther, parseUnits, type Address } from "viem";
import {
  EXPLORER, WETH,
  balances, claimableFees, claimFees, connect, defaultConfig, executeLaunch, executeTrade, makeMetadataUri, migrate,
  planConfig, planLaunch, planTrade, readConfig, readCurve, recentLaunches, registerConfig, tokenInfo, whenSynced, wrapEth,
  type ConfigPlan, type CurveView, type LaunchPlan, type Session, type TradePlan,
} from "./ammora";
import { OFFICIAL, feeSplit, type FeePreset, type Target } from "./policy";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const txLink = (hash: string) => `<a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noopener">${short(hash)}</a>`;
const addrLink = (a: string) => `<a href="${EXPLORER}/address/${a}" target="_blank" rel="noopener">${short(a)}</a>`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: bigint, d: number, max = 6) => {
  const [i, f = ""] = formatUnits(v, d).split(".");
  const frac = f.slice(0, max).replace(/0+$/, "");
  return `${Number(i).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
};
const errMsg = (e: unknown) => {
  const x = e as { shortMessage?: string; message?: string };
  return (x.shortMessage ?? x.message ?? String(e)).split("\n")[0];
};
const setStatus = (el: HTMLElement, html: string, kind: "" | "ok" | "err" = "") => {
  el.className = `status ${kind}`;
  el.innerHTML = html;
};

const row = (k: string, v: string) => `<div class="kv"><span>${k}</span><span>${v}</span></div>`;
const percent = (n: number) => `${Number(n.toFixed(3))}%`;
const gasText = (cost?: bigint) => cost === undefined ? "shown by your wallet" : `≈ ${fmt(cost, 18, 8)} ETH`;
const feeText = (c: Parameters<typeof feeSplit>[0]) => {
  const f = feeSplit(c);
  return `${percent(f.total)} <small>(launchpad owner ${percent(f.owner)}, token creator ${percent(f.creator)}, Ammora ${percent(f.protocol)})</small>`;
};

let session: Session | undefined;
let side: "buy" | "sell" = "buy";
let current: CurveView | undefined;
let plan: { plan: TradePlan; amountIn: bigint; key: string } | undefined;

const requireSession = async () => {
  if (!session) await doConnect();
  return session!;
};

// ---------------------------------------------------------------- wallet
const doConnect = async () => {
  session = await connect();
  $("connect").textContent = short(session.account);
  void refreshBalances();
  void refreshEarnings();
};
const refreshEarnings = async (blockNumber?: bigint) => {
  if (!session) return;
  const { account } = session;
  try {
    const owed = await whenSynced(blockNumber, () => claimableFees(account, blockNumber));
    $("earned").textContent = `Your unclaimed curve fees: ${fmt(owed, 18, 9)} WETH`;
    $("earnings").classList.toggle("hidden", owed === 0n);
  } catch { $("earnings").classList.add("hidden"); }
};
$("claim").addEventListener("click", async () => {
  const status = $("trade-status");
  try {
    const s = await requireSession();
    setStatus(status, "Confirm the claim in your wallet…");
    const r = await claimFees(s);
    setStatus(status, `✓ Fees claimed · ${txLink(r.transactionHash)}`, "ok");
    void refreshBalances(r.blockNumber);
    void refreshEarnings(r.blockNumber);
  } catch (e) { setStatus(status, errMsg(e), "err"); }
});
$("connect").addEventListener("click", () => doConnect().catch((e) => alert(errMsg(e))));

const refreshBalances = async (blockNumber?: bigint) => {
  if (!session) return;
  const tokens: Address[] = [WETH, ...(current ? [current.state.baseToken] : [])];
  const { account } = session;
  const b = await whenSynced(blockNumber, () => balances(account, tokens, blockNumber));
  const parts = [`ETH ${fmt(b.native, 18)}`, `WETH ${fmt(b.erc[0]!, 18)}`];
  if (current) parts.push(`${esc(current.base.symbol)} ${fmt(b.erc[1]!, current.base.decimals, 2)}`);
  $("balances").textContent = `Your balance · ${parts.join(" · ")}`;
};

// ---------------------------------------------------------------- launch
const configField = () => document.querySelector<HTMLInputElement>("[name=config]")!;
const configInput = async () => {
  const raw = configField().value.trim();
  if (!raw) {
    const id = await defaultConfig();
    configField().value = id.toString();
    return id;
  }
  if (!/^\d+$/.test(raw)) throw new Error("Config ID must be a whole number");
  return BigInt(raw);
};

const showConfig = async () => {
  const el = $("config-info");
  try {
    el.textContent = "Finding the Config…";
    const { entry, quoteSymbol, quoteDecimals } = await readConfig(await configInput());
    el.innerHTML = `Config #${entry.configId} · ${entry.enabled ? "enabled" : "<b>disabled</b>"} · supply ${fmt(entry.config.totalSupply, entry.config.tokenDecimals, 0)}
      · graduates at ${fmt(entry.config.migrationQuoteThreshold, quoteDecimals)} ${esc(quoteSymbol)}
      · creation fee ${fmt(entry.config.poolCreationFee, 18)} ETH · trading fee ${feeText(entry.config)}`;
  } catch (e) { el.textContent = `Could not read Config: ${errMsg(e)}`; }
};
document.querySelector("[name=config]")!.addEventListener("change", showConfig);
document.querySelector("details")!.addEventListener("toggle", showConfig, { once: true });

let launchPlan: LaunchPlan | undefined;
const launchForm = $<HTMLFormElement>("launch-form");
const closeLaunchPlan = () => { launchPlan = undefined; $("launch-plan").classList.add("hidden"); };
launchForm.addEventListener("input", closeLaunchPlan);

launchForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = new FormData(launchForm);
  const status = $("launch-status");
  const button = launchForm.querySelector("button[type=submit]") as HTMLButtonElement;
  button.disabled = true;
  closeLaunchPlan();
  try {
    const s = await requireSession();
    const name = String(data.get("name")).trim();
    const symbol = String(data.get("symbol")).trim().toUpperCase();
    if (!name || !symbol) throw new Error("Enter a name and a symbol");
    const metadataURI = makeMetadataUri({ name, symbol, description: String(data.get("description") ?? ""), image: String(data.get("image") ?? "") });
    setStatus(status, "Checking that this launch can graduate…");
    const p = await planLaunch(s, { configId: await configInput(), name, symbol, metadataURI });
    launchPlan = p;
    const c = p.entry.config;
    $("launch-plan").innerHTML = `<h3>Review before you sign</h3>
      ${row("Token", `${esc(name)} (${esc(symbol)})`)}
      ${row("Supply", fmt(c.totalSupply, c.tokenDecimals, 0))}
      ${row("Graduates at", c.migrationQuoteThreshold > 0n ? `${fmt(c.migrationQuoteThreshold, p.quoteDecimals)} ${esc(p.quoteSymbol)}` : "the end of the curve")}
      ${row("Trading fee on the curve", feeText(c))}
      ${row("Creation fee", `${fmt(c.poolCreationFee, 18)} ETH`)}
      ${row("Network fee", gasText(p.gasCost))}
      ${row("Config", `#${p.entry.configId} ${p.official ? "(Bulla)" : "(shared, not owned by Bulla)"}`)}
      <p>One transaction creates the token and its curve. Name, supply and fees cannot be changed afterwards.</p>
      <div class="actions"><button type="button" class="btn" id="launch-confirm">Sign and launch</button>
      <button type="button" class="btn ghost" id="launch-cancel">Cancel</button></div>`;
    $("launch-plan").classList.remove("hidden");
    $("launch-cancel").addEventListener("click", () => { closeLaunchPlan(); setStatus(status, ""); });
    $("launch-confirm").addEventListener("click", () => void confirmLaunch());
    setStatus(status, "Nothing has been sent yet.");
  } catch (e) {
    setStatus(status, errMsg(e), "err");
  } finally { button.disabled = false; }
});

const confirmLaunch = async () => {
  const p = launchPlan;
  if (!p) return;
  const status = $("launch-status");
  const button = $<HTMLButtonElement>("launch-confirm");
  button.disabled = true;
  try {
    setStatus(status, "Confirm the launch in your wallet…");
    const created = await executeLaunch(await requireSession(), p);
    closeLaunchPlan();
    setStatus(status, `✓ ${esc(p.input.symbol)} launched · token ${addrLink(created.token)} · curve ${addrLink(created.curve)} · ${txLink(created.hash)}<br/>
      It appears for trading once confirmed (≈1 min).`, "ok");
    $<HTMLInputElement>("curve").value = created.curve;
    launchForm.reset();
    setTimeout(() => void loadCurve(created.curve, created.receiptBlockNumber), 1500);
    setTimeout(() => void loadFeed(), 60_000);
  } catch (e) {
    setStatus(status, errMsg(e), "err");
    button.disabled = false;
  }
};

// ---------------------------------------------------------------- owner setup (#setup)
let configPlan: ConfigPlan | undefined;
const closeSetupPlan = () => { configPlan = undefined; $("setup-plan").classList.add("hidden"); };
["setup-fee", "setup-target"].forEach((id) => $(id).addEventListener("change", closeSetupPlan));

$("setup-review").addEventListener("click", async () => {
  const status = $("setup-status");
  const button = $<HTMLButtonElement>("setup-review");
  button.disabled = true;
  closeSetupPlan();
  try {
    const s = await requireSession();
    setStatus(status, "Building the Config and dry-running it on GIWA…");
    const p = await planConfig(s, $<HTMLSelectElement>("setup-fee").value as FeePreset, $<HTMLSelectElement>("setup-target").value as Target);
    configPlan = p;
    $("setup-plan").innerHTML = `<h3>Review before you sign</h3>
      ${row("Owner and fee recipient", addrLink(s.account))}
      ${row("Trading fee on the curve", feeText(p.config))}
      ${row("Supply of each token", fmt(p.config.totalSupply, p.config.tokenDecimals, 0))}
      ${row("Graduates at", `${fmt(p.config.migrationQuoteThreshold, 18)} WETH`)}
      ${row("Fee after graduation", `${percent(p.config.postMigrationFeeBps / 100)} <small>(Ammora's share, then the locked liquidity positions)</small>`)}
      ${row("Graduated liquidity", "locked forever <small>(62.5% owner, 37.5% creator)</small>")}
      ${row("Network fee", gasText(p.gasCost))}
      <p><b>These terms are permanent.</b> Check that the owner address is yours.</p>
      <div class="actions"><button type="button" class="btn" id="setup-confirm">Sign and register</button></div>`;
    $("setup-plan").classList.remove("hidden");
    $("setup-confirm").addEventListener("click", () => void confirmSetup());
    setStatus(status, "Dry run passed. Nothing has been sent yet.");
  } catch (e) { setStatus(status, errMsg(e), "err"); } finally { button.disabled = false; }
});

const confirmSetup = async () => {
  const p = configPlan;
  if (!p) return;
  const status = $("setup-status");
  const button = $<HTMLButtonElement>("setup-confirm");
  button.disabled = true;
  try {
    setStatus(status, "Confirm the registration in your wallet…");
    const r = await registerConfig(await requireSession(), p);
    closeSetupPlan();
    setStatus(status, `✓ Registered · ${txLink(r.hash)}<br/>Config ID: <code>${r.id}</code><br/>Config hash: <code>${r.configHash}</code><br/>Owner: <code>${r.owner}</code>
      <br/>Add these to <code>OFFICIAL</code> in src/policy.ts so new launches use this Config.`, "ok");
  } catch (e) { setStatus(status, errMsg(e), "err"); button.disabled = false; }
};

// ---------------------------------------------------------------- curve / trade
const renderCurve = (v: CurveView) => {
  const statusName = ["Uninitialized", "Active", "Ready to graduate", "Graduated"][v.state.status] ?? `Status ${v.state.status}`;
  const pct = (v.progressBps / 100).toFixed(1);
  $("curve-view").className = "curve-view";
  $("curve-view").innerHTML = `
    <div class="kv"><span class="title">${esc(v.base.name)} <small>(${esc(v.base.symbol)})</small></span>
      <span class="pill ${v.state.status >= 2 ? "grad" : ""}">${statusName}</span></div>
    <div class="bar"><span style="width:${Math.min(100, Number(pct))}%"></span></div>
    <div class="kv"><span>Bonding progress ${pct}%</span>
      <span>${fmt(v.state.quoteReserve, v.quote.decimals)} / ${fmt(v.state.migrationQuoteThreshold, v.quote.decimals)} ${esc(v.quote.symbol)}</span></div>
    <div class="kv"><span>Fee ${(v.state.currentFeeBps / 100).toFixed(2)}%</span>
      <span>token ${addrLink(v.state.baseToken)}${v.state.status === 3 ? ` · pool ${addrLink(v.state.canonicalPool)}` : ""}</span></div>`;
  $("migrate").classList.toggle("hidden", v.state.status !== 2);
  updateAmountLabel();
};

const loadCurve = async (curve: Address, atBlock?: bigint) => {
  plan = undefined;
  $("quote").textContent = "";
  $("curve-view").className = "curve-view muted";
  $("curve-view").textContent = "Reading curve…";
  try {
    current = await whenSynced(atBlock, () => readCurve(curve, atBlock));
    renderCurve(current);
    void refreshBalances(atBlock);
  } catch (e) {
    current = undefined;
    $("curve-view").textContent = errMsg(e);
  }
};

$("curve").addEventListener("change", () => {
  const v = $<HTMLInputElement>("curve").value.trim();
  if (isAddress(v)) void loadCurve(v);
});

const updateAmountLabel = () => {
  const sym = side === "buy" ? (current?.quote.symbol ?? "WETH") : (current?.base.symbol ?? "token");
  $("amount-label").textContent = `You pay (${sym})`;
  $("trade").textContent = plan ? (side === "buy" ? "Buy" : "Sell") : "Get quote";
};

document.querySelectorAll<HTMLButtonElement>(".tab").forEach((tab) => tab.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
  side = tab.dataset.side as "buy" | "sell";
  plan = undefined;
  $("quote").textContent = "";
  updateAmountLabel();
}));
$("amount").addEventListener("input", () => { plan = undefined; $("quote").textContent = ""; updateAmountLabel(); });

$("trade").addEventListener("click", async () => {
  const status = $("trade-status");
  const button = $<HTMLButtonElement>("trade");
  button.disabled = true;
  try {
    if (!current) throw new Error("Pick a curve first");
    const s = await requireSession();
    const token = side === "buy" ? current.quote : current.base;
    const raw = $<HTMLInputElement>("amount").value.trim();
    if (!/^\d*\.?\d+$/.test(raw)) throw new Error("Enter an amount like 0.001");
    const amountIn = parseUnits(raw, token.decimals);
    const key = `${current.curve}:${side}:${amountIn}`;

    if (!plan || plan.key !== key) {
      setStatus(status, "Quoting…");
      const p = await planTrade(current.curve, { side, amountIn, recipient: s.account, slippageBps: 100 });
      plan = { plan: p, amountIn, key };
      $("quote").innerHTML = `≈ ${fmt(p.quote.amountOut, p.tokenOut.decimals, 4)} ${esc(p.tokenOut.symbol)}
        <span class="muted">· min ${fmt(p.minimumAmountOut, p.tokenOut.decimals, 4)} (1% slippage) · trading fee ${(p.view.state.currentFeeBps / 100).toFixed(2)}% · 1–3 wallet confirmations</span>
        ${p.boundary ? `<br/>🏁 This buy completes the curve — only ${fmt(p.fill.consumedAmountIn, token.decimals)} ${esc(token.symbol)} will be spent.` : ""}`;
      setStatus(status, "Review the quote, then press the button again to sign.");
      updateAmountLabel();
      return;
    }

    const receipt = await executeTrade(s, plan.plan, plan.amountIn, (m) => setStatus(status, m));
    setStatus(status, `✓ ${side === "buy" ? "Bought" : "Sold"} · ${txLink(receipt.transactionHash)}`, "ok");
    plan = undefined;
    $("quote").textContent = "";
    updateAmountLabel();
    void refreshEarnings(receipt.blockNumber);
    setTimeout(() => void loadCurve(current!.curve, receipt.blockNumber), 800);
  } catch (e) {
    setStatus(status, errMsg(e), "err");
  } finally { button.disabled = false; }
});

$("wrap").addEventListener("click", async () => {
  const status = $("trade-status");
  try {
    const s = await requireSession();
    setStatus(status, "Confirm the wrap in your wallet…");
    const r = await wrapEth(s, parseEther("0.002"));
    setStatus(status, `✓ Wrapped 0.002 ETH · ${txLink(r.transactionHash)}`, "ok");
    void refreshBalances(r.blockNumber);
  } catch (e) { setStatus(status, errMsg(e), "err"); }
});

$("migrate").addEventListener("click", async () => {
  const status = $("trade-status");
  try {
    if (!current) return;
    const s = await requireSession();
    setStatus(status, "Confirm the graduation transaction…");
    const r = await migrate(s, current.curve);
    setStatus(status, `✓ Graduated into an AMM pool · ${txLink(r.transactionHash)}`, "ok");
    setTimeout(() => void loadCurve(current!.curve, r.blockNumber), 800);
  } catch (e) { setStatus(status, errMsg(e), "err"); }
});

// ---------------------------------------------------------------- feed
const loadFeed = async () => {
  const feed = $("feed");
  feed.className = "feed muted";
  feed.textContent = "Loading…";
  try {
    const items = await recentLaunches();
    if (!items.length) { feed.textContent = "No launches yet — be the first layer."; return; }
    feed.className = "feed";
    feed.innerHTML = "";
    for (const item of items) {
      const card = document.createElement("button");
      card.className = "layer";
      const statusLabel = item.status === "MIGRATED" ? "graduated" : item.status === "MIGRATION_READY" ? "ready" : item.status === "ONCHAIN" ? "launched" : item.status.toLowerCase();
      card.innerHTML = `<b>…</b><code>${short(item.token)}</code>
        <div class="meta"><span class="pill ${item.status === "MIGRATED" ? "grad" : ""}">${statusLabel}</span>
        <span class="muted">Config #${esc(item.configId)}</span></div>`;
      card.addEventListener("click", () => {
        $<HTMLInputElement>("curve").value = item.curve;
        void loadCurve(item.curve);
        $("trade-card").scrollIntoView({ behavior: "smooth", block: "start" });
      });
      feed.appendChild(card);
      tokenInfo(item.token)
        .then((t) => { card.querySelector("b")!.textContent = `${t.name} · ${t.symbol}`; })
        .catch(() => { card.querySelector("b")!.textContent = "Unnamed token"; });
    }
  } catch (e) {
    feed.textContent = `Could not load launches (${errMsg(e)}). You can still paste a curve address above.`;
  }
};
$("refresh").addEventListener("click", () => void loadFeed());

// ---------------------------------------------------------------- boot
const showSetup = () => {
  const open = location.hash === "#setup";
  $("setup").classList.toggle("hidden", !open);
  if (open) $("setup").scrollIntoView({ block: "start" });
};
window.addEventListener("hashchange", showSetup);
showSetup();
if (!OFFICIAL) configField().placeholder = "auto (shared Config)";
const fromHash = location.hash.slice(1);
if (isAddress(fromHash)) { $<HTMLInputElement>("curve").value = fromHash; void loadCurve(fromHash); }
void loadFeed();
