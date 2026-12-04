// 零第三方依赖的 JSON HTTP API：让治疗师、患者、核销人员通过同一套用例办理
// 方案发布、训练开始、片段上传、暂停接续、判定、预约占用、结转与核销，并查询五分区投影。
//
// 启动：node src/server.mjs [--port 4100]   或   npm run serve -- --port 4100
// 测试中可用 createServer(svc) + listen(0) 起临时端口。

import http from "node:http";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { RehabService } from "./service.mjs";
import { DomainError } from "./core.mjs";
import { replayAll, summarizeReplay, loadHandoverScenario } from "./replay/handover.mjs";

const STATUS_BY_CODE = {
  VALIDATION_ERROR: 400,
  ACTOR_UNKNOWN: 404,
  UNKNOWN_PLAN: 404,
  UNKNOWN_DEVICE: 404,
  UNKNOWN_BINDING: 404,
  UNKNOWN_SESSION: 404,
  UNKNOWN_APPOINTMENT: 404,
  UNKNOWN_ENTITLEMENT: 404,
  UNKNOWN_HOLD: 404,
  UNKNOWN_SEGMENT: 404,
  UNKNOWN_MOVEMENT: 404,
  UNKNOWN_TASK: 404,
  RULE_SET_UNKNOWN: 400,
  ROLE_FORBIDDEN: 403,
  DUPLICATE_PLAN_VERSION: 409,
  DUPLICATE_DEVICE: 409,
  DUPLICATE_EPOCH: 409,
  DUPLICATE_BINDING: 409,
  DUPLICATE_SESSION: 409,
  DUPLICATE_APPOINTMENT: 409,
  DUPLICATE_ENTITLEMENT: 409,
  APPOINTMENT_ALREADY_CONFIRMED: 409,
  ENTITLEMENT_HOLD_CONFLICT: 409,
  CONFIRMATION_DUPLICATE: 409,
  ATTESTATION_ALREADY_REDEEMED: 409,
  ENTITLEMENT_EXHAUSTED: 409,
  HOLD_NOT_HELD: 409,
  INVALID_SESSION_STATE: 409,
  RECEIPTS_REQUIRED: 422,
  ASSISTANCE_NOT_ALLOWED: 422,
  CONFIRMATION_WITHOUT_VALID_FACT: 422,
  GOAL_NOT_MET: 422,
  CROSS_EPOCH_MERGE_FORBIDDEN: 422,
  TRANSFER_RULE_DENIED: 422,
  ATTESTATION_NOT_CONFIRMED: 422,
  NO_ACTIVE_HOLD_TO_TRANSFER: 422,
  SCENARIO_ERROR: 500,
};

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new DomainError("VALIDATION_ERROR", "请求体过大"));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new DomainError("VALIDATION_ERROR", `JSON 解析失败：${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

export function createServer(svc = new RehabService()) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const query = url.searchParams;
    try {
      if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, { ok: true, service: "cc-rehab-session-entitlement", ruleSets: svc.rules.list() });
      }
      if (req.method === "GET" && pathname === "/api/rules") {
        return sendJson(res, 200, { ruleSets: svc.rules.list() });
      }
      if (req.method === "GET" && pathname === "/api/audit") {
        return sendJson(res, 200, { events: svc.auditTrail({ type: query.get("type") ?? undefined, actorId: query.get("actorId") ?? undefined, limit: query.get("limit") ? Number(query.get("limit")) : undefined }) });
      }
      if (req.method === "GET" && pathname === "/api/state") {
        return sendJson(res, 200, svc.exportState());
      }

      // ── 角色/诊所/规则 ──
      if (req.method === "POST" && pathname === "/api/actors") {
        const body = await readBody(req);
        return sendJson(res, 201, { actor: svc.registerActor(body) });
      }
      if (req.method === "POST" && pathname === "/api/clinics") {
        const body = await readBody(req);
        return sendJson(res, 201, { clinic: svc.registerClinic(body) });
      }

      // ── 方案 ──
      if (req.method === "POST" && pathname === "/api/plans") {
        const body = await readBody(req);
        return sendJson(res, 201, { plan: svc.plans.publish(body) });
      }
      if (req.method === "GET" && pathname === "/api/plans") {
        return sendJson(res, 200, { plans: svc.plans.list() });
      }
      let m = pathname.match(/^\/api\/plans\/([^/]+)$/);
      if (req.method === "GET" && m) {
        return sendJson(res, 200, { plan: svc.plans.resolve(decodeURIComponent(m[1])) });
      }

      // ── 设备与采集 ──
      if (req.method === "POST" && pathname === "/api/devices") {
        const body = await readBody(req);
        return sendJson(res, 201, { device: svc.devices.registerDevice(body) });
      }
      m = pathname.match(/^\/api\/devices\/([^/]+)\/epochs$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 201, { epoch: svc.devices.registerEpoch({ ...body, deviceId: decodeURIComponent(m[1]) }) });
      }
      m = pathname.match(/^\/api\/devices\/([^/]+)\/calibration-loss$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 201, { event: svc.devices.recordCalibrationLoss({ ...body, deviceId: decodeURIComponent(m[1]) }) });
      }
      m = pathname.match(/^\/api\/devices\/([^/]+)\/bind$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 201, { binding: svc.devices.bindWear({ ...body, deviceId: decodeURIComponent(m[1]) }) });
      }
      if (req.method === "POST" && pathname === "/api/messages") {
        const body = await readBody(req);
        return sendJson(res, 201, svc.ingestMessage(body));
      }
      if (req.method === "POST" && pathname === "/api/segments") {
        const body = await readBody(req);
        return sendJson(res, 201, { segment: svc.acquisition.uploadSegment(body) });
      }
      if (req.method === "POST" && pathname === "/api/pain") {
        const body = await readBody(req);
        return sendJson(res, 201, { pain: svc.acquisition.reportPain(body) });
      }

      // ── 训练场次 ──
      if (req.method === "POST" && pathname === "/api/sessions") {
        const body = await readBody(req);
        return sendJson(res, 201, { session: svc.sessions.start(body) });
      }
      m = pathname.match(/^\/api\/sessions\/([^/]+)\/pause$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req).catch(() => ({}));
        return sendJson(res, 200, { session: svc.sessions.pause(decodeURIComponent(m[1]), body) });
      }
      m = pathname.match(/^\/api\/sessions\/([^/]+)\/resume$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req).catch(() => ({}));
        return sendJson(res, 200, { session: svc.sessions.resume(decodeURIComponent(m[1]), body) });
      }
      m = pathname.match(/^\/api\/sessions\/([^/]+)\/rebind$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 201, { binding: svc.sessions.rebind(decodeURIComponent(m[1]), body) });
      }
      m = pathname.match(/^\/api\/sessions\/([^/]+)\/end-recording$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req).catch(() => ({}));
        return sendJson(res, 200, { session: svc.sessions.endRecording(decodeURIComponent(m[1]), body) });
      }
      m = pathname.match(/^\/api\/sessions\/([^/]+)\/authorize-continuation$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 201, { authorization: svc.sessions.authorizeContinuation({ ...body, sessionId: decodeURIComponent(m[1]) }) });
      }
      m = pathname.match(/^\/api\/sessions\/([^/]+)\/scope$/);
      if (req.method === "GET" && m) {
        return sendJson(res, 200, { scope: svc.continuation.scope({ sessionId: decodeURIComponent(m[1]) }) });
      }

      // ── 治疗师判定 ──
      if (req.method === "POST" && pathname === "/api/adjudications") {
        const body = await readBody(req);
        return sendJson(res, 201, { adjudication: svc.therapist.adjudicate(body) });
      }
      m = pathname.match(/^\/api\/tasks\/([^/]+)\/resolve$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 200, { task: svc.resolveTask(decodeURIComponent(m[1]), body) });
      }

      // ── 预约 ──
      if (req.method === "POST" && pathname === "/api/appointments") {
        const body = await readBody(req);
        const appt = body.requested ? svc.appointments.request(body) : svc.appointments.schedule(body);
        return sendJson(res, 201, { appointment: appt });
      }
      m = pathname.match(/^\/api\/appointments\/([^/]+)\/confirm$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 200, { appointment: svc.appointments.confirm({ ...body, appointmentId: decodeURIComponent(m[1]) }) });
      }
      m = pathname.match(/^\/api\/appointments\/([^/]+)\/reschedule$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 201, { appointment: svc.appointments.reschedule(decodeURIComponent(m[1]), body) });
      }
      m = pathname.match(/^\/api\/appointments\/([^/]+)\/cancel$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req).catch(() => ({}));
        return sendJson(res, 200, { appointment: svc.appointments.cancel(decodeURIComponent(m[1]), body) });
      }

      // ── 权益 / 结转 / 核销 ──
      if (req.method === "POST" && pathname === "/api/entitlements") {
        const body = await readBody(req);
        return sendJson(res, 201, { entitlement: svc.grantEntitlement(body) });
      }
      m = pathname.match(/^\/api\/entitlements\/([^/]+)\/review$/);
      if (req.method === "GET" && m) {
        return sendJson(res, 200, svc.reviewEntitlement(decodeURIComponent(m[1])));
      }
      m = pathname.match(/^\/api\/entitlements\/([^/]+)\/redeem$/);
      if (req.method === "POST" && m) {
        const body = await readBody(req);
        return sendJson(res, 200, svc.entitlements.redeem({ ...body, entitlementId: decodeURIComponent(m[1]) }));
      }
      if (req.method === "POST" && pathname === "/api/transfers") {
        const body = await readBody(req);
        return sendJson(res, 201, { transfer: svc.entitlements.transfer(body) });
      }

      // ── 患者五分区查询 ──
      m = pathname.match(/^\/api\/patients\/([^/]+)\/status$/);
      if (req.method === "GET" && m) {
        return sendJson(res, 200, svc.patientStatus(decodeURIComponent(m[1])));
      }

      // ── 交接场景回放（结构化结果）──
      if (req.method === "POST" && pathname === "/api/replay/handover") {
        const body = await readBody(req).catch(() => ({}));
        const scenario = body.path ? loadHandoverScenario(body.path) : loadHandoverScenario();
        const replay = replayAll(scenario);
        return sendJson(res, replay.ok ? 200 : 422, summarizeReplay(replay));
      }

      return sendJson(res, 404, { error: { code: "NOT_FOUND", message: `无此路由：${req.method} ${pathname}` } });
    } catch (err) {
      const status = err instanceof DomainError ? (STATUS_BY_CODE[err.code] ?? 400) : 500;
      if (status >= 500) console.error("[server] 未处理错误：", err);
      return sendJson(res, status, {
        error: {
          code: err?.code ?? "INTERNAL_ERROR",
          message: err?.message ?? String(err),
          details: err?.details ?? {},
        },
      });
    }
  });

  return server;
}

export function startServer({
  port = Number(process.env.PORT ?? 4100),
  host = "0.0.0.0",
  svc,
  stateFile = process.env.REHAB_STATE_FILE ?? null,
} = {}) {
  let activeSvc = svc;
  if (!activeSvc && stateFile && existsSync(stateFile)) {
    activeSvc = RehabService.fromJSON(readFileSync(stateFile, "utf8"));
    console.log(`已从状态文件恢复办理过程：${stateFile}`);
  }
  activeSvc ??= new RehabService();
  const server = createServer(activeSvc);

  // 可选持久化：每个非 GET 请求处理完后快照全量状态，重启后可继续办理。
  if (stateFile) {
    mkdirSync(dirname(stateFile) || ".", { recursive: true });
    server.on("request", (req, res) => {
      res.on("finish", () => {
        if (req.method === "GET") return;
        try {
          writeFileSync(stateFile, JSON.stringify(activeSvc.exportState(), null, 2));
        } catch (err) {
          console.error("[server] 状态快照写入失败：", err.message);
        }
      });
    });
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      console.log(`康复训练权益办理 API 已启动：http://${host}:${actualPort}/api/health${stateFile ? `（状态文件 ${stateFile}）` : ""}`);
      resolve(server);
    });
  });
}

// 直接运行时启动。
const invoked = process.argv[1] ? process.argv[1].endsWith("server.mjs") : false;
if (invoked) {
  const portArgIndex = process.argv.indexOf("--port");
  const port = portArgIndex !== -1 ? Number(process.argv[portArgIndex + 1]) : Number(process.env.PORT ?? 4100);
  const stateArgIndex = process.argv.indexOf("--state");
  const stateFile = stateArgIndex !== -1 ? process.argv[stateArgIndex + 1] : (process.env.REHAB_STATE_FILE ?? null);
  startServer({ port, stateFile }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
