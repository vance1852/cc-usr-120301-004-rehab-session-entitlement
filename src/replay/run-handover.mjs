#!/usr/bin/env node
// 交接场景回放 CLI：node src/replay/run-handover.mjs [handover-scenario.json]
// 依次回放两个分支，打印中文办理报告；任一不变量失败则退出码 1。

import process from "node:process";
import { loadHandoverScenario, replayAll, renderAllReport } from "./handover.mjs";

export function runHandoverCli(argv = process.argv.slice(2)) {
  const pathArg = argv[0];
  try {
    const scenario = loadHandoverScenario(pathArg);
    const replay = replayAll(scenario);
    process.stdout.write(`${renderAllReport(replay)}\n`);
    return replay.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`交接回放失败：${err?.stack ?? err?.message ?? err}\n`);
    return 2;
  }
}

// 直接运行时（node src/replay/run-handover.mjs [scenario]）自动执行；
// 被 src/cli.mjs 导入时由 CLI 调用 runHandoverCli。
if (process.argv[1] && process.argv[1].endsWith("run-handover.mjs")) {
  process.exitCode = runHandoverCli();
}
