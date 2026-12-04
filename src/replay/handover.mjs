// handover-scenario.json 回放适配器。
//
// 夹具用紧凑元组描述合成演练时钟上的事件：[at, kind, 办理人/来源, 对象, 可选凭据]，
// 两个 branch 各自从同一份 before + commonFollowup 出发。本模块把每种 kind 映射为
// RehabService 的真实办理动作（方案发布、采集去重、判定、预约占用、改约、三方结转、
// 独立权益受理、核销幂等），随后执行核销结算与不变量核对，产出中文报告。
//
// 它不是“按事件名猜结果”：所有结论都来自领域状态与探针（包括故意触发的冲突操作）。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { RehabService } from "../service.mjs";
import { DomainError } from "../core.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HANDOVER_PATH = resolve(here, "../../handover-scenario.json");

export function loadHandoverScenario(path) {
  const file = path ? resolve(process.cwd(), path) : DEFAULT_HANDOVER_PATH;
  return JSON.parse(readFileSync(file, "utf8"));
}

/** 构造与夹具契约一致的合成世界：角色、诊所、设备代次、L1 方案、B1/B2/B3 权益与原始预约。 */
export function buildHandoverService() {
  const svc = new RehabService();

  // 角色（身份空间独立）。
  svc.registerActor({ actorId: "U1", role: "patient", label: "患者 U1" });
  svc.registerActor({ actorId: "T-A", role: "therapist", clinicId: "clinic-a", label: "治疗师甲 · 原诊所 A" });
  svc.registerActor({ actorId: "T-B", role: "therapist", clinicId: "clinic-b", label: "治疗师乙 · 接续诊所 B" });
  svc.registerActor({ actorId: "staff", role: "benefit_reviewer", label: "核销人员" });
  svc.registerActor({ actorId: "desk", role: "clinic_desk", label: "机构前台/调度" });

  svc.registerClinic({ clinicId: "clinic-a", name: "原诊所（Clinic A）", at: 1 });
  svc.registerClinic({ clinicId: "clinic-b", name: "接续诊所（Clinic B）", at: 1 });

  // 设备与校准代次：不同代次有独立校准生成与佩戴位置。
  svc.devices.registerDevice({
    deviceId: "sensor-left",
    kind: "left_motion_sensor",
    label: "左手佩戴动作传感器",
    registeredAt: 5,
    epochs: [
      { epoch: "e-gen1", calibrationGeneration: "cal-gen-L-2026Q1", placement: "left_wrist", calibratedAt: 5 },
    ],
  });
  svc.devices.registerDevice({
    deviceId: "sensor-right",
    kind: "right_motion_sensor",
    label: "右踝佩戴动作传感器",
    registeredAt: 5,
    epochs: [
      { epoch: "e-gen2", calibrationGeneration: "cal-gen-R-2026Q2", placement: "right_ankle", calibratedAt: 5 },
    ],
  });

  // 旧方案 L1：含独立动作 reach 与联动动作 balance（平衡），规定动作范围/阶段/辅助方式。
  svc.plans.publish({
    planId: "L1",
    version: "v1",
    publishedBy: "T-A",
    at: 10,
    title: "旧疗程动作方案 L1（基础恢复）",
    applicabilityClinicIds: ["clinic-a"],
    movements: [
      {
        code: "reach",
        name: "前伸够物",
        independent: true,
        requiredPlacement: "left_wrist",
        targetReps: 10,
        range: { min: 120, max: 175, unit: "deg" },
      },
      {
        code: "balance",
        name: "单腿站立平衡",
        independent: false,
        requiredPlacement: "right_ankle",
        targetReps: 6,
      },
    ],
    stages: [{ id: "stage-l1", name: "基础恢复阶段", movementCodes: ["reach", "balance"] }],
    assistance: { allowed: ["none", "verbal_guidance"], maxLevel: 1 },
  });

  // 权益：B1 是本演练的同一份疗程权益（一个有效占用时段）；B2/B3 是后续独立权益。
  svc.grantEntitlement({ entitlementId: "B1", patientId: "U1", ruleSetId: "rehab-handover-v1", product: "旧疗程权益 B1", units: 1, at: 8 });
  svc.grantEntitlement({ entitlementId: "B2", patientId: "U1", ruleSetId: "independent-single-v1", product: "接续训练独立权益 B2", units: 1, at: 30 });
  svc.grantEntitlement({ entitlementId: "B3", patientId: "U1", ruleSetId: "independent-single-v1", product: "原余段改约独立支持 B3", units: 1, at: 32 });

  // 共同前序的原始预约：在原诊所 A 按 L1 开训，B1 预约确认即占用（尚未最终核销）。
  svc.appointments.schedule({
    appointmentId: "AP-A-ORIG",
    clinicId: "clinic-a",
    patientId: "U1",
    planId: "L1",
    window: [12, 20],
    at: 12,
  });
  svc.appointments.confirm({
    appointmentId: "AP-A-ORIG",
    entitlementId: "B1",
    at: 12,
    confirmedBy: [
      { party: "clinic", actorId: "T-A" },
      { party: "patient", actorId: "U1" },
    ],
  });

  return svc;
}

/** before 使用命名对象 {at,kind,object,subject}，其余流使用元组；统一为元组。 */
function asTuple(item) {
  if (Array.isArray(item)) return item;
  return [item.at, item.kind, item.object, item.subject, item.credential ?? item.window ?? undefined];
}

/** 合并 before / commonFollowup / branch.observed，按合成时钟稳定排序。 */
export function mergeTimeline(scenario, branch) {
  const tagged = [
    ...scenario.before.map((item, order) => ({ tuple: asTuple(item), order })),
    ...scenario.commonFollowup.map((item, order) => ({ tuple: asTuple(item), order: 1000 + order })),
    ...branch.observed.map((item, order) => ({ tuple: asTuple(item), order: 2000 + order })),
  ];
  tagged.sort((a, b) => (a.tuple[0] - b.tuple[0]) || (a.order - b.order));
  return tagged.map((x) => x.tuple);
}

function motionMessage(partial) {
  return {
    envelopeId: partial.envelopeId,
    messageId: partial.messageId,
    deviceId: partial.deviceId,
    deviceEpoch: partial.deviceEpoch,
    reportedBy: partial.reportedBy ?? "device",
    operation: "motion_segment",
    sequence: partial.sequence ?? 1,
    observedAt: partial.at,
    receivedAt: partial.at + 1,
    payload: { sessionId: partial.sessionId ?? null, ...partial.payload },
  };
}

/** 故意触发一个应当被拒绝的占用/确认操作，记录探针结果。 */
function probeConflicts(svc, run, spec) {
  try {
    svc.appointments.schedule({
      appointmentId: spec.appointmentId,
      clinicId: spec.clinicId,
      patientId: "U1",
      planId: spec.planId ?? "L1",
      window: spec.window,
      at: spec.at,
    });
    svc.appointments.confirm({ appointmentId: spec.appointmentId, entitlementId: spec.entitlementId, at: spec.at + 1 });
    run.probes.push({ name: spec.name, at: spec.at, ok: false, expectedCode: spec.expectedCode, actualCode: null, message: "冲突操作竟被接受" });
  } catch (err) {
    run.probes.push({
      name: spec.name,
      at: spec.at,
      ok: err instanceof DomainError ? err.code === spec.expectedCode : false,
      expectedCode: spec.expectedCode,
      actualCode: err?.code ?? "NON_DOMAIN_ERROR",
      message: err.message,
    });
    // 被拒绝的探针预约未产生占用，标记取消，避免污染正式预约查询。
    const probeAppt = svc.store.state.appointments[spec.appointmentId];
    if (probeAppt && !probeAppt.holdId && probeAppt.status !== "cancelled") {
      probeAppt.status = "cancelled";
      probeAppt.history.push({ at: spec.at + 1, action: "cancelled", reason: "negative-probe-cleanup" });
    }
  }
}

function addLog(run, at, kind, summary, extra = {}) {
  run.timelineLog.push({ at, kind, summary, ...extra });
}

const handlers = {
  // ── 共同 before ──────────────────────────────────────────────
  "validated-exercise": (t, ctx) => {
    const [at, , planRef = "L1", movement = "reach"] = t;
    const svc = ctx.svc;
    svc.sessions.start({ sessionId: "S0-L1-ORIG", patientId: "U1", planId: planRef, appointmentId: "AP-A-ORIG", at });
    svc.sessions.rebind("S0-L1-ORIG", {
      bindingId: "BIND-REACH-E1", deviceId: "sensor-left", epoch: "e-gen1",
      calibrationGeneration: "cal-gen-L-2026Q1", placement: "left_wrist", at, reason: "reach 片段佩戴",
    });
    const ingested = svc.ingestMessage(motionMessage({
      envelopeId: "ENV-REACH-15", messageId: "MSG-REACH-L1", deviceId: "sensor-left",
      deviceEpoch: "e-gen1", at, sessionId: "S0-L1-ORIG",
      payload: {
        movementCode: movement, reps: 12, rangeDeg: 152, placement: "left_wrist",
        quality: { signalQuality: 0.96, wearStable: true, calibrationValid: true },
      },
    }));
    const adj = svc.therapist.adjudicate({
      adjudicationId: "ADJ-REACH", sessionId: "S0-L1-ORIG", appointmentId: "AP-A-ORIG",
      scopeKey: "L1:reach", therapistId: "T-A", at,
      decisions: [{ movementCode: movement, verdict: "confirmed", segmentIds: [ingested.segment.segmentId], assistanceUsed: "none" }],
    });
    addLog(ctx.run, at, t[1], `治疗师 T-A 确认 ${planRef}/${movement}：片段 ${ingested.segment.segmentId} 实测 ${ingested.segment.repsObserved} 次（事实），判定单 ${adj.adjudicationId}`);
    return { adjudicationId: adj.adjudicationId, segmentId: ingested.segment.segmentId };
  },

  "calibration-loss": (t, ctx) => {
    const [at, , planRef = "L1", movement = "balance"] = t;
    const svc = ctx.svc;
    svc.devices.recordCalibrationLoss({ deviceId: "sensor-right", epoch: "e-gen2", at, reason: "calibration-loss", note: "平衡训练中校准丢失/传感器滑脱" });
    svc.sessions.rebind("S0-L1-ORIG", {
      bindingId: "BIND-BAL-E2-BAD", deviceId: "sensor-right", epoch: "e-gen2",
      calibrationGeneration: "cal-gen-R-2026Q2", placement: "right_ankle", at, reason: "balance 片段换用右踝传感器（旧代次校准失效）",
    });
    const ingested = svc.ingestMessage(motionMessage({
      envelopeId: "ENV-BAL-18", messageId: "MSG-BAL-BAD-E2", deviceId: "sensor-right",
      deviceEpoch: "e-gen2", at, sessionId: "S0-L1-ORIG",
      payload: {
        movementCode: movement, reps: 5, placement: "right_ankle",
        quality: { signalQuality: 0.38, wearStable: false, calibrationValid: false },
        gapFromPrevious: { afterSegment: "SEG-REACH", missingTicks: 3 },
      },
    }));
    addLog(ctx.run, at, t[1], `校准丢失：${planRef}/${movement} 片段 ${ingested.segment.segmentId} 已留存为事实，但质量分级 ${ingested.segment.quality.grade}（不可作确认依据）`);
    return { segmentId: ingested.segment.segmentId, quality: ingested.segment.quality };
  },

  "plan-changed": (t, ctx) => {
    const [at, , planId = "L2"] = t;
    const clinicId = t[3] ?? "clinic-b";
    const svc = ctx.svc;
    const plan = svc.plans.publish({
      planId, version: "v1", publishedBy: "T-A", at,
      title: `更新后的余下训练方案 ${planId}（适用 ${clinicId} 接续）`,
      applicabilityClinicIds: ["clinic-a", "clinic-b"],
      movements: [
        { code: "overhead", name: "过头举", independent: true, requiredPlacement: "left_wrist", targetReps: 12, range: { min: 150, max: 185, unit: "deg" } },
        { code: "step-up", name: "台阶上步", independent: true, requiredPlacement: "right_ankle", targetReps: 10 },
      ],
      stages: [{ id: "stage-l2", name: "接续阶段", movementCodes: ["overhead", "step-up"] }],
      assistance: { allowed: ["none", "verbal_guidance"] },
    });
    addLog(ctx.run, at, t[1], `治疗师发布新方案 ${plan.planVersionId}（动作：${plan.movements.map((m) => m.code).join("/")}）；L1 已确认记录保持冻结`);
    return { planVersionId: plan.planVersionId };
  },

  "new-slot-requested": (t, ctx) => {
    const [at, , planId = "L2", entitlementId = "B1"] = t;
    const slot = ctx.scenario.contract.newClinic.slot;
    const appt = ctx.svc.appointments.request({
      appointmentId: "AP-B-L2-REQ", clinicId: "clinic-b", patientId: "U1", planId, window: slot, at,
      requestedEntitlementId: entitlementId, note: "患者另预约新训练，拟使用 B1 剩余时段",
    });
    addLog(ctx.run, at, t[1], `患者请求新预约 ${appt.appointmentId}：clinic-b / ${planId} / 原窗 [${slot.join(",")}]，期望权益 ${entitlementId}（仅请求，尚未占用）`);
    return { appointmentId: appt.appointmentId };
  },

  // ── 两个分支共用的 commonFollowup ────────────────────────────
  "new-clinic-asks": (t, ctx) => {
    const [at, , clinicId, patientId, entitlementId] = t;
    const inquiry = {
      inquiryId: "INQ-B-22", kind: "transfer_inquiry", at, fromClinic: clinicId,
      patientId, entitlementId, status: "open",
    };
    ctx.svc.store.state.inquiries[inquiry.inquiryId] = inquiry;
    ctx.svc.store.audit("inquiry.opened", { at, ...inquiry });
    addLog(ctx.run, at, t[1], `${clinicId} 询问能否承接 ${patientId} 的权益 ${entitlementId}（结转意向）`);
    return inquiry;
  },

  "old-clinic-asks": (t, ctx) => {
    const [at, , clinicId, patientId, entitlementId] = t;
    const inquiry = {
      inquiryId: "INQ-A-24", kind: "retain_and_makeup_inquiry", at, fromClinic: clinicId,
      patientId, entitlementId, status: "open",
    };
    ctx.svc.store.state.inquiries[inquiry.inquiryId] = inquiry;
    ctx.svc.store.audit("inquiry.opened", { at, ...inquiry });
    addLog(ctx.run, at, t[1], `${clinicId} 询问能否保留 ${entitlementId} 在原诊所补齐同一训练`);
    return inquiry;
  },

  "old-upload-repeated": (t, ctx) => {
    const [at] = t;
    const svc = ctx.svc;
    const result = svc.ingestMessage(motionMessage({
      envelopeId: `ENV-REACH-REPEAT-${at}`, messageId: "MSG-REACH-L1", deviceId: "sensor-left",
      deviceEpoch: "e-gen1", at, sessionId: "S0-L1-ORIG",
      payload: { movementCode: "reach", reps: 12, rangeDeg: 152, placement: "left_wrist", quality: { signalQuality: 0.96, wearStable: true, calibrationValid: true } },
    }));
    ctx.run.duplicateUploads.push({ at, messageId: "MSG-REACH-L1", duplicate: result.duplicate });
    addLog(ctx.run, at, t[1], `旧 reach 段重传：messageId=MSG-REACH-L1 命中去重，duplicate=${result.duplicate}，不生成新事实`);
    return result;
  },

  "eligibility-query": (t, ctx) => {
    const [at, , actorId = "staff", patientId = "U1"] = t;
    const entitlement = ctx.svc.query.entitlementReview("B1", { at });
    const patient = ctx.svc.patientStatus(patientId, { at });
    ctx.run.snapshots.push({ at, actorId, entitlement, nextActions: patient.nextActions });
    addLog(ctx.run, at, t[1], `核销人员 ${actorId} 查询 ${patientId}：B1 状态=${entitlement.entitlement.state}，可接新预约=${entitlement.canAcceptNewBooking}，重传再扣=${entitlement.reuploadAssessment.wouldChargeAgain}`);
    return { state: entitlement.entitlement.state, canAcceptNewBooking: entitlement.canAcceptNewBooking };
  },

  "next-clinic-followup-request": (t, ctx) => {
    const [at, , patientId = "U1", owner = "desk"] = t;
    const task = ctx.svc.createTask({
      taskId: "TASK-NEXT-FOLLOWUP-32", kind: "next_clinic_followup_request", title: "患者/前台提出下一步随访安排",
      patientId, assigneeRole: owner === "desk" ? "clinic_desk" : owner, assigneeId: owner, at,
      detail: "交接演练共同事件：随访请求需由调度/诊所接续办理",
    });
    addLog(ctx.run, at, t[1], `随访请求登记为待办 ${task.taskId}，下一步责任人：${task.assigneeRole}`);
    return task;
  },

  // ── 分支 A：B1 留原诊所补做，B 诊所原窗不能开训，L2 后续用独立权益 B2 ──
  "old-patient-confirmation": (t, ctx) => {
    const [at, , clinicId = "clinic-a", entitlementId = "B1"] = t;
    const svc = ctx.svc;
    const [ws, we] = ctx.scenario.contract.oldClinic.session; // [24,29]
    const moved = svc.appointments.reschedule("AP-A-ORIG", {
      newAppointmentId: "AP-A-MAKEUP", clinicId, planId: "L1", window: [ws, we], at,
      reason: "患者选择 B1 留在原诊所补齐同一训练（旧疗程补做）",
      receipts: [
        { party: "clinic", actorId: "T-A" },
        { party: "patient", actorId: "U1" },
      ],
    });
    ctx.run.branchChoice = "stay_at_clinic_a";
    probeConflicts(svc, ctx.run, {
      name: "A-探针：clinic-b 原窗 [23,28] 试图用 B1 开新预约",
      at: at + 1, appointmentId: "PROBE-A-B-ORIG", clinicId: "clinic-b", planId: "L2",
      window: ctx.scenario.contract.newClinic.slot, entitlementId, expectedCode: "ENTITLEMENT_HOLD_CONFLICT",
    });
    addLog(ctx.run, at, t[1], `患者与 ${clinicId} 确认：${entitlementId} 留原处补做；原预约改约为 ${moved.appointmentId} 窗口 [${ws},${we}]，占用随改约迁移`);
    return moved;
  },

  "new-appointment-moved-with-signature": (t, ctx) => {
    const [at, , patientId = "U1", planId = "L2", window = [30, 34]] = t;
    const moved = ctx.svc.appointments.reschedule("AP-B-L2-REQ", {
      newAppointmentId: "AP-B-L2-MOVED", clinicId: "clinic-b", planId, window, at,
      signedBy: patientId, reason: "新训练预约签字改到后续窗口（此时不占用 B1）",
    });
    addLog(ctx.run, at, t[1], `L2 新预约经患者签字移至窗口 [${window.join(",")}] → ${moved.appointmentId}；coverage=${moved.coverageStatus}（B1 已承诺 A，不能挂 B1）`);
    return moved;
  },

  "old-segment-started": (t, ctx) => {
    const [at, , clinicId = "clinic-a", planId = "L1"] = t;
    ctx.svc.devices.registerEpoch({
      deviceId: "sensor-right", epoch: "e-gen3", calibrationGeneration: "cal-gen-R-2026Q4-recal",
      placement: "right_ankle", calibratedAt: at,
    });
    const session = ctx.svc.sessions.start({
      sessionId: "S1-A-MAKEUP", patientId: "U1", planId, appointmentId: "AP-A-MAKEUP", at,
      binding: { bindingId: "BIND-BAL-MAKEUP-E3", deviceId: "sensor-right", epoch: "e-gen3", calibrationGeneration: "cal-gen-R-2026Q4-recal", placement: "right_ankle" },
      note: "原诊所补做 balance 余段（新校准代次 e-gen3）",
    });
    addLog(ctx.run, at, t[1], `${clinicId} 开始旧疗程补做场次 ${session.sessionId}（L1，新代次 e-gen3；与 e-gen2 坏片段不拼接）`);
    return session;
  },

  "segment-validated": (t, ctx) => {
    const [at] = t;
    const svc = ctx.svc;
    const ingested = svc.ingestMessage(motionMessage({
      envelopeId: `ENV-BAL-MAKEUP-${at}`, messageId: "MSG-BAL-MAKEUP-E3", deviceId: "sensor-right",
      deviceEpoch: "e-gen3", at, sessionId: "S1-A-MAKEUP",
      payload: { movementCode: "balance", reps: 7, placement: "right_ankle", quality: { signalQuality: 0.97, wearStable: true, calibrationValid: true } },
    }));
    svc.sessions.endRecording("S1-A-MAKEUP", { at });
    const adj = svc.therapist.adjudicate({
      adjudicationId: "ADJ-A-MAKEUP", sessionId: "S1-A-MAKEUP", appointmentId: "AP-A-MAKEUP",
      scopeKey: "L1:balance", therapistId: "T-A", at,
      decisions: [{ movementCode: "balance", verdict: "confirmed", segmentIds: [ingested.segment.segmentId], assistanceUsed: "none" }],
    });
    addLog(ctx.run, at, t[1], `补做 balance 片段合格（${ingested.segment.repsObserved}/目标6），治疗师 T-A 出具确认单 ${adj.adjudicationId}；场次进入可核销状态`);
    return adj;
  },

  "new-window-admission-with-new-entitlement": (t, ctx) => {
    const [at, , clinicId = "clinic-b", planId = "L2", entitlementId = "B2"] = t;
    const appt = ctx.svc.appointments.confirm({
      appointmentId: "AP-B-L2-MOVED", entitlementId, at,
      confirmedBy: [{ party: "clinic", actorId: "T-B" }, { party: "patient", actorId: "U1" }],
    });
    const session = ctx.svc.sessions.start({
      sessionId: "S-B2-L2", patientId: "U1", planId, appointmentId: "AP-B-L2-MOVED", at,
      binding: { bindingId: "BIND-B2-OH-E1", deviceId: "sensor-left", epoch: "e-gen1", calibrationGeneration: "cal-gen-L-2026Q1", placement: "left_wrist" },
      note: "后续 L2 训练使用独立权益 B2 实际办理",
    });
    addLog(ctx.run, at, t[1], `${clinicId} 后续窗口凭独立权益 ${entitlementId} 准入 L2：预约 ${appt.appointmentId} 占用 ${appt.holdId}，开训场次 ${session.sessionId}（与 B1 台账完全分离）`);
    return { appointment: appt, session };
  },

  // ── 分支 B：三方签收结转 B1 到 clinic-b 开 L2；原 L1 余段改约并由 B3 支持 ──
  "transfer-accepted-by-clinics-and-patient": (t, ctx) => {
    const [at, , patientId = "U1", entitlementId = "B1"] = t;
    const svc = ctx.svc;
    const manifest = svc.continuation.manifest({
      sessionId: "S0-L1-ORIG", at,
      explanation: "结转范围说明：已确认 reach（ADJ-REACH）作为保留证据；L1 balance 因校准丢失无合格依据，其待补范围随改约留在原诊所后续预约；B1 剩余时段经三方签收转 clinic-b 按新方案 L2 开下一段。",
    });
    const result = svc.entitlements.transfer({
      transferId: "TR-B1-22", entitlementId, fromAppointmentId: "AP-A-ORIG",
      toClinicId: "clinic-b", toAppointmentId: "AP-B-L2", planId: "L2",
      window: ctx.scenario.contract.newClinic.slot,
      at,
      receipts: [
        { party: "patient", actorId: patientId },
        { party: "fromClinic", actorId: "clinic-a" },
        { party: "toClinic", actorId: "clinic-b" },
      ],
      scopeManifestId: manifest.manifestId,
      note: "患者与双方诊所共同签收结转（改约后切给接续诊所）",
    });
    ctx.run.branchChoice = "transfer_to_clinic_b";
    ctx.run.manifestId = manifest.manifestId;
    // t22 的 L2 预约请求被正式结转预约 AP-B-L2 取代（同一原窗 [23,28]）。
    const req = svc.store.state.appointments["AP-B-L2-REQ"];
    if (req) {
      req.status = "rescheduled";
      req.rescheduledTo = "AP-B-L2";
      req.history.push({ at, action: "superseded_by_transfer", toAppointmentId: "AP-B-L2" });
    }
    probeConflicts(svc, ctx.run, {
      name: "B-探针：结转后 clinic-a 旧窗 [24,27] 试图再占用 B1",
      at: at + 1, appointmentId: "PROBE-B-A-OLD", clinicId: "clinic-a", planId: "L1",
      window: ctx.scenario.sharedOperationalFacts.clinicA, entitlementId, expectedCode: "ENTITLEMENT_HOLD_CONFLICT",
    });
    addLog(ctx.run, at, t[1], `三方接受结转 ${result.transfer.transferId}：B1 占用由 AP-A-ORIG 迁移到 ${result.appointment.appointmentId}（clinic-b/L2 窗 [23,28]）；回执齐全，范围单 ${manifest.manifestId}`);
    return result;
  },

  "new-plan-started": (t, ctx) => {
    const [at, , clinicId = "clinic-b", planId = "L2"] = t;
    const session = ctx.svc.sessions.start({
      sessionId: "S2-B-L2", patientId: "U1", planId, appointmentId: "AP-B-L2", at,
      binding: { bindingId: "BIND-L2-OH-E1", deviceId: "sensor-left", epoch: "e-gen1", calibrationGeneration: "cal-gen-L-2026Q1", placement: "left_wrist" },
      planTransition: { fromPlanVersionId: "L1@v1", toPlanVersionId: "L2@v1", authorizedBy: "T-A", at, reason: "治疗师更换适用于余下训练的方案" },
    });
    addLog(ctx.run, at, t[1], `${clinicId} 按新方案 ${planId} 开始结转段训练场次 ${session.sessionId}（固定引用 L2@v1）`);
    return session;
  },

  "old-residual-followup-booked": (t, ctx) => {
    const [at, , clinicId = "clinic-a", planId = "L1", window = [31, 34]] = t;
    const appt = ctx.svc.appointments.schedule({
      appointmentId: "AP-A-FOLLOWUP", clinicId, patientId: "U1", planId, window, at,
      scopeRefs: [{ kind: "pending_movement", movementCode: "balance", sourceSessionId: "S0-L1-ORIG", reason: "calibration_loss_unusable" }],
      metadata: { residualOf: "B1/L1", note: "放弃的原余段必须改约，不能凭独立动作资料免费另约" },
      note: "原 L1 余段（balance）改约到后续窗口，等待权益安排",
    });
    addLog(ctx.run, at, t[1], `${clinicId} 为原余段登记改约 ${appt.appointmentId} 窗口 [${window.join(",")}]；此时 B1 已在 clinic-b 占用，本预约不挂 B1（coverage=${appt.coverageStatus}）`);
    return appt;
  },

  "new-segment-validated": (t, ctx) => {
    const [at] = t;
    const svc = ctx.svc;
    const ingested = svc.ingestMessage(motionMessage({
      envelopeId: `ENV-L2-OH-${at}`, messageId: "MSG-L2-OVERHEAD", deviceId: "sensor-left",
      deviceEpoch: "e-gen1", at, sessionId: "S2-B-L2",
      payload: { movementCode: "overhead", reps: 12, rangeDeg: 162, placement: "left_wrist", quality: { signalQuality: 0.95, wearStable: true, calibrationValid: true } },
    }));
    svc.sessions.endRecording("S2-B-L2", { at });
    const adj = svc.therapist.adjudicate({
      adjudicationId: "ADJ-B-L2", sessionId: "S2-B-L2", appointmentId: "AP-B-L2",
      scopeKey: "L2:overhead", therapistId: "T-B", at,
      decisions: [{ movementCode: "overhead", verdict: "confirmed", segmentIds: [ingested.segment.segmentId], assistanceUsed: "verbal_guidance" }],
    });
    // 规则探针：另一位治疗师 T-A 试图为同一预约同一范围再发确认单 → 必须拒绝。
    let dupCode = null;
    try {
      svc.therapist.adjudicate({
        adjudicationId: "PROBE-DUP-CONFIRM", sessionId: "S2-B-L2", appointmentId: "AP-B-L2",
        scopeKey: "L2:overhead", therapistId: "T-A", at: at + 1,
        decisions: [{ movementCode: "overhead", verdict: "confirmed", segmentIds: [ingested.segment.segmentId] }],
      });
    } catch (err) {
      dupCode = err?.code ?? "NON_DOMAIN_ERROR";
      ctx.run.probes.push({ name: "B-探针：另一位治疗师对同一预约范围重复确认", at: at + 1, ok: dupCode === "CONFIRMATION_DUPLICATE", expectedCode: "CONFIRMATION_DUPLICATE", actualCode: dupCode, message: err.message });
    }
    addLog(ctx.run, at, t[1], `clinic-b L2 段由治疗师 T-B 判定确认（单 ${adj.adjudicationId}）；重复确认探针 code=${dupCode}`);
    return adj;
  },

  "separate-support-received": (t, ctx) => {
    const [at, , clinicId = "clinic-a", planId = "L1", entitlementId = "B3"] = t;
    const appt = ctx.svc.appointments.confirm({
      appointmentId: "AP-A-FOLLOWUP", entitlementId, at,
      confirmedBy: [{ party: "clinic", actorId: "clinic-a" }],
    });
    addLog(ctx.run, at, t[1], `${clinicId} 收到独立支持 ${entitlementId}：原 L1 余段改约 ${appt.appointmentId} 正式占用 ${appt.holdId}（不是免费另约，也不动 B1）`);
    return appt;
  },
};

function settleBranch(svc, branchIndex) {
  const attestationIds = branchIndex === 0
    ? ["ADJ-REACH", "ADJ-A-MAKEUP"]
    : ["ADJ-REACH", "ADJ-B-L2"];
  const result = svc.entitlements.redeem({
    redemptionId: `RD-B1-BRANCH-${branchIndex === 0 ? "A" : "B"}`,
    entitlementId: "B1",
    attestationIds,
    reviewerId: "staff",
    at: 35,
    idempotencyKey: `B1-course-settlement-branch-${branchIndex}`,
    note: branchIndex === 0 ? "A 路径：原确认 reach + 原诊所补做 balance 一次性核销" : "B 路径：保留 reach + 结转后 clinic-b L2 段一次性核销",
  });
  return { attestationIds, ...result };
}

function runPostSettlementProbes(svc, run, branchIndex) {
  // 1) 同幂等键重复核销 → 原单返回。
  const sameKey = svc.entitlements.redeem({
    redemptionId: undefined,
    entitlementId: "B1",
    attestationIds: branchIndex === 0 ? ["ADJ-REACH", "ADJ-A-MAKEUP"] : ["ADJ-REACH", "ADJ-B-L2"],
    reviewerId: "staff",
    at: 36,
    idempotencyKey: `B1-course-settlement-branch-${branchIndex}`,
  });
  run.probes.push({
    name: "核销幂等：同键重复提交返回原核销单",
    at: 36, ok: sameKey.idempotentReplay === true && sameKey.redemption.redemptionId === `RD-B1-BRANCH-${branchIndex === 0 ? "A" : "B"}`,
    expectedCode: "idempotent_replay", actualCode: sameKey.idempotentReplay ? "idempotent_replay" : "new_redemption",
    detail: sameKey.redemption.redemptionId,
  });

  // 2) 用新键单独核销已包含的 ADJ-REACH → 必须拒绝（确认单唯一核销）。
  let overlapCode = null;
  try {
    svc.entitlements.redeem({
      entitlementId: "B1", attestationIds: ["ADJ-REACH"], reviewerId: "staff", at: 36,
      idempotencyKey: `PROBE-OVERLAP-REACH-${branchIndex}`,
    });
  } catch (err) {
    overlapCode = err?.code ?? "NON_DOMAIN_ERROR";
  }
  run.probes.push({
    name: "重复扣费防护：旧 reach 确认单再次核销被拒",
    at: 36, ok: overlapCode === "ATTESTATION_ALREADY_REDEEMED",
    expectedCode: "ATTESTATION_ALREADY_REDEEMED", actualCode: overlapCode,
  });

  // 3) 核销后再对 B1 新建预约占用 → 权益耗尽。
  probeConflicts(svc, run, {
    name: "核销后探针：B1 不能再开新预约",
    at: 37, appointmentId: `PROBE-EXHAUST-${branchIndex}`, clinicId: "clinic-a", planId: "L1",
    window: [40, 42], entitlementId: "B1", expectedCode: "ENTITLEMENT_EXHAUSTED",
  });
}

function check(list, id, desc, ok, detail = "") {
  list.push({ id, desc, ok: Boolean(ok), detail: String(detail) });
}

function evaluateChecks(scenario, result) {
  const { svc, run, branchIndex, settlement } = result;
  const checks = [];
  const state = svc.store.state;
  const review = svc.query.entitlementReview("B1");
  const snapshot27 = run.snapshots.find((s) => s.at === 27);
  const redemptionsB1 = Object.values(state.redemptions).filter((r) => r.entitlementId === "B1");
  const reachMessage = state.messages["MSG-REACH-L1"];
  const reachSegments = Object.values(state.segments).filter((s) => s.messageId === "MSG-REACH-L1");
  const adjReach = state.adjudications["ADJ-REACH"];

  check(checks, "common-reach-preserved", "共同前序 t15 的 reach 治疗师确认在两条分支都保留且引用 L1@v1",
    adjReach && adjReach.overall === "confirmed"
      && adjReach.decisions[0].movementCode === "reach"
      && adjReach.planVersionId === "L1@v1"
      && review.preservedConfirmations.some((c) => c.adjudicationId === "ADJ-REACH" && c.movementCode === "reach"),
    `ADJ-REACH.planVersionId=${adjReach?.planVersionId}; preserved=${review.preservedConfirmations.map((c) => `${c.movementCode}@${c.adjudicationId}`).join(",")}`);

  check(checks, "common-reupload-once", "t26 旧段重传按 messageId 去重：到达 2 次但只有 1 条片段事实",
    reachMessage && reachMessage.arrivalCount >= 2 && reachSegments.length === 1,
    `arrivalCount=${reachMessage?.arrivalCount}; reachSegments=${reachSegments.length}`);

  check(checks, "common-redemption-once", "B1 全程只有一张核销单，且包含原 reach 确认；重放不新增",
    redemptionsB1.length === 1
      && redemptionsB1[0].attestationIds.includes("ADJ-REACH")
      && settlement.redemption.redemptionId === redemptionsB1[0].redemptionId,
    `redemptions=${redemptionsB1.map((r) => `${r.redemptionId}[${r.attestationIds.join("+")}]`).join(";")}`);

  check(checks, "common-snapshot-blocks-new-booking", "t27 核销人员查询快照显示 B1 占用中、不允许新预约，并明确重传不会再扣",
    snapshot27 && snapshot27.entitlement.canAcceptNewBooking === false
      && snapshot27.entitlement.activeHold !== null
      && snapshot27.entitlement.reuploadAssessment.wouldChargeAgain === false,
    snapshot27 ? `activeHold=${snapshot27.entitlement.activeHold?.appointmentId}; canBook=${snapshot27.entitlement.canAcceptNewBooking}` : "缺少 t27 快照");

  check(checks, "common-no-double-promise", "B1 任一时刻只有一个有效占用；终态无 held 占用",
    svc.entitlements.activeHolds("B1").length === 0
      && Object.values(state.holds).filter((h) => h.entitlementId === "B1").every((h) => ["released", "consumed"].includes(h.status)),
    Object.values(state.holds).filter((h) => h.entitlementId === "B1").map((h) => `${h.holdId}:${h.status}@${h.appointmentId}`).join(", "));

  check(checks, "common-plan-not-rewritten", "发布 L2 与后续判定不回写 L1@v1 已确认内容",
    svc.plans.getVersion("L1@v1").movements.find((m) => m.code === "reach").targetReps === 10
      && svc.plans.getVersion("L1@v1").movements.find((m) => m.code === "balance").targetReps === 6,
    "L1@v1 目标次数仍为 reach=10 / balance=6");

  for (const probe of run.probes) {
    check(checks, `probe-${probe.name.slice(0, 24)}`, `探针通过：${probe.name}（期望 ${probe.expectedCode}，实际 ${probe.actualCode}）`,
      probe.ok, probe.message ?? probe.detail ?? "");
  }

  if (branchIndex === 0) {
    const makeup = state.adjudications["ADJ-A-MAKEUP"];
    const apptMakeup = state.appointments["AP-A-MAKEUP"];
    const movedL2 = state.appointments["AP-B-L2-MOVED"];
    const b2Hold = Object.values(state.holds).find((h) => h.entitlementId === "B2" && h.appointmentId === "AP-B-L2-MOVED");
    const b2Session = state.sessions["S-B2-L2"];
    check(checks, "A-choice-stay", "分支A：患者确认 B1 留 clinic-a 补做，AP-A-ORIG 改约为 AP-A-MAKEUP [24,29] 且 B1 占用迁移",
      run.branchChoice === "stay_at_clinic_a"
        && apptMakeup?.window?.start === 24 && apptMakeup?.window?.end === 29
        && apptMakeup?.entitlementId === "B1"
        && state.appointments["AP-A-ORIG"]?.rescheduledTo === "AP-A-MAKEUP",
      `AP-A-MAKEUP window=${JSON.stringify(apptMakeup?.window)} ent=${apptMakeup?.entitlementId}`);
    check(checks, "A-makeup-adjudicated", "分支A：补做 balance 用新代次 e-gen3 合格片段并由 T-A 确认（ADJ-A-MAKEUP）",
      makeup?.overall === "confirmed" && makeup.decisions[0].movementCode === "balance"
        && makeup.planVersionId === "L1@v1"
        && Object.values(state.segments).some((s) => s.messageId === "MSG-BAL-MAKEUP-E3" && s.quality.usable),
      `makeup=${makeup?.adjudicationId} overall=${makeup?.overall}`);
    check(checks, "A-b-original-window-blocked", "分支A：clinic-b 原窗 [23,28] 对 B1 的开训/占用被拒绝（探针 ENTITLEMENT_HOLD_CONFLICT）",
      run.probes.some((p) => p.name.includes("clinic-b 原窗") && p.ok),
      run.probes.find((p) => p.name.includes("clinic-b 原窗"))?.actualCode);
    check(checks, "A-l2-moved-to-later-window", "分支A：L2 新预约签字改到 [30,34]，t31 由独立权益 B2 受理开训",
      movedL2?.window?.start === 30 && movedL2?.window?.end === 34
        && movedL2?.entitlementId === "B2" && b2Hold?.status === "held"
        && b2Session?.planVersionId === "L2@v1" && b2Session?.status === "running"
        && Object.values(state.redemptions).filter((r) => r.entitlementId === "B2").length === 0,
      `MOVED window=${JSON.stringify(movedL2?.window)} ent=${movedL2?.entitlementId}; B2 hold=${b2Hold?.status}; session=${b2Session?.sessionId}`);
    check(checks, "A-b1-settled-with-reach-and-makeup", "分支A：B1 核销单同时覆盖原 reach 与补做 balance，终态 consumed",
      redemptionsB1[0]?.attestationIds.length === 2
        && state.holds[apptMakeup.holdId]?.status === "consumed"
        && review.entitlement.state === "consumed",
      `redemption=${redemptionsB1[0]?.redemptionId}; hold=${state.holds[apptMakeup?.holdId]?.status}; reviewState=${review.entitlement.state}`);
  } else {
    const transfer = state.transfers["TR-B1-22"];
    const adjL2 = state.adjudications["ADJ-B-L2"];
    const followup = state.appointments["AP-A-FOLLOWUP"];
    const b3Hold = Object.values(state.holds).find((h) => h.entitlementId === "B3" && h.appointmentId === "AP-A-FOLLOWUP");
    const origHold = Object.values(state.holds).find((h) => h.appointmentId === "AP-A-ORIG" && h.entitlementId === "B1");
    const scope = svc.continuation.scope({ sessionId: "S0-L1-ORIG" });
    const balanceItem = scope.pendingItems.find((i) => i.movementCode === "balance");
    check(checks, "B-transfer-three-party", "分支B：结转协议 TR-B1-22 有患者/转出诊所/转入诊所三方回执且可查",
      transfer?.status === "accepted"
        && ["patient", "fromClinic", "toClinic"].every((p) => transfer.receipts.some((r) => r.party === p))
        && transfer.toAppointmentId === "AP-B-L2" && transfer.scopeManifestId === run.manifestId,
      `receipts=${transfer?.receipts.map((r) => r.party).join("/")}; manifest=${transfer?.scopeManifestId}`);
    check(checks, "B-old-hold-released-with-receipts", "分支B：AP-A-ORIG 的 B1 占用凭回执释放，未双占",
      origHold?.status === "released"
        && ["patient", "fromClinic"].every((p) => (origHold.releaseReceipts ?? []).some((r) => r.party === p))
        && state.appointments["AP-A-ORIG"]?.status === "transferred_out",
      `origHold=${origHold?.status}; apptStatus=${state.appointments["AP-A-ORIG"]?.status}`);
    check(checks, "B-b-holds-b1-and-validated", "分支B：B1 占用迁移到 clinic-b AP-B-L2 [23,28]，T-B 确认 L2/overhead",
      state.appointments["AP-B-L2"]?.entitlementId === "B1"
        && state.appointments["AP-B-L2"]?.window?.start === 23
        && adjL2?.therapistId === "T-B" && adjL2.overall === "confirmed"
        && adjL2.planVersionId === "L2@v1",
      `AP-B-L2 ent=${state.appointments["AP-B-L2"]?.entitlementId}; adj=${adjL2?.adjudicationId} by ${adjL2?.therapistId}`);
    check(checks, "B-a-old-window-blocked", "分支B：结转后 clinic-a 旧窗 [24,27] 再占 B1 被拒绝",
      run.probes.some((p) => p.name.includes("clinic-a 旧窗") && p.ok),
      run.probes.find((p) => p.name.includes("clinic-a 旧窗"))?.actualCode);
    check(checks, "B-duplicate-confirmation-rejected", "分支B：另一位治疗师对同预约同范围的第二张确认单被拒",
      run.probes.some((p) => p.name.includes("重复确认") && p.ok),
      run.probes.find((p) => p.name.includes("重复确认"))?.actualCode);
    check(checks, "B-old-residual-rescheduled-and-covered", "分支B：原 L1 余段改约 AP-A-FOLLOWUP [31,34]，由独立 B3 占用（非免费另约）",
      followup?.window?.start === 31 && followup?.window?.end === 34
        && followup?.entitlementId === "B3" && b3Hold?.status === "held"
        && Object.values(state.redemptions).filter((r) => r.entitlementId === "B3").length === 0
        && balanceItem?.reason === "acquisition_unusable",
      `FOLLOWUP window=${JSON.stringify(followup?.window)} ent=${followup?.entitlementId}; B3 hold=${b3Hold?.status}; balanceReason=${balanceItem?.reason}`);
    check(checks, "B-b1-settled-with-reach-and-l2", "分支B：B1 核销单覆盖保留的 reach 与结转后的 L2 确认，终态 consumed",
      redemptionsB1[0]?.attestationIds.length === 2
        && redemptionsB1[0].attestationIds.includes("ADJ-B-L2")
        && review.entitlement.state === "consumed",
      `redemption=${redemptionsB1[0]?.redemptionId}[${redemptionsB1[0]?.attestationIds.join("+")}]`);
    const deskAction = svc.patientStatus("U1").nextActions.some((a) => a.owner === "clinic_desk");
    check(checks, "B-next-owner-clear", "分支B：查询投影的下一步责任人包含调度/诊所（随访待办），五分区齐全",
      deskAction && Array.isArray(svc.patientStatus("U1").pendingScope) && svc.patientStatus("U1").acquisitionFacts.segmentCount > 0,
      `nextActions=${svc.patientStatus("U1").nextActions.map((a) => `${a.owner}:${a.action}`).join(" | ")}`);
  }

  return checks;
}

export function replayBranch(scenario, branchIndex = 0) {
  const branch = scenario.branches[branchIndex];
  if (!branch) failScenario(`分支不存在：${branchIndex}`);
  const svc = buildHandoverService();
  const run = {
    branchIndex,
    branchExpected: branch.expected,
    branchLabel: branchIndex === 0 ? "分支 A：B1 留原诊所补做 + B2 办理新训练" : "分支 B：三方结转 B1 到接续诊所 + 原余段改约由 B3 支持",
    timelineLog: [],
    snapshots: [],
    probes: [],
    duplicateUploads: [],
    branchChoice: null,
    manifestId: null,
  };
  const ctx = { svc, run, scenario, branchIndex };

  for (const tuple of mergeTimeline(scenario, branch)) {
    const kind = tuple[1];
    const handler = handlers[kind];
    if (!handler) {
      addLog(run, tuple[0], kind, `（适配器未映射的事件类型，仅记录）`);
      continue;
    }
    handler(tuple, ctx);
  }

  const settlement = settleBranch(svc, branchIndex);
  runPostSettlementProbes(svc, run, branchIndex);
  const checks = evaluateChecks(scenario, { svc, run, branchIndex, settlement });
  const ok = checks.every((c) => c.ok);
  return { branchIndex, branch, svc, run, settlement, checks, ok };
}

function failScenario(message) {
  throw new DomainError("SCENARIO_ERROR", message);
}

export function replayAll(scenario = loadHandoverScenario()) {
  const results = scenario.branches.map((_, i) => replayBranch(scenario, i));
  return { scenario, results, ok: results.every((r) => r.ok) };
}

function pad(text, width) {
  const s = String(text);
  return s.length >= width ? s : s.padEnd(width);
}

export function renderBranchReport(result) {
  const lines = [];
  const bar = "=".repeat(78);
  lines.push(bar);
  lines.push(`回放 ${result.run.branchLabel}`);
  lines.push(`夹具预期：${result.run.branchExpected}`);
  lines.push(bar);
  lines.push("【时间线办理】");
  for (const e of result.run.timelineLog) {
    lines.push(`  t=${pad(e.at, 3)} ${pad(e.kind, 42)} ${e.summary}`);
  }
  lines.push("");
  lines.push("【规则探针 / 冲突拦截】");
  for (const p of result.run.probes) {
    lines.push(`  ${p.ok ? "✓" : "✗"} ${p.name} -> ${p.actualCode}${p.message && p.ok === false ? `（${p.message}）` : ""}`);
  }
  lines.push("");
  lines.push("【t=27 核销人员资格查询快照】");
  const snap = result.run.snapshots.find((s) => s.at === 27);
  if (snap) {
    const r = snap.entitlement;
    lines.push(`  B1 状态=${r.entitlement.state}；占用=${r.activeHold ? `${r.activeHold.appointmentId}@${r.activeHold.clinicId}` : "无"}；可接新预约=${r.canAcceptNewBooking}`);
    lines.push(`  保住的确认：${r.reviewerAnswers.preservedRights}`);
    lines.push(`  占用是否允许新预约：${r.reviewerAnswers.occupancyAllowsNewBooking}`);
    lines.push(`  重传是否再扣：${r.reviewerAnswers.reuploadChargesAgain}`);
  }
  lines.push("");
  lines.push("【结算】");
  lines.push(`  核销单 ${result.settlement.redemption.redemptionId}，幂等重放=${result.settlement.idempotentReplay}，覆盖确认：${result.settlement.attestationIds.join(" + ")}`);
  lines.push("");
  lines.push("【不变量核对】");
  let pass = 0;
  for (const c of result.checks) {
    if (c.ok) pass += 1;
    lines.push(`  ${c.ok ? "✓" : "✗"} [${c.id}] ${c.desc}${c.detail ? ` —— ${c.detail}` : ""}`);
  }
  lines.push("");
  lines.push(`分支结论：${result.ok ? `PASS（${pass}/${result.checks.length} 项核对通过）` : `FAIL（${pass}/${result.checks.length}）`}`);
  return lines.join("\n");
}

export function renderAllReport(replay) {
  const parts = [];
  for (const result of replay.results) parts.push(renderBranchReport(result));
  parts.push("=".repeat(78));
  parts.push(`整体结论：${replay.ok ? "两个交接分支全部通过" : "存在失败核对项"}`);
  return parts.join("\n\n");
}

/** 供 HTTP API 使用的可序列化摘要。 */
export function summarizeReplay(replay) {
  return {
    ok: replay.ok,
    branches: replay.results.map((r) => ({
      branchIndex: r.branchIndex,
      label: r.run.branchLabel,
      expected: r.run.branchExpected,
      ok: r.ok,
      checks: r.checks,
      probes: r.run.probes,
      timeline: r.run.timelineLog,
      snapshotAt27: (() => {
        const s = r.run.snapshots.find((x) => x.at === 27);
        if (!s) return null;
        return {
          entitlementState: s.entitlement.entitlement.state,
          activeHold: s.entitlement.activeHold,
          canAcceptNewBooking: s.entitlement.canAcceptNewBooking,
          reviewerAnswers: s.entitlement.reviewerAnswers,
        };
      })(),
      redemption: {
        id: r.settlement.redemption.redemptionId,
        attestationIds: r.settlement.attestationIds,
      },
    })),
  };
}
