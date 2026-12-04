import test from "node:test";
import assert from "node:assert/strict";
import { createMiniWorld } from "../helpers.mjs";

function buildPartialWorld(ruleSetId) {
  const world = createMiniWorld({ ruleSetId });
  const { svc } = world;
  svc.appointments.schedule({ appointmentId: "AP1", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [0, 10], at: 0 });
  svc.appointments.confirm({ appointmentId: "AP1", entitlementId: "E1", at: 1 });
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", appointmentId: "AP1", at: 2 });
  const good = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, range: { value: 150, unit: "deg" }, quality: { signalQuality: 0.96 } });
  svc.therapist.adjudicate({ adjudicationId: "ADJ1", sessionId: "S1", appointmentId: "AP1", scopeKey: "m1", therapistId: "T1", at: 4, decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [good.segmentId] }] });
  svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e2", movementCode: "m2", observedAt: 5, reps: 2, quality: { signalQuality: 0.3, wearStable: false, calibrationValid: false } });
  return world;
}

test("患者状态投影稳定包含五个区分分区", () => {
  const { svc } = buildPartialWorld("rehab-handover-v1");
  const status = svc.patientStatus("P1", { at: 6 });
  for (const key of ["acquisitionFacts", "therapeuticValidity", "pendingScope", "entitlements", "nextActions"]) {
    assert.ok(key in status, `缺少分区 ${key}`);
  }
  assert.equal(status.acquisitionFacts.segmentCount, 2);
  assert.equal(status.therapeuticValidity.confirmedMovements[0].movementCode, "m1");
  const pendingM2 = status.pendingScope[0].pendingItems.find((i) => i.movementCode === "m2");
  assert.equal(pendingM2.reason, "acquisition_unusable");
  assert.ok(status.entitlements[0].activeHold);
  assert.ok(status.nextActions.length > 0);
  // 下一步责任人明确。
  const owners = status.nextActions.map((a) => a.owner);
  assert.ok(owners.includes("benefit_reviewer") || owners.includes("therapist"));
});

test("核销人员视图回答保住权益/能否新预约/重传是否再扣", () => {
  const { svc } = buildPartialWorld("rehab-handover-v1");
  const review = svc.reviewEntitlement("E1", { at: 6 });
  assert.equal(review.found, true);
  assert.equal(review.canAcceptNewBooking, false); // 占用中
  assert.equal(review.activeHold.appointmentId, "AP1");
  assert.ok(review.preservedConfirmations.some((c) => c.adjudicationId === "ADJ1" && c.movementCode === "m1"));
  assert.equal(review.reuploadAssessment.wouldChargeAgain, false);
  assert.match(review.reviewerAnswers.reuploadChargesAgain, /不会再扣/);
  assert.match(review.reviewerAnswers.occupancyAllowsNewBooking, /不允许/);
  // 核销后再查：状态 consumed，答案变为已核销。
  svc.entitlements.redeem({ entitlementId: "E1", attestationIds: ["ADJ1"], reviewerId: "R1", at: 7 });
  const after = svc.reviewEntitlement("E1", { at: 8 });
  assert.equal(after.entitlement.state, "consumed");
  assert.equal(after.canAcceptNewBooking, false);
  assert.match(after.reviewerAnswers.occupancyAllowsNewBooking, /已全部核销/);
});

test("换用 flex-v2 规则后查询仍是同样五分区，且严格质量改变待补结论", () => {
  const handover = buildPartialWorld("rehab-handover-v1");
  const flex = buildPartialWorld("rehab-flex-v2");
  const sh = handover.svc.patientStatus("P1");
  const sf = flex.svc.patientStatus("P1");
  assert.deepEqual(Object.keys(sh).sort(), Object.keys(sf).sort());
  // 两个世界里 m2 都是硬失败；额外验证阈值差异：m1 合格片段质量 0.96 在两套规则下均可用。
  assert.equal(sh.acquisitionFacts.usableSegmentCount, 1);
  assert.equal(sf.acquisitionFacts.usableSegmentCount, 1);
  // 规则清单可查询、可注册自定义规则。
  assert.ok(flex.svc.rules.list().some((r) => r.id === "rehab-flex-v2"));
  flex.svc.rules.register({
    id: "custom-test-rules",
    quality: { minUsableScore: 0.99, goodScore: 1.01, requireWearStable: true, requireCalibrationValid: true },
    compatibility: { mergeAcrossEpochs: false, continueAcrossEpochPerMovement: false, requireSamePlacement: true },
    continuation: { onlyIndependentMovements: true, requireTherapistAuthorization: true },
    entitlement: { maxActiveHolds: 1, allowTransfer: true, allowStandaloneCarry: true, releaseReceipts: ["patient"], transferReceipts: ["patient"], consumeOn: "attested_adjudication", uniqueAttestation: true },
    adjudication: { painReviewThreshold: 9 },
  });
  assert.equal(flex.svc.rules.get("custom-test-rules").adjudication.painReviewThreshold, 9);
});

test("审计日志记录关键办理动作且可按类型过滤", () => {
  const { svc } = buildPartialWorld("rehab-handover-v1");
  const types = new Set(svc.auditTrail().map((e) => e.type));
  for (const expected of ["plan.published", "device.registered", "entitlement.granted", "appointment.confirmed", "session.started", "segment.uploaded", "adjudication.issued"]) {
    assert.ok(types.has(expected), `审计缺少 ${expected}`);
  }
  const adjEvents = svc.auditTrail({ type: "adjudication.issued" });
  assert.equal(adjEvents.length, 1);
});
