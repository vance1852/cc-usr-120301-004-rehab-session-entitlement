// 预约与诊所排期。预约确认即占用权益（即使尚未开训）；
// 改约通过“旧预约释放 + 新预约建立”的显式过程完成，并保留回执与链接。

import { fail, toTime, createIdFactory } from "../core.mjs";

const appointmentFactory = createIdFactory("ap");

export class AppointmentService {
  constructor(store, rulesRegistry) {
    this.store = store;
    this.rules = rulesRegistry;
    this.entitlements = null; // 由 RehabService 装配
  }

  registerClinic(input) {
    const clinicId = input.clinicId;
    if (!clinicId) fail("VALIDATION_ERROR", "缺少 clinicId");
    if (this.store.state.clinics[clinicId]) return this.store.state.clinics[clinicId];
    const clinic = { clinicId, name: input.name ?? clinicId, kind: input.kind ?? "clinic", createdAt: toTime(input.at) };
    this.store.state.clinics[clinicId] = clinic;
    this.store.audit("clinic.registered", { at: clinic.createdAt, clinicId, name: clinic.name });
    return clinic;
  }

  /** 登记一条预约/预约请求（不占用权益；coverageStatus=unassigned）。 */
  schedule(input) {
    const store = this.store;
    const at = toTime(input.at);
    if (input.clinicId && !store.state.clinics[input.clinicId]) {
      // 允许直接使用合成诊所 id，但补登记，保证查询完整。
      this.registerClinic({ clinicId: input.clinicId, name: input.clinicId, at });
    }
    if (!store.state.actors[input.patientId]) fail("ACTOR_UNKNOWN", `未知患者：${input.patientId}`);

    const appointmentId = input.appointmentId ?? appointmentFactory();
    if (store.state.appointments[appointmentId]) {
      fail("DUPLICATE_APPOINTMENT", `预约已存在：${appointmentId}`);
    }
    const appointment = {
      appointmentId,
      clinicId: input.clinicId ?? null,
      patientId: input.patientId,
      planId: input.planId ?? null,
      window: Array.isArray(input.window) ? { start: input.window[0], end: input.window[1] } : (input.window ?? null),
      status: input.status ?? "scheduled", // requested | scheduled | confirmed | started | attested_redeemed | rescheduled | cancelled
      coverageStatus: "unassigned", // unassigned | held | consumed
      entitlementId: null,
      holdId: null,
      signature: null,
      confirmedBy: [],
      confirmedAt: null,
      startedAt: null,
      sessionId: null,
      rescheduledFrom: input.rescheduledFrom ?? null,
      rescheduledTo: null,
      transferId: null,
      requestedEntitlementId: input.requestedEntitlementId ?? null,
      scopeRefs: input.scopeRefs ?? [],
      metadata: input.metadata ?? {},
      note: input.note ?? null,
      createdAt: at,
      history: [{ at, action: "scheduled", by: input.actorId ?? input.patientId }],
    };
    store.state.appointments[appointmentId] = appointment;
    store.audit("appointment.scheduled", {
      at,
      appointmentId,
      clinicId: appointment.clinicId,
      patientId: appointment.patientId,
      planId: appointment.planId,
      window: appointment.window,
      status: appointment.status,
    });
    return appointment;
  }

  request(input) {
    return this.schedule({ ...input, status: "requested" });
  }

  /**
   * 确认预约并占用一份权益。占用在确认时立即生效——即使还没开训，
   * 同一份权益也不能再承诺给另一个诊所/预约（由 EntitlementService 强制）。
   */
  confirm(input) {
    const appointment = this.require(input.appointmentId);
    const at = toTime(input.at);
    if (appointment.status === "confirmed" || appointment.status === "started" || appointment.status === "attested_redeemed") {
      fail("APPOINTMENT_ALREADY_CONFIRMED", `预约 ${appointment.appointmentId} 已确认`);
    }
    if (!input.entitlementId) fail("VALIDATION_ERROR", "确认预约必须指定权益 entitlementId");

    const receipts = normalizeReceipts(input.confirmedBy ?? input.receipts ?? []);
    const hold = this.entitlements.createHold({
      entitlementId: input.entitlementId,
      appointmentId: appointment.appointmentId,
      clinicId: appointment.clinicId,
      patientId: appointment.patientId,
      at,
      scope: input.scope ?? "service",
      receipts,
    });

    appointment.status = "confirmed";
    appointment.coverageStatus = "held";
    appointment.entitlementId = input.entitlementId;
    appointment.holdId = hold.holdId;
    appointment.confirmedAt = at;
    appointment.confirmedBy = receipts;
    if (input.signature) appointment.signature = input.signature;
    appointment.history.push({ at, action: "confirmed", entitlementId: input.entitlementId, holdId: hold.holdId });
    this.store.audit("appointment.confirmed", {
      at,
      appointmentId: appointment.appointmentId,
      entitlementId: input.entitlementId,
      holdId: hold.holdId,
      receipts: receipts.map((r) => r.party),
    });
    return appointment;
  }

  markStarted(appointmentId, { at, sessionId } = {}) {
    const appt = this.require(appointmentId);
    appt.status = "started";
    appt.startedAt = toTime(at);
    if (sessionId) appt.sessionId = sessionId;
    appt.history.push({ at: appt.startedAt, action: "started", sessionId });
    return appt;
  }

  /**
   * 改约：新建预约；若旧预约持有权益占用，则凭回执把占用迁移到新预约
   * （先按规则释放旧占用，再对新预约建占用），全过程留痕且不会重复占用。
   */
  reschedule(appointmentId, input) {
    const old = this.require(appointmentId);
    const at = toTime(input.at);
    const receipts = normalizeReceipts(input.receipts ?? (input.signedBy ? [{ party: "patient", actorId: input.signedBy }] : []));

    const next = this.schedule({
      appointmentId: input.newAppointmentId,
      clinicId: input.clinicId ?? old.clinicId,
      patientId: old.patientId,
      planId: input.planId ?? old.planId,
      window: input.window,
      at,
      actorId: input.actorId ?? input.signedBy ?? null,
      rescheduledFrom: old.appointmentId,
      requestedEntitlementId: old.requestedEntitlementId,
      scopeRefs: old.scopeRefs,
      metadata: { ...old.metadata, rescheduleReason: input.reason ?? null },
      note: input.note ?? input.reason ?? null,
      status: input.signedBy ? "requested" : "scheduled",
    });
    if (input.signedBy) {
      next.signature = { by: input.signedBy, at, credential: input.signatureCredential ?? null };
    }

    if (old.holdId && old.entitlementId && input.moveEntitlement !== false) {
      this.entitlements.releaseHold(old.holdId, {
        at,
        reason: `reschedule:${next.appointmentId}:${input.reason ?? "改约"}`,
        receipts,
      });
      const hold = this.entitlements.createHold({
        entitlementId: old.entitlementId,
        appointmentId: next.appointmentId,
        clinicId: next.clinicId,
        patientId: old.patientId,
        at,
        scope: input.scope ?? "rescheduled",
        receipts,
      });
      next.status = "confirmed";
      next.coverageStatus = "held";
      next.entitlementId = old.entitlementId;
      next.holdId = hold.holdId;
      next.confirmedAt = at;
      next.confirmedBy = receipts;
      next.history.push({ at, action: "hold_moved_from", fromAppointmentId: old.appointmentId, holdId: hold.holdId });
    }

    old.status = "rescheduled";
    old.rescheduledTo = next.appointmentId;
    old.history.push({ at, action: "rescheduled_to", toAppointmentId: next.appointmentId, reason: input.reason ?? null });
    this.store.audit("appointment.rescheduled", {
      at,
      fromAppointmentId: old.appointmentId,
      toAppointmentId: next.appointmentId,
      entitlementId: old.entitlementId,
      movedHold: Boolean(old.holdId),
      reason: input.reason ?? null,
    });
    return next;
  }

  cancel(appointmentId, input = {}) {
    const appt = this.require(appointmentId);
    const at = toTime(input.at);
    if (appt.holdId) {
      this.entitlements.releaseHold(appt.holdId, {
        at,
        reason: input.reason ?? "appointment_cancelled",
        receipts: normalizeReceipts(input.receipts ?? [{ party: "patient", actorId: appt.patientId }]),
      });
    }
    appt.status = "cancelled";
    appt.cancelledAt = at;
    appt.history.push({ at, action: "cancelled", reason: input.reason ?? null });
    this.store.audit("appointment.cancelled", { at, appointmentId, reason: input.reason ?? null });
    return appt;
  }

  require(appointmentId) {
    const appt = this.store.state.appointments[appointmentId];
    if (!appt) fail("UNKNOWN_APPOINTMENT", `未知预约：${appointmentId}`);
    return appt;
  }

  listByPatient(patientId) {
    return Object.values(this.store.state.appointments).filter((a) => a.patientId === patientId);
  }
}

/** 回执归一：接受 [{party, actorId}] 或 ["patient:U1"] 或 {patient:'U1'}。 */
export function normalizeReceipts(input) {
  if (!input) return [];
  const list = Array.isArray(input) ? input : [input];
  return list.map((item) => {
    if (typeof item === "string") {
      const [party, actorId] = item.split(":");
      return { party, actorId: actorId ?? null, at: null };
    }
    return { party: item.party ?? item.role ?? null, actorId: item.actorId ?? item.by ?? null, at: item.at ?? null };
  }).filter((r) => r.party);
}
