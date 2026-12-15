# MQG 验收与证据索引（v0.3.2）

> 旧版「V1 · 十二项总验收」已过时：其中“desktop profile 已写入”“尚未发出真实探针”
> “官方单价需手填”等说法与 0.3.0 的真实记录矛盾，已在本版本移除。当前事实如下。

## 当前版本自动验证（v0.3.2）

- 类型检查：`tsc -p tsconfig.json --noEmit` 与 `tsc -p tsconfig.test.json` 均为 0 错误。
- 构建：`node node_modules/typescript/bin/tsc -p tsconfig.json`，`lib/` 与源码同步（CI 会检查）。
- 测试：`node --test --test-isolation=none` → **388 tests / 388 pass / 0 fail**（Node v24.20.0，Windows，2026-12-15）；其中 `retention.test.ts` 11 条覆盖年龄/容量裁剪、预算优先、state 重放、循环不增长与内存释放。
- 本地微基准（合成临时目录，3 轮中位数）：200 条 JSONL 记录批量追加 1.14 ms，逐条追加 213.8 ms，约 **187×** 提升；
  未降级门禁每次调用约 0.00033 ms（1 MiB 参数），旧审查基线单次 `evaluateExecution` 约 2.31 ms。
- v0.3.1/v0.3.2 的修复与保留功能验证全部来自离线自动测试与本机临时目录微基准；**没有新增真实宿主主动探针**，
  未修改、未重载运行中的 desktop profile。

## 历史真机证据（v0.3.0，隔离临时 profile）

- 被动采集：订阅 Go 与官方 account 双路由、完整思考流、Proxy 字节计数；28,878 字节真实思考正文零泄漏。
- 门禁：真实 `ToolExecutionPipeline` 16/16 断言通过，并拦截真实高危 `pwsh` 调用。
- 一轮经授权的真实 `/mqg check 1`：Go=2、官方=0；L1 PASS；`UNKNOWN → HEALTHY`；预算预留与结算完成。
- 细节见 [CHANGELOG.md](CHANGELOG.md) 的 `0.3.0` 节与 [docs/evidence/](docs/evidence/)。

## 仍未真机验证 / 已知边界

- Phase 6B（`/mqg check 2` 双侧配对）、真实 `reasoningTokens`、真实 `max-tokens` 截断、交互式 HMR。
- `raw usage` 与成功请求的 provider 原始 requestId 在宿主不可得，无法做权威账单对账。
- 自动有界保留默认开启：每小时执行一次，telemetry/audit 各 8 MiB、30 天；预算记录至少 40 天且优先于软上限；state 只保留每路由最新快照。
- 模型信号的重复 id 去重只在当前 64 条组环内生效；混合 usage/proxy 轨道的窗口语义仍按现有测试行为。
