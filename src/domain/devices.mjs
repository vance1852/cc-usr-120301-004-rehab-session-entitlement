// 传感器身份、佩戴绑定、校准代次，以及设备消息入口。
// 关键边界（见 docs/message-contract.md）：
// - messageId 标识原始设备消息，重复到达只产生一次采集事实；
// - deviceEpoch 是设备代际，换绑/重新校准后不可沿用旧代际序号；
// - 设备上报次数只是观察事实（SegmentFact.repsObserved），不代表治疗有效；
// - 质量不合格的片段仍原样保存，只是不能作为确认/接续依据。

import { DomainError, fail, toTime, createIdFactory } from "../core.mjs";
import { gradeSegmentQuality } from "./rules.mjs";

const deviceIdFactory = createIdFactory("dev");
const bindingIdFactory = createIdFactory("bind");
const segmentIdFactory = createIdFactory("seg");
const painIdFactory = createIdFactory("pain");
const wearEventIdFactory = createIdFactory("wear");

export class DeviceService {
  constructor(store) {
    this.store = store;
  }

  registerDevice(input) {
    const deviceId = requireId(input.deviceId, "deviceId");
    if (this.store.state.devices[deviceId]) fail("DUPLICATE_DEVICE", `设备已注册：${deviceId}`);
    const at = toTime(input.registeredAt ?? input.at);
    const device = {
      deviceId,
      kind: input.kind ?? "motion_sensor",
      label: input.label ?? deviceId,
      registeredAt: at,
      patientId: input.patientId ?? null,
      epochs: {}, // epoch -> { epoch, calibrationGeneration, placement?, calibratedAt, calibrationValid }
    };
    this.store.state.devices[deviceId] = device;
    for (const epoch of input.epochs ?? []) this.registerEpoch({ ...epoch, deviceId, at });
    this.store.audit("device.registered", { at, deviceId, kind: device.kind });
    return device;
  }

  registerEpoch(input) {
    const device = this.requireDevice(input.deviceId);
    const epoch = requireId(input.epoch, "epoch");
    if (device.epochs[epoch]) fail("DUPLICATE_EPOCH", `设备 ${input.deviceId} 的代次已存在：${epoch}`);
    const record = {
      epoch,
      calibrationGeneration: input.calibrationGeneration ?? `cal-${epoch}`,
      placement: input.placement ?? null,
      calibratedAt: toTime(input.calibratedAt ?? input.at),
      calibrationValid: input.calibrationValid ?? true,
    };
    device.epochs[epoch] = record;
    this.store.audit("device.epoch_registered", {
      at: record.calibratedAt,
      deviceId: device.deviceId,
      epoch,
      calibrationGeneration: record.calibrationGeneration,
    });
    return record;
  }

  /** 记录校准丢失/代次失效（例如传感器中途滑脱后校准不可信）。 */
  recordCalibrationLoss(input) {
    const device = this.requireDevice(input.deviceId);
    const epoch = input.epoch ?? Object.keys(device.epochs).at(-1);
    const ep = device.epochs[epoch];
    const at = toTime(input.at);
    if (ep) {
      ep.calibrationValid = false;
      ep.lossAt = at;
      ep.lossReason = input.reason ?? "calibration-loss";
    }
    const event = {
      wearEventId: input.wearEventId ?? wearEventIdFactory(),
      type: "calibration_loss",
      deviceId: device.deviceId,
      epoch,
      at,
      reason: input.reason ?? "calibration-loss",
      note: input.note ?? null,
    };
    this.store.state.wearEvents[event.wearEventId] = event;
    this.store.audit("device.calibration_loss", { at, ...event });
    return event;
  }

  /**
   * 建立一次佩戴绑定：某设备的某校准代次在某位置绑定到患者/训练场次。
   * 换绑设备或重新校准会产生新 binding 与新 epochGroup，片段按代次分组。
   */
  bindWear(input) {
    const store = this.store;
    const device = this.requireDevice(input.deviceId);
    const epoch = requireId(input.epoch, "epoch");
    const at = toTime(input.at);
    const knownEpoch = device.epochs[epoch];
    const bindingId = input.bindingId ?? bindingIdFactory();
    if (store.state.bindings[bindingId]) fail("DUPLICATE_BINDING", `佩戴绑定已存在：${bindingId}`);
    const binding = {
      bindingId,
      deviceId: device.deviceId,
      epoch,
      epochGroup: `${device.deviceId}::${epoch}`,
      calibrationGeneration: input.calibrationGeneration ?? knownEpoch?.calibrationGeneration ?? null,
      placement: input.placement ?? knownEpoch?.placement ?? null,
      patientId: input.patientId ?? null,
      sessionId: input.sessionId ?? null,
      boundAt: at,
      unboundAt: null,
      status: "active",
      slipEvents: [],
    };
    store.state.bindings[bindingId] = binding;
    store.audit("wear.bound", {
      at,
      bindingId,
      deviceId: device.deviceId,
      epoch,
      placement: binding.placement,
      sessionId: binding.sessionId,
    });
    return binding;
  }

  unbindWear(bindingId, { at, reason } = {}) {
    const binding = this.store.state.bindings[bindingId];
    if (!binding) fail("UNKNOWN_BINDING", `未知佩戴绑定：${bindingId}`);
    if (binding.status !== "active") return binding;
    binding.status = "closed";
    binding.unboundAt = toTime(at);
    binding.closeReason = reason ?? null;
    this.store.audit("wear.unbound", { at: binding.unboundAt, bindingId, reason: binding.closeReason });
    return binding;
  }

  recordWearSlip(bindingId, { at, note } = {}) {
    const binding = this.store.state.bindings[bindingId];
    if (!binding) fail("UNKNOWN_BINDING", `未知佩戴绑定：${bindingId}`);
    const event = { at: toTime(at), note: note ?? "传感器滑脱/移位" };
    binding.slipEvents.push(event);
    this.store.audit("wear.slip", { ...event, bindingId });
    return event;
  }

  requireDevice(deviceId) {
    const device = this.store.state.devices[deviceId];
    if (!device) fail("UNKNOWN_DEVICE", `未知设备：${deviceId}`);
    return device;
  }
}

function requireId(value, field) {
  if (typeof value !== "string" || value.trim() === "") fail("VALIDATION_ERROR", `缺少必填字段：${field}`);
  return value;
}

export class AcquisitionService {
  constructor(store, rulesRegistry) {
    this.store = store;
    this.rules = rulesRegistry;
  }

  /**
   * 设备消息入口，兼容 docs/message-contract.md 的封装形状：
   * { envelopeId, messageId, deviceId, deviceEpoch, reportedBy, operation,
   *   sequence, observedAt, receivedAt, payload }
   * 相同 messageId 的重试只记录到达，不生成第二份事实。
   */
  ingestMessage(msg, options = {}) {
    const store = this.store;
    if (!msg || typeof msg !== "object") fail("VALIDATION_ERROR", "消息必须是对象");
    const envelopeId = requireId(msg.envelopeId, "envelopeId");
    const messageId = requireId(msg.messageId, "messageId");
    const deviceId = requireId(msg.deviceId, "deviceId");
    const operation = requireId(msg.operation, "operation");
    if (!store.state.devices[deviceId]) fail("UNKNOWN_DEVICE", `消息引用未知设备：${deviceId}`);

    const receivedAt = toTime(msg.receivedAt ?? msg.observedAt ?? options.at);
    const observedAt = toTime(msg.observedAt ?? msg.receivedAt ?? options.at);

    const prior = store.state.messages[messageId];
    if (prior) {
      if (!prior.envelopeIds.includes(envelopeId)) prior.envelopeIds.push(envelopeId);
      prior.arrivalCount += 1;
      store.audit("message.duplicate_ignored", {
        at: receivedAt,
        messageId,
        envelopeId,
        firstEnvelopeId: prior.firstEnvelopeId,
        arrivalCount: prior.arrivalCount,
      });
      return { duplicate: true, message: prior, segmentId: prior.segmentId ?? null };
    }

    const record = {
      messageId,
      firstEnvelopeId: envelopeId,
      envelopeIds: [envelopeId],
      arrivalCount: 1,
      deviceId,
      deviceEpoch: msg.deviceEpoch ?? null,
      operation,
      reportedBy: msg.reportedBy ?? null,
      sequence: msg.sequence ?? null,
      observedAt,
      receivedAt,
      payload: msg.payload ?? {},
      segmentId: null,
    };
    store.state.messages[messageId] = record;
    store.audit("message.received", {
      at: receivedAt,
      messageId,
      envelopeId,
      deviceId,
      operation,
      observedAt,
    });

    switch (operation) {
      case "motion_segment": {
        const segment = this.segmentFromMessage(record, msg);
        record.segmentId = segment.segmentId;
        return { duplicate: false, message: record, segment };
      }
      case "wear_changed": {
        const out = this.wearChanged(record, msg);
        return { duplicate: false, message: record, wear: out };
      }
      case "pain_reported": {
        const pain = this.painFromMessage(record, msg);
        return { duplicate: false, message: record, pain };
      }
      case "session_started":
      case "session_reviewed":
        // 设备侧的开始/复核标记只是观察事实；业务场次与治疗师判定分别由对应服务办理。
        store.audit(`device.${operation}`, { at: receivedAt, messageId, payload: msg.payload ?? {} });
        return { duplicate: false, message: record, routed: operation };
      default:
        store.audit("message.unrouted_operation", { at: receivedAt, messageId, operation });
        return { duplicate: false, message: record, routed: "unrouted" };
    }
  }

  segmentFromMessage(record, msg) {
    const p = msg.payload ?? {};
    return this.uploadSegment({
      segmentId: p.segmentId,
      sessionId: p.sessionId ?? null,
      messageId: record.messageId,
      sourceEnvelopeId: record.firstEnvelopeId,
      deviceId: record.deviceId,
      deviceEpoch: record.deviceEpoch ?? p.deviceEpoch,
      bindingId: p.bindingId,
      movementCode: p.movementCode ?? p.subject ?? null,
      observedAt: record.observedAt,
      receivedAt: record.receivedAt,
      reps: p.reps ?? p.repsObserved ?? p.reportedReps ?? 0,
      range: p.range ?? (typeof p.rangeDeg === "number" ? { value: p.rangeDeg, unit: "deg" } : null),
      placement: p.placement ?? null,
      quality: p.quality ?? {
        signalQuality: p.qualityScore ?? p.syntheticValue ?? 1,
        wearStable: p.wearStable ?? true,
        calibrationValid: p.calibrationValid ?? true,
      },
      gapFromPrevious: p.gapFromPrevious ?? null,
      assistance: p.assistance ?? null,
      ruleSetId: p.ruleSetId ?? null,
    });
  }

  wearChanged(record, msg) {
    const p = msg.payload ?? {};
    const store = this.store;
    const event = {
      wearEventId: createIdFactory("wear")(),
      type: "wear_changed",
      deviceId: record.deviceId,
      epoch: record.deviceEpoch,
      at: record.receivedAt,
      placement: p.placement ?? null,
      stable: p.stable ?? p.wearStable ?? null,
      slip: p.slip ?? p.qualityHint === "review" ? true : (p.slip ?? false),
      note: p.note ?? null,
    };
    store.state.wearEvents[event.wearEventId] = event;
    if (event.slip && p.bindingId && store.state.bindings[p.bindingId]) {
      const binding = store.state.bindings[p.bindingId];
      binding.slipEvents.push({ at: event.at, note: event.note ?? "wear_changed 报告滑脱" });
    }
    store.audit("wear.changed", { at: event.at, ...event });
    return event;
  }

  painFromMessage(record, msg) {
    const p = msg.payload ?? {};
    return this.reportPain({
      painId: p.painId,
      sessionId: p.sessionId ?? null,
      patientId: p.patientId ?? msg.reportedBy ?? null,
      severity: Number(p.severity ?? p.painLevel ?? 0),
      at: record.observedAt,
      note: p.note ?? "患者报告疼痛",
      sourceMessageId: record.messageId,
    });
  }

  /**
   * 直接登记一条动作片段事实（HTTP/CLI/测试使用）。
   * 片段是只增事实：质量分级、代次分组、缺口标记都在此固化。
   */
  uploadSegment(input) {
    const store = this.store;
    if (!input.movementCode) fail("VALIDATION_ERROR", "片段缺少 movementCode（动作编码）");
    if (!input.deviceId) fail("VALIDATION_ERROR", "片段缺少 deviceId");
    const device = store.state.devices[input.deviceId];
    if (!device) fail("UNKNOWN_DEVICE", `未知设备：${input.deviceId}`);

    let session = null;
    if (input.sessionId) {
      session = store.state.sessions[input.sessionId];
      if (!session) fail("UNKNOWN_SESSION", `未知训练场次：${input.sessionId}`);
    }

    const ruleSetId = input.ruleSetId ?? session?.ruleSetId ?? "rehab-handover-v1";
    const rules = this.rules.get(ruleSetId);
    const at = toTime(input.observedAt ?? input.at);

    let binding = null;
    const bindingId = input.bindingId ?? session?.activeBindingId ?? null;
    if (bindingId) {
      binding = store.state.bindings[bindingId] ?? null;
      if (!binding) fail("UNKNOWN_BINDING", `未知佩戴绑定：${bindingId}`);
    }
    const deviceEpoch = input.deviceEpoch ?? binding?.epoch ?? null;
    const epochGroup = `${input.deviceId}::${deviceEpoch ?? "unknown-epoch"}`;
    const placement = input.placement ?? binding?.placement ?? null;
    const quality = gradeSegmentQuality(input.quality ?? {}, rules);

    const segment = {
      segmentId: input.segmentId ?? segmentIdFactory(),
      sessionId: input.sessionId ?? null,
      messageId: input.messageId ?? null,
      sourceEnvelopeId: input.sourceEnvelopeId ?? null,
      deviceId: input.deviceId,
      deviceEpoch: deviceEpoch,
      epochGroup,
      bindingId: binding?.bindingId ?? null,
      placement,
      movementCode: input.movementCode,
      observedAt: at,
      receivedAt: toTime(input.receivedAt ?? input.at ?? at),
      repsObserved: Number(input.reps ?? 0), // 观察事实：设备报告次数
      rangeObserved: input.range?.value ?? input.range ?? null,
      rangeUnit: input.range?.unit ?? null,
      quality,
      qualityRaw: input.quality ?? {},
      gapFromPrevious: input.gapFromPrevious ?? null, // { missingTicks, gapAfterSegmentId? }
      assistanceObserved: input.assistance ?? null,
      createdAt: toTime(input.createdAt ?? at),
    };

    store.state.segments[segment.segmentId] = segment;
    if (session) {
      if (!session.segmentIds.includes(segment.segmentId)) session.segmentIds.push(segment.segmentId);
    }
    // 若片段经由直接上传登记且带 messageId，也建立去重索引，
    // 使之后同一 messageId 的设备重传在入口被识别为重复。
    if (segment.messageId && !store.state.messages[segment.messageId]) {
      store.state.messages[segment.messageId] = {
        messageId: segment.messageId,
        firstEnvelopeId: segment.sourceEnvelopeId ?? `direct-upload:${segment.segmentId}`,
        envelopeIds: segment.sourceEnvelopeId ? [segment.sourceEnvelopeId] : [],
        arrivalCount: 1,
        deviceId: segment.deviceId,
        deviceEpoch: segment.deviceEpoch,
        operation: "motion_segment",
        reportedBy: null,
        sequence: null,
        observedAt: segment.observedAt,
        receivedAt: segment.receivedAt,
        payload: {},
        segmentId: segment.segmentId,
      };
    }
    store.audit("segment.uploaded", {
      at: segment.receivedAt,
      segmentId: segment.segmentId,
      sessionId: segment.sessionId,
      movementCode: segment.movementCode,
      epochGroup: segment.epochGroup,
      repsObserved: segment.repsObserved,
      qualityGrade: quality.grade,
      usable: quality.usable,
      messageId: segment.messageId,
    });
    return segment;
  }

  reportPain(input) {
    const store = this.store;
    const at = toTime(input.at);
    const pain = {
      painId: input.painId ?? painIdFactory(),
      sessionId: input.sessionId ?? null,
      patientId: input.patientId ?? null,
      severity: Number(input.severity ?? 0),
      at,
      note: input.note ?? null,
      sourceMessageId: input.sourceMessageId ?? null,
      status: "open",
    };
    store.state.painReports[pain.painId] = pain;
    if (pain.sessionId && store.state.sessions[pain.sessionId]) {
      const session = store.state.sessions[pain.sessionId];
      if (!session.painReportIds.includes(pain.painId)) session.painReportIds.push(pain.painId);
    }
    store.audit("pain.reported", { at, painId: pain.painId, sessionId: pain.sessionId, severity: pain.severity });
    return pain;
  }
}

/** 供测试/适配器构造重复消息时判断错误类型。 */
export { DomainError };
