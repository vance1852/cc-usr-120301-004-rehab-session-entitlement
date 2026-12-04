// 核心基础设施：领域错误、时间归一、ID 工厂、带审计日志的内存仓库。
// 所有业务模块只通过 Store 读写状态；Store 的 state 是纯 JSON 数据，可快照/落盘/回放。

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export function fail(code, message, details = {}) {
  throw new DomainError(code, message, details);
}

/**
 * 把事件时间归一为可比较的数值。
 * - 数字：合成演练时钟（整数 tick）原样使用；
 * - 字符串：ISO 时间解析为 epoch ms；
 * - Date：getTime()。
 * 同一世界内不要混用两种时钟。
 */
export function toTime(value) {
  if (value === undefined || value === null) return Date.now();
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) fail("VALIDATION_ERROR", `无效时间值：${String(value)}`);
  return parsed;
}

export function requireString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    fail("VALIDATION_ERROR", `缺少必填字符串字段：${field}`);
  }
  return value;
}

export function createIdFactory(prefix) {
  let n = 0;
  return (explicit) => {
    if (explicit !== undefined && explicit !== null && explicit !== "") return explicit;
    n += 1;
    return `${prefix}_${n.toString(36)}`;
  };
}

export function emptyState() {
  return {
    seq: 0,
    actors: {}, // actorId -> { actorId, role, label, clinicId? }
    clinics: {}, // clinicId -> { clinicId, name }
    plans: {}, // planVersionId -> PlanVersion（不可变快照）
    planFamilies: {}, // planId -> { planId, versions: [planVersionId], currentVersionId }
    devices: {}, // deviceId -> Device（含 epochs 校准代次）
    bindings: {}, // bindingId -> WearBinding（佩戴位置/代次/校准）
    wearEvents: {}, // wearEventId -> 佩戴/校准事件
    messages: {}, // messageId -> 原始设备消息去重记录（同一 messageId 只生成一份事实）
    segments: {}, // segmentId -> SegmentFact（采集事实，只增不改）
    sessions: {}, // sessionId -> TrainingSession
    painReports: {}, // painId -> PainReport
    authorizations: {}, // authorizationId -> 治疗师接续许可
    adjudications: {}, // adjudicationId -> TherapistAdjudication
    appointments: {}, // appointmentId -> Appointment
    entitlements: {}, // entitlementId -> Entitlement（疗程权益）
    holds: {}, // holdId -> ReservationHold（预约占用）
    transfers: {}, // transferId -> TransferAgreement（结转协议与回执）
    redemptions: {}, // redemptionId -> Redemption（核销单）
    inquiries: {}, // inquiryId -> 诊所询问/受理线索
    tasks: {}, // taskId -> 待办（人工复核、改约、随访等）
    audit: [], // 追加式审计事件
  };
}

export class Store {
  constructor(state) {
    this.state = state ?? emptyState();
  }

  audit(type, data = {}) {
    const event = { seq: (this.state.seq += 1), type, ...data };
    this.state.audit.push(event);
    return event;
  }

  /** 导出为可 JSON 序列化的纯状态。 */
  exportJSON() {
    return JSON.stringify(this.state, null, 2);
  }

  static fromJSON(text) {
    return new Store(JSON.parse(text));
  }
}

/** 角色校验：治疗师/患者/核销人员/前台等身份空间彼此独立。 */
export function requireRole(store, actorId, role) {
  const actor = store.state.actors[actorId];
  if (!actor) fail("ACTOR_UNKNOWN", `未知办理人：${actorId}`);
  const roles = Array.isArray(role) ? role : [role];
  if (!roles.includes(actor.role)) {
    fail(
      "ROLE_FORBIDDEN",
      `办理人 ${actorId} 的角色是 ${actor.role}，本操作需要 ${roles.join("/")}`,
      { actorId, actualRole: actor.role, requiredRoles: roles },
    );
  }
  return actor;
}
