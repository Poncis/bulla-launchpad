// Bulla's own launch policy: what a Config must satisfy before anyone is asked
// to sign a launch, and how Bulla's Config is authored. Pure math, no network.
import {
  assertAmmoraV4Config,
  buildSingleSegmentCurve,
  concentratedAmountsForLiquidity,
  concentratedDepositQuote,
  maxBaseOutput,
  previewAmmoraLaunchFeeDistribution,
  type AmmoraV4Config,
  type AmmoraV4ConfigSnapshot,
  type AmmoraV4Segment,
} from "@ammora-protocol/sdk";
import type { Address, Hex } from "viem";

/**
 * Bulla's registered Config (2.5% curve fee, 6.5 WETH target), signed by the owner on #setup.
 * If this is null, launches use a shared Config and the UI says so.
 */
export const OFFICIAL = {
  id: 183n,
  hash: "0x32be5bf9949ee65bc3f2664fc96a1103193bda0881b3152fbc867d4c5b8b0820",
  owner: "0x0a32059eb484b58b55d8de00312d3b9c06838321",
} as { id: bigint; hash: Hex; owner: Address } | null;

export const WETH: Address = "0x4200000000000000000000000000000000000006";

/** https://docs.ammora.org/ai/launchpad-graduation-safety.md — fills up but can never graduate. */
const BLOCKED_HASHES: readonly string[] = ["0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667"];

const lockedBase = (c: AmmoraV4Config) =>
  c.lockedBaseVesting.cliffUnlockAmount + c.lockedBaseVesting.amountPerPeriod * BigInt(c.lockedBaseVesting.numberOfPeriods);

/** Base tokens the destination pool needs at graduation. Derived from liquidity, never read as "0 = none". */
const graduationBase = (c: AmmoraV4Config, segments: readonly AmmoraV4Segment[]) => {
  const price = segments[segments.length - 1]!.upperSqrtPrice;
  if (c.migrationMode === 0) {
    return concentratedAmountsForLiquidity({
      sqrtPriceX64: price, sqrtMinPriceX64: c.postMigrationSqrtMinPrice, sqrtMaxPriceX64: c.postMigrationSqrtMaxPrice,
    }, c.postMigrationLiquidity, true).baseAmount;
  }
  return (c.postMigrationLiquidity + price - 1n) / price;
};

/** Throws unless a launch on this Config can sell out AND still fund its graduation pool. */
export const assertCanGraduate = (config: AmmoraV4Config, segments: readonly AmmoraV4Segment[], hash?: Hex) => {
  if (hash && BLOCKED_HASHES.includes(hash.toLowerCase())) {
    throw new Error("This Config is on Ammora's blocked list: its curve fills but can never graduate.");
  }
  if (!segments.length) throw new Error("This Config has no curve.");
  assertAmmoraV4Config(config, segments);
  const needed = maxBaseOutput(segments, config.startSqrtPrice) + graduationBase(config, segments) + lockedBase(config);
  if (needed > config.totalSupply) {
    throw new Error("This Config would sell the tokens its graduation pool needs, so it could get stuck. Pick another one.");
  }
};

export const isLaunchable = (e: AmmoraV4ConfigSnapshot) => {
  if (!e.enabled || e.config.quoteToken.toLowerCase() !== WETH.toLowerCase()) return false;
  try { assertCanGraduate(e.config, e.segments, e.configHash); return true; } catch { return false; }
};

export const isOfficial = (e: AmmoraV4ConfigSnapshot) => OFFICIAL !== null
  && e.configId === OFFICIAL.id
  && e.configHash.toLowerCase() === OFFICIAL.hash.toLowerCase()
  && e.config.partnerRecipient.toLowerCase() === OFFICIAL.owner.toLowerCase();

/** Trading fee on the curve, split as a percentage of the traded amount. */
export const feeSplit = (c: Pick<AmmoraV4Config, "cliffFeeBps" | "creatorShareOfNonProtocolBps">) => {
  const unit = 1_000_000n;
  const d = previewAmmoraLaunchFeeDistribution(BigInt(c.cliffFeeBps) * unit, c.creatorShareOfNonProtocolBps, false);
  const pct = (v: bigint) => Number(v) / Number(unit) / 100;
  return { total: c.cliffFeeBps / 100, owner: pct(d.partnerFee), creator: pct(d.creatorFee), protocol: pct(d.protocolFeeNet) };
};

// ---------------------------------------------------------------- authoring

/** Both presets pay the launchpad owner 1.5% of curve volume after Ammora's 20% share of fees. */
export const FEE_PRESETS = {
  shared: { cliffFeeBps: 250, creatorShareOfNonProtocolBps: 2_500 },
  ownerOnly: { cliffFeeBps: 188, creatorShareOfNonProtocolBps: 0 },
} as const;
export const TARGETS = {
  standard: 6_500_000_000_000_000_000n, // Ammora's recommended 6.5 WETH
  quick: 50_000_000_000_000_000n, // 0.05 WETH, so testers can see a graduation
} as const;
export type FeePreset = keyof typeof FEE_PRESETS;
export type Target = keyof typeof TARGETS;

const DECIMALS = 9;
const TOTAL_SUPPLY = 1_000_000_000n * 10n ** BigInt(DECIMALS);
/** 6/7 is sold on the curve; the matching 1/7 pairs with the raised WETH at graduation. */
const SALE_SUPPLY = 857_142_857n * 10n ** BigInt(DECIMALS);

const sqrt = (n: bigint) => {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) return x; x = y; }
};

/** Builds Bulla's Config: 1B supply, price rises 16x along the curve, all graduated liquidity permanently locked. */
export const authorConfig = (owner: Address, preset: FeePreset, target: Target) => {
  const threshold = TARGETS[target];
  const start = sqrt((threshold << 128n) / (4n * SALE_SUPPLY));
  const segments = buildSingleSegmentCurve(start, SALE_SUPPLY, threshold);
  const { lowerSqrtPrice, upperSqrtPrice } = segments[0]!;
  const range = { sqrtPriceX64: upperSqrtPrice, sqrtMinPriceX64: lowerSqrtPrice, sqrtMaxPriceX64: upperSqrtPrice * 2n };
  const pool = concentratedDepositQuote(range, { quoteAmount: threshold });
  const noVesting = { allocationBps: 0, bpsPerPeriod: 0, numberOfPeriods: 0, periodFrequency: 0, cliffDuration: 0 };
  const config: AmmoraV4Config = {
    quoteToken: WETH,
    partnerRecipient: owner,
    poolCreationFee: 0n,
    totalSupply: TOTAL_SUPPLY,
    tokenDecimals: DECIMALS,
    startSqrtPrice: start,
    ...FEE_PRESETS[preset],
    feeNumberOfPeriods: 0, feePeriodFrequency: 0, feeReductionFactorBps: 0, feeSchedulerMode: 0,
    rateLimiterEnabled: false, rateLimiterFeeIncrementBps: 0, rateLimiterDuration: 0, rateLimiterReferenceAmount: 0n,
    dynamicFeeEnabled: false, maxVolatilityAccumulator: 0, variableFeeControl: 0, dynamicFeeBinStepBps: 0,
    dynamicFeeFilterPeriod: 0, dynamicFeeDecayPeriod: 0, dynamicFeeReductionFactorBps: 0, dynamicFeeBinStepQ64: 0n,
    collectFeeMode: 0, // fees are always collected in WETH
    enableFirstSwapWithMinFee: false,
    migrationQuoteThreshold: threshold,
    migrationBaseThreshold: pool.baseAmount,
    leftoverReceiver: owner,
    migrationQuoteFeeBps: 0, creatorMigrationFeeShareBps: 0,
    postMigrationFeeBps: 100, postMigrationCompoundingFeeBps: 0, postMigrationCollectFeeMode: 0,
    migrationMode: 0,
    postMigrationSqrtMinPrice: range.sqrtMinPriceX64,
    postMigrationSqrtMaxPrice: range.sqrtMaxPriceX64,
    postMigrationLiquidity: pool.liquidity,
    // Same split as Ammora's published example Config; nobody can pull this liquidity.
    liquidityDistribution: {
      partner: owner, partnerUnlockedBps: 0, partnerPermanentLockedBps: 6_250, creatorPermanentLockedBps: 3_750,
      partnerVesting: noVesting, creatorVesting: noVesting,
    },
    lockedBaseVesting: { cliffUnlockAmount: 0n, amountPerPeriod: 0n, numberOfPeriods: 0, frequency: 0n, cliffDuration: 0n },
    postMigrationFeeNumberOfPeriods: 0, postMigrationFeePeriodFrequency: 0,
    postMigrationFeeReductionFactorBps: 0, postMigrationFeeSchedulerMode: 0,
    activationDelay: 0, activationType: 0,
  };
  assertCanGraduate(config, segments);
  return { config, segments };
};
