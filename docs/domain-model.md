# 领域模型与办理规则

本文说明 `src/domain/` 与 `src/service.mjs` 的实体、状态机和不变量。所有时间在领域内是可比较数值：合成演练使用整数 tick（如交接夹具的 `at`），HTTP/CLI 默认使用 epoch ms（ISO 字符串会被归一）。

## 1. 身份空间

- `actorId`：办理人，角色 `patient | therapist | benefit_reviewer | clinic_desk`，可带 `clinicId`。角色校验由 `requireRole` 执行。
- `clinicId`：机构/诊所。
- `deviceId` + `deviceEpoch`：设备与其校准代次；`epochGroup = ${deviceId}::${deviceEpoch}` 是片段分组与跨代次防护的键。
- `bindingId`：一次佩戴绑定（设备 × 代次 × 佩戴位置 × 患者 × 场次），换绑/重校准产生新绑定与代次边界。
- `messageId`：原始设备消息标识，去重键；`envelopeId` 是一次接收封装，可重复。
- `planId` / `planVersionId`：方案族与不可变版本（默认 `${planId}@${version}`）。
- `entitlementId` / `holdId` / `redemptionId` / `transferId`：疗程权益、预约占用、核销单、结转协议。

这些身份互不通用；消息引用未知设备、判定引用未知片段/预约都会报错。

## 2. 实体与事实分层

```
PlanVersion (不可变)
  └─ movements[]: { code, name, independent, requiredPlacement, targetReps, range{min,max,unit} }
  └─ stages[]: { id, name, movementCodes[] }
  └─ assistance.allowed[] / continuation policy

Device ── epochs{ epoch: { calibrationGeneration, placement, calibrationValid } }
WearBinding (active|closed) ── 1 ── * SegmentFact
PainReport ── attached to Session

TrainingSession
  status: running ⇄ paused → recording_ended → closed
  recordingStatus: recording | ended        # 设备录制态
  clinicalStatus: open | pending_review | adjudicated_confirmed | adjudicated_partial | manual_review
  segmentIds[] / painReportIds[] / adjudicationIds[] / authorizations[] / bindingBoundaries[]

SegmentFact (只增)
  { segmentId, sessionId, messageId, deviceId, deviceEpoch, epochGroup, bindingId, placement,
    movementCode, observedAt, receivedAt, repsObserved, rangeObserved,
    quality: { score, grade: good|usable|unusable, usable, reasons[] }, gapFromPrevious }
  设备次数 = repsObserved，是观察事实。

Adjudication (治疗师判定，冻结在 planVersionId)
  { adjudicationId, sessionId, appointmentId, scopeKey, therapistId, at,
    overall: confirmed | partially_valid | needs_redo | manual_review,
    decisions[]: { movementCode, verdict, segmentIds[], assistanceUsed, confirmedReps,
                   factCheck{ meetsTarget, meetsReps, meetsRange, rangeNotObserved, perSegment[], crossEpochGroups },
                   overrideFact, reason, missing },
    pain? , reviewTaskId? }

Appointment
  status: requested | scheduled | confirmed | started | attested_redeemed | rescheduled | cancelled | transferred_out
  coverageStatus: unassigned | held | consumed
  entitlementId? / holdId? / rescheduledFrom? / rescheduledTo? / transferId? / signature?

Entitlement
  { entitlementId, patientId, ruleSetId, grantedUnits, state: active|exhausted|closed }
Hold (预约占用)
  status: held | released | consumed
  { holdId, entitlementId, appointmentId, clinicId, scope: service|rescheduled|segment_carry, receipts[] }
TransferAgreement { transferId, entitlementId, fromClinicId, toClinicId, fromAppointmentId, toAppointmentId,
                    receipts[], scopeManifestId, ruleChecks{}, status: accepted }
Redemption (核销单)
  { redemptionId, idempotencyKey, entitlementId, reviewerId, attestationIds[], units, status: redeemed }

Task { taskId, kind: pain_manual_review|next_clinic_followup_request|..., assigneeRole, status: open|resolved|dismissed }
AuditEvent 追加式日志：{ seq, type, at, actorId?, ... }
```

## 3. 关键状态机与规则

### 3.1 采集与质量

- 消息入口先按 `messageId` 去重：重复到达只累加 `arrivalCount`、记录新 `envelopeId` 与审计 `message.duplicate_ignored`，**不产生第二份片段**。
- 质量分级（`gradeSegmentQuality`，阈值来自 RuleSet）：
  - 校准失效或佩戴不稳定等硬失败 → `unusable`；
  - 质量分低于 `minUsableScore` → `unusable`；
  - 低于 `goodScore` 但 ≥ 可用阈值 → `usable`；
  - 否则 `good`。
- 无论质量如何，片段都入库；`usable=false` 的片段不能作为 `confirmed` 判定的唯一支撑（`CONFIRMATION_WITHOUT_VALID_FACT`）。
- `assertSameEpochGroup`：跨 `epochGroup` 的片段禁止合并次数/时间拼接（`CROSS_EPOCH_MERGE_FORBIDDEN`）。目标达成按“存在一条合格片段达标”判定，不跨代次求和。

### 3.2 场次

- `start` 需要 `patient` 角色与可解析方案；方案版本在此时固定到 `session.planVersionId`。
- `pause` 仅允许 `running → paused`；`resume` 可携带新绑定（等价 `rebind`）。
- `rebind` 关闭旧绑定、建立新绑定并追加 `bindingBoundaries`（含两侧 epochGroup）。
- `endRecording` 幂等地把 `recordingStatus=ended`、`status=recording_ended`，并把 `clinicalStatus` 从 `open` 推进到 `pending_review`；**不产生任何疗效结论**。

### 3.3 判定

- 判定人必须是 `therapist`。
- 每个决策引用的片段必须属于同一场次；`assistanceUsed` 必须在方案 `assistance.allowed` 内（否则 `ASSISTANCE_NOT_ALLOWED`）。
- `confirmed` 必须有至少一条 `usable` 片段；`factCheck` 对照 `targetReps` 与 `range`：
  - 次数按合格片段的最佳值判断；
  - 范围仅在有范围观测时校验，实测超出区间或次数不足且未显式 `overrideFact` → `GOAL_NOT_MET`；治疗师基于专业判断可传 `overrideFact=true` 并留理由。
- 疼痛：场次上最大疼痛评分 ≥ `rules.adjudication.painReviewThreshold`，或显式 `manualReview`，整单 `overall=manual_review` 并生成 `pain_manual_review` 任务；该判定不能直接核销（`ATTESTATION_NOT_CONFIRMED`）。
- 唯一性：同一 `(appointmentId, scopeKey)` 只允许一张 `status=final` 判定；换治疗师重复出具 → `CONFIRMATION_DUPLICATE`（返回既有单 id）。
- 判定写入后不可变；方案新版本不影响已存判定。

### 3.4 待补范围与接续

`computePendingScope` 把方案动作与“课程预约链”上的全部场次判定/片段对齐。预约链沿 `rescheduledFrom/To`、`transferId` 关联协议、以及同一 `entitlementId` 的预约收集——因此改约/结转后，原诊所已确认的 reach 仍能在新课程视图中被找到。

每个未确认动作的结论：

| 采集情形 | reason | 模式 |
| --- | --- | --- |
| 无任何该动作片段 | `no_acquisition` | `redo_required` |
| 有片段但全部质量/位置不合格 | `acquisition_unusable` | 独立动作→`redo_required`；联动动作→`linked_movement_redo_required` |
| 有合格片段但治疗师未判定 | `facts_exist_not_adjudicated` | `evidence_based_continuation`（若规则允许跨代次逐片段接续） |
| 跨代次且规则禁止逐片段接续 | — | `redo_required` |

只有 `movement.independent=true` 且 `basis.canUseForContinuation` 时 `continuable=true`；`buildContinuationManifest` 输出带 `basisSegmentIds`、代次组、保留确认的范围单，作为结转/补做的依据凭证。`requireTherapistAuthorization` 时由治疗师 `authorizeContinuation` 出具许可。

### 3.5 权益、占用与核销

- 授予 `Entitlement(grantedUnits)` 并绑定 `ruleSetId`。
- `appointments.confirm` → `entitlements.createHold`：
  - 当前有效占用数 ≥ `maxActiveHolds`（演练规则为 1）→ `ENTITLEMENT_HOLD_CONFLICT`，错误详情含当前占用预约与尝试预约；
  - 已核销单元 ≥ 授予单元 → `ENTITLEMENT_EXHAUSTED`；
  - 成功后预约 `coverageStatus=held`、`entitlementId/holdId` 回填。**占用在确认瞬间生效，与是否开训无关。**
- `releaseHold` 校验规则回执方（`releaseReceipts`；`fromClinic` 别名满足通用 `clinic`），否则 `RECEIPTS_REQUIRED`。
- `reschedule`：新建预约 → 释放旧 hold（凭回执）→ 在新预约建 hold；旧预约 `rescheduled` 并链接新预约。占用迁移全程不出现两个 held。
- `transfer`：校验 `allowTransfer` 与 `transferReceipts`（演练为 patient/fromClinic/toClinic）→ 存 `TransferAgreement`（所有接受单可查）→ 释放旧 hold（回执复用）→ 在转入预约建 `segment_carry` hold → 旧预约 `transferred_out`、新预约回填 `transferId`。
- `redeem`：
  - 办理人必须是 `benefit_reviewer`；
  - `idempotencyKey` 相同 → 返回原核销单（`idempotentReplay:true`），不新增；
  - 每张确认单只能出现在一张核销单中，重复引用 → `ATTESTATION_ALREADY_REDEEMED`（携带既有核销单 id）；
  - 只接受 `overall=confirmed` 的判定；
  - 单元数校验后写 `Redemption`，并把相关预约上的 held hold 置 `consumed`、预约置 `attested_redeemed`，权益达到授予单元时 `state=exhausted`。
- B2/B3 等新权益是独立 `Entitlement` 台账，与 B1 无任何共享 hold/核销。

### 3.6 查询与下一步

`QueryService.patientStatus` 组装五分区；`entitlementReview` 额外聚合：与权益有过占用关系的预约（含改约/结转前旧预约）→ 判定 → `preservedConfirmations`；当前 activeHold；可接新预约判定；重传评估（基于确认引用片段的 `messageId` 去重记录与已结算确认单）。

`nextActions` 由状态推导：未闭合疼痛复核 → therapist；录制结束无判定 → therapist；暂停 → patient；可接续但无授权 → therapist；不可接续待补 → therapist 安排重做；预约未绑定权益 → benefit_reviewer/desk；已有确认未核销 → benefit_reviewer；开放任务 → 其 `assigneeRole`。结果按 owner+action+refs 去重。

## 4. 错误码目录（节选）

| code | HTTP | 含义 |
| --- | --- | --- |
| `VALIDATION_ERROR` | 400 | 字段/结构/数值无效 |
| `ACTOR_UNKNOWN` / `UNKNOWN_PLAN` / `UNKNOWN_DEVICE` / `UNKNOWN_SESSION` / `UNKNOWN_APPOINTMENT` / `UNKNOWN_ENTITLEMENT` / `UNKNOWN_HOLD` / `UNKNOWN_SEGMENT` / `UNKNOWN_MOVEMENT` / `UNKNOWN_TASK` | 404 | 引用不存在 |
| `ROLE_FORBIDDEN` | 403 | 办理人角色不符 |
| `DUPLICATE_PLAN_VERSION` / `DUPLICATE_DEVICE` / `DUPLICATE_SESSION` / `DUPLICATE_APPOINTMENT` / `DUPLICATE_ENTITLEMENT` / `APPOINTMENT_ALREADY_CONFIRMED` | 409 | 重复登记/重复确认 |
| `ENTITLEMENT_HOLD_CONFLICT` | 409 | 权益已被另一预约占用 |
| `ENTITLEMENT_EXHAUSTED` | 409 | 疗程单元已核销完 |
| `CONFIRMATION_DUPLICATE` | 409 | 同预约同范围已有确认单 |
| `ATTESTATION_ALREADY_REDEEMED` | 409 | 确认单已核销 |
| `HOLD_NOT_HELD` / `INVALID_SESSION_STATE` | 409 | 状态机非法迁移 |
| `RECEIPTS_REQUIRED` | 422 | 释放/结转回执方不全 |
| `ASSISTANCE_NOT_ALLOWED` | 422 | 辅助方式超出方案允许 |
| `CONFIRMATION_WITHOUT_VALID_FACT` | 422 | 确认缺少合格片段 |
| `GOAL_NOT_MET` | 422 | 事实未达目标且未 override |
| `CROSS_EPOCH_MERGE_FORBIDDEN` | 422 | 跨代次片段拼接/合并次数 |
| `TRANSFER_RULE_DENIED` | 422 | 规则集不允许结转 |
| `ATTESTATION_NOT_CONFIRMED` | 422 | 非 confirmed 判定不能核销 |
| `NO_ACTIVE_HOLD_TO_TRANSFER` | 422 | 没有可结转占用 |

## 5. 规则集替换点

`RuleSet` 是纯数据，可在不改查询与用例代码的情况下替换：质量阈值、跨代次接续策略、接续是否仅独立动作/是否需授权、权益并发占用数、是否允许结转、释放与结转回执方、疼痛复核阈值。`examples/demo.mjs` 使用 `rehab-flex-v2` 演示同一五分区查询与不同结论（0.70 质量片段在 handover 规则可用、在 flex 规则不可用；疼痛阈值 3）。
