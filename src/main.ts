import { formatUnits, isAddress, parseEther, parseUnits, type Address } from "viem";
import {
  EXPLORER, WETH,
  balances, connect, createLaunch, executeTrade, findEnabledConfig, makeMetadataUri, migrate, planTrade,
  readConfig, readCurve, recentLaunches, tokenInfo, wrapEth,
  type CurveView, type Session, type TradePlan,
} from "./ammora";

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
};
$("connect").addEventListener("click", () => doConnect().catch((e) => alert(errMsg(e))));

const refreshBalances = async (blockNumber?: bigint) => {
  if (!session) return;
  const tokens: Address[] = [WETH, ...(current ? [current.state.baseToken] : [])];
  const b = await balances(session.account, tokens, blockNumber);
  const parts = [`ETH ${fmt(b.native, 18)}`, `WETH ${fmt(b.erc[0]!, 18)}`];
  if (current) parts.push(`${esc(current.base.symbol)} ${fmt(b.erc[1]!, current.base.decimals, 2)}`);
  $("balances").textContent = `Your balance · ${parts.join(" · ")}`;
};

// ---------------------------------------------------------------- launch
const configField = () => document.querySelector<HTMLInputElement>("[name=config]")!;
const configInput = async () => {
  const raw = configField().value.trim();
  if (!raw) {
    const id = await findEnabledConfig();
    configField().value = id.toString();
    return id;
  }
  if (!/^\d+$/.test(raw)) throw new Error("Config ID must be a whole number");
  return BigInt(raw);
};

const showConfig = async () => {
  const el = $("config-info");
  try {
    el.textContent = "Finding an enabled Config…";
    const { entry, quoteSymbol, quoteDecimals } = await readConfig(await configInput());
    el.innerHTML = `Config #${entry.configId} · ${entry.enabled ? "enabled" : "<b>disabled</b>"} · supply ${fmt(entry.config.totalSupply, entry.config.tokenDecimals, 0)}
      · graduates at ${fmt(entry.config.migrationQuoteThreshold, quoteDecimals)} ${esc(quoteSymbol)}
      · creation fee ${fmt(entry.config.poolCreationFee, 18)} ETH`;
  } catch (e) { el.textContent = `Could not read Config: ${errMsg(e)}`; }
};
document.querySelector("[name=config]")!.addEventListener("change", showConfig);
document.querySelector("details")!.addEventListener("toggle", showConfig, { once: true });

$("launch-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const data = new FormData(form);
  const status = $("launch-status");
  const button = form.querySelector("button[type=submit]") as HTMLButtonElement;
  button.disabled = true;
  try {
    const s = await requireSession();
    const name = String(data.get("name")).trim();
    const symbol = String(data.get("symbol")).trim().toUpperCase();
    const metadataURI = makeMetadataUri({ name, symbol, description: String(data.get("description") ?? ""), image: String(data.get("image") ?? "") });
    setStatus(status, "Finding an enabled Config…");
    const configId = await configInput();
    setStatus(status, "Confirm the launch in your wallet…");
    const created = await createLaunch(s, { configId, name, symbol, metadataURI });
    setStatus(status, `✓ ${esc(symbol)} launched · token ${addrLink(created.token)} · curve ${addrLink(created.curve)} · ${txLink(created.hash)}<br/>
      It appears for trading once confirmed (≈1 min).`, "ok");
    $<HTMLInputElement>("curve").value = created.curve;
    form.reset();
    setTimeout(() => void loadCurve(created.curve, created.receiptBlockNumber), 1500);
    setTimeout(() => void loadFeed(), 60_000);
  } catch (e) {
    setStatus(status, errMsg(e), "err");
  } finally { button.disabled = false; }
});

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
    current = await readCurve(curve, atBlock);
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
        <span class="muted">· min ${fmt(p.minimumAmountOut, p.tokenOut.decimals, 4)} (1% slippage) · fee ${fmt(p.quote.fee, token.decimals)}</span>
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
    void refreshBalances();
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
const fromHash = location.hash.slice(1);
if (isAddress(fromHash)) { $<HTMLInputElement>("curve").value = fromHash; void loadCurve(fromHash); }
void loadFeed();
