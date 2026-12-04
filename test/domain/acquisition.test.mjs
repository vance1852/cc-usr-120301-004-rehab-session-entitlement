import test from "node:test";
import assert from "node:assert/strict";
import { createMiniWorld } from "../helpers.mjs";

function envelope(overrides = {}) {
  return {
    envelopeId: "env-1",
    messageId: "msg-1",
    deviceId: "DEV1",
    deviceEpoch: "e1",
    reportedBy: "P1",
    operation: "motion_segment",
    sequence: 1,
    observedAt: 100,
    receivedAt: 105,
    payload: {
      sessionId: "S1", movementCode: "m1", reps: 12, rangeDeg: 150,
      quality: { signalQuality: 0.95, wearStable: true, calibrationValid: true },
    },
    ...overrides,
  };
}

test("设备消息生成采集事实：次数是观察字段，保留观察/接收双时间", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 99 });
  const res = svc.ingestMessage(envelope());
  assert.equal(res.duplicate, false);
  const seg = res.segment;
  assert.equal(seg.repsObserved, 12);
  assert.equal(seg.rangeObserved, 150);
  assert.equal(seg.observedAt, 100);
  assert.equal(seg.receivedAt, 105);
  assert.equal(seg.epochGroup, "DEV1::e1");
  assert.equal(seg.quality.grade, "good");
  assert.ok(svc.store.state.sessions.S1.segmentIds.includes(seg.segmentId));
});

test("同一 messageId 重试只生成一份事实（不同 envelopeId 也去重）", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 99 });
  const first = svc.ingestMessage(envelope());
  const retry = svc.ingestMessage(envelope({ envelopeId: "env-2", receivedAt: 120 }));
  assert.equal(retry.duplicate, true);
  assert.equal(retry.segmentId, first.segment.segmentId);
  const segments = Object.values(svc.store.state.segments).filter((s) => s.messageId === "msg-1");
  assert.equal(segments.length, 1);
  assert.equal(svc.store.state.messages["msg-1"].arrivalCount, 2);
  assert.ok(svc.store.state.audit.some((e) => e.type === "message.duplicate_ignored"));
});

test("滑脱与校准丢失片段仍入库，但质量不可用且给出原因", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 99 });
  const res = svc.ingestMessage(envelope({
    messageId: "msg-bad", envelopeId: "env-bad", deviceEpoch: "e2",
    payload: {
      sessionId: "S1", movementCode: "m2", reps: 3,
      quality: { signalQuality: 0.3, wearStable: false, calibrationValid: false },
    },
  }));
  assert.equal(res.segment.quality.usable, false);
  assert.equal(res.segment.quality.grade, "unusable");
  assert.ok(res.segment.quality.reasons.join(";").includes("校准"));
  // 事实没有被删除：查询仍能看到它。
  assert.equal(Object.values(svc.store.state.segments).length, 1);
});

test("质量阈值随规则集变化：0.7 分在 handover 可用、在 flex-v2 不可用", () => {
  const { svc: a } = createMiniWorld({ ruleSetId: "rehab-handover-v1" });
  const { svc: b } = createMiniWorld({ ruleSetId: "rehab-flex-v2" });
  a.sessions.start({ sessionId: "SA", patientId: "P1", planId: "PLAN", at: 1 });
  b.sessions.start({ sessionId: "SB", patientId: "P1", planId: "PLAN", at: 1 });
  const qa = a.acquisition.uploadSegment({ sessionId: "SA", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 2, quality: { signalQuality: 0.7, wearStable: true, calibrationValid: true } });
  const qb = b.acquisition.uploadSegment({ sessionId: "SB", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 2, quality: { signalQuality: 0.7, wearStable: true, calibrationValid: true } });
  assert.equal(qa.quality.usable, true);
  assert.equal(qb.quality.usable, false);
});

test("直接上传带 messageId 的片段后，原始消息重传仍被去重", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 99 });
  svc.acquisition.uploadSegment({ segmentId: "SEG-X", sessionId: "S1", messageId: "msg-direct", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 10, reps: 10, quality: { signalQuality: 0.9 } });
  const res = svc.ingestMessage(envelope({ messageId: "msg-direct", envelopeId: "env-re", payload: { sessionId: "S1", movementCode: "m1" } }));
  assert.equal(res.duplicate, true);
  assert.equal(res.segmentId, "SEG-X");
});

test("疼痛消息登记到场次并可被判定闸门读取", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 99 });
  const pain = svc.acquisition.reportPain({ sessionId: "S1", patientId: "P1", severity: 5, at: 110 });
  assert.deepEqual(svc.store.state.sessions.S1.painReportIds, [pain.painId]);
  assert.equal(svc.store.state.painReports[pain.painId].severity, 5);
});

test("消息引用未知设备被拒绝", () => {
  const { svc } = createMiniWorld();
  assert.throws(() => svc.ingestMessage(envelope({ deviceId: "NOPE" })), (e) => e.code === "UNKNOWN_DEVICE");
});

test("网络缺口只标记连续性，不使此前合格片段作废", () => {
  const { svc } = createMiniWorld();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", at: 99 });
  const good = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 100, reps: 11, quality: { signalQuality: 0.95 } });
  const afterGap = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 130, reps: 10, quality: { signalQuality: 0.9 }, gapFromPrevious: { missingTicks: 25 } });
  assert.equal(good.quality.usable, true);
  assert.equal(afterGap.gapFromPrevious.missingTicks, 25);
  const status = svc.patientStatus("P1");
  assert.equal(status.acquisitionFacts.segmentCount, 2);
  assert.equal(status.acquisitionFacts.coverageGaps.length, 1);
});
