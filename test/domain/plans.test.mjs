import test from "node:test";
import assert from "node:assert/strict";
import { RehabService } from "../../src/service.mjs";
import { expectCode } from "../helpers.mjs";

function therapistService() {
  const svc = new RehabService();
  svc.registerActor({ actorId: "T1", role: "therapist" });
  return svc;
}

test("方案发布生成不可变版本，动作/阶段/辅助方式完整保留", () => {
  const svc = therapistService();
  const plan = svc.plans.publish({
    planId: "L", publishedBy: "T1", at: 10,
    movements: [
      { code: "a", targetReps: 5, range: { min: 1, max: 9 } },
      { code: "b", independent: false, requiredPlacement: "ankle" },
    ],
    stages: [{ id: "s", movementCodes: ["a", "b"] }],
    assistance: { allowed: ["none", "verbal_guidance"] },
  });
  assert.equal(plan.planVersionId, "L@v1");
  assert.equal(plan.immutable, true);
  assert.equal(plan.movements[0].range.unit, "deg");
  assert.equal(plan.movements[1].independent, false);
  assert.deepEqual(plan.assistance.allowed, ["none", "verbal_guidance"]);
  // 未显式阶段的动作自动归入阶段。
  const p2 = svc.plans.publish({ planId: "L2", publishedBy: "T1", movements: [{ code: "x" }] });
  assert.deepEqual(p2.stages[0].movementCodes, ["x"]);
});

test("同一 planId 发布新版本：旧版本保留，current 指针移动", () => {
  const svc = therapistService();
  const v1 = svc.plans.publish({ planId: "L", version: "v1", publishedBy: "T1", movements: [{ code: "a", targetReps: 10 }] });
  const v2 = svc.plans.publish({ planId: "L", version: "v2", publishedBy: "T1", at: 20, movements: [{ code: "a", targetReps: 12 }] });
  assert.equal(svc.plans.resolve("L").planVersionId, "L@v2");
  assert.equal(svc.plans.getVersion("L@v1").movements[0].targetReps, 10);
  assert.equal(svc.plans.getVersion("L@v2").movements[0].targetReps, 12);
  assert.deepEqual(svc.store.state.planFamilies.L.versions, ["L@v1", "L@v2"]);
  assert.equal(v1.planVersionId, "L@v1");
  assert.notEqual(v1, v2);
});

test("重复发布相同 planVersionId 被拒绝", () => {
  const svc = therapistService();
  svc.plans.publish({ planId: "L", publishedBy: "T1", movements: [{ code: "a" }] });
  expectCode({ assert: assert }, () => svc.plans.publish({ planId: "L", publishedBy: "T1", movements: [{ code: "a" }] }), "DUPLICATE_PLAN_VERSION");
});

test("阶段引用不存在的动作、动作编码重复、范围倒置均报错", () => {
  const svc = therapistService();
  expectCode({ assert: assert }, () => svc.plans.publish({ planId: "X", publishedBy: "T1", movements: [{ code: "a" }], stages: [{ movementCodes: ["nope"] }] }), "VALIDATION_ERROR");
  expectCode({ assert: assert }, () => svc.plans.publish({ planId: "Y", publishedBy: "T1", movements: [{ code: "a" }, { code: "a" }] }), "VALIDATION_ERROR");
  expectCode({ assert: assert }, () => svc.plans.publish({ planId: "Z", publishedBy: "T1", movements: [{ code: "a", range: { min: 9, max: 1 } }] }), "VALIDATION_ERROR");
});

test("找不到方案返回 UNKNOWN_PLAN", () => {
  const svc = therapistService();
  assert.throws(() => svc.plans.resolve("ghost"), (e) => e.code === "UNKNOWN_PLAN");
});

test("只有治疗师可以发布方案", () => {
  const svc = new RehabService();
  svc.registerActor({ actorId: "P1", role: "patient" });
  assert.throws(() => svc.plans.publish({ planId: "L", publishedBy: "P1", movements: [{ code: "a" }] }),
    (e) => e.code === "ROLE_FORBIDDEN");
});
