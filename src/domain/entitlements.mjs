// 疗程权益台账：授予、预约占用（hold）、凭回执释放、跨诊所结转、按治疗师确认证明核销。
//
// 不变量：
// 1. 一份权益在任一时刻最多 maxActiveHolds 个有效占用（演练规则为 1），
//    预约确认即占用，即使未开训也不能同时承诺给两边；
// 2. 释放/结转必须满足规则规定的回执方（患者、诊所；结转还要双方诊所）；
// 3. 核销只认治疗师确认单（attestation），同一确认单最多进入一张核销单；
// 4. 核销幂等键重复提交返回同一张核销单；设备片段重传只产生去重事实，不会再扣一次；
// 5. 新权益（B2/B3）是独立台账，与 B1 互不消耗。

import { fail, toTime, createIdFactory, requireRole } from "../core.mjs";
import { normalizeReceipts } from "./appointments.mjs";

const entitlementFactory = createIdFactory("ent");
const holdFactory = createIdFactory("hold");
const transferFactory = createIdFactory("tr");
const redemptionFactory = createIdFactory("rd");

export class EntitlementService {
  constructor(store, rulesRegistry) {
    this.store = store;
    this.rules = rulesRegistry;
    this.appointments = null; // 由 RehabService 装配
  }

  grant(input) {
    const at = toTime(input.at);
    const entitlementId = input.entitlementId ?? entitlementFactory();
    if (this.store.state.entitlements[entitlementId]) {
      fail("DUPLICATE_ENTITLEMENT", `权益已存在：${entitlementId}`);
    }
    const ruleSetId = input.ruleSetId ?? "rehab-handover-v1";
    this.rules.get(ruleSetId); // 尽早校验规则集存在
    const entitlement = {
      entitlementId,
      patientId: input.patientId,
      product: input.product ?? "疗程服务权益",
      ruleSetId,
      grantedUnits: Number(input.units ?? input.grantedUnits ?? 1),
      state: "active", // active | exhausted | closed
      grantedAt: at,
      note: input.note ?? null,
    };
    this.store.state.entitlements[entitlementId] = entitlement;
    this.store.audit("entitlement.granted", {
      at,
      entitlementId,
      patientId: entitlement.patientId,
      ruleSetId,
      grantedUnits: entitlement.grantedUnits,
    });
    return entitlement;
  }

  require(entitlementId) {
    const ent = this.store.state.entitlements[entitlementId];
    if (!ent) fail("UNKNOWN_ENTITLEMENT", `未知疗程权益：${entitlementId}`);
    return ent;
  }

  rulesOf(entitlement) {
    return this.rules.get(entitlement.ruleSetId);
  }

  activeHolds(entitlementId) {
    return Object.values(this.store.state.holds).filter(
      (h) => h.entitlementId === entitlementId && h.status === "held",
    );
  }

  activeHoldFor(entitlementId) {
    return this.activeHolds(entitlementId)[0] ?? null;
  }

  redeemedUnits(entitlementId) {
    return Object.values(this.store.state.redemptions)
      .filter((r) => r.entitlementId === entitlementId && r.status === "redeemed")
      .reduce((sum, r) => sum + Number(r.units ?? 1), 0);
  }

  /** 预约确认时创建占用。 */
  createHold(input) {
    const ent = this.require(input.entitlementId);
    const rules = this.rulesOf(ent);
    const at = toTime(input.at);

    const active = this.activeHolds(ent.entitlementId);
    if (active.length >= rules.entitlement.maxActiveHolds) {
      const current = active[0];
      fail(
        "ENTITLEMENT_HOLD_CONFLICT",
        `权益 ${ent.entitlementId} 已被预约 ${current.appointmentId}（${current.clinicId}）占用，`
          + `在占用释放或核销前不能再为预约 ${input.appointmentId} 创建占用（不得同时承诺两边）`,
        {
          entitlementId: ent.entitlementId,
          activeHoldId: current.holdId,
          activeAppointmentId: current.appointmentId,
          activeClinicId: current.clinicId,
          attemptedAppointmentId: input.appointmentId,
          maxActiveHolds: rules.entitlement.maxActiveHolds,
        },
      );
    }

    const redeemed = this.redeemedUnits(ent.entitlementId);
    if (redeemed >= ent.grantedUnits) {
      fail("ENTITLEMENT_EXHAUSTED", `权益 ${ent.entitlementId} 可用疗程单元已全部核销，不能再占用`, {
        entitlementId: ent.entitlementId,
        grantedUnits: ent.grantedUnits,
        redeemedUnits: redeemed,
      });
    }

    const hold = {
      holdId: input.holdId ?? holdFactory(),
      entitlementId: ent.entitlementId,
      appointmentId: input.appointmentId,
      clinicId: input.clinicId ?? null,
      patientId: ent.patientId,
      scope: input.scope ?? "service", // service | rescheduled | segment_carry
      status: "held", // held | released | consumed
      heldAt: at,
      releasedAt: null,
      consumedAt: null,
      redemptionId: null,
      receipts: normalizeReceipts(input.receipts),
      history: [{ at, action: "held", appointmentId: input.appointmentId }],
    };
    this.store.state.holds[hold.holdId] = hold;
    this.store.audit("entitlement.held", {
      at,
      holdId: hold.holdId,
      entitlementId: ent.entitlementId,
      appointmentId: hold.appointmentId,
      clinicId: hold.clinicId,
      scope: hold.scope,
    });
    return hold;
  }

  /** 释放占用；必须满足规则要求的回执方。 */
  releaseHold(holdId, input = {}) {
    const hold = this.store.state.holds[holdId];
    if (!hold) fail("UNKNOWN_HOLD", `未知权益占用：${holdId}`);
    if (hold.status !== "held") {
      fail("HOLD_NOT_HELD", `占用 ${holdId} 当前状态为 ${hold.status}，不能释放`);
    }
    const ent = this.require(hold.entitlementId);
    const rules = this.rulesOf(ent);
    const receipts = normalizeReceipts(input.receipts ?? hold.receipts);
    this.assertReceipts(receipts, rules.entitlement.releaseReceipts, `释放占用 ${holdId}`);

    const at = toTime(input.at);
    hold.status = "released";
    hold.releasedAt = at;
    hold.releaseReason = input.reason ?? null;
    hold.releaseReceipts = receipts;
    hold.history.push({ at, action: "released", reason: input.reason ?? null });
    const appt = this.store.state.appointments[hold.appointmentId];
    if (appt && appt.coverageStatus === "held") appt.coverageStatus = "unassigned";
    this.store.audit("entitlement.released", {
      at,
      holdId,
      entitlementId: hold.entitlementId,
      appointmentId: hold.appointmentId,
      reason: input.reason ?? null,
      receiptParties: receipts.map((r) => r.party),
    });
    return hold;
  }

  /**
   * 跨诊所/跨方案分段结转：
   * 校验规则与回执 → 记录结转协议（所有接受单可查）→ 释放旧占用 → 在转入预约上建新占用。
   * 已确认的原动作记录保持不动，作为结转范围依据与保留权益证据。
   */
  transfer(input) {
    const store = this.store;
    const at = toTime(input.at);
    const ent = this.require(input.entitlementId);
    const rules = this.rulesOf(ent);
    if (!rules.entitlement.allowTransfer) {
      fail("TRANSFER_RULE_DENIED", `权益规则 ${ent.ruleSetId} 不允许跨诊所结转`, { ruleSetId: ent.ruleSetId });
    }

    const receipts = normalizeReceipts(input.receipts);
    this.assertReceipts(receipts, rules.entitlement.transferReceipts, "结转");

    const hold = input.fromAppointmentId
      ? Object.values(store.state.holds).find(
          (h) => h.appointmentId === input.fromAppointmentId && h.entitlementId === ent.entitlementId && h.status === "held",
        )
      : this.activeHoldFor(ent.entitlementId);
    if (!hold) fail("NO_ACTIVE_HOLD_TO_TRANSFER", `权益 ${ent.entitlementId} 没有可结转的有效占用`);

    const transferId = input.transferId ?? transferFactory();
    const transfer = {
      transferId,
      entitlementId: ent.entitlementId,
      ruleSetId: ent.ruleSetId,
      status: "accepted",
      at,
      fromHoldId: hold.holdId,
      fromAppointmentId: hold.appointmentId,
      fromClinicId: input.fromClinicId ?? hold.clinicId,
      toClinicId: input.toClinicId,
      toAppointmentId: input.toAppointmentId ?? null,
      planId: input.planId ?? null,
      window: input.window ? { start: input.window[0], end: input.window[1] } : null,
      receipts,
      scopeManifestId: input.scopeManifestId ?? null,
      ruleChecks: {
        oneActiveUse: rules.entitlement.maxActiveHolds,
        remainingUnits: ent.grantedUnits - this.redeemedUnits(ent.entitlementId),
        receiptRequirement: rules.entitlement.transferReceipts,
        scopeBasisProvided: Boolean(input.scopeManifestId),
      },
      note: input.note ?? null,
    };
    store.state.transfers[transferId] = transfer;
    store.audit("entitlement.transfer_accepted", {
      at,
      transferId,
      entitlementId: ent.entitlementId,
      fromClinicId: transfer.fromClinicId,
      toClinicId: transfer.toClinicId,
      fromAppointmentId: transfer.fromAppointmentId,
      receiptParties: receipts.map((r) => r.party),
      scopeManifestId: transfer.scopeManifestId,
    });

    // 释放旧占用（结转回执已包含患者与转出诊所，满足释放回执要求）。
    this.releaseHold(hold.holdId, { at, reason: `transfer:${transferId}`, receipts });
    const oldAppointment = store.state.appointments[hold.appointmentId];
    if (oldAppointment) {
      oldAppointment.status = "transferred_out";
      oldAppointment.history.push({ at, action: "transferred_out", transferId });
    }

    let appointment;
    if (input.toAppointmentId && store.state.appointments[input.toAppointmentId]) {
      appointment = store.state.appointments[input.toAppointmentId];
    } else {
      appointment = this.appointments.schedule({
        appointmentId: input.toAppointmentId,
        clinicId: input.toClinicId,
        patientId: ent.patientId,
        planId: input.planId,
        window: input.window,
        at,
        actorId: receipts.find((r) => r.party === "patient")?.actorId ?? ent.patientId,
        note: `结转预约（来自 ${transfer.fromClinicId}）`,
      });
    }
    appointment.transferId = transferId;

    const newHold = this.createHold({
      entitlementId: ent.entitlementId,
      appointmentId: appointment.appointmentId,
      clinicId: appointment.clinicId,
      patientId: ent.patientId,
      at,
      scope: "segment_carry",
      receipts,
    });
    appointment.status = "confirmed";
    appointment.coverageStatus = "held";
    appointment.entitlementId = ent.entitlementId;
    appointment.holdId = newHold.holdId;
    appointment.confirmedAt = at;
    appointment.confirmedBy = receipts;
    appointment.history.push({ at, action: "confirmed_via_transfer", transferId, holdId: newHold.holdId });

    transfer.toHoldId = newHold.holdId;
    transfer.toAppointmentId = appointment.appointmentId;
    store.audit("entitlement.transfer_hold_created", {
      at,
      transferId,
      toAppointmentId: appointment.appointmentId,
      toHoldId: newHold.holdId,
    });
    return { transfer, oldHold: hold, newHold, appointment };
  }

  /**
   * 核销：核销人员依据治疗师确认单办理。幂等键重复返回原单；
   * 同一张确认单不能进入第二张核销单（重传/重放不会再扣一次）。
   */
  redeem(input) {
    const store = this.store;
    const at = toTime(input.at);
    requireRole(store, input.reviewerId, "benefit_reviewer");
    const ent = this.require(input.entitlementId);

    const attestationIds = [...new Set(input.attestationIds ?? [])];
    if (attestationIds.length === 0) fail("VALIDATION_ERROR", "核销必须引用至少一张治疗师确认单");

    const idempotencyKey = input.idempotencyKey
      ?? `redeem:${ent.entitlementId}:${[...attestationIds].sort().join("|")}`;
    const replay = Object.values(store.state.redemptions).find((r) => r.idempotencyKey === idempotencyKey);
    if (replay) {
      store.audit("entitlement.redeem_idempotent_replay", {
        at,
        redemptionId: replay.redemptionId,
        idempotencyKey,
      });
      return { redemption: replay, idempotentReplay: true };
    }

    for (const adjId of attestationIds) {
      const adj = store.state.adjudications[adjId];
      if (!adj) fail("ATTESTATION_NOT_FOUND", `核销引用的治疗师确认单不存在：${adjId}`);
      if (adj.overall !== "confirmed") {
        fail(
          "ATTESTATION_NOT_CONFIRMED",
          `确认单 ${adjId} 的总体结论是 ${adj.overall}，只有治疗师确认达成的有效训练才能核销`,
          { adjudicationId: adjId, overall: adj.overall },
        );
      }
      const already = Object.values(store.state.redemptions).find((r) => r.attestationIds.includes(adjId));
      if (already) {
        fail(
          "ATTESTATION_ALREADY_REDEEMED",
          `确认单 ${adjId} 已在核销单 ${already.redemptionId} 中核销，重新上传/重放不会再次扣费`,
          { existingRedemptionId: already.redemptionId, adjudicationId: adjId },
        );
      }
    }

    const units = Number(input.units ?? 1);
    const consumed = this.redeemedUnits(ent.entitlementId);
    if (consumed + units > ent.grantedUnits) {
      fail("ENTITLEMENT_EXHAUSTED", `权益 ${ent.entitlementId} 疗程单元不足：授予 ${ent.grantedUnits}，已核销 ${consumed}，本次申请 ${units}`);
    }

    const redemption = {
      redemptionId: input.redemptionId ?? redemptionFactory(),
      idempotencyKey,
      entitlementId: ent.entitlementId,
      reviewerId: input.reviewerId,
      at,
      attestationIds,
      units,
      status: "redeemed",
      note: input.note ?? null,
    };
    store.state.redemptions[redemption.redemptionId] = redemption;

    // 把相关预约上的有效占用转为已核销。
    for (const adjId of attestationIds) {
      const adj = store.state.adjudications[adjId];
      const appt = adj.appointmentId ? store.state.appointments[adj.appointmentId] : null;
      if (appt?.holdId) {
        const hold = store.state.holds[appt.holdId];
        if (hold && hold.status === "held") {
          hold.status = "consumed";
          hold.consumedAt = at;
          hold.redemptionId = redemption.redemptionId;
          hold.history.push({ at, action: "consumed", redemptionId: redemption.redemptionId });
        }
        if (appt.status === "confirmed" || appt.status === "started") {
          appt.status = "attested_redeemed";
          appt.coverageStatus = "consumed";
        }
      }
    }

    if (this.redeemedUnits(ent.entitlementId) >= ent.grantedUnits) ent.state = "exhausted";
    store.audit("entitlement.redeemed", {
      at,
      actorId: input.reviewerId,
      redemptionId: redemption.redemptionId,
      entitlementId: ent.entitlementId,
      attestationIds,
      units,
      idempotencyKey,
    });
    return { redemption, idempotentReplay: false };
  }

  assertReceipts(receipts, requiredParties, context) {
    const present = new Set(receipts.map((r) => r.party));
    // 结转场景下转出诊所回执（fromClinic）同时满足通用的“诊所”释放回执要求。
    const aliases = { clinic: ["clinic", "fromClinic"] };
    const missing = requiredParties.filter((p) => {
      const accepted = aliases[p] ?? [p];
      return !accepted.some((party) => present.has(party));
    });
    if (missing.length > 0) {
      fail(
        "RECEIPTS_REQUIRED",
        `${context} 缺少必要回执方：${missing.join("、")}（需要 ${requiredParties.join("/")}）`,
        { required: requiredParties, present: [...present], missing },
      );
    }
  }
}
