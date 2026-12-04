// 训练方案：动作范围、阶段、可接受辅助方式、独立动作标记与接续策略。
// 每次发布都生成不可变的 PlanVersion；训练与判定固定引用某个版本，
// 治疗师之后发布新方案（如 L2）绝不会回写已经确认的训练。

import { fail, requireString, toTime, createIdFactory, requireRole } from "../core.mjs";

const planIdFactory = createIdFactory("plan");

export class PlanService {
  constructor(store) {
    this.store = store;
  }

  /**
   * 发布一个方案版本（仅治疗师）。
   * input: { planId, version?, planVersionId?, title, publishedBy, at, ... }
   */
  publish(input) {
    const store = this.store;
    const at = toTime(input.at);
    const planId = requireString(input.planId, "planId");
    const publishedBy = requireString(input.publishedBy, "publishedBy");
    requireRole(store, publishedBy, "therapist");
    const version = input.version ?? "v1";
    const planVersionId = input.planVersionId ?? `${planId}@${version}`;

    if (store.state.plans[planVersionId]) {
      fail("DUPLICATE_PLAN_VERSION", `方案版本已存在，不能重复发布：${planVersionId}`, { planVersionId });
    }

    const rawMovements = Array.isArray(input.movements) ? input.movements : [];
    if (rawMovements.length === 0) fail("VALIDATION_ERROR", "训练方案至少包含一个动作");

    const codeSet = new Set();
    const movements = rawMovements.map((m, index) => {
      const code = requireString(m.code, `movements[${index}].code`);
      if (codeSet.has(code)) fail("VALIDATION_ERROR", `方案内动作编码重复：${code}`);
      codeSet.add(code);
      const range = m.range ?? null;
      if (range && (typeof range.min !== "number" || typeof range.max !== "number" || range.min > range.max)) {
        fail("VALIDATION_ERROR", `动作 ${code} 的动作范围无效：需要 { min <= max }`);
      }
      return {
        code,
        name: m.name ?? code,
        independent: m.independent ?? true, // 独立动作片段才可走证据接续
        requiredPlacement: m.requiredPlacement ?? null, // 要求的佩戴位置
        targetReps: Number(m.targetReps ?? 0), // 阶段目标次数（判定依据之一，不是设备上报值）
        range: range ? { min: range.min, max: range.max, unit: range.unit ?? "deg" } : null,
        targetQualityMinScore: m.targetQualityMinScore ?? null,
      };
    });

    let stages = Array.isArray(input.stages) && input.stages.length > 0
      ? input.stages.map((s, i) => ({
          id: s.id ?? `stage-${i + 1}`,
          name: s.name ?? `阶段 ${i + 1}`,
          movementCodes: s.movementCodes ?? [],
        }))
      : [{ id: "stage-all", name: "全部动作", movementCodes: movements.map((m) => m.code) }];

    for (const stage of stages) {
      for (const code of stage.movementCodes) {
        if (!codeSet.has(code)) fail("VALIDATION_ERROR", `阶段 ${stage.id} 引用了方案中不存在的动作：${code}`);
      }
    }
    const stagedCodes = new Set(stages.flatMap((s) => s.movementCodes));
    for (const code of codeSet) {
      if (!stagedCodes.has(code)) {
        // 未显式归入任何阶段的动作自动补入最后一个阶段，保证目标可被查询。
        stages[stages.length - 1].movementCodes.push(code);
      }
    }

    const allowedAssistance = input.assistance?.allowed ?? ["none"];
    const record = {
      planVersionId,
      planId,
      version,
      title: input.title ?? planId,
      publishedBy,
      publishedAt: at,
      status: "published",
      immutable: true,
      movements,
      stages,
      assistance: {
        allowed: [...allowedAssistance],
        maxLevel: input.assistance?.maxLevel ?? null,
      },
      continuation: {
        onlyIndependentMovements: input.continuation?.onlyIndependentMovements ?? true,
        requireTherapistAuthorization: input.continuation?.requireTherapistAuthorization ?? true,
      },
      applicabilityClinicIds: input.applicabilityClinicIds ?? null,
      ruleSetId: input.ruleSetId ?? null,
      createdAt: at,
    };

    store.state.plans[planVersionId] = record;
    const family = store.state.planFamilies[planId] ??= { planId, versions: [], currentVersionId: null };
    family.versions.push(planVersionId);
    if (input.setCurrent !== false) family.currentVersionId = planVersionId;

    store.audit("plan.published", {
      at,
      actorId: publishedBy,
      planId,
      planVersionId,
      version,
      movementCodes: movements.map((m) => m.code),
    });
    return record;
  }

  getVersion(planVersionId) {
    const plan = this.store.state.plans[planVersionId];
    if (!plan) fail("UNKNOWN_PLAN", `找不到方案版本：${planVersionId}`, { planVersionId });
    return plan;
  }

  /** 允许传入 planId（取当前版本）或完整 planVersionId。 */
  resolve(planRef) {
    if (!planRef) fail("VALIDATION_ERROR", "需要 planId 或 planVersionId");
    if (this.store.state.plans[planRef]) return this.store.state.plans[planRef];
    const family = this.store.state.planFamilies[planRef];
    if (family?.currentVersionId && this.store.state.plans[family.currentVersionId]) {
      return this.store.state.plans[family.currentVersionId];
    }
    fail("UNKNOWN_PLAN", `找不到训练方案：${planRef}`, { planRef });
  }

  list() {
    return Object.values(this.store.state.plans);
  }
}

export { planIdFactory };
