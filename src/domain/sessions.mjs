// 训练场次生命周期。
// 核心纠正：设备结束录制只把 recordingStatus 置为 ended，绝不把整次训练标为完成；
// 临床状态必须经过治疗师判定。患者可暂停、换绑设备（产生新代次边界），
// 或在治疗师许可下接续剩余部分。

import { fail, toTime, createIdFactory, requireRole } from "../core.mjs";
import { resolvePlanRef } from "./continuation.mjs";

const sessionIdFactory = createIdFactory("sess");
const authIdFactory = createIdFactory("auth");

export class SessionService {
  constructor(store, rulesRegistry) {
    this.store = store;
    this.rules = rulesRegistry;
    this.devices = null; // 由 RehabService 装配
  }

  /**
   * 开始一次训练（业务场次）。方案在开始时固定版本快照；
   * 之后治疗师发布新方案不影响本场次已确认内容。
   */
  start(input) {
    const store = this.store;
    const at = toTime(input.at);
    requireRole(store, input.patientId, "patient");
    const plan = resolvePlanRef(store, input.planId);

    let appointment = null;
    if (input.appointmentId) {
      appointment = store.state.appointments[input.appointmentId];
      if (!appointment) fail("UNKNOWN_APPOINTMENT", `未知预约：${input.appointmentId}`);
      if (appointment.patientId !== input.patientId) {
        fail("VALIDATION_ERROR", "预约与患者不匹配", { appointmentId: input.appointmentId });
      }
    }

    const sessionId = input.sessionId ?? sessionIdFactory();
    if (store.state.sessions[sessionId]) fail("DUPLICATE_SESSION", `训练场次已存在：${sessionId}`);

    const session = {
      sessionId,
      patientId: input.patientId,
      planId: plan.planId,
      planVersionId: plan.planVersionId,
      appointmentId: input.appointmentId ?? null,
      ruleSetId: input.ruleSetId ?? plan.ruleSetId ?? "rehab-handover-v1",
      // 运行态：running | paused | recording_ended | closed
      status: "running",
      // 录制态与临床态分离——录制结束不是临床完成。
      recordingStatus: "recording", // recording | ended
      clinicalStatus: "open", // open | pending_review | adjudicated_confirmed | adjudicated_partial | manual_review
      startedAt: at,
      endedAt: null,
      pauseEvents: [],
      resumeEvents: [],
      bindingHistory: [],
      bindingBoundaries: [],
      activeBindingId: null,
      segmentIds: [],
      painReportIds: [],
      adjudicationIds: [],
      authorizations: [],
      planTransition: input.planTransition ?? null,
      note: input.note ?? null,
      createdAt: at,
    };
    store.state.sessions[sessionId] = session;

    if (input.binding) {
      const binding = this.devices.bindWear({
        ...input.binding,
        patientId: input.patientId,
        sessionId,
        at,
      });
      session.activeBindingId = binding.bindingId;
      session.bindingHistory.push(binding.bindingId);
    }

    if (appointment && ["requested", "scheduled", "confirmed"].includes(appointment.status)) {
      appointment.status = "started";
      appointment.startedAt = at;
      appointment.sessionId = sessionId;
    }

    store.audit("session.started", {
      at,
      actorId: input.patientId,
      sessionId,
      patientId: input.patientId,
      planVersionId: plan.planVersionId,
      appointmentId: session.appointmentId,
    });
    return session;
  }

  pause(sessionId, input = {}) {
    const session = this.require(sessionId);
    if (session.status !== "running") {
      fail("INVALID_SESSION_STATE", `只有进行中的场次可以暂停，当前状态：${session.status}`);
    }
    const at = toTime(input.at);
    session.status = "paused";
    session.pauseEvents.push({ at, reason: input.reason ?? "患者暂停" });
    this.store.audit("session.paused", { at, sessionId, reason: input.reason ?? null });
    return session;
  }

  resume(sessionId, input = {}) {
    const session = this.require(sessionId);
    if (session.status !== "paused") {
      fail("INVALID_SESSION_STATE", `只有暂停中的场次可以恢复，当前状态：${session.status}`);
    }
    const at = toTime(input.at);
    session.status = "running";
    session.resumeEvents.push({ at, note: input.note ?? "患者恢复训练" });
    if (input.binding) this.rebind(sessionId, { ...input.binding, at, reason: "暂停后换绑/重绑" });
    this.store.audit("session.resumed", { at, sessionId });
    return session;
  }

  /**
   * 换绑设备或更换校准代次：关闭旧绑定、开启新绑定，并记录代次边界。
   * 新旧代次的片段各自分组，绝不按时间拼接。
   */
  rebind(sessionId, input) {
    const session = this.require(sessionId);
    const at = toTime(input.at);
    const fromBindingId = session.activeBindingId;
    let fromEpoch = null;
    if (fromBindingId) {
      const old = this.store.state.bindings[fromBindingId];
      fromEpoch = old?.epoch ?? null;
      this.devices.unbindWear(fromBindingId, { at, reason: input.reason ?? "换绑设备/校准代次" });
    }
    const binding = this.devices.bindWear({
      bindingId: input.bindingId,
      deviceId: input.deviceId,
      epoch: input.epoch,
      calibrationGeneration: input.calibrationGeneration,
      placement: input.placement,
      patientId: session.patientId,
      sessionId,
      at,
    });
    session.activeBindingId = binding.bindingId;
    session.bindingHistory.push(binding.bindingId);
    session.bindingBoundaries.push({
      at,
      fromBindingId,
      toBindingId: binding.bindingId,
      fromEpoch,
      toEpoch: binding.epoch,
      epochGroups: [fromEpoch ? `${input.deviceId}::${fromEpoch}` : null, binding.epochGroup].filter(Boolean),
      reason: input.reason ?? "换绑",
    });
    this.store.audit("session.device_rebound", {
      at,
      sessionId,
      fromBindingId,
      toBindingId: binding.bindingId,
      fromEpoch,
      toEpoch: binding.epoch,
      reason: input.reason ?? null,
    });
    return binding;
  }

  /**
   * 设备结束录制（或入口收到结束信号）。
   * 注意：这一步只结束采集，不判定训练是否达成目标。
   */
  endRecording(sessionId, input = {}) {
    const session = this.require(sessionId);
    if (session.recordingStatus === "ended") {
      return session; // 重复结束信号幂等
    }
    const at = toTime(input.at);
    session.recordingStatus = "ended";
    session.status = "recording_ended";
    session.endedAt = at;
    if (session.clinicalStatus === "open") session.clinicalStatus = "pending_review";
    this.store.audit("session.recording_ended", {
      at,
      sessionId,
      segmentCount: session.segmentIds.length,
      note: "录制结束仅表示采集停止，训练有效性待治疗师判定",
    });
    return session;
  }

  /** 治疗师许可患者完成剩余部分（接续的授权凭据）。 */
  authorizeContinuation(input) {
    requireRole(this.store, input.therapistId, "therapist");
    const session = this.require(input.sessionId);
    const at = toTime(input.at);
    const authorization = {
      authorizationId: input.authorizationId ?? authIdFactory(),
      sessionId: session.sessionId,
      patientId: session.patientId,
      therapistId: input.therapistId,
      at,
      scopeMovementCodes: input.scopeMovementCodes ?? [],
      permission: input.permission ?? "complete_remaining",
      conditions: input.conditions ?? [],
      note: input.note ?? null,
      status: "granted",
    };
    this.store.state.authorizations[authorization.authorizationId] = authorization;
    session.authorizations.push(authorization.authorizationId);
    this.store.audit("continuation.authorized", {
      at,
      actorId: input.therapistId,
      authorizationId: authorization.authorizationId,
      sessionId: session.sessionId,
      scopeMovementCodes: authorization.scopeMovementCodes,
    });
    return authorization;
  }

  require(sessionId) {
    const session = this.store.state.sessions[sessionId];
    if (!session) fail("UNKNOWN_SESSION", `未知训练场次：${sessionId}`);
    return session;
  }

  listByPatient(patientId) {
    return Object.values(this.store.state.sessions).filter((s) => s.patientId === patientId);
  }
}

// 从 plans.mjs 导出的纯解析辅助（避免与 PlanService 构造耦合）。
export { resolvePlanRef };
