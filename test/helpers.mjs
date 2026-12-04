// 测试共用的最小世界构造器。
import { RehabService } from "../src/service.mjs";

export function createMiniWorld(options = {}) {
  const svc = new RehabService();
  svc.registerActor({ actorId: "P1", role: "patient", label: "患者" });
  svc.registerActor({ actorId: "T1", role: "therapist", label: "治疗师" });
  svc.registerActor({ actorId: "R1", role: "benefit_reviewer", label: "核销员" });
  svc.registerActor({ actorId: "D1", role: "clinic_desk", label: "调度" });
  svc.registerClinic({ clinicId: "C1", name: "诊所一", at: 0 });

  const plan = svc.plans.publish({
    planId: "PLAN",
    version: "v1",
    publishedBy: "T1",
    at: 1,
    title: "测试方案",
    ruleSetId: options.ruleSetId ?? "rehab-handover-v1",
    movements: options.movements ?? [
      { code: "m1", name: "独立动作一", independent: true, requiredPlacement: "wrist", targetReps: 10, range: { min: 100, max: 180, unit: "deg" } },
      { code: "m2", name: "联动动作二", independent: false, requiredPlacement: "ankle", targetReps: 6 },
    ],
    stages: [{ id: "st1", name: "阶段一", movementCodes: ["m1", "m2"] }],
    assistance: { allowed: ["none", "verbal_guidance"] },
  });

  svc.devices.registerDevice({
    deviceId: "DEV1", kind: "sensor", registeredAt: 0,
    epochs: [
      { epoch: "e1", calibrationGeneration: "cal-1", placement: "wrist", calibratedAt: 0 },
      { epoch: "e2", calibrationGeneration: "cal-2", placement: "ankle", calibratedAt: 0 },
    ],
  });

  svc.grantEntitlement({ entitlementId: "E1", patientId: "P1", ruleSetId: options.ruleSetId ?? "rehab-handover-v1", units: 1, at: 2 });
  return { svc, plan };
}

/** 期望抛出特定 DomainError 代码。 */
export function expectCode(t, fn, code) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  t.assert.ok(caught, `期望抛出 ${code}，但操作成功`);
  t.assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}：${caught.message}`);
  return caught;
}

export async function expectCodeAsync(t, fn, code) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  t.assert.ok(caught, `期望抛出 ${code}，但操作成功`);
  t.assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}：${caught.message}`);
  return caught;
}
