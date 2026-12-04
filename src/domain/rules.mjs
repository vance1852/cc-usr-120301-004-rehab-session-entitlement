// 可替换的业务规则集：动作兼容性、采集质量阈值、权益占用/结转/核销规则、疼痛复核阈值。
// 换一套动作、设备与权益规则时，只需注册新的 RuleSet；查询投影的五个分区结构保持不变。

import { fail } from "../core.mjs";

export const RULE_SETS = {
  // 合成交接演练使用的规则：单份权益同一时刻只能有一个有效占用；
  // 结转必须有患者、转出诊所、转入诊所三方回执；核销只认治疗师确认证明。
  "rehab-handover-v1": {
    id: "rehab-handover-v1",
    label: "交接演练规则（单权益单占用 · 三方结转回执）",
    quality: {
      minUsableScore: 0.6,
      goodScore: 0.9,
      requireWearStable: true,
      requireCalibrationValid: true,
    },
    compatibility: {
      // 不同设备/校准代次的片段绝不允许只按时间拼成一条连续序列。
      mergeAcrossEpochs: false,
      // 但同一动作的独立片段可以在逐片段评估后作为接续依据。
      continueAcrossEpochPerMovement: true,
      requireSamePlacement: true,
    },
    continuation: {
      // 只有独立动作片段允许“有依据地接续”；联动动作仍需整段重做或治疗师特许。
      onlyIndependentMovements: true,
      requireTherapistAuthorization: true,
    },
    entitlement: {
      maxActiveHolds: 1,
      allowTransfer: true,
      allowStandaloneCarry: true,
      // 释放占用（含改约）所需回执方。
      releaseReceipts: ["patient", "clinic"],
      // 跨诊所结转所需回执方。
      transferReceipts: ["patient", "fromClinic", "toClinic"],
      consumeOn: "attested_adjudication",
      uniqueAttestation: true,
    },
    adjudication: { painReviewThreshold: 4 },
  },

  // 独立单次权益（B2/B3 之类的新权益）：规则更简单，回执要求不同。
  "independent-single-v1": {
    id: "independent-single-v1",
    label: "独立单次服务权益规则",
    quality: {
      minUsableScore: 0.6,
      goodScore: 0.9,
      requireWearStable: true,
      requireCalibrationValid: true,
    },
    compatibility: {
      mergeAcrossEpochs: false,
      continueAcrossEpochPerMovement: true,
      requireSamePlacement: true,
    },
    continuation: { onlyIndependentMovements: true, requireTherapistAuthorization: true },
    entitlement: {
      maxActiveHolds: 1,
      allowTransfer: false,
      allowStandaloneCarry: true,
      releaseReceipts: ["patient", "clinic"],
      transferReceipts: ["patient", "clinic"],
      consumeOn: "attested_adjudication",
      uniqueAttestation: true,
    },
    adjudication: { painReviewThreshold: 4 },
  },

  // 第二套真实感规则：更严格的质量阈值、跨代次逐动作接续也需治疗师特许、
  // 疼痛阈值更低、结转只需患者与转入诊所回执。用于证明规则可整体替换。
  "rehab-flex-v2": {
    id: "rehab-flex-v2",
    label: "弹性康复规则（高质量阈值 · 跨代次需特许 · 疼痛阈值 3）",
    quality: {
      minUsableScore: 0.85,
      goodScore: 0.95,
      requireWearStable: true,
      requireCalibrationValid: true,
    },
    compatibility: {
      mergeAcrossEpochs: false,
      continueAcrossEpochPerMovement: false,
      requireSamePlacement: true,
    },
    continuation: {
      onlyIndependentMovements: true,
      requireTherapistAuthorization: true,
    },
    entitlement: {
      maxActiveHolds: 1,
      allowTransfer: true,
      allowStandaloneCarry: true,
      releaseReceipts: ["patient"],
      transferReceipts: ["patient", "toClinic"],
      consumeOn: "attested_adjudication",
      uniqueAttestation: true,
    },
    adjudication: { painReviewThreshold: 3 },
  },
};

export class RuleRegistry {
  constructor(extra = {}) {
    this.sets = { ...RULE_SETS, ...extra };
  }

  register(rules) {
    if (!rules || typeof rules.id !== "string") fail("VALIDATION_ERROR", "规则集必须包含 id");
    this.sets[rules.id] = rules;
    return rules;
  }

  get(id) {
    const rules = this.sets[id ?? "rehab-handover-v1"];
    if (!rules) fail("RULE_SET_UNKNOWN", `未知权益/业务规则集：${id}`);
    return rules;
  }

  list() {
    return Object.values(this.sets).map((r) => ({ id: r.id, label: r.label }));
  }
}

/**
 * 对一条采集片段做质量分级。采集事实无论质量如何都原样保留；
 * 只有 usable 的片段能成为治疗师确认与接续范围的依据。
 */
export function gradeSegmentQuality(quality = {}, rules) {
  const q = rules.quality;
  const reasons = [];
  const score = typeof quality.score === "number"
    ? quality.score
    : typeof quality.signalQuality === "number"
      ? quality.signalQuality
      : 1;

  const hardFailures = [];
  if (q.requireCalibrationValid && quality.calibrationValid === false) {
    hardFailures.push("校准代次失效或发生校准丢失");
  }
  if (q.requireWearStable && quality.wearStable === false) {
    hardFailures.push("传感器佩戴滑脱或佩戴不稳定");
  }
  if (score < q.minUsableScore) {
    reasons.push(`采集质量分 ${score} 低于可用阈值 ${q.minUsableScore}`);
  }

  if (hardFailures.length > 0) {
    return { score, grade: "unusable", usable: false, reasons: [...hardFailures, ...reasons] };
  }
  if (reasons.length > 0) {
    return { score, grade: "unusable", usable: false, reasons };
  }
  if (score < q.goodScore) {
    return { score, grade: "usable", usable: true, reasons: [`质量分 ${score} 达到可用但未达优秀`] };
  }
  return { score, grade: "good", usable: true, reasons: [] };
}

/**
 * 跨代次拼接防护：不同 epochGroup 的片段不得合并为一条次数序列。
 * 治疗师/系统若试图求和或时间拼接，直接拒绝并给出涉及的代次。
 */
export function assertSameEpochGroup(segments, rules) {
  const groups = [...new Set(segments.map((s) => s.epochGroup))];
  if (groups.length > 1 && rules.compatibility.mergeAcrossEpochs === false) {
    fail(
      "CROSS_EPOCH_MERGE_FORBIDDEN",
      `片段来自不同设备/校准代次（${groups.join("、")}），不能只按时间拼接或合并次数；请按动作逐片段判定`,
      { epochGroups: groups, segmentIds: segments.map((s) => s.segmentId) },
    );
  }
  return groups.length === 1 ? groups[0] : null;
}
