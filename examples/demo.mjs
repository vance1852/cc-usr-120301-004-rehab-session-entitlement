// 端到端演示：换用另一套动作（踝背屈/肩外展/坐站）、另一套设备代次与
// 更严格的权益/质量规则（rehab-flex-v2），走完
// 方案发布 → 预约占用 → 开训 → 片段上传 → 暂停/换绑代次 → 滑脱坏片段留痕 →
// 疼痛转人工复核 → 复核后补做确认 → 核销幂等 → 五分区查询。
//
// 运行：npm run demo   （零第三方依赖，全部为本地合成数据）

import assert from "node:assert/strict";
import { RehabService } from "../src/service.mjs";
import { gradeSegmentQuality, assertSameEpochGroup } from "../src/domain/rules.mjs";

const svc = new RehabService();
const log = (title, ...lines) => {
  console.log(`\n── ${title} ──`);
  for (const line of lines) console.log(line);
};

// 1) 角色与诊所
svc.registerActor({ actorId: "P1", role: "patient", label: "合成患者 林某" });
svc.registerActor({ actorId: "TH1", role: "therapist", clinicId: "C1", label: "治疗师 周" });
svc.registerActor({ actorId: "RV1", role: "benefit_reviewer", label: "核销员 吴" });
svc.registerActor({ actorId: "DK1", role: "clinic_desk", label: "调度" });
svc.registerClinic({ clinicId: "C1", name: "社区康复站" });

// 2) 第二套动作方案（与交接场景的 reach/balance/L1/L2 完全不同），绑定严格规则集
const plan = svc.plans.publish({
  planId: "P-ALT",
  version: "v1",
  publishedBy: "TH1",
  at: 100,
  title: "下肢踝与上肢肩功能恢复方案（alt-rules-v2）",
  ruleSetId: "rehab-flex-v2",
  movements: [
    { code: "ankle-dorsi", name: "踝背屈", independent: true, requiredPlacement: "right_ankle", targetReps: 15, range: { min: 15, max: 30, unit: "deg" } },
    { code: "shoulder-abduct", name: "肩外展", independent: true, requiredPlacement: "left_wrist", targetReps: 12, range: { min: 90, max: 160, unit: "deg" } },
    { code: "sit-stand", name: "坐站转移", independent: false, requiredPlacement: "right_ankle", targetReps: 8 },
  ],
  stages: [{ id: "stage-alt-1", name: "功能恢复阶段", movementCodes: ["ankle-dorsi", "shoulder-abduct", "sit-stand"] }],
  assistance: { allowed: ["none", "verbal_guidance"] },
  continuation: { onlyIndependentMovements: true, requireTherapistAuthorization: true },
});
log("① 方案发布", `版本 ${plan.planVersionId}，动作 ${plan.movements.map((m) => `${m.code}(独立=${m.independent},目标${m.targetReps}次)`).join("；")}`);

// 3) 设备与校准代次
svc.devices.registerDevice({ deviceId: "D-ANKLE", kind: "ankle_motion_sensor", label: "踝部传感器", registeredAt: 90, epochs: [{ epoch: "a1", calibrationGeneration: "cal-A-01", placement: "right_ankle", calibratedAt: 90 }] });
svc.devices.registerDevice({ deviceId: "D-WRIST", kind: "wrist_motion_sensor", label: "腕部传感器", registeredAt: 90, epochs: [{ epoch: "w1", calibrationGeneration: "cal-W-01", placement: "left_wrist", calibratedAt: 90 }] });
svc.devices.registerEpoch({ deviceId: "D-ANKLE", epoch: "a2", calibrationGeneration: "cal-A-02-recal", placement: "right_ankle", calibratedAt: 108 });

// 4) 权益与预约：确认即占用
svc.grantEntitlement({ entitlementId: "E-ALT", patientId: "P1", ruleSetId: "rehab-flex-v2", product: "弹性康复疗程 E-ALT", units: 1, at: 99 });
svc.appointments.schedule({ appointmentId: "AP-ALT-1", clinicId: "C1", patientId: "P1", planId: "P-ALT", window: [100, 130], at: 100 });
svc.appointments.confirm({
  appointmentId: "AP-ALT-1", entitlementId: "E-ALT", at: 100,
  confirmedBy: [{ party: "patient", actorId: "P1" }, { party: "clinic", actorId: "TH1" }],
});
const review0 = svc.reviewEntitlement("E-ALT", { at: 100 });
assert.equal(review0.canAcceptNewBooking, false, "确认后权益必须被占用");
log("② 预约确认占用", `AP-ALT-1 窗口[100,130] 占用 E-ALT（hold=${review0.activeHold.holdId}）；此时即使未开训也不能承诺第二家`);

// 5) 开训 + 合格片段（设备次数只是事实）
const s1 = svc.sessions.start({
  sessionId: "S-ALT-1", patientId: "P1", planId: "P-ALT", appointmentId: "AP-ALT-1", at: 101,
  binding: { bindingId: "B-A1", deviceId: "D-ANKLE", epoch: "a1", placement: "right_ankle" },
});
const segAnkle1 = svc.acquisition.uploadSegment({
  segmentId: "SEG-ANKLE-A1", sessionId: "S-ALT-1", messageId: "MSG-ALT-ANKLE-1",
  deviceId: "D-ANKLE", deviceEpoch: "a1", movementCode: "ankle-dorsi",
  observedAt: 102, reps: 16, range: { value: 22, unit: "deg" },
  quality: { signalQuality: 0.97, wearStable: true, calibrationValid: true },
});
log("③ 采集事实", `踝背屈片段 ${segAnkle1.segmentId}：设备报告 ${segAnkle1.repsObserved} 次、范围 ${segAnkle1.rangeObserved}°，质量=${segAnkle1.quality.grade}（次数不等于达标确认）`);

// 6) 暂停 → 换校准代次恢复
svc.sessions.pause("S-ALT-1", { at: 105, reason: "患者反馈绑带松动，暂停调整" });
svc.sessions.resume("S-ALT-1", {
  at: 108,
  binding: { bindingId: "B-A2", deviceId: "D-ANKLE", epoch: "a2", calibrationGeneration: "cal-A-02-recal", placement: "right_ankle", reason: "重新校准后换绑" },
});
const segAnkle2 = svc.acquisition.uploadSegment({
  segmentId: "SEG-ANKLE-A2", sessionId: "S-ALT-1", deviceId: "D-ANKLE", deviceEpoch: "a2",
  movementCode: "ankle-dorsi", observedAt: 110, reps: 15, range: { value: 20, unit: "deg" },
  quality: { signalQuality: 0.92, wearStable: true, calibrationValid: true },
});
let crossEpochBlocked = false;
try {
  assertSameEpochGroup([segAnkle1, segAnkle2], svc.rules.get("rehab-flex-v2"));
} catch (err) {
  crossEpochBlocked = err.code === "CROSS_EPOCH_MERGE_FORBIDDEN";
}
assert.ok(crossEpochBlocked, "跨代次拼接必须被拒绝");
log("④ 暂停/换绑与代次边界", `暂停后换绑到新校准代次 a2（边界已留痕）；a1/a2 两段次数不得拼接 → 拦截器=${crossEpochBlocked ? "CROSS_EPOCH_MERGE_FORBIDDEN" : "未拦截(异常)"}`);

// 7) 腕部动作 + 滑脱坏片段（事实保留、不可作依据）+ 网络缺口
svc.sessions.rebind("S-ALT-1", { bindingId: "B-W1", deviceId: "D-WRIST", epoch: "w1", placement: "left_wrist", at: 111, reason: "切换到肩外展" });
const segShoulder = svc.acquisition.uploadSegment({
  segmentId: "SEG-SH-1", sessionId: "S-ALT-1", messageId: "MSG-ALT-SH-1", deviceId: "D-WRIST", deviceEpoch: "w1",
  movementCode: "shoulder-abduct", observedAt: 112, reps: 12, range: { value: 128, unit: "deg" },
  quality: { signalQuality: 0.96, wearStable: true, calibrationValid: true },
});
const segSlip = svc.acquisition.uploadSegment({
  segmentId: "SEG-SH-SLIP", sessionId: "S-ALT-1", deviceId: "D-WRIST", deviceEpoch: "w1",
  movementCode: "shoulder-abduct", observedAt: 115, reps: 9,
  quality: { signalQuality: 0.41, wearStable: false, calibrationValid: true },
  gapFromPrevious: { missingTicks: 6, reason: "network-gap-and-slip" },
});
svc.devices.recordWearSlip("B-W1", { at: 115, note: "肩传感器中途滑脱" });
log("⑤ 滑脱与缺口", `合格肩段 ${segShoulder.segmentId} 保留；滑脱片段 ${segSlip.segmentId} 仍入库但质量=${segSlip.quality.grade}（${segSlip.quality.reasons.join("；")}）；网络缺口不作废此前合格片段`);

// 8) 疼痛记录 → 整单人工复核（flex 阈值 3，疼痛 5）
svc.acquisition.reportPain({ painId: "PAIN-1", sessionId: "S-ALT-1", patientId: "P1", severity: 5, at: 118, note: "肩外展时疼痛加重" });
svc.sessions.endRecording("S-ALT-1", { at: 120 });
const adjPain = svc.therapist.adjudicate({
  adjudicationId: "ADJ-PAIN", sessionId: "S-ALT-1", therapistId: "TH1", at: 121,
  decisions: [
    { movementCode: "ankle-dorsi", verdict: "confirmed", segmentIds: ["SEG-ANKLE-A1"], assistanceUsed: "none" },
    { movementCode: "shoulder-abduct", verdict: "confirmed", segmentIds: ["SEG-SH-1"], assistanceUsed: "verbal_guidance" },
  ],
});
assert.equal(adjPain.overall, "manual_review");
log("⑥ 疼痛转人工复核", `即使片段事实达标，疼痛评分 5 ≥ 阈值 3，判定单 ${adjPain.adjudicationId} 总体=${adjPain.overall}，生成复核待办 ${adjPain.reviewTaskId}`);

// 9) 复核关闭 → 安排补做场次（干净采集）→ 治疗师确认
svc.resolveTask(adjPain.reviewTaskId, { actorId: "TH1", at: 125, resolution: "resolved", note: "疼痛为一过性，调整辅助与幅度后安排补做" });
const s2 = svc.sessions.start({ sessionId: "S-ALT-REDO", patientId: "P1", planId: "P-ALT", appointmentId: "AP-ALT-1", at: 126, binding: { bindingId: "B-A3", deviceId: "D-ANKLE", epoch: "a2", placement: "right_ankle" } });
const redoAnkle = svc.acquisition.uploadSegment({
  segmentId: "SEG-REDO-ANKLE", sessionId: "S-ALT-REDO", messageId: "MSG-ALT-REDO-ANKLE", deviceId: "D-ANKLE", deviceEpoch: "a2",
  movementCode: "ankle-dorsi", observedAt: 127, reps: 16, range: { value: 24, unit: "deg" }, quality: { signalQuality: 0.98, wearStable: true, calibrationValid: true },
});
svc.sessions.rebind("S-ALT-REDO", { bindingId: "B-W2", deviceId: "D-WRIST", epoch: "w1", placement: "left_wrist", at: 127 });
const redoShoulder = svc.acquisition.uploadSegment({
  segmentId: "SEG-REDO-SH", sessionId: "S-ALT-REDO", messageId: "MSG-ALT-REDO-SH", deviceId: "D-WRIST", deviceEpoch: "w1",
  movementCode: "shoulder-abduct", observedAt: 128, reps: 13, range: { value: 140, unit: "deg" }, quality: { signalQuality: 0.99, wearStable: true, calibrationValid: true },
});
const redoSitStand = svc.acquisition.uploadSegment({
  segmentId: "SEG-REDO-SS", sessionId: "S-ALT-REDO", messageId: "MSG-ALT-REDO-SS", deviceId: "D-ANKLE", deviceEpoch: "a2",
  movementCode: "sit-stand", observedAt: 129, reps: 8, quality: { signalQuality: 0.94, wearStable: true, calibrationValid: true },
});
svc.sessions.endRecording("S-ALT-REDO", { at: 129 });
const adjRedo = svc.therapist.adjudicate({
  adjudicationId: "ADJ-REDO", sessionId: "S-ALT-REDO", appointmentId: "AP-ALT-1", scopeKey: "redo-stage",
  therapistId: "TH1", at: 130,
  decisions: [
    { movementCode: "ankle-dorsi", verdict: "confirmed", segmentIds: [redoAnkle.segmentId], assistanceUsed: "none" },
    { movementCode: "shoulder-abduct", verdict: "confirmed", segmentIds: [redoShoulder.segmentId], assistanceUsed: "verbal_guidance" },
    { movementCode: "sit-stand", verdict: "confirmed", segmentIds: [redoSitStand.segmentId], assistanceUsed: "verbal_guidance" },
  ],
});
assert.equal(adjRedo.overall, "confirmed");
log("⑦ 复核后补做确认", `补做场次 ${s2.sessionId} 三个动作（含联动动作 sit-stand）均由 TH1 确认（${adjRedo.adjudicationId}）；待补范围引擎核对方案与事实后全部闭合`);

// 10) 核销一次；重传旧段 + 重复核销都不会再扣
const redeem1 = svc.entitlements.redeem({ redemptionId: "RD-ALT-1", entitlementId: "E-ALT", attestationIds: ["ADJ-REDO"], reviewerId: "RV1", at: 131, idempotencyKey: "E-ALT-settle-1" });
const reupload = svc.ingestMessage({
  envelopeId: "ENV-ALT-REUPLOAD", messageId: "MSG-ALT-ANKLE-1", deviceId: "D-ANKLE", deviceEpoch: "a1",
  reportedBy: "device", operation: "motion_segment", sequence: 99, observedAt: 132, receivedAt: 132,
  payload: { movementCode: "ankle-dorsi", reps: 16, rangeDeg: 22, quality: { signalQuality: 0.97, wearStable: true, calibrationValid: true } },
});
const redeemAgain = svc.entitlements.redeem({ entitlementId: "E-ALT", attestationIds: ["ADJ-REDO"], reviewerId: "RV1", at: 133, idempotencyKey: "E-ALT-settle-1" });
assert.equal(reupload.duplicate, true);
assert.equal(redeemAgain.idempotentReplay, true);
assert.equal(Object.values(svc.store.state.redemptions).filter((r) => r.entitlementId === "E-ALT").length, 1);
log("⑧ 核销与防重复", `核销单 ${redeem1.redemption.redemptionId}；旧段重传 duplicate=${reupload.duplicate}；同键重复核销返回 ${redeemAgain.redemption.redemptionId}（幂等）`);

// 11) 规则可替换性的直接证据：0.7 质量分在两套规则下分级不同
const q07 = { signalQuality: 0.7, wearStable: true, calibrationValid: true };
const gHandover = gradeSegmentQuality(q07, svc.rules.get("rehab-handover-v1"));
const gFlex = gradeSegmentQuality(q07, svc.rules.get("rehab-flex-v2"));
assert.equal(gHandover.usable, true);
assert.equal(gFlex.usable, false);
log("⑨ 规则集可替换", `同一 0.70 质量片段：handover-v1 分级=${gHandover.grade}(usable=${gHandover.usable})；flex-v2 分级=${gFlex.grade}(usable=${gFlex.usable}, ${gFlex.reasons.join("；")})`);

// 12) 五分区统一查询
const status = svc.patientStatus("P1", { at: 133 });
const review = svc.reviewEntitlement("E-ALT", { at: 133 });
assert.ok(status.acquisitionFacts.segmentCount >= 5);
assert.ok(status.therapeuticValidity.confirmedMovements.length >= 2);
assert.ok(Array.isArray(status.pendingScope));
assert.equal(review.entitlement.state, "consumed");
assert.equal(review.reuploadAssessment.wouldChargeAgain, false);
log("⑩ 核销人员查询（五分区稳定区分）",
  `采集事实：片段 ${status.acquisitionFacts.segmentCount} 条（可用 ${status.acquisitionFacts.usableSegmentCount}/不可用 ${status.acquisitionFacts.unusableSegmentCount}），去重忽略 ${status.acquisitionFacts.duplicateFactsIgnored} 次，代次组 ${status.acquisitionFacts.epochGroups.join("、")}`,
  `治疗有效性：判定单 ${status.therapeuticValidity.adjudicationCount} 张，确认动作 ${status.therapeuticValidity.confirmedMovements.map((c) => `${c.movementCode}@${c.adjudicationId}`).join("、")}；人工复核队列 ${status.therapeuticValidity.manualReviewQueue.length} 条（已处理）`,
  `待补范围：${status.pendingScope.map((s) => `${s.sessionId}:${s.pendingItems.map((i) => i.movementCode + "(" + i.continuationMode + ")").join("/") || "全部确认"}`).join("；")}`,
  `权益 E-ALT：state=${review.entitlement.state}，授予 ${review.entitlement.grantedUnits} 已核销 ${review.entitlement.redeemedUnits}，活跃占用=${review.activeHold ? review.activeHold.appointmentId : "无"}`,
  `核销三问：${review.reviewerAnswers.preservedRights} | ${review.reviewerAnswers.occupancyAllowsNewBooking} | ${review.reviewerAnswers.reuploadChargesAgain}`,
  `下一步责任人：${[...new Set(status.nextActions.map((a) => `${a.owner}:${a.action}`))].join("；") || "无待办"}`);

console.log("\n✅ 演示完成：方案/采集/判定/权益已连成可继续办理的过程，且规则替换后查询五分区结构不变。");
