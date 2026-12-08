# 小肥鱼第 3 批验收报告

2026 年 12 月 8 日。正式后端已升级至 `0006_external_delegations`，构建为 `bbb08a3683e3b8f9282fbe88c06dc02f493ac8ea2a5bf2fda2270eaf67c3a6a6`。北京时间 14:42:12，QQ 通道重新就绪。正式工具授权为关闭、修订 1。小鱼负责身份、会话、上下文、模型、运行和 QQ 投递。管理员启用后，已验证的主人可以从 QQ 私聊委托一项固定的只读作业。管理入口位于本机设置页的「DSH 外部工具」。[生产切换记录](../backups/phase3/live/cutover.json)

## 第 3 批核心签收

第 4 批开始前逐份核对源码提交 `9d0fd67256d4a18b31b04b08f65883a74c7e4f7a` 中的 29 个交付文件、运行构建、正式恢复包及 26 表冷恢复证据，实际隐私字段匹配数为 0。正式 DSH 权限关闭。本地签收标签为 `fish-phase3-20261208`。另一账号真实 QQ 私聊、正式 QQ 渠道触发 DSH 工具是两项独立的待补验事项。前述测试通道结果只证明真实模型和执行器的往返。

## 第 2 批固化

逐一核对了第 2 批 27 个交付文件与既有源码提交 `d622a73a6dbab70522fcfc45e060e89bdd9fb7b4`，实际私有字段抽查 67 项，匹配为 0。扩大到含短消息的全文比对时，唯一相同文本是第 1 批服务在保存绑定消息前写入的固定脱敏占位符，已按两处赋值代码核实。[Git 对象与脱敏占位符核查](../backups/phase3/live/phase2-git-check.json)

检查了运行构建 `450bbb70d127fe6fa1796250a207ec0085ada46a9cacd24c698816f68de96019`、`0005_agent_runtime` 和第 2 批正式恢复包的 24 表冷恢复记录。保留完整验收报告后建立本地签收提交 `cdf45a1de095273331c036b8005f54099cc39283` 及标签 `fish-phase2-20261208`。本批 Git 写入仅限该本地提交和标签。另一账号真实 QQ 私聊沿用待补验结论。[第 2 批报告](phase2-acceptance.md) · [第 2 批配套恢复记录](../backups/phase2/post-upgrade/20261208T061639424117Z/restore-verified.json)

## 核实的 DSH 接口与旧依赖

核对了本机安装包内的 `desktop-runtime.json` 和下列模块的实际实现。版本为 macOS arm64 的 `0.2.2-rc.5`、宿主协议 4、Node 24.21.0。真实调用使用这份安装的官方 CLI。[安装包接口与文件摘要](../backups/phase3/live/dsh-interfaces.json)

| 已有能力 | 接口与处理 |
| --- | --- |
| 宿主作业 | `@deepseek-ai/dsh-jobs-local` 的 `ctx.jobs.attachController`、`start(spec)`、`get(id)`、`readAt(id, offset)`、`wait(id, timeout)`、`kill(id, caller, reason)` 可直接在专用 Cordis 插件中复用。自检生产者读取自身的运行态，将结果写入原生作业输出，适配器取得原生编号与终态。 |
| 作业远程控制器 | Typert 的 `job.list`、`job.follow` 提供观察流，`job.kill` 按会话可见性取消作业。这一控制器没有通用提交方法。插件通过原生 `start` 提交审核过的固定生产者。 |
| 通信与认证 | 原桌面网关通过 `connection.admitConnection` 建立连接身份后分派请求。独立插件使用自己的本机 Unix 套接字和私有配对凭证，按协议版本返回能力清单。个人桌面网关凭证无需导入。 |
| 工作区与会话 | 宿主有 `workspaceRegistry.list` 和工作区控制器。SDK 的 stdio JSON-RPC 有 `initialize`、`session/prompt`、`session/query`、`session/resume`、`session/wait`。独立工具的输入协议不接受会话或工作区参数。 |
| 旧插件与进程管理 | `lib/host.js` 的模型及系统提示注入、`lib/catalog.js` 的工作区枚举、`lib/companion-home.js` 的主会话接管、`lib/private-*.js` 的路由、`lib/avatar/desktop-host.js` 的桌宠子进程，以及 `lib/adapters.js`、`lib/identity-sync.js` 的插件配置联动，均留在旧控制台。独立服务启动只装配本地客户端对象，专用 DSH 进程由管理员单独启动。 |

旧控制台其他资源、原始数据和第三方插件的定位见第 0 批盘点。[旧依赖位置](dsh-dependencies.md)

## 调用链路与权限

1. QQ 入站沿用现有适配器和去重机制。Agent Runtime 绑定 Agent、角色版本、会话、受众、本人匹配和记忆授权。管理员开启授权且调用来自已验证的官方 QQ 本人私聊时，Tool Registry 才向 Kimi 公布 `dsh_runtime_check` v1。
2. Tool Executor 再次校验权限、工具版本、只读风险等级和空参数结构。委托服务先在 PostgreSQL 提交内部 UUID，关联 Run、工具调用号、发起人、房间和授权修订，再调用适配器。同一个 Run 和调用号只有一条委托。一条本人委托等待 DSH 时，另一个线程可以处理其他房间的 QQ 消息。
3. DSH 专用适配器仅开放以下四个本机插件接口。通信检查套接字与密钥的属主、类型及权限。配对使用专用 Bearer，进程收到独立环境和临时原生配置。配对、宿主授权及按 UUID 记录的作业账本保存在管理员的私有执行目录。
4. DSH 返回结构化状态和固定八位大写十六进制校验码。后端拒绝多余字段、未知状态、跨任务编号与格式错误的输出。成功结果作为 `role=tool` 的数据交回 Runtime。进入后续模型轮次前重新核验身份、角色、受众与授权修订，并核对执行端授权。QQ 发件箱仍独立处理最终投递。

| 专用插件协议 v1 | 传递内容 |
| --- | --- |
| `GET /v1/capabilities` | 已认证的健康检查、工具名称与固定操作清单 |
| `POST /v1/checks` | 请求体仅含内部 `request_id`。额外字段在工具入口和宿主两处拒绝 |
| `GET /v1/checks/{uuid}` | 查这一委托的原生编号、状态和通过校验的结果 |
| `POST /v1/checks/{uuid}/cancel` | 只取消这一作业，分别记录已确认、已完成、取消中或结果待核实 |

上述 HTTP 路径由本批专用插件提供。DSH 作业只收到不透明委托编号及协议认证信息。模型密钥、QQ 凭证、正式库连接、聊天原文、身份标识、人设、记忆、系统提示和任意命令均不在请求体中。群聊、访客、模拟来源和未获授权的调用不能提交 DSH 作业。固定工具禁止参数，写文件、外部发消息、读取私有资料等业务能力均未注册。[委托服务](../backend/app/service/delegations.py) · [客户端](../backend/app/stores/dsh_adapter.py) · [DSH 端固定生产者](../backend/integrations/dsh/plugin.mjs)

## 验收结果

| 项目 | 实际结果 |
| --- | --- |
| 原有与新增回归 | **87 项通过**，含原有 67 项、新增 20 项。覆盖工具越权、恶意附加参数、协议返回校验、执行中停用或取消、反馈前撤权、同一提交去重、服务重启及其他房间并发处理。测试依赖有一条 Starlette 弃用提示。 |
| 上下文评估 | **3/3 通过**。证据召回率和发言人准确率均为 1，越权条目和重复条目均为 0，三项均符合预算。 |
| 真实 Kimi → 真实 DSH → Kimi | 使用空的临时 PostgreSQL、测试主人的官方格式私聊事件和 QQ 测试传输。真实 `kimi-k3` 在自动选择模式下提交 **1 次**，原生作业 `fishcheck-e612884311cf47e1` 完成。第 2 次实际模型请求携带当次随机码 `AA895EC4`，最终回复包含同一码。共 2 轮模型推理，该委托从后端登记到完成共 347 毫秒。 |
| 真实宿主故障 | 启动前查到执行端不可达。错误配对得到 HTTP 401，多余字段得到 400，宿主显式撤权后拒绝连接。重复提交同一 UUID 返回同一原生编号，主动取消得到 `killed`。执行中停宿主后查到连接中断，重启后按原编号核对为 `unknown`，原生任务未被重新执行。 |
| 完全无法访问 DSH | 离线演练由操作系统拒绝访问原 DSH 安装、原数据目录和外部 IP，QQ 测试事件、内置工具与发件箱仍能完成。在另一份空库中，操作系统同样禁止读取 DSH、正式运行目录及配置，使用真实 Kimi 完成普通问候（1 轮、0 工具）和群聊内置计算（2 轮、1 次 `add_numbers`，结果 6363）。这两项新消息通过 QQ 测试传输。 |
| 管理页 | 无头 Chromium 连接独立设置 API，实际验证监控令牌被拒、管理员启停、连接检查、委托关联 Run、原生编号、结果待核实、取消回显及移动宽度深色显示。正式授权保持关闭。 |
| 生产 QQ | 正式后端重启后收到腾讯连接 `ready`。#14 的提问消息 25 引用 24，机器人消息 26 回复 25，消息、发件箱、事件摘要与升级前逐字段一致。#21 为本人私聊、1 轮推理、0 次工具。两条均有腾讯 HTTP 200、1 次投递、出站编号及追踪字段。 |

本机证据记录了实际模型往返、宿主故障、浏览器操作及历史数据核对结果。[最终回归、评估与回滚演练](../backups/phase3/drills/20261208T065336998524Z/result.json) · [真实 Kimi/DSH 证据](../backups/phase3/live/dsh-smoke.json) · [真实 Kimi 无 DSH 验证](../backups/phase3/live/no-dsh-kimi.json) · [浏览器验证](../backups/phase3/live/settings-ui.json) · [#14 完整性核验](../backups/phase3/live/run14.json)

## 数据库与恢复

- 在引入迁移前，对生产 `0005_agent_runtime` 建立了同一快照下的数据库导出、24 表摘要、配套源码与校验清单。[升级前恢复包](../backups/phase3/pre-upgrade/20261208T062505601062Z/manifest.json)
- `0006_external_delegations` 新增 `fish_external_grants` 和 `fish_delegations` 两张表，保留现有 QQ、角色、会话、工具与运行记录。升级前后本人绑定、角色、固定主会话 #25、模型能力配置和两条历史回执均核对相同。[迁移源码](../backend/migrations/versions/0006_external_delegations.py)
- 在隔离副本实际执行 `0005 → 0006 → 0005 → 0006`。回退原地停放两张新表，旧版只读后台可查看历史和升级后新增的 QQ 回执。重新升级恢复原表与检查点。另用一条有 DSH 委托、原生编号和 QQ 测试回执的运行验证两次切换后的记录一致。
- 正式运维回退顺序为停用新委托、查验在途或不确定作业、排空生成和投递、备份当下数据、停止新版服务，在同一库执行 `alembic downgrade 0005_agent_runtime`，配套第 2 批源码先以 `scripts/rollback_monitor.py` 只读方式核验。重新启用新版时执行 `alembic upgrade head`，核对停放的委托、授权和回执。这样保留升级后进入的 QQ 消息。结果不明的外部作业沿用原 UUID 核对。[只读回退入口](../backend/scripts/rollback_monitor.py)
- 升级后的正式恢复包已在独立、断网的 PostgreSQL 中从零恢复，核对 **26 张表**的行数和内容摘要、主人身份、固定会话、DSH 关闭状态、#14 和 #21 等腾讯回执。最终配套恢复包生成于北京时间 14:54:31，包含修正后的独立 DSH 启动器，位于本机 Git 忽略目录。[正式恢复包](../backups/phase3/post-upgrade/20261208T065431541504Z/manifest.json) · [冷恢复核验](../backups/phase3/post-upgrade/20261208T065431541504Z/restore-verified.json)

## 本机管理

双击原有「启动小肥鱼.command」可复用或启动独立服务。进入设置页、用设置令牌解锁即可看到工具授权和最近委托。管理员要实际启用时，在项目根目录单独运行下列命令，保持该终端运行，再在设置页确认「启用工具」并「检查连接」。

```bash
backend/.venv/bin/python -B backend/scripts/start_dsh_executor.py
```

管理员可在设置页停用工具。要单独撤销宿主一侧授权，在另一终端运行同一脚本并附加 `--permission revoke`，重新授权使用 `--permission allow`。执行终端按 Ctrl+C 可停止专用实例。在项目目录实测时，发现安装版 DSH 直接从原配置路径启动或继承私有目录以外的日志文件时会提前退出。交付版每次在独立临时目录生成原生配置，把执行日志写入配对目录内的 `executor.log`，并持久保留配对、授权及作业账本。这一启动方式已从项目实际运行目录结构完成联调。管理页只访问小鱼的 `/v1/settings/dsh` 系列接口。[管理页](http://127.0.0.1:18764/settings#dshHeading) · [独立启动器](../backend/scripts/start_dsh_executor.py)

## 实际交付文件

相对仓库根目录共 29 个文件。28 个后端文件与最终演练及正式恢复包内的源码逐份核对。正式服务构建标识覆盖后端和 DSH 插件，独立命令行启动器另以 SHA-256 与恢复包和真实联调记录核对。对交付文件检查实际配置值、完整人设、历史消息全文（含短消息）及平台标识，匹配数为 0。生产配置、数据库、配对密钥和恢复包均在 Git 忽略范围内。[本机交付摘要](../backups/phase3/live/source-check.json)

| 范围 | 文件 |
| --- | --- |
| 管理接口与设置页 | `backend/app/api/delegations.py`、`backend/app/api/runtime.py`、`backend/app/api/settings.html` |
| 装配与配置 | `backend/app/bootstrap.py`、`backend/app/core/config.py`、`backend/app/core/version.py` |
| 表与协议 | `backend/app/crud/delegations.py`、`backend/app/models/delegation.py`、`backend/app/schemas/delegation.py`、`backend/app/schemas/runtime.py` |
| 编排与注册 | `backend/app/service/delegations.py`、`backend/app/service/agent_runtime.py`、`backend/app/service/replies.py`、`backend/app/service/runtime_tasks.py`、`backend/app/service/tool_executor.py`、`backend/app/skills/tools.py` |
| DSH 适配与启动 | `backend/app/stores/dsh_adapter.py`、`backend/integrations/dsh/package.json`、`backend/integrations/dsh/plugin.mjs`、`backend/scripts/start_dsh_executor.py` |
| 数据迁移与验收工具 | `backend/migrations/env.py`、`backend/migrations/versions/0006_external_delegations.py`、`backend/scripts/phase1_drill.py`、`backend/scripts/phase2_drill.py`、`backend/scripts/smoke_agent.py`、`backend/scripts/smoke_dsh.py` |
| 测试与报告 | `backend/tests/test_runtime.py`、`backend/tests/test_delegations.py`、`docs/phase3-acceptance.md` |

## 剩余边界

- 本批真实闭环验证了指定 Kimi 网关及本机安装的 DSH。该闭环的 QQ 入站和投递使用测试通道。正式 QQ 的证据为重连及既有真实回执。另一账号真实私聊继续待补验。
- 原生作业注册表在 DSH 进程内。若在终态写入前宿主退出，专用账本保留原编号，结果可能长期为「待核实」。不能据此宣称成功或自动重投。宿主配对信任本机操作系统账号，原生接口升级需复验。
- 本批启用范围限一项只读自检。旧控制台 43 项既有失败沿用第 0 批单列记录。正式恢复包保存在本机磁盘。第 3 批到此交付，下一批等待确认。
