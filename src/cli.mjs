#!/usr/bin/env node
// 统一命令入口：
//   node src/cli.mjs serve [--port 4100]   启动 HTTP API
//   node src/cli.mjs replay [scenario.json] 回放交接场景并打印报告
//   node src/cli.mjs demo                   运行可替换规则集的端到端演示
// 也可以直接使用 npm scripts：npm run serve / npm run handover / npm run demo。

import process from "node:process";

const [command, ...rest] = process.argv.slice(2);

function help() {
  console.log(`cc-rehab-session-entitlement
用法：
  node src/cli.mjs serve [--port 4100]   启动 JSON API（默认 4100，可用 PORT 环境变量）
  node src/cli.mjs replay [file.json]   回放 handover-scenario.json 两个分支
  node src/cli.mjs demo                 运行第二套动作/设备/权益规则的端到端演示
  npm test                               运行全部测试
  npm run verify                         测试 + 契约校验 + 交接回放
`);
}

if (!command || command === "help" || command === "--help" || command === "-h") {
  help();
  process.exit(0);
}

if (command === "serve") {
  const { startServer } = await import("./server.mjs");
  const portIndex = rest.indexOf("--port");
  const port = portIndex !== -1 ? Number(rest[portIndex + 1]) : Number(process.env.PORT ?? 4100);
  const stateIndex = rest.indexOf("--state");
  const stateFile = stateIndex !== -1 ? rest[stateIndex + 1] : (process.env.REHAB_STATE_FILE ?? null);
  await startServer({ port, stateFile });
} else if (command === "replay") {
  const { runHandoverCli } = await import("./replay/run-handover.mjs");
  process.exitCode = runHandoverCli(rest);
} else if (command === "demo") {
  await import("../examples/demo.mjs");
} else {
  console.error(`未知命令：${command}`);
  help();
  process.exit(2);
}
