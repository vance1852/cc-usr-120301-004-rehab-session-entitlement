# 居家康复传感训练 · 方案—采集—判定—权益核销办理系统

一个**零第三方运行依赖**的 Node.js（ESM，Node ≥ 20）项目，把居家康复中的四件事连成一条**可继续办理**的过程：

1. **训练方案**（动作范围、阶段、可接受辅助方式、独立动作标记、接续策略，版本化不可变）；
2. **传感器采集**（佩戴位置、校准代次、采集质量、消息去重、缺口与滑脱留痕）；
3. **治疗师判定**（设备次数只是观察事实；确认 / 部分有效 / 需补做 / 疼痛人工复核）；
4. **疗程权益使用**（预约占用、改约、三方结转、按确认单幂等核销、防重复扣费）。

仓库自带的 `handover-scenario.json` 是两个共享前序的合成交接回放；本项目提供可执行的回放引擎、HTTP API、CLI、端到端演示和 57 个自动化测试。所有人员、设备、时间、健康与服务数值均为本地合成数据，不连接真实医疗机构、保险机构或外部服务。

> 原有 `fixtures/scenario.json` 与 `docs/message-contract.md` 描述设备消息契约，`src/scenario-validator.mjs` 仍只校验资料结构；本项目在其之上新增了完整业务办理层，契约字段（`messageId` 去重、`deviceEpoch` 代次、`observedAt/receivedAt` 双时间等）在采集入口被真正执行。

---

## 1. 它纠正了题目中的三个典型故障

| 旧做法的问题 | 本系统的规则 |
| --- | --- |
| 设备一结束录制就把整次训练标为完成 | `endRecording()` 只把录制态置为 `ended`，临床态停在 `pending_review`；只有治疗师出具 `confirmed` 判定才代表达到阶段目标。设备上报次数保存在 `SegmentFact.repsObserved`，永不自动等于疗效 |
| 传感器中途滑脱 / 校准丢失，或网络缺口，导致整次有效训练作废 | 片段是**只增事实**：不合格片段（滑脱、校准失效、低质量）照样入库并标注原因，只是不能作为确认依据；网络缺口只打 `gapFromPrevious` 标记，此前合格片段全部保留并可被判定/接续引用 |
| 换绑设备 / 不同校准代次的片段被按时间拼成一条序列 | 每个片段带 `epochGroup = deviceId::deviceEpoch`；跨代次合并次数直接抛 `CROSS_EPOCH_MERGE_FORBIDDEN`。跨代次只能**逐片段对照方案目标**，不能时间拼接 |
| 患者重新录制就重复消耗权益 | 核销以**治疗师确认单（adjudication）**为唯一凭据：同一确认单只能进入一张核销单，核销键幂等；设备消息按 `messageId` 去重，重传不生成新事实 |
| 治疗师更新后续方案，回写了已确认训练 | 方案每次发布生成不可变 `PlanVersion`（`L1@v1`、`L2@v1`…）；场次与判定固定引用当时的 `planVersionId` 与目标快照，新方案永不改写旧记录 |
| 一份权益被两边诊所同时承诺 | 预约**确认即占用**（hold）；规则 `maxActiveHolds=1` 时第二份确认抛 `ENTITLEMENT_HOLD_CONFLICT`，即使还没开训 |
| 只有缺独立动作片段就强迫整次重来，或反过来凭独立资料默认免费另约 | 待补范围引擎把方案要求与采集/确认对齐：仅 `independent` 动作且存在合格依据时生成**证据接续范围单**（带 `basisSegmentIds`）；联动动作或无合格依据仍需补做；被放弃的余段必须改约并安排权益（如独立权益 B3），不会自动免费 |

---

## 2. 快速开始

```bash
npm test            # node --test：57 个测试（领域规则 + 交接回放 + HTTP API + 脚本）
npm run check       # 校验 fixtures/scenario.json 消息契约结构
npm run handover    # 回放 handover-scenario.json 两个分支，打印中文报告，全部通过则退出码 0
npm run demo        # 用另一套动作/设备/严格权益规则跑完整生命周期并打印五分区查询
npm run serve       # 启动 HTTP JSON API（默认 4100，等价 node src/cli.mjs serve）
npm run verify      # 依次跑 test + check + handover（CI 友好，全绿退出 0）
```

其他入口：

```bash
node src/cli.mjs replay [handover-scenario.json]   # 同 npm run handover
node src/cli.mjs serve --port 4100 --state .rehab/state.json
node src/server.mjs --port 4100                    # 直接启动 API
PORT=4200 REHAB_STATE_FILE=/tmp/rehab.json npm run serve
```

`--state` / `REHAB_STATE_FILE` 开启可选快照持久化：每个非 GET 请求完成后写入全量状态，重启时自动恢复，办理过程可跨进程继续。测试一律使用内存仓库与随机端口，不写文件。

---

## 3. 目录结构

```
src/
  core.mjs                     # DomainError 错误码、时间归一、ID 工厂、Store（纯 JSON 状态 + 审计日志）
  service.mjs                  # RehabService 门面：装配全部用例服务
  server.mjs                   # 零依赖 node:http JSON API（含可选状态文件持久化）
  cli.mjs                      # serve / replay / demo 命令入口
  scenario-validator.mjs       # 既有契约结构校验（保持不变）
  check-scenario.mjs          # 既有校验 CLI
  domain/
    rules.mjs                  # 可替换 RuleSet（质量阈值/代次兼容/接续/权益占用与回执/疼痛阈值）
    plans.mjs                  # 方案版本发布与解析（不可变快照）
    devices.mjs                # 设备/校准代次/佩戴绑定 + 消息入口去重 + 片段事实 + 疼痛
    sessions.mjs               # 场次生命周期：开始/暂停/恢复/换绑/结束录制/接续授权
    continuation.mjs           # 待补范围计算、跨代次评估、接续范围单 manifest、课程预约链追踪
    adjudication.mjs           # 治疗师判定：目标事实核查、辅助方式政策、疼痛闸门、重复确认防护
    appointments.mjs           # 预约排期/确认/改约/取消 + 回执归一
    entitlements.mjs           # 权益授予、占用 hold、回执释放、三方结转、幂等核销
    query.mjs                  # 五分区统一投影 + 核销人员三问视图 + nextActions
  replay/
    handover.mjs               # handover-scenario.json 世界种子、事件元组适配器、探针、核对、报告
    run-handover.mjs           # 回放 CLI
examples/
  demo.mjs                     # 第二套规则（rehab-flex-v2）端到端演示（自带断言）
test/
  scenario.test.mjs           # 既有契约测试
  helpers.mjs                  # 测试世界构造器
  persistence.test.mjs        # 状态快照往返
  handover-replay.test.mjs     # 交接双分支验收 + CLI 子进程
  http-api.test.mjs            # HTTP 全链路与错误码
  cli-demo.test.mjs            # demo 与契约脚本子进程
  domain/*.test.mjs            # 方案/采集/场次接续/判定/权益/查询规则
fixtures/scenario.json         # 设备消息契约合成资料（既有）
handover-scenario.json         # 交接双分支合成回放（本项目新增执行器）
docs/message-contract.md       # 设备消息契约说明（既有）
docs/domain-model.md           # 领域模型、状态机与不变量详解
```

---

## 4. 核心领域模型（五层真相）

查询接口 `GET /api/patients/:id/status` 与 `RehabService.patientStatus()` 永远返回五个分区，**换动作、换设备、换权益规则后结构不变**：

1. **`acquisitionFacts` 采集事实**：去重后的片段（次数、范围、质量分级与原因、`epochGroup`、佩戴位置、观察/接收时间、缺口）、重复消息计数、代次组。事实只增不改。
2. **`therapeuticValidity` 治疗有效性**：判定单与逐动作结论、已确认动作清单（含确认治疗师、方案版本、引用片段）、疼痛人工复核队列。
3. **`pendingScope` 待补范围**：每个场次相对其固定方案版本的未确认动作，给出原因（`no_acquisition` / `acquisition_unusable` / `facts_exist_not_adjudicated`）、模式（`evidence_based_continuation` / `redo_required` / `linked_movement_redo_required`）与依据片段。
4. **`entitlements` 权益**：授予/已核销单元、活跃占用、保留确认、核销单、结转协议与回执、重传扣费评估。
5. **`nextActions` 下一步由谁完成**：`patient` / `therapist` / `benefit_reviewer` / `clinic_desk` 的具体待办与引用。

核销人员专用视图 `GET /api/entitlements/:id/review` 直接回答三问：

- **原确认保住了哪些权益？** → `preservedConfirmations`：沿改约链/结转协议/同一权益台账追溯到的全部已确认动作（确认单 id、治疗师、方案版本、诊所、是否已进入核销单）。
- **正在占用的部分是否允许新预约？** → `canAcceptNewBooking` 与 `blockingReasons`、`activeHold`（预约/诊所/窗口/占用时间/回执）。
- **重新上传该段是否会导致再扣一次？** → `reuploadAssessment.wouldChargeAgain = false` 及去重键、到达次数、已结算确认单。

---

## 5. 交接场景如何被真正办理（`npm run handover`）

`handover-scenario.json` 的 `before`（命名对象）+ `commonFollowup`（元组）+ 每个 `branch.observed`（元组）按合成时钟稳定合并为时间线；`src/replay/handover.mjs` 把每种 `kind` 映射为真实用例，并在关键节点**故意发起冲突操作作为探针**，最后执行核销与 15/19 项不变量核对。

共同前序（两条分支一致）：

| t | 事件 | 办理动作 |
| --- | --- | --- |
| 15 | `validated-exercise` L1/reach | 建场次 S0、绑定 `sensor-left@e-gen1`，接入 reach 合格片段（12 次/152°），T-A 出具 `ADJ-REACH` 确认（固定 `L1@v1`） |
| 18 | `calibration-loss` L1/balance | 记录 `sensor-right@e-gen2` 校准丢失；balance 片段质量 `unusable`（滑脱+校准失效），事实保留但不能确认 |
| 21 | `plan-changed` L2/clinic-b | T-A 发布新方案 `L2@v1`（overhead/step-up），L1 快照不动 |
| 22 | `new-slot-requested` L2/B1 | clinic-b 原窗 [23,28] 的 L2 预约请求 `AP-B-L2-REQ`（仅请求，不占权益） |
| 22/24 | 两家诊所 `*-asks` | 登记结转/保留询问线索 |
| 26 | `old-upload-repeated` reach | 同一 `messageId=MSG-REACH-L1` 重传 → 入口去重，到达 2 次、片段仍 1 条 |
| 27 | `eligibility-query` staff/U1 | 抓拍核销人员五分区/权益视图（报告中展示三问答案） |
| 32 | `next-clinic-followup-request` | 生成 `clinic_desk` 随访待办 |

**分支 A（15/15 通过）—— B1 留原诊所补做，接续诊所原窗不能开训，后续用独立权益 B2：**

- t22 `old-patient-confirmation`：患者与 clinic-a 确认 B1 留在原处；`AP-A-ORIG` 凭患者+诊所回执改约为 `AP-A-MAKEUP`（窗口 [24,29]），B1 占用随改约迁移；探针在 clinic-b 原窗 [23,28] 用 B1 建占用 → `ENTITLEMENT_HOLD_CONFLICT`。
- t23 `new-appointment-moved-with-signature`：L2 预约签字改到 [30,34]（`AP-B-L2-MOVED`），**不挂 B1**。
- t24–26：clinic-a 用**新校准代次 e-gen3**（与 e-gen2 坏片段不拼接）补做 balance，T-A 确认 `ADJ-A-MAKEUP`。
- t31：clinic-b 在 [30,34] 窗口凭**独立权益 B2** 确认并开训 `S-B2-L2`（B2 台账与 B1 完全分离，未核销）。
- 结算：B1 一张核销单 `RD-B1-BRANCH-A` 覆盖 `ADJ-REACH + ADJ-A-MAKEUP`；同键重放返回原单；单独再核销 reach → `ATTESTATION_ALREADY_REDEEMED`；核销后再约 B1 → `ENTITLEMENT_EXHAUSTED`。

对应夹具预期：*“B1 留原处补做，接续诊所原窗不能开训，后续用独立权益实际办理。老动作记录与重传只核销一次。”*

**分支 B（19/19 通过）—— 三方签收结转 B1 到接续诊所开 L2，原 L1 余段改约由独立 B3 承接：**

- t22 `transfer-accepted-by-clinics-and-patient`：先生成接续范围单（说明 reach 保留、balance 无合格依据留待原余段），再执行 `TR-B1-22`：核验规则与三方回执（patient/fromClinic/toClinic）→ 释放 `AP-A-ORIG` 旧占用（旧预约置 `transferred_out`，回执可查）→ 在 clinic-b 建 `AP-B-L2` [23,28] 并把 B1 占用迁移过去；探针在 clinic-a 旧窗 [24,27] 再占 B1 → `ENTITLEMENT_HOLD_CONFLICT`；原 L2 请求 `AP-B-L2-REQ` 标记被结转预约取代。
- t23–26：clinic-b 按 `L2@v1` 开 `S2-B-L2`，T-B 确认 overhead（`ADJ-B-L2`）；探针让另一位治疗师 T-A 对同预约同范围再出确认单 → `CONFIRMATION_DUPLICATE`。
- t24 `old-residual-followup-booked`：clinic-a 把未完成的 L1 balance 改约为 `AP-A-FOLLOWUP` [31,34]，登记 `scopeRefs` 指向 S0 的待补动作，此时**不挂 B1**。
- t32 `separate-support-received`：独立权益 **B3** 确认该改约（占用 `hold`，未核销）——原余段有安排、有权益，不是凭独立动作资料免费另约。
- 结算：B1 一张核销单 `RD-B1-BRANCH-B` 覆盖 `ADJ-REACH + ADJ-B-L2`；去重/幂等/耗尽探针同 A。

对应夹具预期：*“B1 改约才切给接续诊所，原已做部分依旧查到但原余段未完成，需要按另一预约接续；已发接受单均可查。”*

结构化结果可通过 `POST /api/replay/handover` 获取（`{ ok, branches: [{ checks, probes, timeline, snapshotAt27, redemption }] }`）。

---

## 6. HTTP API（摘要）

所有接口收发 JSON；领域错误返回 `{ error: { code, message, details } }`，状态码映射：未知实体 404、角色越权 403、状态冲突（占用/重复确认/重复核销/重复版本等）409、规则不满足（回执缺失、辅助方式越界、目标未达、跨代次拼接等）422、参数错误 400。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` `/api/rules` | 健康检查 / 已注册规则集 |
| POST | `/api/actors` `/api/clinics` | 登记角色（patient/therapist/benefit_reviewer/clinic_desk）与诊所 |
| POST | `/api/plans` · GET `/api/plans` · GET `/api/plans/:ref` | 发布/列表/解析方案版本 |
| POST | `/api/devices` · `/api/devices/:id/epochs` · `/calibration-loss` · `/bind` | 设备、校准代次、校准丢失、佩戴绑定 |
| POST | `/api/messages` | 接入契约封装消息（`envelopeId/messageId/...`，自动去重与路由） |
| POST | `/api/segments` · `/api/pain` | 直接登记片段事实 / 疼痛报告 |
| POST | `/api/sessions` · `/:id/pause` `/:id/resume` `/:id/rebind` `/:id/end-recording` `/:id/authorize-continuation` · GET `/:id/scope` | 场次全生命周期与待补范围 |
| POST | `/api/adjudications` · POST `/api/tasks/:id/resolve` | 治疗师判定 / 复核任务处理 |
| POST | `/api/appointments` · `/:id/confirm` `/:id/reschedule` `/:id/cancel` | 预约与权益占用 |
| POST | `/api/entitlements` · GET `/:id/review` · POST `/:id/redeem` | 授予 / 核销员三问视图 / 幂等核销 |
| POST | `/api/transfers` | 三方结转 |
| GET | `/api/patients/:id/status` | 五分区统一投影 |
| GET | `/api/audit` · GET `/api/state` | 审计事件过滤 / 全量状态快照 |
| POST | `/api/replay/handover` | 运行交接双分支并返回结构化核对 |

快速 curl 走一遍主链路：

```bash
npm run serve -- --port 4100
curl -s localhost:4100/api/health
curl -s -X POST localhost:4100/api/actors -H 'content-type: application/json' \
  -d '{"actorId":"U1","role":"patient"}'
# 其余办理按 test/http-api.test.mjs 中的顺序调用；
# 或直接 POST /api/replay/handover 查看完整交接核对结果。
```

---

## 7. 作为库使用

```js
import { RehabService } from "./src/service.mjs";

const svc = new RehabService(); // 内存仓库 + 默认规则集；也可传入 { store, rules }

svc.registerActor({ actorId: "P1", role: "patient" });
svc.registerActor({ actorId: "T1", role: "therapist" });
svc.registerActor({ actorId: "R1", role: "benefit_reviewer" });
svc.registerClinic({ clinicId: "C1", name: "社区站" });

const plan = svc.plans.publish({
  planId: "KneeRehab", publishedBy: "T1", at: 1,
  movements: [
    { code: "quad-set", name: "股四头肌等长收缩", independent: true, requiredPlacement: "thigh", targetReps: 10 },
  ],
  stages: [{ id: "s1", movementCodes: ["quad-set"] }],
  assistance: { allowed: ["none", "verbal_guidance"] },
});

svc.devices.registerDevice({ deviceId: "d1", kind: "sensor", epochs: [{ epoch: "g1", placement: "thigh", calibrationGeneration: "cal-2026-12" }] });
svc.grantEntitlement({ entitlementId: "B1", patientId: "P1", ruleSetId: "rehab-handover-v1", units: 1 });

svc.appointments.schedule({ appointmentId: "A1", clinicId: "C1", patientId: "P1", planId: "KneeRehab", window: [10, 60] });
svc.appointments.confirm({ appointmentId: "A1", entitlementId: "B1", at: 2 }); // 确认即占用

svc.sessions.start({ sessionId: "S1", patientId: "P1", planId: "KneeRehab", appointmentId: "A1", at: 3 });
const seg = svc.acquisition.uploadSegment({
  sessionId: "S1", deviceId: "d1", deviceEpoch: "g1", movementCode: "quad-set",
  observedAt: 4, reps: 12, quality: { signalQuality: 0.96, wearStable: true, calibrationValid: true },
});
svc.sessions.endRecording("S1", { at: 5 }); // 录制结束 ≠ 完成

const adj = svc.therapist.adjudicate({
  adjudicationId: "ADJ1", sessionId: "S1", appointmentId: "A1", scopeKey: "quad-set",
  therapistId: "T1", at: 6,
  decisions: [{ movementCode: "quad-set", verdict: "confirmed", segmentIds: [seg.segmentId] }],
});

svc.entitlements.redeem({ redemptionId: "RD1", entitlementId: "B1", attestationIds: ["ADJ1"], reviewerId: "R1", at: 7 });
console.log(JSON.stringify(svc.reviewEntitlement("B1"), null, 2));
```

状态可序列化继续办理：`JSON.stringify(svc.exportState())` 保存，`RehabService.fromJSON(text)` 恢复。

---

## 8. 替换动作、设备与权益规则

规则是普通可序列化对象，通过 `RuleRegistry` 注册；权益与场次按 `ruleSetId` 读取，查询投影不依赖任何具体动作编码或诊所 id：

```js
svc.rules.register({
  id: "my-insurer-rules",
  quality: { minUsableScore: 0.8, goodScore: 0.95, requireWearStable: true, requireCalibrationValid: true },
  compatibility: { mergeAcrossEpochs: false, continueAcrossEpochPerMovement: false, requireSamePlacement: true },
  continuation: { onlyIndependentMovements: true, requireTherapistAuthorization: true },
  entitlement: {
    maxActiveHolds: 1, allowTransfer: true, allowStandaloneCarry: true,
    releaseReceipts: ["patient"], transferReceipts: ["patient", "toClinic"],
    consumeOn: "attested_adjudication", uniqueAttestation: true,
  },
  adjudication: { painReviewThreshold: 3 },
});
svc.grantEntitlement({ entitlementId: "B9", patientId: "P1", ruleSetId: "my-insurer-rules" });
```

内置三套规则：`rehab-handover-v1`（演练：单占用、三方结转回执、疼痛阈值 4）、`independent-single-v1`（独立单次权益、不允许结转）、`rehab-flex-v2`（严格质量 0.85、跨代次逐动作接续也需特许、疼痛阈值 3、两方结转回执）。`examples/demo.mjs` 证明同一套查询在第二套动作/设备/规则下行为与结构都正确。

---

## 9. 验证与测试

- `npm test`：57 个 `node:test` 用例，覆盖契约校验、方案版本不可变、消息去重与质量分级、暂停换绑与跨代次拦截、待补范围与接续单、判定闸门/辅助政策/疼痛复核/重复确认、占用冲突/回执/改约/结转/核销幂等与唯一性、五分区查询与规则替换、交接双分支全核对、HTTP 全链路与错误码、demo/CLI 子进程。
- `npm run handover`：双分支报告，A 15/15、B 19/19 核对通过，进程退出码 0。
- `npm run check`：既有 `fixtures/scenario.json` 契约校验保持通过。

设计与状态机细节见 [`docs/domain-model.md`](docs/domain-model.md)，设备消息边界见 [`docs/message-contract.md`](docs/message-contract.md)。
