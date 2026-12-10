// node --test test/  (Node 22.18+ runs TypeScript directly)
import test from "node:test";
import assert from "node:assert/strict";
import { buildCreateAmmoraV4Config, maxBaseOutput, maxQuoteInput } from "@ammora-protocol/sdk";
import { FEE_PRESETS, TARGETS, assertCanGraduate, authorConfig, feeSplit, type FeePreset, type Target } from "../src/policy.ts";

const owner = "0x13cD27a6E337097dB858C9C4FA472FbAd2F2c637";
for (const preset of Object.keys(FEE_PRESETS) as FeePreset[]) for (const target of Object.keys(TARGETS) as Target[]) {
  test(`Bulla Config ${preset}/${target} reaches its target and keeps its graduation tokens`, () => {
    const { config, segments } = authorConfig(owner, preset, target);
    const sold = maxBaseOutput(segments, config.startSqrtPrice);
    const spare = config.totalSupply - sold - config.migrationBaseThreshold;
    assert.equal(config.totalSupply, 10n ** 18n);
    assert.ok(maxQuoteInput(segments, config.startSqrtPrice) >= TARGETS[target]);
    assert.ok(spare >= 0n && spare < 10n ** 10n, `spare ${spare}`); // under 10 tokens
    assert.equal(config.partnerRecipient, owner);
    assert.ok(buildCreateAmmoraV4Config(config, segments, owner).data.length > 10);
  });
}

test("owner receives 1.5% of curve volume", () => {
  assert.deepEqual(feeSplit(FEE_PRESETS.shared), { total: 2.5, owner: 1.5, creator: 0.5, protocol: 0.5 });
  assert.equal(feeSplit(FEE_PRESETS.ownerOnly).owner, 1.504);
});

test("rejects a Config that sells its graduation tokens, as Config #6 did", () => {
  const { config, segments } = authorConfig(owner, "shared", "standard");
  const broken = { ...config, migrationBaseThreshold: 0n, totalSupply: maxBaseOutput(segments, config.startSqrtPrice) };
  assert.throws(() => assertCanGraduate(broken, segments), /get stuck/);
});

test("rejects the blocked Config identity", () => {
  const { config, segments } = authorConfig(owner, "shared", "standard");
  assert.throws(() => assertCanGraduate(config, segments, "0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667"), /blocked/);
});
