// 待补范围与证据接续：把“方案要求”与“采集事实 + 治疗师确认”对齐，
// 产出可解释的接续范围（scope manifest）。
//
// 规则：
// 1. 已被治疗师确认的动作不再出现在待补范围，且其确认记录不可被新方案回写；
// 2. 只有 independent 动作允许基于已有片段做证据接续；联动动作默认需重做；
// 3. 跨校准代次的片段不能按时间拼接次数，但可逐片段评估是否满足目标；
// 4. 质量不可用片段（滑脱/校准丢失/低质量/缺口）只能作为事实留痕，不能充当依据；
// 5. 接续范围必须能从方案动作要求与具体片段说明白（manifest 带 basisSegmentIds）。

import { fail, toTime, createIdFactory } from "../core.mjs";

const manifestFactory = createIdFactory("manifest");

export function resolvePlanRef(store, planRef) {
  if (store.state.plans[planRef]) return store.state.plans[planRef];
  const family = store.state.planFamilies[planRef];
  if (family?.currentVersionId && store.state.plans[family.currentVersionId]) {
    return store.state.plans[family.currentVersionId];
  }
  fail("UNKNOWN_PLAN", `找不到训练方案：${planRef}`);
}

/** 评估某动作的候选片段能否作为接续依据。 */
export function assessMovementBasis(plan, movement, segments, rules) {
  const compatibility = rules.compatibility;
  const eligible = [];
  const ineligible = [];

  for (const segment of segments) {
    const reasons = [];
    if (compatibility.requireSamePlacement && movement.requiredPlacement && segment.placement
      && segment.placement !== movement.requiredPlacement) {
      reasons.push(`佩戴位置 ${segment.placement} 与方案要求 ${movement.requiredPlacement} 不一致`);
    }
    if (!segment.quality?.usable) {
      reasons.push(...(segment.quality?.reasons ?? ["采集质量不可用"]));
    }
    if (reasons.length > 0) ineligible.push({ segmentId: segment.segmentId, reasons });
    else eligible.push(segment);
  }

  const epochGroups = [...new Set(eligible.map((s) => s.epochGroup))];
  const crossEpoch = epochGroups.length > 1
    ? {
        epochGroups,
        mergeAcrossEpochsAllowed: compatibility.mergeAcrossEpochs, // 永远为 false（规则集约定）
        perMovementContinuationAllowed: compatibility.continueAcrossEpochPerMovement,
        note: "不同代次片段不得按时间拼接或合并次数；只能逐片段对照目标",
      }
    : null;

  const crossEpochBlocked = Boolean(
    crossEpoch && !compatibility.continueAcrossEpochPerMovement,
  );

  return {
    eligibleSegmentIds: eligible.map((s) => s.segmentId),
    ineligible,
    epochGroups,
    crossEpoch,
    canUseForContinuation: eligible.length > 0 && !crossEpochBlocked,
  };
}

/** 沿改约链、结转协议与同一权益台账收集课程相关预约（已确认部分跨改约/结转仍可追溯）。 */
function collectLinkedAppointmentIds(store, startId) {
  const ids = new Set();
  if (!startId) return ids;
  const queue = [startId];
  while (queue.length > 0) {
    const id = queue.pop();
    if (!id || ids.has(id)) continue;
    const appt = store.state.appointments[id];
    if (!appt) continue;
    ids.add(id);
    if (appt.rescheduledFrom) queue.push(appt.rescheduledFrom);
    if (appt.rescheduledTo) queue.push(appt.rescheduledTo);
    if (appt.transferId) {
      const tr = store.state.transfers[appt.transferId];
      if (tr) queue.push(tr.fromAppointmentId, tr.toAppointmentId);
    }
    if (appt.entitlementId) {
      for (const other of Object.values(store.state.appointments)) {
        if (other.entitlementId === appt.entitlementId) queue.push(other.appointmentId);
      }
    }
  }
  return ids;
}

/** 汇总某场次（沿课程预约链纳入补做/结转场次）相对固定方案的待补范围。 */
export function computePendingScope(store, rulesRegistry, { sessionId, appointmentId = null }) {
  const session = store.state.sessions[sessionId];
  if (!session) fail("UNKNOWN_SESSION", `未知训练场次：${sessionId}`);
  const rules = rulesRegistry.get(session.ruleSetId);
  const plan = store.state.plans[session.planVersionId];
  if (!plan) fail("UNKNOWN_PLAN", `场次引用的方案版本缺失：${session.planVersionId}`);

  const startApptId = appointmentId ?? session.appointmentId ?? null;
  const linkedAppointmentIds = collectLinkedAppointmentIds(store, startApptId);
  const relatedSessionIds = new Set([sessionId]);
  for (const other of Object.values(store.state.sessions)) {
    if (other.sessionId !== sessionId && other.appointmentId && linkedAppointmentIds.has(other.appointmentId)) {
      relatedSessionIds.add(other.sessionId);
    }
  }

  const adjudications = Object.values(store.state.adjudications)
    .filter((a) => relatedSessionIds.has(a.sessionId));

  const confirmedByMovement = new Map();
  for (const adj of adjudications) {
    for (const decision of adj.decisions ?? []) {
      if (decision.verdict === "confirmed") {
        const existing = confirmedByMovement.get(decision.movementCode) ?? [];
        existing.push({
          adjudicationId: adj.adjudicationId,
          therapistId: adj.therapistId,
          at: adj.at,
          segmentIds: decision.segmentIds ?? [],
          planVersionId: adj.planVersionId,
        });
        confirmedByMovement.set(decision.movementCode, existing);
      }
    }
  }

  const allSegments = [];
  for (const sid of relatedSessionIds) {
    for (const segId of store.state.sessions[sid].segmentIds) {
      allSegments.push(store.state.segments[segId]);
    }
  }

  const items = [];
  for (const movement of plan.movements) {
    const confirmed = confirmedByMovement.get(movement.code);
    if (confirmed && confirmed.length > 0) {
      items.push({
        movementCode: movement.code,
        name: movement.name,
        status: "confirmed",
        confirmedBy: confirmed,
        required: goalRequirement(movement),
        continuable: false,
      });
      continue;
    }

    const candidates = allSegments.filter((s) => s.movementCode === movement.code);
    const basis = assessMovementBasis(plan, movement, candidates, rules);

    let reason;
    if (candidates.length === 0) reason = "no_acquisition"; // 完全没有该动作采集
    else if (basis.eligibleSegmentIds.length === 0) reason = "acquisition_unusable"; // 有片段但质量/位置不合格
    else reason = "facts_exist_not_adjudicated"; // 有可用事实但治疗师尚未判定

    const independentAllowed = !rules.continuation.onlyIndependentMovements || movement.independent;
    const continuable = Boolean(basis.canUseForContinuation && independentAllowed);
    const mode = continuable
      ? "evidence_based_continuation" // 可依据独立片段接续，不必整次重来
      : movement.independent
        ? "redo_required" // 独立动作但没有可用依据
        : "linked_movement_redo_required"; // 联动动作不允许拆段接续

    items.push({
      movementCode: movement.code,
      name: movement.name,
      independent: movement.independent,
      status: "pending",
      reason,
      continuationMode: mode,
      continuable,
      requiresTherapistAuthorization: rules.continuation.requireTherapistAuthorization,
      required: goalRequirement(movement),
      observedSegmentIds: candidates.map((s) => s.segmentId),
      usableSegmentIds: basis.eligibleSegmentIds,
      rejectedBasis: basis.ineligible,
      epochGroups: basis.epochGroups,
      crossEpoch: basis.crossEpoch,
      basisExplanation: explainBasis(movement, reason, basis, rules),
    });
  }

  const pending = items.filter((i) => i.status === "pending");
  return {
    scopeKind: "training-scope/v1",
    sessionId,
    relatedSessionIds: [...relatedSessionIds],
    planId: plan.planId,
    planVersionId: plan.planVersionId,
    ruleSetId: rules.id,
    items,
    pendingItems: pending,
    allGoalsConfirmed: pending.length === 0,
    generatedAt: null,
  };
}

function goalRequirement(movement) {
  return {
    targetReps: movement.targetReps,
    range: movement.range,
    requiredPlacement: movement.requiredPlacement,
  };
}

function explainBasis(movement, reason, basis, rules) {
  if (reason === "no_acquisition") {
    return `方案要求动作「${movement.name}」(${movement.code})，但没有任何采集片段，需重新采集该动作。`;
  }
  if (reason === "acquisition_unusable") {
    const detail = basis.ineligible.map((x) => `${x.segmentId}: ${x.reasons.join("；")}`).join(" ");
    return `动作「${movement.name}」的已有片段不能作为依据（${detail}），需在合格佩戴与校准下补采。`;
  }
  if (basis.crossEpoch) {
    return `动作「${movement.name}」有跨代次片段 ${basis.epochGroups.join("、")}；按规则不得时间拼接，只能逐片段对照目标，`
      + `当前${basis.canUseForContinuation ? "存在可用于接续的合格片段" : "跨代次接续被规则禁止"}。`;
  }
  return `动作「${movement.name}」存在 ${basis.eligibleSegmentIds.length} 条合格片段，等待治疗师判定或据此接续。`;
}

/** 生成正式接续范围单（结转/补做时随权益与预约留痕）。 */
export function buildContinuationManifest(store, rulesRegistry, input) {
  const scope = computePendingScope(store, rulesRegistry, input);
  const at = toTime(input.at);
  const manifest = {
    manifestId: input.manifestId ?? manifestFactory(),
    kind: "continuation-manifest/v1",
    at,
    patientId: input.patientId ?? store.state.sessions[scope.sessionId]?.patientId ?? null,
    sourceSessionId: scope.sessionId,
    planId: scope.planId,
    planVersionId: scope.planVersionId,
    ruleSetId: scope.ruleSetId,
    carryScope: scope.pendingItems.map((i) => ({
      movementCode: i.movementCode,
      name: i.name,
      continuationMode: i.continuationMode,
      continuable: i.continuable,
      basisSegmentIds: i.usableSegmentIds,
      observedSegmentIds: i.observedSegmentIds,
      required: i.required,
    })),
    preservedConfirmed: scope.items
      .filter((i) => i.status === "confirmed")
      .map((i) => ({ movementCode: i.movementCode, confirmedBy: i.confirmedBy })),
    explanation: input.explanation ?? "接续范围由方案要求与采集事实对齐生成；跨代次片段未做时间拼接。",
    authorizationId: input.authorizationId ?? null,
  };
  store.audit("continuation.manifest_built", {
    at,
    manifestId: manifest.manifestId,
    sessionId: scope.sessionId,
    pendingCount: manifest.carryScope.length,
    continuableCount: manifest.carryScope.filter((i) => i.continuable).length,
  });
  return manifest;
}
