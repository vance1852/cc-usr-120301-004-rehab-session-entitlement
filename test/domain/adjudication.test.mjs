import test from "node:test";
import assert from "node:assert/strict";
import { createMiniWorld } from "../helpers.mjs";

function startedWorld() {
  const world = createMiniWorld();
  const { svc } = world;
  svc.appointments.schedule({ appointmentId: "AP1", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [0, 100], at: 0 });
  svc.appointments.confirm({ appointmentId: "AP1", entitlementId: "E1", at: 1, confirmedBy: [{ party: "patient", actorId: "P1" }, { party: "clinic", actorId: "T1" }] });
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", appointmentId: "AP1", at: 2 });
  return world;
}

test("设备次数本身不产生确认；治疗师判定才形成有效性", () => {
  const { svc } = startedWorld();
  svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 99, quality: { signalQuality: 0.99 } });
  const status = svc.patientStatus("P1");
  assert.equal(status.therapeuticValidity.confirmedMovements.length, 0);
  assert.equal(status.acquisitionFacts.segments[0].repsObserved, 99); // 事实保留设备上报值
});

test("确认动作要求合格片段且事实达到目标；不足且无 override 抛 GOAL_NOT_MET", () => {
  const { svc } = startedWorld();
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 4, range: { value: 120, unit: "deg" }, quality: { signalQuality: 0.95 } });
  assert.throws(() => svc.therapist.adjudicate({
    sessionId: "S1", therapistId: "T1", at: 4,
    decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId] }],
  }), (e) => e.code === "GOAL_NOT_MET");

  // 治疗师基于专业判断显式 override 并留痕，可以确认。
  const adj = svc.therapist.adjudicate({
    sessionId: "S1", therapistId: "T1", at: 5,
    decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId], overrideFact: true, reason: "代偿模式改善，治疗师确认" }],
  });
  assert.equal(adj.overall, "confirmed");
  assert.equal(adj.decisions[0].overrideFact, true);
});

test("质量不可用片段不能支撑确认", () => {
  const { svc } = startedWorld();
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e2", movementCode: "m2", observedAt: 3, reps: 9, quality: { signalQuality: 0.2, wearStable: false, calibrationValid: false } });
  assert.throws(() => svc.therapist.adjudicate({
    sessionId: "S1", therapistId: "T1", at: 4,
    decisions: [{ movementCode: "m2", verdict: "confirmed", segmentIds: [seg.segmentId] }],
  }), (e) => e.code === "CONFIRMATION_WITHOUT_VALID_FACT");
});

test("方案不允许的辅助方式被拒绝", () => {
  const { svc } = startedWorld();
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, quality: { signalQuality: 0.95 } });
  assert.throws(() => svc.therapist.adjudicate({
    sessionId: "S1", therapistId: "T1", at: 4,
    decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId], assistanceUsed: "full_manual_support" }],
  }), (e) => e.code === "ASSISTANCE_NOT_ALLOWED");
});

test("疼痛达到阈值 → 整单人工复核并生成待办；复核后可关闭", () => {
  const { svc } = startedWorld();
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, quality: { signalQuality: 0.95 } });
  svc.acquisition.reportPain({ sessionId: "S1", patientId: "P1", severity: 4, at: 4 }); // handover 阈值 4
  const adj = svc.therapist.adjudicate({
    adjudicationId: "ADJ-PAIN", sessionId: "S1", therapistId: "T1", at: 5,
    decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId] }],
  });
  assert.equal(adj.overall, "manual_review");
  assert.ok(adj.reviewTaskId);
  assert.equal(svc.store.state.tasks[adj.reviewTaskId].kind, "pain_manual_review");
  const resolved = svc.resolveTask(adj.reviewTaskId, { actorId: "T1", at: 6, resolution: "resolved", note: "复核通过" });
  assert.equal(resolved.status, "resolved");
  const status = svc.patientStatus("P1");
  assert.equal(status.therapeuticValidity.manualReviewQueue.length, 1);
  assert.ok(!status.nextActions.some((a) => a.action === "complete_pain_manual_review"));
});

test("同预约同范围的第二张确认单（含另一位治疗师）被拒", () => {
  const { svc } = startedWorld();
  svc.registerActor({ actorId: "T2", role: "therapist", clinicId: "C2" });
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, quality: { signalQuality: 0.95 } });
  svc.therapist.adjudicate({
    adjudicationId: "ADJ-1", sessionId: "S1", appointmentId: "AP1", scopeKey: "main", therapistId: "T1", at: 4,
    decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId] }],
  });
  assert.throws(() => svc.therapist.adjudicate({
    adjudicationId: "ADJ-2", sessionId: "S1", appointmentId: "AP1", scopeKey: "main", therapistId: "T2", at: 5,
    decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId] }],
  }), (e) => e.code === "CONFIRMATION_DUPLICATE" && e.details.existingAdjudicationId === "ADJ-1");
});

test("非治疗师不能出具判定", () => {
  const { svc } = startedWorld();
  assert.throws(() => svc.therapist.adjudicate({ sessionId: "S1", therapistId: "P1", at: 4, decisions: [] }), (e) => e.code === "ROLE_FORBIDDEN");
});

test("判定冻结在当时方案版本；之后发布新方案不回写旧判定", () => {
  const { svc } = startedWorld();
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, quality: { signalQuality: 0.95 } });
  const adj = svc.therapist.adjudicate({
    adjudicationId: "ADJ-FROZEN", sessionId: "S1", therapistId: "T1", at: 4,
    decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId] }],
  });
  svc.plans.publish({ planId: "PLAN", version: "v2", publishedBy: "T1", at: 10, movements: [{ code: "new-move", targetReps: 1 }] });
  assert.equal(adj.planVersionId, "PLAN@v1");
  assert.equal(svc.store.state.adjudications["ADJ-FROZEN"].planVersionId, "PLAN@v1");
  assert.ok(svc.store.state.plans["PLAN@v1"].movements.some((m) => m.code === "m1"));
});
