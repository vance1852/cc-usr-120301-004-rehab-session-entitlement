// 治疗师判定：设备次数只是观察事实；治疗师基于方案目标、采集质量、辅助方式与疼痛记录
// 作出确认 / 部分有效 / 需补做 / 人工复核判定。判定一旦出具并被权益核销引用即冻结，
// 后续方案发布不得改写它；同一预约同一范围不允许第二位治疗师重复出确认单。

import { fail, toTime, createIdFactory, requireRole } from "../core.mjs";

const adjudicationFactory = createIdFactory("adj");
const taskFactory = createIdFactory("task");

/** 对照方案目标计算事实核查结果（不替代治疗师判断，只提供依据）。 */
export function evaluateGoal(movement, segments) {
  const perSegment = segments.map((s) => ({
    segmentId: s.segmentId,
    epochGroup: s.epochGroup,
    placement: s.placement ?? null,
    repsObserved: s.repsObserved,
    rangeObserved: s.rangeObserved ?? null,
    qualityGrade: s.quality?.grade ?? "unknown",
    usable: Boolean(s.quality?.usable),
    reasons: s.quality?.reasons ?? [],
  }));

  const usable = segments.filter((s) => s.quality?.usable);
  const meetsReps = movement.targetReps <= 0
    ? true
    : usable.some((s) => s.repsObserved >= movement.targetReps);
  let meetsRange = true;
  let rangeObservedCount = 0;
  let rangeOutOfSpec = false;
  if (movement.range) {
    const observed = usable.map((s) => s.rangeObserved).filter((v) => v != null);
    rangeObservedCount = observed.length;
    if (observed.length > 0) {
      const { min, max } = movement.range;
      meetsRange = observed.some((v) => v >= min && (max == null || v <= max));
      rangeOutOfSpec = !meetsRange;
    }
    // 设备未上报范围时不阻塞治疗师判定：次数事实已核查，范围缺失作为 factCheck 留痕。
  }
  const groups = [...new Set(segments.map((s) => s.epochGroup))];
  const bestReps = segments.reduce((best, s) => Math.max(best, Number(s.repsObserved ?? 0)), 0);
  const bestRange = segments.reduce((best, s) => {
    if (s.rangeObserved == null) return best;
    return best == null ? s.rangeObserved : Math.max(best, s.rangeObserved);
  }, null);

  return {
    targetReps: movement.targetReps,
    range: movement.range ?? null,
    perSegment,
    meetsTarget: meetsReps && meetsRange,
    meetsReps,
    meetsRange,
    rangeNotObserved: Boolean(movement.range && rangeObservedCount === 0),
    rangeOutOfSpec,
    bestReps,
    bestRange,
    crossEpochGroups: groups.length > 1 ? groups : null,
    // 明确记录：跨代次次数不得合并，目标达成按“存在合格片段达标”判定。
    repCombinationRule: groups.length > 1 ? "per_segment_only_no_cross_epoch_sum" : "single_epoch",
  };
}

export class AdjudicationService {
  constructor(store, rulesRegistry) {
    this.store = store;
    this.rules = rulesRegistry;
  }

  /**
   * 出具治疗师判定。
   * input: { adjudicationId?, sessionId, appointmentId?, scopeKey?, therapistId, at,
   *          manualReview?, note?, decisions: [{ movementCode, verdict, segmentIds?,
   *            assistanceUsed?, confirmedReps?, rangeAchieved?, reason?, missing?, overrideFact? }] }
   * verdict: confirmed | partially_valid | needs_redo | manual_review
   */
  adjudicate(input) {
    const store = this.store;
    const at = toTime(input.at);
    requireRole(store, input.therapistId, "therapist");

    const session = store.state.sessions[input.sessionId];
    if (!session) fail("UNKNOWN_SESSION", `未知训练场次：${input.sessionId}`);
    const plan = store.state.plans[session.planVersionId];
    if (!plan) fail("UNKNOWN_PLAN", `场次引用的方案版本缺失：${session.planVersionId}`);

    const appointmentId = input.appointmentId ?? session.appointmentId ?? null;
    if (appointmentId) {
      const appt = store.state.appointments[appointmentId];
      if (!appt) fail("UNKNOWN_APPOINTMENT", `未知预约：${appointmentId}`);
    }

    const scopeKey = input.scopeKey ?? input.sessionId;
    // 同预约 + 同判定范围只能有一张最终确认单（即使换一位治疗师也不行）。
    const duplicate = Object.values(store.state.adjudications).find(
      (a) => a.status === "final" && a.appointmentId === appointmentId && a.scopeKey === scopeKey,
    );
    if (duplicate) {
      fail(
        "CONFIRMATION_DUPLICATE",
        `预约 ${appointmentId} 的范围 ${scopeKey} 已有治疗师 ${duplicate.therapistId} 出具的确认单 ${duplicate.adjudicationId}，不能再发第二张`,
        { existingAdjudicationId: duplicate.adjudicationId, existingTherapistId: duplicate.therapistId, appointmentId, scopeKey },
      );
    }

    const rules = this.rules.get(session.ruleSetId ?? "rehab-handover-v1");
    const decisions = (input.decisions ?? []).map((d) => this.buildDecision(d, plan, session, rules));

    if (decisions.length === 0) fail("VALIDATION_ERROR", "判定至少包含一个动作结论");

    // 疼痛闸门：达到规则阈值或显式要求人工复核时，整单转人工复核队列。
    const painReports = (session.painReportIds ?? [])
      .map((id) => store.state.painReports[id])
      .filter(Boolean);
    const maxPain = painReports.reduce((m, p) => Math.max(m, Number(p.severity ?? 0)), 0);
    const painThreshold = rules.adjudication.painReviewThreshold;
    const painTriggered = input.manualReview === true || (painReports.length > 0 && maxPain >= painThreshold);

    let overall;
    if (painTriggered) overall = "manual_review";
    else if (decisions.every((d) => d.verdict === "confirmed")) overall = "confirmed";
    else if (decisions.some((d) => d.verdict === "needs_redo")) overall = "needs_redo";
    else overall = "partially_valid";

    const adjudication = {
      adjudicationId: input.adjudicationId ?? adjudicationFactory(),
      status: "final",
      sessionId: session.sessionId,
      appointmentId,
      scopeKey,
      therapistId: input.therapistId,
      at,
      planId: plan.planId,
      planVersionId: plan.planVersionId, // 判定冻结在当时方案版本
      decisions,
      overall,
      pain: painReports.length > 0 ? { maxSeverity: maxPain, threshold: painThreshold, reportIds: painReports.map((p) => p.painId) } : null,
      manualReviewReason: painTriggered
        ? (input.manualReview === true ? "therapist_requested" : `疼痛评分 ${maxPain} 达到人工复核阈值 ${painThreshold}`)
        : null,
      note: input.note ?? null,
    };
    store.state.adjudications[adjudication.adjudicationId] = adjudication;
    if (!session.adjudicationIds.includes(adjudication.adjudicationId)) {
      session.adjudicationIds.push(adjudication.adjudicationId);
    }
    session.clinicalStatus = overall === "manual_review"
      ? "manual_review"
      : overall === "confirmed"
        ? "adjudicated_confirmed"
        : "adjudicated_partial";

    if (painTriggered) {
      const task = {
        taskId: input.reviewTaskId ?? taskFactory(),
        kind: "pain_manual_review",
        title: "疼痛记录转人工复核",
        refType: "adjudication",
        refId: adjudication.adjudicationId,
        sessionId: session.sessionId,
        patientId: session.patientId,
        assigneeRole: "therapist",
        assigneeId: input.therapistId,
        status: "open",
        at,
        detail: adjudication.manualReviewReason,
      };
      store.state.tasks[task.taskId] = task;
      adjudication.reviewTaskId = task.taskId;
    }

    store.audit("adjudication.issued", {
      at,
      actorId: input.therapistId,
      adjudicationId: adjudication.adjudicationId,
      sessionId: session.sessionId,
      appointmentId,
      scopeKey,
      overall,
      decisionCount: decisions.length,
      painTriggered,
    });
    return adjudication;
  }

  buildDecision(d, plan, session, rules) {
    const store = this.store;
    const movement = plan.movements.find((m) => m.code === d.movementCode);
    if (!movement) fail("UNKNOWN_MOVEMENT", `方案 ${plan.planVersionId} 中没有动作：${d.movementCode}`);

    const segmentIds = d.segmentIds ?? [];
    const segments = segmentIds.map((id) => {
      const seg = store.state.segments[id];
      if (!seg) fail("UNKNOWN_SEGMENT", `判定引用了不存在的片段：${id}`);
      if (seg.sessionId && seg.sessionId !== session.sessionId) {
        fail("VALIDATION_ERROR", `片段 ${id} 不属于场次 ${session.sessionId}`);
      }
      return seg;
    });

    const assistanceUsed = d.assistanceUsed ?? segments[0]?.assistanceObserved ?? "none";
    if (!plan.assistance.allowed.includes(assistanceUsed)) {
      fail(
        "ASSISTANCE_NOT_ALLOWED",
        `动作 ${movement.code} 使用的辅助方式「${assistanceUsed}」不在方案允许范围 [${plan.assistance.allowed.join(", ")}]`,
        { movementCode: movement.code, assistanceUsed, allowed: plan.assistance.allowed },
      );
    }

    const factCheck = evaluateGoal(movement, segments);
    const verdict = d.verdict ?? "partially_valid";
    if (!["confirmed", "partially_valid", "needs_redo", "manual_review"].includes(verdict)) {
      fail("VALIDATION_ERROR", `未知判定结论：${verdict}`);
    }

    if (verdict === "confirmed") {
      const hasUsableSupport = segments.some((s) => s.quality?.usable);
      if (!hasUsableSupport) {
        fail(
          "CONFIRMATION_WITHOUT_VALID_FACT",
          `动作 ${movement.code} 没有任何质量可用的片段支撑确认；质量不合格的事实不能作为治疗有效依据`,
          { movementCode: movement.code, segmentIds, qualityReasons: segments.flatMap((s) => s.quality?.reasons ?? []) },
        );
      }
      if (!factCheck.meetsTarget && d.overrideFact !== true) {
        const rangePart = factCheck.rangeOutOfSpec ? "动作范围实测超出方案区间" : (factCheck.rangeNotObserved ? "范围未采集" : "范围达标");
        fail(
          "GOAL_NOT_MET",
          `观察事实未达到动作 ${movement.code} 的阶段目标（要求次数 ${movement.targetReps}，实测最佳 ${factCheck.bestReps}；${factCheck.meetsReps ? "次数达标" : "次数不足"}，${rangePart}）。如治疗师基于专业判断确认，请显式传 overrideFact 并填写理由`,
          { movementCode: movement.code, factCheck },
        );
      }
    }

    return {
      movementCode: movement.code,
      name: movement.name,
      verdict,
      segmentIds,
      assistanceUsed,
      confirmedReps: d.confirmedReps ?? (verdict === "confirmed" ? factCheck.bestReps : null),
      rangeAchieved: d.rangeAchieved ?? factCheck.bestRange,
      factCheck,
      overrideFact: d.overrideFact === true,
      reason: d.reason ?? null,
      missing: d.missing ?? null,
      therapistNote: d.note ?? null,
    };
  }

  /** 人工复核任务处理（疼痛复核后可关闭并安排补做）。 */
  resolveReviewTask(taskId, input) {
    const task = this.store.state.tasks[taskId];
    if (!task) fail("UNKNOWN_TASK", `未知待办：${taskId}`);
    requireRole(this.store, input.actorId, ["therapist", "benefit_reviewer"]);
    task.status = input.resolution === "dismiss" ? "dismissed" : "resolved";
    task.resolvedAt = toTime(input.at);
    task.resolvedBy = input.actorId;
    task.resolutionNote = input.note ?? null;
    this.store.audit("task.resolved", {
      at: task.resolvedAt,
      actorId: input.actorId,
      taskId,
      status: task.status,
    });
    return task;
  }
}
