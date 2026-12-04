import test from "node:test";
import assert from "node:assert/strict";
import { createMiniWorld } from "../helpers.mjs";

function worldWithAppointment(entitlementId = "E1") {
  const world = createMiniWorld();
  const { svc } = world;
  svc.appointments.schedule({ appointmentId: "AP1", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [0, 10], at: 0 });
  svc.appointments.confirm({ appointmentId: "AP1", entitlementId, at: 1, confirmedBy: [{ party: "patient", actorId: "P1" }] });
  return world;
}

test("预约确认即占用：同一权益不能同时承诺两个预约", () => {
  const { svc } = worldWithAppointment();
  svc.appointments.schedule({ appointmentId: "AP2", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [20, 30], at: 2 });
  assert.throws(() => svc.appointments.confirm({ appointmentId: "AP2", entitlementId: "E1", at: 3 }),
    (e) => e.code === "ENTITLEMENT_HOLD_CONFLICT" && e.details.activeAppointmentId === "AP1");
  // AP2 仍未绑定权益。
  assert.equal(svc.store.state.appointments.AP2.entitlementId, null);
  assert.equal(svc.entitlements.activeHolds("E1").length, 1);
});

test("释放占用必须满足回执要求；凭回执释放后可再占用", () => {
  const { svc } = worldWithAppointment();
  const holdId = svc.store.state.appointments.AP1.holdId;
  // handover 规则释放需要 patient + clinic；只有患者回执 → 拒绝。
  assert.throws(() => svc.entitlements.releaseHold(holdId, { at: 2, receipts: [{ party: "patient", actorId: "P1" }] }),
    (e) => e.code === "RECEIPTS_REQUIRED");
  svc.entitlements.releaseHold(holdId, { at: 2, receipts: [{ party: "patient", actorId: "P1" }, { party: "clinic", actorId: "T1" }] });
  assert.equal(svc.store.state.holds[holdId].status, "released");
  svc.appointments.schedule({ appointmentId: "AP2", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [20, 30], at: 3 });
  const appt2 = svc.appointments.confirm({ appointmentId: "AP2", entitlementId: "E1", at: 4 });
  assert.equal(appt2.holdId, svc.entitlements.activeHoldFor("E1").holdId);
});

test("改约把占用连同回执迁移到新预约，旧预约标记 rescheduled", () => {
  const { svc } = worldWithAppointment();
  const next = svc.appointments.reschedule("AP1", {
    newAppointmentId: "AP1B", window: [40, 50], at: 5, reason: "患者改约",
    receipts: [{ party: "patient", actorId: "P1" }, { party: "clinic", actorId: "T1" }],
  });
  assert.equal(next.entitlementId, "E1");
  assert.equal(next.status, "confirmed");
  assert.equal(svc.store.state.appointments.AP1.status, "rescheduled");
  assert.equal(svc.store.state.appointments.AP1.rescheduledTo, "AP1B");
  const active = svc.entitlements.activeHolds("E1");
  assert.equal(active.length, 1);
  assert.equal(active[0].appointmentId, "AP1B");
  assert.equal(svc.store.state.holds[svc.store.state.appointments.AP1.holdId].status, "released");
});

test("跨诊所结转需要三方回执；成功后旧占用释放、新占用建立且协议可查", () => {
  const { svc } = worldWithAppointment();
  svc.registerClinic({ clinicId: "C2", name: "接续诊所", at: 0 });
  const result = svc.entitlements.transfer({
    transferId: "TR1", entitlementId: "E1", fromAppointmentId: "AP1",
    toClinicId: "C2", toAppointmentId: "AP2", planId: "PLAN", window: [60, 70], at: 6,
    receipts: [
      { party: "patient", actorId: "P1" },
      { party: "fromClinic", actorId: "C1" },
      { party: "toClinic", actorId: "C2" },
    ],
  });
  assert.equal(result.transfer.status, "accepted");
  assert.equal(result.appointment.entitlementId, "E1");
  assert.equal(result.appointment.clinicId, "C2");
  assert.equal(svc.store.state.holds[result.oldHold.holdId].status, "released");
  assert.equal(svc.entitlements.activeHoldFor("E1").appointmentId, "AP2");
  const review = svc.reviewEntitlement("E1");
  assert.equal(review.transfers.length, 1);
  assert.equal(review.transfers[0].receipts.length, 3);
  assert.equal(review.canAcceptNewBooking, false);
});

test("结转缺少转入诊所回执被拒，且不改变原占用", () => {
  const { svc } = worldWithAppointment();
  svc.registerClinic({ clinicId: "C2", name: "接续诊所", at: 0 });
  assert.throws(() => svc.entitlements.transfer({
    entitlementId: "E1", fromAppointmentId: "AP1", toClinicId: "C2", toAppointmentId: "AP2", window: [60, 70], at: 6,
    receipts: [{ party: "patient", actorId: "P1" }, { party: "fromClinic", actorId: "C1" }],
  }), (e) => e.code === "RECEIPTS_REQUIRED");
  assert.equal(svc.entitlements.activeHoldFor("E1").appointmentId, "AP1");
});

test("不允许结转的权益规则（independent-single-v1）拒绝 transfer", () => {
  const world = createMiniWorld({ ruleSetId: "independent-single-v1" });
  const { svc } = world;
  svc.appointments.schedule({ appointmentId: "AP1", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [0, 10], at: 0 });
  svc.appointments.confirm({ appointmentId: "AP1", entitlementId: "E1", at: 1 });
  svc.registerClinic({ clinicId: "C2", name: "C2", at: 0 });
  assert.throws(() => svc.entitlements.transfer({
    entitlementId: "E1", fromAppointmentId: "AP1", toClinicId: "C2", toAppointmentId: "AP2", window: [60, 70], at: 6,
    receipts: [{ party: "patient", actorId: "P1" }, { party: "clinic", actorId: "C1" }],
  }), (e) => e.code === "TRANSFER_RULE_DENIED");
});

test("核销只认 confirmed 判定；核销员角色校验；幂等键重复返回原单", () => {
  const { svc } = worldWithAppointment();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", appointmentId: "AP1", at: 2 });
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, range: { value: 150, unit: "deg" }, quality: { signalQuality: 0.95 } });
  const adj = svc.therapist.adjudicate({ adjudicationId: "ADJ1", sessionId: "S1", appointmentId: "AP1", scopeKey: "main", therapistId: "T1", at: 4, decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId] }] });

  assert.throws(() => svc.entitlements.redeem({ entitlementId: "E1", attestationIds: ["ADJ1"], reviewerId: "P1", at: 5 }), (e) => e.code === "ROLE_FORBIDDEN");

  const r1 = svc.entitlements.redeem({ redemptionId: "RD1", entitlementId: "E1", attestationIds: [adj.adjudicationId], reviewerId: "R1", at: 5, idempotencyKey: "k-1" });
  assert.equal(r1.idempotentReplay, false);
  const r2 = svc.entitlements.redeem({ entitlementId: "E1", attestationIds: ["ADJ1"], reviewerId: "R1", at: 6, idempotencyKey: "k-1" });
  assert.equal(r2.idempotentReplay, true);
  assert.equal(r2.redemption.redemptionId, "RD1");
  assert.equal(Object.values(svc.store.state.redemptions).length, 1);
  assert.equal(svc.reviewEntitlement("E1").entitlement.state, "consumed");
  // 占用转为 consumed。
  assert.equal(svc.store.state.holds[svc.store.state.appointments.AP1.holdId].status, "consumed");
});

test("同一张确认单不能进入第二张核销单（重传/重放不会再扣）", () => {
  const { svc } = worldWithAppointment();
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", appointmentId: "AP1", at: 2 });
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, quality: { signalQuality: 0.95 } });
  svc.therapist.adjudicate({ adjudicationId: "ADJ1", sessionId: "S1", appointmentId: "AP1", scopeKey: "main", therapistId: "T1", at: 4, decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId] }] });
  svc.entitlements.redeem({ entitlementId: "E1", attestationIds: ["ADJ1"], reviewerId: "R1", at: 5 });
  assert.throws(() => svc.entitlements.redeem({ entitlementId: "E1", attestationIds: ["ADJ1"], reviewerId: "R1", at: 6, idempotencyKey: "different-key" }),
    (e) => e.code === "ATTESTATION_ALREADY_REDEEMED");
});

test("manual_review 判定不能核销；权益核销耗尽后不能再占用", () => {
  const { svc } = worldWithAppointment();
  // 路径一：疼痛闸门导致 manual_review 的判定不可核销。
  svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "PLAN", appointmentId: "AP1", at: 2 });
  const seg = svc.acquisition.uploadSegment({ sessionId: "S1", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, quality: { signalQuality: 0.95 } });
  svc.acquisition.reportPain({ sessionId: "S1", severity: 5, at: 3 });
  const adjPain = svc.therapist.adjudicate({ adjudicationId: "ADJ-P", sessionId: "S1", appointmentId: "AP1", scopeKey: "p", therapistId: "T1", at: 4, decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg.segmentId] }] });
  assert.equal(adjPain.overall, "manual_review");
  assert.throws(() => svc.entitlements.redeem({ entitlementId: "E1", attestationIds: ["ADJ-P"], reviewerId: "R1", at: 5 }), (e) => e.code === "ATTESTATION_NOT_CONFIRMED");

  // 路径二：另一个干净补做场次的 confirmed 判定核销 E1，单元耗尽。
  svc.sessions.start({ sessionId: "S2", patientId: "P1", planId: "PLAN", appointmentId: "AP1", at: 4 });
  const seg2 = svc.acquisition.uploadSegment({ sessionId: "S2", deviceId: "DEV1", deviceEpoch: "e1", movementCode: "m1", observedAt: 4.5, reps: 12, quality: { signalQuality: 0.96 } });
  svc.therapist.adjudicate({ adjudicationId: "ADJ-C", sessionId: "S2", appointmentId: "AP1", scopeKey: "c", therapistId: "T1", at: 5, decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: [seg2.segmentId] }] });
  svc.entitlements.redeem({ entitlementId: "E1", attestationIds: ["ADJ-C"], reviewerId: "R1", at: 6 });
  assert.equal(svc.reviewEntitlement("E1").entitlement.state, "consumed");
  svc.appointments.schedule({ appointmentId: "AP9", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [90, 100], at: 7 });
  assert.throws(() => svc.appointments.confirm({ appointmentId: "AP9", entitlementId: "E1", at: 8 }), (e) => e.code === "ENTITLEMENT_EXHAUSTED");
});

test("独立新权益 B2 与 B1 台账分离，互不消耗", () => {
  const { svc } = worldWithAppointment("E1");
  svc.grantEntitlement({ entitlementId: "E2", patientId: "P1", ruleSetId: "independent-single-v1", units: 1, at: 2 });
  svc.appointments.schedule({ appointmentId: "AP2", clinicId: "C2", patientId: "P1", planId: "PLAN", window: [20, 30], at: 3 });
  svc.registerClinic({ clinicId: "C2", name: "C2", at: 0 });
  const appt = svc.appointments.confirm({ appointmentId: "AP2", entitlementId: "E2", at: 4 });
  assert.equal(appt.entitlementId, "E2");
  assert.equal(svc.entitlements.activeHoldFor("E1").appointmentId, "AP1");
  assert.equal(svc.entitlements.activeHoldFor("E2").appointmentId, "AP2");
});
