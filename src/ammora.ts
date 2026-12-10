// Thin, browser-side wrapper around @ammora-protocol/sdk for the GIWA Sepolia
// "auto-route" (V4) deployment. Every write is signed by the connected wallet;
// nothing here ever touches a private key.
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  http,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import {
  AMMORA_FEE_POLICY_VERSION,
  AmmoraDataApiClient,
  AmmoraV4LaunchCurveClient,
  ammoraLaunchConfigRegistryV4Abi,
  ammoraLaunchFactoryV4Abi,
  ammoraLaunchPoolV4Abi,
  buildClaimFeeVaultFor,
  buildCreateAmmoraV4Config,
  buildCreateAmmoraV4Launch,
  classifyAmmoraV4ExactInputFill,
  feeVaultAbi,
  getAmmoraV4ConfigAtBlock,
  giwaSepoliaAutoRoute,
  giwaSepoliaAutoRouteDeployment as deployment,
  parseAmmoraV4ConfigCreatedReceipt,
  parseAmmoraV4LaunchCreatedReceipt,
  resolveAmmoraFinalizedHead,
  verifyAmmoraV4CoreAtBlock,
  type AmmoraV4LaunchCurveState,
} from "@ammora-protocol/sdk";
import { OFFICIAL, WETH, assertCanGraduate, authorConfig, isLaunchable, isOfficial, type FeePreset, type Target } from "./policy";

const launch = deployment.contracts.launch;
if (launch.protocolVersion !== 4) throw new Error("Expected the Ammora V4 launch generation");

export const RPC_URL = deployment.chain.rpcUrls[0]!;
export const EXPLORER = deployment.chain.blockExplorerUrl ?? "https://sepolia-explorer.giwa.io";
export const DATA_API = "https://ammora-giwa-sepolia-data.fly.dev";
export { WETH };

export const core = {
  configRegistry: launch.configRegistry,
  launchFactory: launch.factory,
  graduationAdapter: launch.graduationAdapter,
  feePolicy: launch.feePolicy,
} as const;

export const giwa = defineChain({
  id: deployment.chain.id,
  name: deployment.chain.name,
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "GIWA Explorer", url: EXPLORER } },
  testnet: true,
});

export const publicClient = createPublicClient({
  chain: giwa,
  transport: http(RPC_URL, { batch: { wait: 30 }, retryCount: 2 }),
}) as PublicClient;

export const dataApi = new AmmoraDataApiClient(DATA_API);

const wethAbi = [
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
] as const;

// ---------------------------------------------------------------- wallet

type Eip1193 = { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> };
const injected = (): Eip1193 => {
  const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  if (!eth) throw new Error("No browser wallet found. Install MetaMask (or Rabby) and reload.");
  return eth;
};

export type Session = { wallet: WalletClient; account: Address };

export const connect = async (): Promise<Session> => {
  const eth = injected();
  const [account] = (await eth.request({ method: "eth_requestAccounts" })) as Address[];
  if (!account) throw new Error("Wallet returned no account");
  await ensureGiwa(eth);
  const wallet = createWalletClient({ account, chain: giwa, transport: custom(eth) });
  return { wallet, account };
};

const ensureGiwa = async (eth: Eip1193) => {
  const hexId = `0x${giwa.id.toString(16)}`;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexId }] });
  } catch (error) {
    if ((error as { code?: number }).code !== 4902) throw error;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: hexId,
        chainName: giwa.name,
        nativeCurrency: giwa.nativeCurrency,
        rpcUrls: [RPC_URL],
        blockExplorerUrls: [EXPLORER],
      }],
    });
  }
};

/**
 * Dry-runs a transaction so a revert never costs gas. The public RPC is load-balanced and some
 * nodes trail by a few blocks, so a step that depends on an earlier one is simulated at that
 * step's block, and retried while a node catches up.
 */
const simulate = (account: Address, tx: { to: Address; data: Hex; value?: bigint }, afterBlock?: bigint) =>
  whenSynced(afterBlock, () => publicClient.call({ account, to: tx.to, data: tx.data, value: tx.value, blockNumber: afterBlock }));

/** Runs a read pinned to a fresh block, retrying while a trailing RPC node catches up to it. */
export const whenSynced = async <T,>(blockNumber: bigint | undefined, read: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try { return await read(); } catch (error) {
      if (blockNumber === undefined || attempt >= 8) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
};

const sendAndWait = async (s: Session, tx: { to: Address; data: Hex; value?: bigint }, afterBlock?: bigint) => {
  await simulate(s.account, tx, afterBlock);
  const hash = await s.wallet.sendTransaction({ account: s.account, chain: giwa, ...tx });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
  return receipt;
};

// ---------------------------------------------------------------- reads

/** Confirmed snapshot block using the SDK's reviewed GIWA confirmation window. */
export const snapshotBlock = () => resolveAmmoraFinalizedHead([publicClient], giwaSepoliaAutoRoute.finality);

export const readConfig = async (configId: bigint) => {
  const block = await snapshotBlock();
  await verifyAmmoraV4CoreAtBlock(publicClient, core, block);
  const entry = await getAmmoraV4ConfigAtBlock(publicClient, core.configRegistry, configId, block);
  const [quoteSymbol, quoteDecimals] = await Promise.all([
    publicClient.readContract({ address: entry.config.quoteToken, abi: erc20Abi, functionName: "symbol" }),
    publicClient.readContract({ address: entry.config.quoteToken, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return { entry, quoteSymbol, quoteDecimals, block };
};

/**
 * The Config new launches use: Bulla's own once it is registered, otherwise the
 * newest shared WETH Config that can actually graduate.
 */
let cachedConfigId: bigint | undefined;
export const defaultConfig = async (maxScan = 60): Promise<bigint> => {
  if (OFFICIAL) return OFFICIAL.id;
  if (cachedConfigId !== undefined) return cachedConfigId;
  const block = await snapshotBlock();
  const next = await publicClient.readContract({
    address: core.configRegistry, abi: ammoraLaunchConfigRegistryV4Abi, functionName: "nextConfigId", blockNumber: block,
  }) as bigint;
  for (let id = next - 1n; id >= 1n && next - id <= BigInt(maxScan); id--) {
    try {
      const entry = await getAmmoraV4ConfigAtBlock(publicClient, core.configRegistry, id, block);
      if (isLaunchable(entry)) return cachedConfigId = id;
    } catch { /* unreadable or foreign config: skip */ }
  }
  throw new Error("No WETH Config that can graduate was found on the Ammora registry right now.");
};

export const balances = async (account: Address, tokens: Address[], blockNumber?: bigint) => {
  const native = await publicClient.getBalance({ address: account, blockNumber });
  const erc = await Promise.all(tokens.map((address) =>
    publicClient.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [account], blockNumber })));
  return { native, erc };
};

export type TokenInfo = { address: Address; symbol: string; name: string; decimals: number };
const tokenCache = new Map<string, TokenInfo>();
export const tokenInfo = async (address: Address): Promise<TokenInfo> => {
  const key = address.toLowerCase();
  const hit = tokenCache.get(key);
  if (hit) return hit;
  const [symbol, name, decimals] = await Promise.all([
    publicClient.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
    publicClient.readContract({ address, abi: erc20Abi, functionName: "name" }),
    publicClient.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
  ]);
  const info = { address, symbol, name, decimals };
  tokenCache.set(key, info);
  return info;
};

export type CurveView = {
  curve: Address;
  block: bigint;
  state: AmmoraV4LaunchCurveState;
  base: TokenInfo;
  quote: TokenInfo;
  progressBps: number;
};

/** Reads a curve and proves it was created by the reviewed V4 factory with the reviewed fee policy. */
export const readCurve = async (curve: Address, atBlock?: bigint): Promise<CurveView> => {
  const block = atBlock ?? await snapshotBlock();
  const code = await publicClient.getCode({ address: curve, blockNumber: block });
  if (!code || code === "0x") throw new Error("No curve at this address yet (new launches need ~a minute to pass the confirmation window).");
  const sdk = new AmmoraV4LaunchCurveClient(publicClient, curve, core);
  const state = await sdk.getStateAtBlock(block);
  const factoryToken = await publicClient.readContract({
    address: core.launchFactory, abi: ammoraLaunchFactoryV4Abi, functionName: "tokenForCurve", args: [curve], blockNumber: block,
  });
  if (factoryToken === zeroAddress || factoryToken.toLowerCase() !== state.baseToken.toLowerCase()
    || state.feePolicy.toLowerCase() !== core.feePolicy.toLowerCase()
    || state.feePolicyVersion !== AMMORA_FEE_POLICY_VERSION) {
    throw new Error("This curve is not bound to the reviewed Ammora V4 factory — refusing to trade it.");
  }
  const progress = await sdk.getMigrationProgressAtBlock(block);
  const [base, quote] = await Promise.all([tokenInfo(state.baseToken), tokenInfo(state.quoteToken)]);
  return { curve, block, state, base, quote, progressBps: progress.progressBps };
};

export type LaunchItem = { token: Address; curve: Address; configId: string; status: string };

const withTimeout = <T,>(promise: Promise<T>, ms: number) => Promise.race([
  promise,
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
]);

/** Indexed feed from the Ammora Data API, falling back to LaunchCreated logs straight from the chain. */
export const recentLaunches = async (limit = 18): Promise<LaunchItem[]> => {
  try {
    const page = await withTimeout(dataApi.getLaunches({ chainId: BigInt(giwa.id) }), 6000);
    const items = page.items
      .filter((item) => !item.blacklisted && item.protocolVersion === 4)
      .map((item) => ({ token: item.address, curve: item.curveAddress, configId: item.configId, status: item.status }));
    if (items.length) return items.slice(0, limit);
  } catch { /* fall through to onchain logs */ }
  const event = ammoraLaunchFactoryV4Abi.find((x) => x.type === "event" && x.name === "LaunchCreated")!;
  const head = await publicClient.getBlockNumber();
  const found: LaunchItem[] = [];
  const step = 9_000n;
  for (let to = head, i = 0; to > 0n && i < 12 && found.length < limit; i++, to -= step + 1n) {
    const from = to > step ? to - step : 0n;
    const logs = await publicClient.getLogs({ address: core.launchFactory, event: event as never, fromBlock: from, toBlock: to });
    for (const log of [...logs].reverse()) {
      const args = (log as unknown as { args: { token: Address; curve: Address; configId: bigint } }).args;
      found.push({ token: args.token, curve: args.curve, configId: args.configId.toString(), status: "ONCHAIN" });
      if (found.length >= limit) break;
    }
  }
  return found;
};

// ---------------------------------------------------------------- writes

export const makeMetadataUri = (meta: { name: string; symbol: string; description: string; image: string }) => {
  const json = JSON.stringify({ name: meta.name, symbol: meta.symbol, description: meta.description, image: meta.image || undefined });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  bytes.forEach((b) => { binary += String.fromCharCode(b); });
  return `data:application/json;base64,${btoa(binary)}`;
};

export type LaunchInput = { configId: bigint; name: string; symbol: string; metadataURI: string };
export type LaunchPlan = Awaited<ReturnType<typeof planLaunch>>;

/** Reads and qualifies the Config and builds the exact transaction. Nothing is signed here. */
export const planLaunch = async (s: Session, input: LaunchInput) => {
  const { entry, quoteSymbol, quoteDecimals } = await readConfig(input.configId);
  if (!entry.enabled) throw new Error(`Config #${input.configId} is disabled; pick another Config.`);
  if (OFFICIAL && input.configId === OFFICIAL.id && !isOfficial(entry)) throw new Error("Bulla's Config does not match its published identity.");
  assertCanGraduate(entry.config, entry.segments, entry.configHash);
  const tx = buildCreateAmmoraV4Launch({
    name: input.name,
    symbol: input.symbol,
    metadataURI: input.metadataURI,
    creatorMetadataURI: input.metadataURI,
    tokenDecimals: entry.config.tokenDecimals,
  }, input.configId, entry.config.poolCreationFee);
  const transaction = { to: core.launchFactory, data: tx.data, value: tx.value };
  const gasCost = await estimateCost(s.account, transaction);
  return { input, entry, quoteSymbol, quoteDecimals, official: isOfficial(entry), transaction, gasCost, account: s.account };
};

export const executeLaunch = async (s: Session, plan: LaunchPlan) => {
  if (s.account !== plan.account) throw new Error("The wallet changed. Review the plan again.");
  const receipt = await sendAndWait(s, plan.transaction);
  // Token & curve come from the canonical receipt, never from a prediction.
  const created = parseAmmoraV4LaunchCreatedReceipt(receipt, core.launchFactory);
  if (created.configId !== plan.input.configId || created.configHash !== plan.entry.configHash) {
    throw new Error("Launch receipt does not match the selected Config");
  }
  return { ...created, hash: receipt.transactionHash };
};

/** Execution gas only; the network adds a small data fee on top. Undefined when the wallet cannot fund it yet. */
const estimateCost = async (account: Address, tx: { to: Address; data: Hex; value?: bigint }) => {
  try {
    const [gas, price] = await Promise.all([publicClient.estimateGas({ account, ...tx }), publicClient.getGasPrice()]);
    return gas * price;
  } catch { return undefined; }
};

// ---------------------------------------------------------------- launchpad owner

export type ConfigPlan = Awaited<ReturnType<typeof planConfig>>;

/** Authors Bulla's Config for the connected wallet and dry-runs its registration. Nothing is signed here. */
export const planConfig = async (s: Session, preset: FeePreset, target: Target) => {
  await verifyAmmoraV4CoreAtBlock(publicClient, core, await snapshotBlock());
  const { config, segments } = authorConfig(s.account, preset, target);
  const transaction = { to: core.configRegistry, data: buildCreateAmmoraV4Config(config, segments, s.account).data };
  await publicClient.call({ account: s.account, ...transaction });
  return { config, segments, transaction, gasCost: await estimateCost(s.account, transaction), account: s.account };
};

export const registerConfig = async (s: Session, plan: ConfigPlan) => {
  if (s.account !== plan.account) throw new Error("The wallet changed. Review the plan again.");
  const receipt = await sendAndWait(s, plan.transaction);
  const created = parseAmmoraV4ConfigCreatedReceipt(receipt, core.configRegistry);
  return { id: created.configId, configHash: created.configHash, owner: s.account, hash: receipt.transactionHash };
};

const feeVault = () => publicClient.readContract({
  address: core.launchFactory, abi: ammoraLaunchFactoryV4Abi, functionName: "feeVault",
}) as Promise<Address>;

/** WETH curve fees waiting for this wallet, as launchpad owner and as token creator combined. */
export const claimableFees = async (account: Address, blockNumber?: bigint) => publicClient.readContract({
  address: await feeVault(), abi: feeVaultAbi, functionName: "claimable", args: [WETH, account], blockNumber,
}) as Promise<bigint>;

export const claimFees = async (s: Session) =>
  sendAndWait(s, { to: await feeVault(), data: buildClaimFeeVaultFor(WETH, s.account, s.account).data });

export const wrapEth = (s: Session, amount: bigint) =>
  sendAndWait(s, { to: WETH, data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), value: amount });

export type TradePlan = Awaited<ReturnType<typeof planTrade>>;

/** Quote + plan an exact-input trade on an active curve (buy = quote→base, sell = base→quote). */
export const planTrade = async (
  curve: Address,
  p: { side: "buy" | "sell"; amountIn: bigint; recipient: Address; slippageBps: number },
) => {
  if (p.amountIn <= 0n) throw new Error("Enter a positive amount");
  const view = await readCurve(curve);
  if (view.state.status !== 1) throw new Error("This curve is not active for trading.");
  const baseForQuote = p.side === "sell";
  const sdk = new AmmoraV4LaunchCurveClient(publicClient, curve, core);
  const quote = await sdk.quoteExactInputAtBlock(p.amountIn, baseForQuote, view.block);
  const fill = classifyAmmoraV4ExactInputFill(quote, baseForQuote);
  const boundary = fill.kind === "graduation-boundary";
  if (fill.kind !== "full" && !boundary) {
    throw new Error(fill.kind === "partial"
      ? "Not enough liquidity on the curve to fill this sell in full — try a smaller amount."
      : "The curve is in a liquidity transition; trading is paused for a moment.");
  }
  const minimumAmountOut = quote.amountOut * BigInt(10_000 - p.slippageBps) / 10_000n;
  if (minimumAmountOut === 0n) throw new Error("Amount too small: minimum output rounds to zero.");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 20 * 60);
  const tokenIn = baseForQuote ? view.state.baseToken : view.state.quoteToken;
  return {
    view, quote, fill, boundary, minimumAmountOut, tokenIn,
    tokenOut: baseForQuote ? view.quote : view.base,
    transaction: {
      to: curve,
      data: encodeFunctionData({
        abi: ammoraLaunchPoolV4Abi,
        functionName: "swapExactInput",
        args: [p.amountIn, minimumAmountOut, baseForQuote, boundary, p.recipient, deadline],
      }),
    },
  };
};

export const executeTrade = async (s: Session, plan: TradePlan, amountIn: bigint, onStep: (m: string) => void) => {
  let settled: bigint | undefined; // block of the last wrap/approve this trade depends on
  const held = await publicClient.readContract({ address: plan.tokenIn, abi: erc20Abi, functionName: "balanceOf", args: [s.account] });
  if (held < amountIn) {
    if (plan.tokenIn.toLowerCase() !== WETH.toLowerCase()) {
      throw new Error(`Not enough ${plan.view.base.symbol} in your wallet for this sell.`);
    }
    const shortfall = amountIn - held;
    const eth = await publicClient.getBalance({ address: s.account });
    if (eth < shortfall) throw new Error("Not enough ETH to wrap into WETH for this buy.");
    onStep("Step 1/3 · Wrap ETH → WETH in your wallet…");
    settled = (await wrapEth(s, shortfall)).blockNumber;
  }
  const allowance = await publicClient.readContract({
    address: plan.tokenIn, abi: erc20Abi, functionName: "allowance", args: [s.account, plan.view.curve],
  });
  if (allowance < amountIn) {
    onStep("Step 2/3 · Approve the exact amount in your wallet…");
    settled = (await sendAndWait(s, {
      to: plan.tokenIn,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [plan.view.curve, amountIn] }),
    }, settled)).blockNumber;
  }
  onStep("Step 3/3 · Confirm the swap in your wallet…");
  return sendAndWait(s, plan.transaction, settled);
};

export const migrate = async (s: Session, curve: Address) => {
  const sdk = new AmmoraV4LaunchCurveClient(publicClient, curve, core);
  const block = await snapshotBlock();
  const plan = await sdk.planMigrateAtBlock(block);
  return sendAndWait(s, { to: plan.transaction.to, data: plan.transaction.data, value: plan.transaction.value });
};
