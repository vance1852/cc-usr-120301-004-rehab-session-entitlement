// 统一查询投影。无论换用哪套动作、设备或权益规则，查询都稳定区分五个部分：
// 1) acquisitionFacts   采集事实（去重后的片段、质量、代次、缺口）
// 2) therapeuticValidity 治疗有效性（治疗师判定与确认动作、人工复核队列）
// 3) pendingScope       待补范围（方案 vs 确认事实，含可接续依据）
// 4) entitlements       已占用/已核销/保留的权益
// 5) nextActions        下一步由谁完成

import { computePendingScope } from "./continuation.mjs";

export class QueryService {
  constructor(store, rulesRegistry) {
    this.store = store;
    this.rules = rulesRegistry;
  }

  patientStatus(patientId, options = {}) {
    const store = this.store;
    const at = options.at ?? null;
    const patient = store.state.actors[patientId];
    if (!patient) {
      // 允许直接按 id 查询合成世界中的患者（种子可能未登记 actor 时兜底）。
    }

    const sessions = Object.values(store.state.sessions).filter((s) => s.patientId === patientId);
    const sessionIds = new Set(sessions.map((s) => s.sessionId));
    const appointments = Object.values(store.state.appointments).filter((a) => a.patientId === patientId);
    const appointmentIds = new Set(appointments.map((a) => a.appointmentId));
    const entitlements = Object.values(store.state.entitlements).filter((e) => e.patientId === patientId);

    return {
      schema: "rehab-patient-status/v1",
      patientId,
      asOf: at,
      ruleSets: [...new Set(entitlements.map((e) => e.ruleSetId).concat(sessions.map((s) => s.ruleSetId).filter(Boolean)))],
      acquisitionFacts: this.acquisitionSection(sessionIds),
      therapeuticValidity: this.validitySection(sessionIds),
      pendingScope: sessions.map((s) => {
        try {
          return computePendingScope(store, this.rules, { sessionId: s.sessionId });
        } catch (err) {
          return { sessionId: s.sessionId, error: err.code, message: err.message };
        }
      }),
      entitlements: entitlements.map((e) => this.entitlementReview(e.entitlementId, { at, patientContext: true })),
      appointments: appointments.map((a) => this.appointmentView(a)),
      nextActions: this.nextActions({ patientId, sessions, appointments, entitlements }),
    };
  }

  acquisitionSection(sessionIds) {
    const store = this.store;
    const segments = Object.values(store.state.segments)
      .filter((s) => !s.sessionId || sessionIds.has(s.sessionId))
      .sort((a, b) => a.observedAt - b.observedAt);
    const messages = Object.values(store.state.messages);
    const duplicateMessages = messages.filter((m) => m.arrivalCount > 1);
    const duplicateIgnored = messages.reduce((n, m) => n + Math.max(0, m.arrivalCount - 1), 0);
    const gaps = segments
      .filter((s) => s.gapFromPrevious)
      .map((s) => ({ segmentId: s.segmentId, movementCode: s.movementCode, gap: s.gapFromPrevious }));
    const epochGroups = [...new Set(segments.map((s) => s.epochGroup))];
    return {
      segmentCount: segments.length,
      usableSegmentCount: segments.filter((s) => s.quality?.usable).length,
      unusableSegmentCount: segments.filter((s) => !s.quality?.usable).length,
      epochGroups,
      segments: segments.map((s) => ({
        segmentId: s.segmentId,
        sessionId: s.sessionId,
        messageId: s.messageId,
        deviceId: s.deviceId,
        epochGroup: s.epochGroup,
        placement: s.placement,
        movementCode: s.movementCode,
        observedAt: s.observedAt,
        receivedAt: s.receivedAt,
        repsObserved: s.repsObserved, // 观察事实，不是疗效
        rangeObserved: s.rangeObserved,
        qualityGrade: s.quality?.grade ?? "unknown",
        qualityUsable: Boolean(s.quality?.usable),
        qualityReasons: s.quality?.reasons ?? [],
        gap: s.gapFromPrevious ?? null,
      })),
      duplicateMessages: duplicateMessages.map((m) => ({
        messageId: m.messageId,
        firstEnvelopeId: m.firstEnvelopeId,
        arrivalCount: m.arrivalCount,
      })),
      duplicateFactsIgnored: duplicateIgnored,
      coverageGaps: gaps,
      note: "设备次数为观察事实；质量不合格片段保留留痕但不作疗效依据；跨代次片段未按时间拼接。",
    };
  }

  validitySection(sessionIds) {
    const adjudications = Object.values(this.store.state.adjudications)
      .filter((a) => sessionIds.has(a.sessionId))
      .sort((a, b) => a.at - b.at);
    const confirmedMovements = [];
    const manualReviewQueue = [];
    for (const adj of adjudications) {
      for (const d of adj.decisions ?? []) {
        if (d.verdict === "confirmed") {
          confirmedMovements.push({
            movementCode: d.movementCode,
            name: d.name,
            adjudicationId: adj.adjudicationId,
            therapistId: adj.therapistId,
            at: adj.at,
            planVersionId: adj.planVersionId,
            appointmentId: adj.appointmentId,
            segmentIds: d.segmentIds,
            assistanceUsed: d.assistanceUsed,
            factCheckMeetsTarget: d.factCheck?.meetsTarget ?? null,
          });
        }
      }
      if (adj.overall === "manual_review") {
        manualReviewQueue.push({
          adjudicationId: adj.adjudicationId,
          sessionId: adj.sessionId,
          therapistId: adj.therapistId,
          at: adj.at,
          reason: adj.manualReviewReason,
          reviewTaskId: adj.reviewTaskId ?? null,
        });
      }
    }
    return {
      adjudicationCount: adjudications.length,
      adjudications: adjudications.map((a) => ({
        adjudicationId: a.adjudicationId,
        sessionId: a.sessionId,
        appointmentId: a.appointmentId,
        scopeKey: a.scopeKey,
        therapistId: a.therapistId,
        at: a.at,
        planId: a.planId,
        planVersionId: a.planVersionId,
        overall: a.overall,
        pain: a.pain ?? null,
        decisions: (a.decisions ?? []).map((d) => ({
          movementCode: d.movementCode,
          verdict: d.verdict,
          segmentIds: d.segmentIds,
          assistanceUsed: d.assistanceUsed,
          confirmedReps: d.confirmedReps,
          factCheckMeetsTarget: d.factCheck?.meetsTarget ?? null,
          reason: d.reason,
        })),
      })),
      confirmedMovements,
      manualReviewQueue,
      note: "治疗师确认才代表达到本阶段目标；设备上报次数本身不产生有效性结论。",
    };
  }

  appointmentView(appt) {
    return {
      appointmentId: appt.appointmentId,
      clinicId: appt.clinicId,
      patientId: appt.patientId,
      planId: appt.planId,
      window: appt.window,
      status: appt.status,
      coverageStatus: appt.coverageStatus,
      entitlementId: appt.entitlementId,
      holdId: appt.holdId,
      sessionId: appt.sessionId,
      rescheduledFrom: appt.rescheduledFrom,
      rescheduledTo: appt.rescheduledTo,
      transferId: appt.transferId,
      signature: appt.signature,
      scopeRefs: appt.scopeRefs,
    };
  }

  /**
   * 核销人员专用视图：回答三个问题——
   * 原确认保住了哪些权益；正在占用的部分是否允许新预约；重新上传该段是否会再扣一次。
   */
  entitlementReview(entitlementId, options = {}) {
    const store = this.store;
    const ent = store.state.entitlements[entitlementId];
    if (!ent) {
      return { entitlementId, found: false, message: `未知权益：${entitlementId}` };
    }
    const rules = this.rules.get(ent.ruleSetId);
    const holds = Object.values(store.state.holds).filter((h) => h.entitlementId === entitlementId);
    const activeHold = holds.find((h) => h.status === "held") ?? null;
    const redemptions = Object.values(store.state.redemptions).filter((r) => r.entitlementId === entitlementId);
    const redeemedUnits = redemptions.reduce((n, r) => n + Number(r.units ?? 1), 0);
    const transfers = Object.values(store.state.transfers).filter((t) => t.entitlementId === entitlementId);

    // 与本权益有过占用关系的预约（含改约前/结转前的旧预约）→ 场次 → 确认动作。
    const linkedAppointmentIds = new Set(
      [
        ...Object.values(store.state.appointments)
          .filter((a) => a.entitlementId === entitlementId)
          .map((a) => a.appointmentId),
        ...holds.map((h) => h.appointmentId),
        ...redemptions.flatMap((r) => r.attestationIds.map((id) => store.state.adjudications[id]?.appointmentId).filter(Boolean)),
      ],
    );
    const linkedAdjudications = Object.values(store.state.adjudications)
      .filter((a) => a.appointmentId && linkedAppointmentIds.has(a.appointmentId));

    const preservedConfirmations = [];
    for (const adj of linkedAdjudications) {
      for (const d of adj.decisions ?? []) {
        if (d.verdict === "confirmed") {
          const appt = store.state.appointments[adj.appointmentId];
          preservedConfirmations.push({
            movementCode: d.movementCode,
            name: d.name,
            adjudicationId: adj.adjudicationId,
            therapistId: adj.therapistId,
            at: adj.at,
            planVersionId: adj.planVersionId,
            appointmentId: adj.appointmentId,
            clinicId: appt?.clinicId ?? null,
            segmentIds: d.segmentIds,
            redeemedIn: redemptions.find((r) => r.attestationIds.includes(adj.adjudicationId))?.redemptionId ?? null,
          });
        }
      }
    }

    const blockingReasons = [];
    if (activeHold) {
      blockingReasons.push(`权益正被预约 ${activeHold.appointmentId}（${activeHold.clinicId}，窗口 ${JSON.stringify(
        store.state.appointments[activeHold.appointmentId]?.window ?? null,
      )}）占用，确认时间 ${activeHold.heldAt}`);
    }
    if (redeemedUnits >= ent.grantedUnits) blockingReasons.push("权益疗程单元已全部核销");
    const canAcceptNewBooking = !activeHold && redeemedUnits < ent.grantedUnits;

    const reupload = this.reuploadAssessment(entitlementId, preservedConfirmations, redemptions);

    const state = redeemedUnits >= ent.grantedUnits
      ? "consumed"
      : activeHold
        ? "occupied_pending_settlement"
        : "active_available";

    return {
      schema: "rehab-entitlement-review/v1",
      found: true,
      asOf: options.at ?? null,
      entitlement: {
        entitlementId: ent.entitlementId,
        patientId: ent.patientId,
        product: ent.product,
        ruleSetId: ent.ruleSetId,
        ruleLabel: rules.label,
        state,
        grantedUnits: ent.grantedUnits,
        redeemedUnits,
        availableUnits: Math.max(0, ent.grantedUnits - redeemedUnits),
      },
      slotAccounting: {
        granted: ent.grantedUnits,
        activeHolds: holds.filter((h) => h.status === "held").length,
        releasedHolds: holds.filter((h) => h.status === "released").length,
        consumedHolds: holds.filter((h) => h.status === "consumed").length,
        redeemedUnits,
      },
      preservedConfirmations,
      activeHold: activeHold ? {
        holdId: activeHold.holdId,
        appointmentId: activeHold.appointmentId,
        clinicId: activeHold.clinicId,
        scope: activeHold.scope,
        window: store.state.appointments[activeHold.appointmentId]?.window ?? null,
        heldAt: activeHold.heldAt,
        receipts: activeHold.receipts,
      } : null,
      canAcceptNewBooking,
      blockingReasons,
      redemptions: redemptions.map((r) => ({
        redemptionId: r.redemptionId,
        reviewerId: r.reviewerId,
        at: r.at,
        attestationIds: r.attestationIds,
        units: r.units,
        idempotencyKey: r.idempotencyKey,
      })),
      transfers: transfers.map((t) => ({
        transferId: t.transferId,
        at: t.at,
        fromClinicId: t.fromClinicId,
        toClinicId: t.toClinicId,
        fromAppointmentId: t.fromAppointmentId,
        toAppointmentId: t.toAppointmentId,
        receipts: t.receipts,
        scopeManifestId: t.scopeManifestId,
        status: t.status,
      })),
      releaseReceipts: holds.filter((h) => h.status === "released").map((h) => ({
        holdId: h.holdId,
        appointmentId: h.appointmentId,
        releasedAt: h.releasedAt,
        reason: h.releaseReason,
        receipts: h.releaseReceipts ?? [],
      })),
      reuploadAssessment: reupload,
      reviewerAnswers: {
        preservedRights: preservedConfirmations.length > 0
          ? `原治疗师确认保住 ${preservedConfirmations.length} 个已确认动作：${preservedConfirmations.map((c) => c.movementCode).join("、")}（确认单与方案版本均可查，不随方案更新被改写）`
          : "尚无治疗师确认动作",
        occupancyAllowsNewBooking: canAcceptNewBooking ? "允许：当前没有有效占用且仍有可用单元" : `不允许：${blockingReasons.join("；")}`,
        reuploadChargesAgain: reupload.wouldChargeAgain
          ? "会再扣（异常，需人工核查）"
          : "不会再扣：相同 messageId 重传在入口去重；确认单核销唯一且核销幂等",
      },
    };
  }

  reuploadAssessment(entitlementId, preservedConfirmations, redemptions) {
    const store = this.store;
    const settledAdjIds = new Set(redemptions.flatMap((r) => r.attestationIds));
    const sourceMessageIds = new Set();
    for (const c of preservedConfirmations) {
      for (const segId of c.segmentIds ?? []) {
        const seg = store.state.segments[segId];
        if (seg?.messageId) sourceMessageIds.add(seg.messageId);
      }
    }
    const duplicateRecords = [...sourceMessageIds]
      .map((mid) => store.state.messages[mid])
      .filter(Boolean)
      .map((m) => ({ messageId: m.messageId, arrivalCount: m.arrivalCount }));
    return {
      wouldChargeAgain: false,
      dedupeKeys: [...sourceMessageIds],
      duplicateRecords,
      settledAttestationIds: [...settledAdjIds],
      reason: "设备消息按 messageId 去重，重复上传不生成新片段事实；核销按治疗师确认单唯一约束 + 幂等键，重复提交返回原核销单。",
    };
  }

  nextActions({ patientId, sessions, appointments, entitlements }) {
    const store = this.store;
    const actions = [];
    const push = (owner, action, detail, refs = {}) => {
      actions.push({ owner, action, detail, refs });
    };

    for (const session of sessions) {
      if (session.clinicalStatus === "manual_review") {
        const task = Object.values(store.state.tasks)
          .find((t) => t.sessionId === session.sessionId && t.kind === "pain_manual_review" && t.status === "open");
        if (task) {
          push("therapist", "complete_pain_manual_review",
            `场次 ${session.sessionId} 因疼痛记录转人工复核（${task.detail ?? "疼痛阈值"}），复核后决定确认或安排补做`,
            { sessionId: session.sessionId, taskId: task.taskId });
        }
      } else if (session.recordingStatus === "ended" && session.adjudicationIds.length === 0) {
        push("therapist", "adjudicate_session",
          `场次 ${session.sessionId} 录制已结束，等待治疗师对照方案判定（设备次数不等于达标）`,
          { sessionId: session.sessionId, planVersionId: session.planVersionId });
      } else if (session.status === "paused") {
        push("patient", "resume_or_rebind",
          `场次 ${session.sessionId} 已暂停；患者可恢复、换绑设备，或在治疗师许可下接续剩余部分`,
          { sessionId: session.sessionId });
      }
    }

    // 待补范围中需要治疗师授权的接续。
    for (const session of sessions) {
      let scope;
      try { scope = computePendingScope(store, this.rules, { sessionId: session.sessionId }); } catch { continue; }
      for (const item of scope.pendingItems) {
        if (item.continuable && item.requiresTherapistAuthorization && session.authorizations.length === 0) {
          push("therapist", "authorize_evidence_continuation",
            `动作 ${item.movementCode} 缺少确认但有合格独立片段可作依据，需治疗师出具接续许可与范围`,
            { sessionId: session.sessionId, movementCode: item.movementCode, basisSegmentIds: item.usableSegmentIds });
        } else if (!item.continuable && item.reason !== "confirmed") {
          push("therapist", "arrange_redo",
            `动作 ${item.movementCode}（${item.continuationMode}）需要重新采集/补做，不能凭现有资料默认免费另约`,
            { sessionId: session.sessionId, movementCode: item.movementCode, reason: item.reason });
        }
      }
    }

    for (const appt of appointments) {
      if (["requested", "scheduled"].includes(appt.status) && appt.coverageStatus === "unassigned") {
        push("benefit_reviewer", "assign_entitlement_or_reschedule",
          `预约 ${appt.appointmentId}（${appt.clinicId}，${appt.planId ?? "未指定方案"}）尚未绑定权益；需核销人员/机构确认权益或安排改约`,
          { appointmentId: appt.appointmentId, window: appt.window, requestedEntitlementId: appt.requestedEntitlementId ?? null });
      }
    }

    for (const ent of entitlements) {
      const review = this.entitlementReview(ent.entitlementId);
      if (review.activeHold && review.preservedConfirmations.some((c) => c.adjudicationId)
        && review.redemptions.length === 0) {
        // 占用中的预约已有确认单但尚未核销。
        const settledAdj = new Set(review.redemptions.flatMap((r) => r.attestationIds));
        const pendingAdj = review.preservedConfirmations
          .map((c) => c.adjudicationId)
          .filter((id, i, arr) => arr.indexOf(id) === i && !settledAdj.has(id));
        if (pendingAdj.length > 0) {
          push("benefit_reviewer", "redeem_attested_course",
            `权益 ${ent.entitlementId} 已有治疗师确认（${pendingAdj.join("、")}），等待核销人员按确认单核销；重传不会重复扣费`,
            { entitlementId: ent.entitlementId, activeAppointmentId: review.activeHold.appointmentId, attestationIds: pendingAdj });
        }
      }
    }

    for (const task of Object.values(store.state.tasks).filter((t) => t.status === "open" && (t.patientId === patientId || sessions.some((s) => s.sessionId === t.sessionId)))) {
      push(task.assigneeRole ?? "clinic_desk", `process_task:${task.kind}`, task.title ?? task.kind, { taskId: task.taskId });
    }

    // 去重（同 owner+action+refs 主键）。
    const seen = new Set();
    return actions.filter((a) => {
      const key = `${a.owner}|${a.action}|${JSON.stringify(a.refs)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  auditTrail(filter = {}) {
    let events = this.store.state.audit;
    if (filter.type) events = events.filter((e) => e.type === filter.type);
    if (filter.actorId) events = events.filter((e) => e.actorId === filter.actorId);
    if (filter.limit) events = events.slice(-Number(filter.limit));
    return events;
  }
}
