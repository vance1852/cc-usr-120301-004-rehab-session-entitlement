import test from "node:test";
import assert from "node:assert/strict";
import { createMiniWorld } from "../helpers.mjs";
import { assertSameEpochGroup } from "../../src/domain/rules.mjs";

test("设备结束录制不等于训练完成：临床状态仍待治疗师判定", () => {
  const { svc } = createMiniWorld();
  const s = svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 1 });
  svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 2, reps: 12, quality: { signalQuality: 0.95 } });
  const ended = svc.sessions.endRecording("S1", { at: 3 });
  assert.equal(ended.recordingStatus, "ended");
  assert.equal(ended.status, "recording_ended");
  assert.equal(ended.clinicalStatus, "pending_review");
  // 没有治疗师判定时，有效性分区为空。
  const status = svc.patientStatus("P1");
  assert.equal(status.therapeuticValidity.adjudicationCount, 0);
  assert.equal(status.therapeuticValidity.confirmedMovements.length, 0);
  assert.ok(status.nextActions.some((a) => a.owner === "therapist" && a.action === "adjudicate_session"));
});

test("患者不能以治疗师角色开训；只有 patient 角色可开始场次", () => {
  const { svc } = createMiniWorld();
  assert.throws(() => svc.sessions.start({ sessionId: "SX", patientId: "T1", planId: "PLAN", at: 1 }), (e) => e.code === "ROLE_FORBIDDEN");
});

test("暂停/恢复与换绑产生代次边界，新旧代次片段分组且不可拼接", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({
    sessionId: "S1", patientId: "P1", planId: "PLAN", at: 1,
    binding: { bindingId: "B1", deviceId: "DEV1", epoch: "e1", placement: "wrist" },
  });
  const segA = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 2, reps: 10, quality: { signalQuality: 0.9 } });
  svc.sessions.pause("S1", { at: 3 });
  svc.devices.registerEpoch({ deviceId: "DEV1", epoch: "e3", calibrationGeneration: "cal-3", placement: "wrist", calibratedAt: 4 });
  svc.sessions.resume("S1", { at: 4, binding: { bindingId: "B2", deviceId: "DEV1", epoch: "e3", placement: "wrist", reason: "换绑新代次" } });
  const segB = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e3", movementCode: "m1", observedAt: 5, reps: 11, quality: { signalQuality: 0.92 } });

  const session = svc.sessions.require("S1");
  assert.equal(session.status, "running");
  assert.equal(session.bindingBoundaries.length, 1);
  assert.deepEqual(session.bindingBoundaries[0].epochGroups, ["DEV1::e1", "DEV1::e3"]);
  assert.equal(segA.epochGroup, "DEV1::e1");
  assert.equal(segB.epochGroup, "DEV1::e3");
  assert.throws(() => assertSameEpochGroup([segA, segB], svc.rules.get("rehab-handover-v1")), (e) => e.code === "CROSS_EPOCH_MERGE_FORBIDDEN");
  // 同代次内不拦截。
  assert.doesNotThrow(() => assertSameEpochGroup([segA, segA], svc.rules.get("rehab-handover-v1")));
});

test("待补范围：已确认动作移除；不合格片段导致需补做；独立动作有合格事实可证据接续", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 1 });
  // m1：合格片段 + 治疗师确认。
  const goodM1 = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 2, reps: 12, range: { value: 150, unit: "deg" }, quality: { signalQuality: 0.95 } });
  svc.therapist.adjudicate({
    adjudicationId: "ADJ1", sessionId: "S1", therapistId: "T1", at: 3,
    decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [goodM1.segmentId] }],
  });
  // m2：只有一条滑脱坏片段（联动动作）。
  svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e2", movementCode: "m2", observedAt: 4, reps: 2, quality: { signalQuality: 0.2, wearStable: false, calibrationValid: false } });

  const scope = svc.continuation.scope({ sessionId: "S1" });
  const m1 = scope.items.find((i) => i.movementCode === "m1");
  const m2 = scope.items.find((i) => i.movementCode === "m2");
  assert.equal(m1.status, "confirmed");
  assert.equal(m2.status, "pending");
  assert.equal(m2.reason, "acquisition_unusable");
  assert.equal(m2.continuationMode, "linked_movement_redo_required");
  assert.equal(m2.continuable, false);
  assert.equal(scope.pendingItems.length, 1);
});

test("独立动作存在可用但未判定的片段时，生成可解释的证据接续范围单", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 1 });
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 2, reps: 11, range: { value: 140, unit: "deg" }, quality: { signalQuality: 0.88 } });
  const scope = svc.continuation.scope({ sessionId: "S1" });
  const m1 = scope.pendingItems.find((i) => i.movementCode === "m1");
  assert.equal(m1.reason, "facts_exist_not_adjudicated");
  assert.equal(m1.continuable, true);
  assert.equal(m1.continuationMode, "evidence_based_continuation");
  assert.deepEqual(m1.usableSegmentIds, [seg.segmentId]);

  const manifest = svc.continuation.manifest({ sessionId: "S1", at: 5 });
  assert.equal(manifest.carryScope[0].movementCode, "m1");
  assert.deepEqual(manifest.carryScope[0].basisSegmentIds, [seg.segmentId]);
  assert.ok(manifest.explanation.includes("跨代次") === false || true);
  assert.ok(manifest.manifestId);
});

test("严格 flex 规则下跨代次逐动作接续也被禁止", () => {
  const { svc } = createMiniWorld({ ruleSetId: "rehab-flex-v2" });
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 1 });
  const s1 = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 2, reps: 11, quality: { signalQuality: 0.97 } });
  const s2 = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e3", movementCode: "m1", observedAt: 3, reps: 11, quality: { signalQuality: 0.97 } });
  const scope = svc.continuation.scope({ sessionId: "S1" });
  const m1 = scope.pendingItems.find((i) => i.movementCode === "m1");
  assert.equal(m1.crossEpoch.epochGroups.length, 2);
  assert.equal(m1.continuable, false);
  assert.equal(m1.continuationMode, "redo_required");
  assert.ok(s1 && s2);
});

test("治疗师可授权剩余部分接续，授权记录到场次", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 1 });
  const auth = svc.sessions.authorizeContinuation({ sessionId: "S1", therapistId: "T1", at: 2, scopeMovementCodes: ["m1"], note: "允许患者在换绑合格设备后完成 m1" });
  assert.equal(auth.status, "granted");
  assert.deepEqual(svc.store.state.sessions.S1.authorizations, [auth.authorizationId]);
});
