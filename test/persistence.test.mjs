import test from "node:test";
import assert from "node:assert/strict";
import { RehabService } from "../src/service.mjs";

test("全量状态可 JSON 快照并恢复：实体、台账与审计日志保留", () => {
  const svc = new RehabService();
  svc.registerActor({ actorId: "P1", role: "patient", label: "患者" });
  svc.registerActor({ actorId: "T1", role: "therapist" });
  svc.registerClinic({ clinicId: "C1", name: "诊所" });
  svc.plans.publish({
    planId: "L", publishedBy: "T1", at: 1,
    movements: [{ code: "m1", targetReps: 10 }],
  });
  svc.grantEntitlement({ entitlementId: "E1", patientId: "P1", at: 2 });
  svc.appointments.schedule({ appointmentId: "A1", clinicId: "C1", patientId: "P1", planId: "L", window: [0, 10], at: 3 });
  svc.appointments.confirm({ appointmentId: "A1", entitlementId: "E1", at: 4 });

  const text = JSON.stringify(svc.exportState());
  const restored = RehabService.fromJSON(text);

  assert.equal(restored.store.state.actors.P1.role, "patient");
  assert.equal(restored.plans.resolve("L").planVersionId, "L@v1");
  assert.equal(restored.reviewEntitlement("E1").activeHold.appointmentId, "A1");
  assert.ok(restored.auditTrail().some((e) => e.type === "appointment.confirmed"));
  // 恢复后的服务仍可继续办理。
  const session = restored.sessions.start({ sessionId: "S1", patientId: "P1", planId: "L", appointmentId: "A1", at: 5 });
  assert.equal(session.status, "running");
});
