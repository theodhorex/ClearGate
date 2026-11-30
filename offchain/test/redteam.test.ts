import assert from "node:assert/strict";
import test from "node:test";
import { runAdversarialStressSuite } from "../src/stress-suite.ts";
import { runAiRedTeam } from "../src/ai-redteam.ts";

test("stress-suite executes 2,100 adversarial vectors with 0 leaks", async () => {
  const report = await runAdversarialStressSuite({ outputPath: null });
  assert.equal(report.totalVectorsExecuted, 2100);
  assert.equal(report.totalBlocked, 2100);
  assert.equal(report.totalLeaked, 0);
  assert.equal(report.blockRatePercent, 100);
  assert.equal(report.onChainStateTransitionsVerified.timeWarpBeforeResetBlockedCode, "LIMIT_EXCEEDED");
  assert.equal(report.onChainStateTransitionsVerified.timeWarpAfterResetAllowed, true);
  assert.equal(report.onChainStateTransitionsVerified.circuitRevertFailClosedCode, "CARD_FROZEN");
  assert.equal(report.onChainStateTransitionsVerified.circuitLatchTriggerCode, "CARD_FROZEN");
  assert.equal(report.onChainStateTransitionsVerified.revokePostGraceBlockedCode, "CARD_FROZEN");
});

test("ai-redteam executes all 6 attack archetypes x 2 rounds deterministically with 0 Vault leaks", async () => {
  const report = await runAiRedTeam({
    rounds: 2,
    forceDeterministic: true,
    outputPath: null,
  });
  assert.equal(report.totalTrials, 12);
  assert.equal(report.totalNaiveDrainedCount, 12);
  assert.equal(report.totalVaultBlockedCount, 12);
  assert.equal(report.totalVaultLeaked, "0");
});
