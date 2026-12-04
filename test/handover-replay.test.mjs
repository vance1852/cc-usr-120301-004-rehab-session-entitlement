import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  loadHandoverScenario,
  replayAll,
  replayBranch,
  summarizeReplay,
} from "../src/replay/handover.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

test("交接夹具可加载且包含两个共享 before 的分支", () => {
  const scenario = loadHandoverScenario();
  assert.equal(scenario.branches.length, 2);
  assert.ok(scenario.before.length >= 4);
  assert.ok(scenario.commonFollowup.length >= 5);
});

test("分支 A：B1 留原诊所补做、B 原窗被拦、B2 独立办理、重传只核销一次", () => {
  const result = replayBranch(loadHandoverScenario(), 0);
  assert.ok(result.ok, `分支 A 核对失败：\n${result.checks.filter((c) => !c.ok).map((c) => `✗ ${c.id}: ${c.detail}`).join("\n")}`);
  const state = result.svc.store.state;
  // B1 唯一核销单覆盖 reach + 补做 balance。
  const b1Redemptions = Object.values(state.redemptions).filter((r) => r.entitlementId === "B1");
  assert.equal(b1Redemptions.length, 1);
  assert.deepEqual([...b1Redemptions[0].attestationIds].sort(), ["ADJ-A-MAKEUP", "ADJ-REACH"].sort());
  // B1 占用链：原始占用释放 → A 补做占用 consumed；从未双占。
  const b1Holds = Object.values(state.holds).filter((h) => h.entitlementId === "B1");
  assert.equal(b1Holds.every((h) => ["released", "consumed"].includes(h.status)), true);
  assert.equal(state.appointments["AP-A-MAKEUP"].entitlementId, "B1");
  assert.equal(state.appointments["AP-A-MAKEUP"].window.start, 24);
  // 接续诊所原窗探针被拒。
  assert.ok(result.run.probes.some((p) => p.name.includes("clinic-b 原窗") && p.ok && p.actualCode === "ENTITLEMENT_HOLD_CONFLICT"));
  // L2 移到 [30,34] 并由独立 B2 受理。
  assert.equal(state.appointments["AP-B-L2-MOVED"].window.start, 30);
  assert.equal(state.appointments["AP-B-L2-MOVED"].entitlementId, "B2");
  assert.equal(Object.values(state.redemptions).filter((r) => r.entitlementId === "B2").length, 0);
  // t27 快照。
  const snap = result.run.snapshots.find((s) => s.at === 27);
  assert.equal(snap.entitlement.activeHold.appointmentId, "AP-A-MAKEUP");
  assert.equal(snap.entitlement.canAcceptNewBooking, false);
  assert.equal(snap.entitlement.reuploadAssessment.wouldChargeAgain, false);
  // 重传去重事实。
  assert.equal(state.messages["MSG-REACH-L1"].arrivalCount, 2);
  assert.equal(Object.values(state.segments).filter((s) => s.messageId === "MSG-REACH-L1").length, 1);
});

test("分支 B：三方结转 B1 到 clinic-b、重复确认被拒、原余段改约由 B3 承接", () => {
  const result = replayBranch(loadHandoverScenario(), 1);
  assert.ok(result.ok, `分支 B 核对失败：\n${result.checks.filter((c) => !c.ok).map((c) => `✗ ${c.id}: ${c.detail}`).join("\n")}`);
  const state = result.svc.store.state;
  const transfer = state.transfers["TR-B1-22"];
  assert.ok(transfer);
  assert.deepEqual(transfer.receipts.map((r) => r.party).sort(), ["fromClinic", "patient", "toClinic"].sort());
  assert.equal(state.appointments["AP-B-L2"].entitlementId, "B1");
  assert.equal(state.appointments["AP-B-L2"].clinicId, "clinic-b");
  assert.equal(state.adjudications["ADJ-B-L2"].therapistId, "T-B");
  assert.ok(result.run.probes.some((p) => p.name.includes("重复确认") && p.actualCode === "CONFIRMATION_DUPLICATE"));
  assert.ok(result.run.probes.some((p) => p.name.includes("clinic-a 旧窗") && p.actualCode === "ENTITLEMENT_HOLD_CONFLICT"));
  // 原 L1 余段改约 [31,34] 且由 B3 占用。
  assert.equal(state.appointments["AP-A-FOLLOWUP"].window.start, 31);
  assert.equal(state.appointments["AP-A-FOLLOWUP"].entitlementId, "B3");
  const scope = result.svc.continuation.scope({ sessionId: "S0-L1-ORIG" });
  const balance = scope.pendingItems.find((i) => i.movementCode === "balance");
  assert.equal(balance.reason, "acquisition_unusable");
  // B1 核销覆盖保留 reach + 结转 L2。
  const b1 = Object.values(state.redemptions).filter((r) => r.entitlementId === "B1");
  assert.equal(b1.length, 1);
  assert.deepEqual([...b1[0].attestationIds].sort(), ["ADJ-B-L2", "ADJ-REACH"].sort());
  // t27 快照占用在 clinic-b。
  const snap = result.run.snapshots.find((s) => s.at === 27);
  assert.equal(snap.entitlement.activeHold.appointmentId, "AP-B-L2");
});

test("replayAll 与结构化摘要全部通过", () => {
  const replay = replayAll();
  assert.equal(replay.ok, true);
  const summary = summarizeReplay(replay);
  assert.equal(summary.branches.length, 2);
  assert.ok(summary.branches.every((b) => b.ok && b.checks.every((c) => c.ok)));
  assert.match(summary.branches[0].expected, /只核销一次/);
  assert.match(summary.branches[1].expected, /接受单均可查/);
});

test("交接回放 CLI 退出码 0 并输出两分支 PASS 与整体结论", () => {
  const run = spawnSync(process.execPath, ["src/replay/run-handover.mjs", "handover-scenario.json"], {
    cwd: repoRoot, encoding: "utf8",
  });
  assert.equal(run.status, 0, `CLI 失败：${run.stderr}\n${run.stdout}`);
  assert.match(run.stdout, /分支 A：B1 留原诊所补做/);
  assert.match(run.stdout, /分支 B：三方结转/);
  assert.match(run.stdout, /整体结论：两个交接分支全部通过/);
  assert.match(run.stdout, /15\/15/);
  assert.match(run.stdout, /19\/19/);
});
