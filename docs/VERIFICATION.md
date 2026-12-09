# 真机验证方法（可复现）

本文说明如何在本机复现 `docs/evidence/` 里的两份证据。**不包含任何具体 provider 名或
本机路径**——那些属于你的环境，请自行代入。

## 1. 门禁真实管线验证（无需网络、无需模型、无副作用）

证据文件：`docs/evidence/gate-real-pipeline.txt`

做的事：直接用本机安装的 `@deepseek-ai/dsh-tools` 里**真实的** `ToolExecutionPipeline`
跑一次工具调用，把插件自己的 `lib/gate.js` 接入 `tools/pre-execute` 与最终 guard，然后断言：

1. `pre-execute` 返回 deny 时，工具体一次都没被调用；
2. 其它监听器（含故意返回 `allow` 的下游监听器）**无法撤销** guard 的拒绝；
3. 一次性授权恰好放行一次，第二次重新拒绝；
4. 未降级时门禁完全不介入。

为什么这不是 Mock：被测对象是宿主真实的管线实现（`lib/pipeline.js`），验证的是
"拒绝 → 不进执行体" 这条链路在真实代码里的顺序，而不是我们自己写的一个模拟器。

复现要点：

- 用宿主自带的 Node（`ELECTRON_RUN_AS_NODE=1`）运行，才能解析 ASAR 内的包；
- `ToolExecutionPipeline` 不在包根导出里，需从 `lib/pipeline.js` 直接引入；
- 提供一个最小的 `ctx`（`waterfall` / `get` / `emit`）与 `ctx.tools.checkGuards`，
  用 `source.get` 覆盖工具注册表查找；
- 用一个计数哨兵替代真实工具，断言其调用次数为 0。

## 2. 真机挂载与 L0 采集验证

证据文件：`docs/evidence/real-host.txt`

做的事：用真实 CLI 启动一个**一次性 profile**，把插件挂进去，跑一个 headless 任务，
然后检查三份 JSONL 是否被创建、真实 `session/event` 是否被解析成正确字段。

步骤概要：

1. 在 `$DSH_HOME/profiles/` 下新建一个临时 profile（`package.json` + `cordis.yml` +
   `cordis.patch.yml` + `pnpm-workspace.yaml`）。**不要改日常 profile。**
2. 在它的 `cordis.patch.yml` 里 insert 一条指向插件构建产物绝对路径的 entry，
   并给出你会用到的模型路由配置。
3. 用 CLI 以该 profile 启动一个 headless 任务。
4. 检查 store 目录：
   - `state.jsonl` 有 `meta`（含伪名化密钥）与 `store` 两条；
   - `telemetry.jsonl` 有真实 attempt 记录，且 `provider` / `model` / `protocol`
     与你配置的路由一致；
   - `audit.jsonl` 有结构化错误归因与规则可用性记录。
5. 断言落盘内容不含 Prompt、reasoning、工具参数正文或任何密钥。
6. 验证完毕**删除该临时 profile** 与它的 store，别留在机器上。

注意：一次性 profile 通常无法解析日常 profile 里已存的凭据，因此模型调用本身可能以
`MISSING_CREDENTIAL` 失败。**这恰好也验证了结构化错误类提取**——失败不是验证失败，
只要它能被正确归类即可。真正的模型连通性验证需要 `/mqg check 1`（2 次订阅通道请求）。

## 3. 探针连通性与字段冒烟

前置条件（缺一项就会被安全跳过并说明原因）：

- 已配置两侧路由（`goProvider` / `goModel` / `officialProvider` / `officialModel`）；
- 两侧 `model` 与 `reasoningEffort` 相同；
- `activeAuditEnabled: true`；
- `goRoundAllowancePercent > 0`（订阅通道额度占用是**你声明**的事实，程序无法探测）。

然后：

```
/mqg check 1
```

它只发 2 次订阅通道请求、0 次官方请求。结果写进 `audit.jsonl` 的 `probe-outcome`，
并在 `/mqg status` 的 `quality` 段体现为 `UNKNOWN→HEALTHY`（两题全对）或
`UNKNOWN→SUSPECT`（两题全错）。

> 提醒：`maxRoutineRequestsPerDay` 默认 12，一轮 L2 正好用满当天额度，所以 L1 与 L2
> 建议分开跑，或按需调高该上限。
