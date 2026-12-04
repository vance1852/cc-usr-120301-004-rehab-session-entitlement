// RehabService：把方案发布、训练开始、片段上传、暂停接续、判定、预约占用、
// 结转与核销串成一个可继续办理的过程。所有用例都在同一 Store/规则集上协作，
// 并写入追加式审计日志；可内存运行，也可通过 Store 快照落盘。

import { Store } from "./core.mjs";
import { RuleRegistry } from "./domain/rules.mjs";
import { PlanService } from "./domain/plans.mjs";
import { DeviceService, AcquisitionService } from "./domain/devices.mjs";
import { SessionService } from "./domain/sessions.mjs";
import { AdjudicationService } from "./domain/adjudication.mjs";
import { AppointmentService } from "./domain/appointments.mjs";
import { EntitlementService } from "./domain/entitlements.mjs";
import { QueryService } from "./domain/query.mjs";
import { buildContinuationManifest, computePendingScope } from "./domain/continuation.mjs";

export class RehabService {
  constructor({ store, rules } = {}) {
    this.store = store ?? new Store();
    this.rules = rules ?? new RuleRegistry();

    this.actors = {
      register: (input) => this.registerActor(input),
    };
    this.plans = new PlanService(this.store);
    this.devices = new DeviceService(this.store);
    this.acquisition = new AcquisitionService(this.store, this.rules);
    this.sessions = new SessionService(this.store, this.rules);
    this.therapist = new AdjudicationService(this.store, this.rules);
    this.appointments = new AppointmentService(this.store, this.rules);
    this.entitlements = new EntitlementService(this.store, this.rules);
    this.query = new QueryService(this.store, this.rules);

    // 跨服务协作装配。
    this.sessions.devices = this.devices;
    this.appointments.entitlements = this.entitlements;
    this.entitlements.appointments = this.appointments;
    this.acquisition.deviceService = this.devices;

    this.continuation = {
      scope: (input) => computePendingScope(this.store, this.rules, input),
      manifest: (input) => buildContinuationManifest(this.store, this.rules, input),
    };
  }

  registerActor(input) {
    const actorId = input.actorId;
    if (!actorId) throw new Error("actorId 必填");
    if (this.store.state.actors[actorId]) return this.store.state.actors[actorId];
    const actor = {
      actorId,
      role: input.role, // patient | therapist | benefit_reviewer | clinic_desk
      label: input.label ?? actorId,
      clinicId: input.clinicId ?? null,
    };
    this.store.state.actors[actorId] = actor;
    this.store.audit("actor.registered", { at: input.at ?? null, actorId, role: actor.role, clinicId: actor.clinicId });
    return actor;
  }

  registerClinic(input) {
    return this.appointments.registerClinic(input);
  }

  grantEntitlement(input) {
    return this.entitlements.grant(input);
  }

  createTask(input) {
    const task = {
      taskId: input.taskId ?? `task_${Object.keys(this.store.state.tasks).length + 1}`,
      kind: input.kind ?? "generic",
      title: input.title ?? input.kind ?? "待办",
      refType: input.refType ?? null,
      refId: input.refId ?? null,
      sessionId: input.sessionId ?? null,
      patientId: input.patientId ?? null,
      assigneeRole: input.assigneeRole ?? "clinic_desk",
      assigneeId: input.assigneeId ?? null,
      status: "open",
      at: input.at ?? Date.now(),
      detail: input.detail ?? null,
    };
    this.store.state.tasks[task.taskId] = task;
    this.store.audit("task.created", { at: task.at, taskId: task.taskId, kind: task.kind, assigneeRole: task.assigneeRole });
    return task;
  }

  resolveTask(taskId, input) {
    return this.therapist.resolveReviewTask(taskId, input);
  }

  /** 设备消息入口的便捷别名。 */
  ingestMessage(message, options) {
    return this.acquisition.ingestMessage(message, options);
  }

  patientStatus(patientId, options) {
    return this.query.patientStatus(patientId, options);
  }

  reviewEntitlement(entitlementId, options) {
    return this.query.entitlementReview(entitlementId, options);
  }

  auditTrail(filter) {
    return this.query.auditTrail(filter);
  }

  exportState() {
    return this.store.state;
  }

  static fromJSON(text) {
    return new RehabService({ store: Store.fromJSON(text) });
  }
}

export { Store, RuleRegistry };
