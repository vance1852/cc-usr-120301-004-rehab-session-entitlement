import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.mjs";
import { RehabService } from "../src/service.mjs";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve(`http://127.0.0.1:${port}`);
    });
    server.on("error", reject);
  });
}

async function jsonFetch(base, path, options = {}) {
  const res = await fetch(base + path, {
    headers: { "content-type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let body = null;
  const text = await res.text();
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { status: res.status, body };
}

test("HTTP API：健康检查、完整办理链路、冲突 409 与交接回放", async (t) => {
  const svc = new RehabService();
  const server = createServer(svc);
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const health = await jsonFetch(base, "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.ok(health.body.ruleSets.length >= 3);

  // 角色与诊所。
  for (const actor of [
    { actorId: "P1", role: "patient" },
    { actorId: "T1", role: "therapist" },
    { actorId: "R1", role: "benefit_reviewer" },
  ]) {
    const r = await jsonFetch(base, "/api/actors", { method: "POST", body: actor });
    assert.equal(r.status, 201);
  }
  const clinic = await jsonFetch(base, "/api/clinics", { method: "POST", body: { clinicId: "C1", name: "测试诊所" } });
  assert.equal(clinic.status, 201);

  // 方案。
  const planRes = await jsonFetch(base, "/api/plans", {
    method: "POST",
    body: {
      planId: "PLAN", publishedBy: "T1", at: 1,
      movements: [{ code: "m1", name: "动作一", independent: true, requiredPlacement: "wrist", targetReps: 10, range: { min: 100, max: 180 } }],
      stages: [{ id: "s1", movementCodes: ["m1"] }],
      assistance: { allowed: ["none"] },
    },
  });
  assert.equal(planRes.status, 201, JSON.stringify(planRes.body));
  const planGet = await jsonFetch(base, "/api/plans/PLAN");
  assert.equal(planGet.body.plan.planVersionId, "PLAN@v1");

  // 设备与权益。
  await jsonFetch(base, "/api/devices", { method: "POST", body: { deviceId: "D1", kind: "sensor", epochs: [{ epoch: "e1", placement: "wrist", calibrationGeneration: "cal1" }] } });
  await jsonFetch(base, "/api/entitlements", { method: "POST", body: { entitlementId: "E1", patientId: "P1", ruleSetId: "rehab-handover-v1", units: 1 } });

  // 预约确认占用。
  const appt = await jsonFetch(base, "/api/appointments", { method: "POST", body: { appointmentId: "A1", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [0, 10] } });
  assert.equal(appt.status, 201);
  const confirm = await jsonFetch(base, "/api/appointments/A1/confirm", { method: "POST", body: { entitlementId: "E1" } });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));

  // 第二个预约抢同一权益 → 409。
  await jsonFetch(base, "/api/appointments", { method: "POST", body: { appointmentId: "A2", clinicId: "C1", patientId: "P1", planId: "PLAN", window: [20, 30] } });
  const conflict = await jsonFetch(base, "/api/appointments/A2/confirm", { method: "POST", body: { entitlementId: "E1" } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "ENTITLEMENT_HOLD_CONFLICT");

  // 开训 + 片段 + 结束录制 + 判定。
  const sess = await jsonFetch(base, "/api/sessions", { method: "POST", body: { sessionId: "S1", patientId: "P1", planId: "PLAN", appointmentId: "A1", at: 2 } });
  assert.equal(sess.status, 201);
  const seg = await jsonFetch(base, "/api/segments", {
    method: "POST",
    body: { segmentId: "SEG1", sessionId: "S1", messageId: "MSG1", deviceId: "D1", deviceEpoch: "e1", movementCode: "m1", observedAt: 3, reps: 12, range: { value: 150, unit: "deg" }, quality: { signalQuality: 0.95, wearStable: true, calibrationValid: true } },
  });
  assert.equal(seg.status, 201, JSON.stringify(seg.body));
  const dup = await jsonFetch(base, "/api/messages", {
    method: "POST",
    body: { envelopeId: "ENV-DUP", messageId: "MSG1", deviceId: "D1", deviceEpoch: "e1", operation: "motion_segment", observedAt: 4, receivedAt: 4, payload: { sessionId: "S1", movementCode: "m1" } },
  });
  assert.equal(dup.status, 201);
  assert.equal(dup.body.duplicate, true);

  const end = await jsonFetch(base, "/api/sessions/S1/end-recording", { method: "POST", body: { at: 4 } });
  assert.equal(end.body.session.clinicalStatus, "pending_review");

  const adj = await jsonFetch(base, "/api/adjudications", {
    method: "POST",
    body: { adjudicationId: "ADJ1", sessionId: "S1", appointmentId: "A1", scopeKey: "m1", therapistId: "T1", at: 5, decisions: [{ movementCode: "m1", verdict: "confirmed", segmentIds: ["SEG1"], assistanceUsed: "none" }] },
  });
  assert.equal(adj.status, 201, JSON.stringify(adj.body));
  assert.equal(adj.body.adjudication.overall, "confirmed");

  // 核销 + 核销员视图。
  const redeem = await jsonFetch(base, "/api/entitlements/E1/redeem", { method: "POST", body: { reviewerId: "R1", attestationIds: ["ADJ1"], idempotencyKey: "http-k-1", at: 6 } });
  assert.equal(redeem.status, 200, JSON.stringify(redeem.body));
  const review = await jsonFetch(base, "/api/entitlements/E1/review");
  assert.equal(review.body.entitlement.state, "consumed");
  assert.equal(review.body.reuploadAssessment.wouldChargeAgain, false);
  assert.ok(review.body.preservedConfirmations.some((c) => c.adjudicationId === "ADJ1"));

  // 患者五分区查询。
  const status = await jsonFetch(base, "/api/patients/P1/status");
  assert.equal(status.status, 200);
  for (const key of ["acquisitionFacts", "therapeuticValidity", "pendingScope", "entitlements", "nextActions"]) {
    assert.ok(key in status.body, `缺少 ${key}`);
  }
  assert.equal(status.body.acquisitionFacts.duplicateFactsIgnored, 1);

  // 交接回放端点。
  const replay = await jsonFetch(base, "/api/replay/handover", { method: "POST", body: {} });
  assert.equal(replay.status, 200, JSON.stringify(replay.body).slice(0, 500));
  assert.equal(replay.body.ok, true);
  assert.equal(replay.body.branches.length, 2);

  // 404。
  const notFound = await jsonFetch(base, "/api/nope");
  assert.equal(notFound.status, 404);
});

test("HTTP API：领域错误返回结构化错误体（角色越权 403）", async (t) => {
  const server = createServer(new RehabService());
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await jsonFetch(base, "/api/actors", { method: "POST", body: { actorId: "P1", role: "patient" } });
  await jsonFetch(base, "/api/actors", { method: "POST", body: { actorId: "T1", role: "therapist" } });
  await jsonFetch(base, "/api/plans", { method: "POST", body: { planId: "PL", publishedBy: "T1", movements: [{ code: "m" }] } });
  // 患者发布方案：publishedBy 不做角色校验（方案发布只要求字符串），但判定要求治疗师。
  await jsonFetch(base, "/api/devices", { method: "POST", body: { deviceId: "D1" } });
  await jsonFetch(base, "/api/entitlements", { method: "POST", body: { entitlementId: "E1", patientId: "P1" } });
  await jsonFetch(base, "/api/appointments", { method: "POST", body: { appointmentId: "A1", patientId: "P1", planId: "PL", window: [0, 1] } });
  await jsonFetch(base, "/api/appointments/A1/confirm", { method: "POST", body: { entitlementId: "E1" } });
  await jsonFetch(base, "/api/sessions", { method: "POST", body: { sessionId: "S1", patientId: "P1", planId: "PL", appointmentId: "A1" } });
  const forbidden = await jsonFetch(base, "/api/adjudications", {
    method: "POST",
    body: { sessionId: "S1", therapistId: "P1", decisions: [] },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, "ROLE_FORBIDDEN");
});
