import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

test("examples/demo.mjs 端到端演示以退出码 0 完成并打印成功标记", () => {
  const run = spawnSync(process.execPath, ["examples/demo.mjs"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(run.status, 0, `demo 失败：${run.stderr}\n${run.stdout}`);
  assert.match(run.stdout, /演示完成/);
  assert.match(run.stdout, /CROSS_EPOCH_MERGE_FORBIDDEN/);
  assert.match(run.stdout, /不会再扣/);
});

test("既有契约校验脚本与 npm run check 所依赖的校验器仍然有效", () => {
  const run = spawnSync(process.execPath, ["src/check-scenario.mjs", "fixtures/scenario.json"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /合成资料结构有效/);
});
