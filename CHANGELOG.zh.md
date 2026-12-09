# 更新日志

## 0.3.2 - 2026-12-09

### 兼容性（serve 0.1.15 → 0.1.18）

- serve 0.1.16 起的排队协议：会话忙时，同步 prompt 路由可返回带 `receiptId` 的 HTTP 202，而不是拒绝该轮任务。bot 通过 `GET /session/:id/receipt/:receiptId` 跟踪回执，并把 `deliveryMessageID` 视为消费了该输入的 assistant 步骤，只转发能归属到这次投递的最终回复。断开 HTTP 请求后，已接纳的任务仍在服务器上运行，因此等待超时只停止等待，不会中止其他客户端也在使用的会话。
- 保留 serve 0.1.15 的旧行为：409 `SessionBusyError` 仍会先中止卡住的 runner 并重试一次，中止与重试期间保留会话占用，不会提交重叠的任务。
- 先记录 HTTP 状态再做错误映射（`ServerResponseError`），外部服务器的 403 目录拒绝不再被误认为“接纳状态未知”，接纳结果不明时绝不重复提交 prompt。

### 新功能

- **排队 prompt。** 发到忙会话的消息会被确认已排队；任务在后台运行时，Telegram 长轮询仍可响应 `/cancel` 与权限回调；直至服务器报告结果且结果可归属到本次投递之前，bot 会持续跟踪回执。无法关联到明确的最终回复时，bot 会提示到 MiMo Code 中打开会话查看结果，而不是臆测回复内容。
- **未确认任务保护。** 若任务在接纳确认前超时，或回执无效、状态未知、或在会话仍存在时消失，bot 会保留该会话的保护状态（`detachedTurns`）：在 `/cancel` 中止整个会话之前，Bot 拒绝继续发送、切换、删除或切换工作区。服务器确认会话已删除时，保护自动解除。对接纳未确认或回执已消失的任务使用 `/cancel` 会中止会话，而不是把任务误报为已结束。
- **Agent 目录校验。** `/use` 现在列出服务器实际提供的 agent 并拒绝不可选的 agent；服务器没有旧版 Compose agent（上游已于 0.1.16 移除）时，`/compose` 会说明情况，并指引改用 `/use build` 下的 `compose-next` 技能。`/status` 与帮助文本与实时目录一致。
- **生命周期加固。** 托管服务器的就绪状态按所拉起的进程核验；切换工作区时重连 SSE；启动期间收到 SIGTERM/SIGINT 时会关停已拉起的服务器，不再留下孤儿进程或静默退出。

### 修复

- 回执被拒绝或无效时可恢复，且不会重复提交 prompt、也不会丢失取消能力：接纳状态保持「未知」且可取消，直至服务器确认结果。
- 工作区选择现在会复查已结算（settled）的回执，不再被残留的本地状态永久挡住。

### 文档

- 实测目标版本修正为 MiMo Code v0.1.18（v0.1.15 仍支持忙会话重试路径）；排队与取消语义已写入 `README.md` 与 `docs/USAGE.md`，0.1.16 起的排队协议已记录在 `AGENTS.md`。

### 测试

- `bun run lint`、`bun run typecheck`、`bun test` 全部通过，共 306 个测试，含持久化排队 prompt 的回归覆盖：回执跟踪、接纳超时不中止共享会话、未确认与无效回执、回执消失、工作区切换拒绝、排队任务取消。
- `tests/e2e-real.ts` 新增了对真实 0.1.18 的回执检查（202 接纳、回执结果、投递归属），并保留原有 0.1.15 协议检查；PR #13 中真实 0.1.15 与 0.1.18 各通过 11 项协议检查（在线模型调用跳过）。
- 新增非变更式的 `make ci` 目标（lint、类型检查、测试、临时目录构建）。

## 0.3.1 - 2026-10-06

### 兼容性（serve 0.1.10 → 0.1.15，并对上游 main 重新核验）

- 已对真实 serve 0.1.15 与上游源码逐项核验：bot 使用的全部端点不变；新协议行为已处理（见下方修复）。
- 409 BusyError：serve >= 0.1.15 对忙 session 的 prompt 直接返回 409 而不再排队。bot 现在会先 abort 卡住的 runner 并重试一次，仍失败则报出明确错误。
- 403 directory 防护：serve >= 0.1.15 拒绝服务器工作目录之外的 `?directory=`。外部服务器（`MIMO_API_URL`）路径不匹配时现在给出可理解的错误说明，而非裸状态码。
- 空白体 prompt 响应：失败的 run 可能返回 200 + keep-alive 空格（或空体），真实原因只通过 SSE `session.error` / `info.error` 送达。客户端不再抛出 JSON 解析错误，始终浮出真实原因。
- 工作目录解析为真实路径（macOS 上 `/tmp` → `/private/tmp`）。服务端按解析后路径存取 session，此前符号链接形式的 `MIMO_WORK_DIR` 会导致 `/sessions`、`/status` 显示 0 个会话。

### 新功能

- **权限请求超时（ask-timeout）。** 用户一直不点击的权限按钮不再挂住整个 run。bot 通过 `POST /permission/ask-timeout` 端点配置超时（`MIMO_PERMISSION_ASK_TIMEOUT_MS`，默认 120000ms，`0` 禁用）：用户未应答的请求由服务器自动拒绝，且模型会被告知这是超时保护、并非用户明确拒绝。该状态是 instance 级（进程重启即失效），bot 每个服务器实例施加一次并在崩溃重启或 `/workdir` 切换后重施；瞬时重连不会重复 POST（避免覆盖其他客户端的设置）。服务器替 bot 解决请求、或 abort 丢弃请求时，bot 撤下失效按钮并发送过期说明。`MIMO_SKIP_PERMISSIONS=true` 时跳过 ask-timeout 配置。
- **question 工具 never-ask 模式。** bot 同时启用 `POST /question/never-ask`，作为既有会话级 `question: deny` 规则的纵深补充：若模型仍经由 question 工具发起提问，服务器以 headless 方式自动解析，并指示模型自行选择最合适的方案。该模式与权限模式无关，始终生效；可通过 `MIMO_QUESTION_NEVER_ASK`（默认 true）关闭。
- 两者均为尽力而为：服务器缺少对应端点时仅告警并继续，bot 照常启动与服务。
- `/status` 现同时显示配置的 ask-timeout 时长。

### 文档

- 版本说明修正：0.1.15 为实测目标版本。bot 的恢复路径（409 busy、空白心跳响应、directory 防护）是 0.1.15 行为；更旧的服务器上可选的策略调用会降级并告警，不会失败。
- 裸 `mimo serve` 不再默认绑定 4096——上游已移除该偏好。手动启动服务器的说明现在必须携带 `--port`。
- 新增环境变量已写入 README、`.env.example` 与 `docs/USAGE.md`。
- AGENTS.md 记录了核验结论，以及 prompt 路径为何保留同步 `/message` 而不迁移到新的 `prompt_async`（SSE 完成信号只为 main agent 发布，且 `session.idle` 已标记废弃）。

### 修复

- `/delete` 无参数时按文档回退到当前会话（`ctx.match` 是空字符串而非 undefined，`??` 回退此前永不生效）。
- run 完全静默结束（无内容、无事件——MiMo 免费 API 下线即此场景）时，现在回复诊断信息，而不是让用户看着 typing 后陷入沉默。

### 测试

- 267 个测试，含两套端到端套件：通过真实 createBot()/MimoClient 栈对接协议级忠实的 serve 0.1.15 替身（`src/testing/fake-mimo-serve.ts`），覆盖 Telegram update → 命令路由 → mimo 调用 → 回复（会话/聊天/模型/agent 各命令）、权限按钮往返、服务端替 bot 解决权限请求（撤按钮 + 失效通知）、abort/cancel 丢弃请求、策略施加（ask timeout + never-ask）于连接时、按 instance 去重、外部服务器上 `/workdir` 重施、旧版服务器降级（端点缺失）、SSE 重连、超时断连、空白心跳响应、真机捕获的 0.1.15 事件形状。
- `bun tests/e2e-real.ts`：对真实 serve 的 12 项端到端检查（健康/semver、符号链接 workdir 解析、session 生命周期、403 防护、404 映射、`POST/GET /permission/ask-timeout` 含 `null` 的报文往返、`POST/GET /question/never-ask` 往返、`applyServerPolicy` 实弹、SSE 帧、prompt 失败浮出；可用 `MIMO_TEST_MODEL` 启用真实模型往返）。

## 0.3.0 - 2026-08-07

### 破坏性变更

- 架构迁移：bot 不再为每条消息 spawn 一个 `mimo run` 进程，改为管理常驻的 `mimo serve` 子进程，通过 HTTP + SSE 通信。会话持久化在服务端（SQLite），bot 或 serve 重启后仍可继续。
- 移除仅 CLI 可用的命令：`/models`、`/stats`、`/export`、`/providers`（新架构下无对应服务端 API）。
- `MIMO_API_URL` 语义变化：现在表示连接一个已运行的 `mimo serve`，而非将 `mimo run` attach 到远程服务。

### 新功能

- 常驻 `mimo serve`（托管子进程）：自动拉起、健康检查、崩溃自动重启、优雅退出；`MIMO_SERVE_PORT` 配置端口（默认 4096）。
- 交互式权限审批：权限请求以 Telegram 内联按钮呈现（✅ 允许一次 / ⚡ 总是允许 / ❌ 拒绝），不再静默拒绝或全量放行；CSPRNG token + TTL 清理。
- `/cancel` 通过服务端 API 中止任务，并处理竞态窗口（会话创建期间的取消也会生效）。
- `/workdir` 切换目录时重启托管 serve；会话在切换后仍可继续。
- `/use` 动态列出服务端 agent；`/status` 显示服务器地址、版本与权限模式。
- 模型/供应商错误（如模型不支持、配额耗尽）会展示给用户，而不是返回空回复。
- 失效会话恢复同时兼容 404 响应与 serve < v0.1.10 的 200+空响应。
- `/new`、`/delete` 对已删除（失效）会话容错。

### 修复

- prompt 响应体 parts 作为权威内容来源，SSE 累积文本作为兜底——无 SSE 订阅时也能返回内容。
- 修复 `/workdir` 切换失败时无错误反馈（重复应答回调查询吞掉了提示）。
- 权限 token 改用 CSPRNG；权限字符串 HTML 转义；回复失败时保留按钮以便重试。

### 测试

- 198 个单元测试，覆盖 fake HTTP + SSE 服务（会话 CRUD、prompt 参数、SSE 事件转换、失效会话恢复、超时、取消竞态、权限路由）。
- 13/13 集成测试通过，基于真实 `mimo serve`，含一次真实模型往返。
