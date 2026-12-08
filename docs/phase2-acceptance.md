# 小肥鱼第 2 批验收报告

2026 年 12 月 8 日。独立后端已切换到构建 `450bbb70d127fe6fa1796250a207ec0085ada46a9cacd24c698816f68de96019`，正式 PostgreSQL 为 `0005_agent_runtime`。普通聊天与本机工具任务共用同一个 Agent Runtime。最终构建通过 **67 项独立后端测试、3 项上下文评估**，真实 Kimi K3 完成了普通问候和指定工具的两轮任务。[正式切换记录](../backups/phase2/live/cutover.json) · [实际网关与运行记录](../backups/phase2/live/runtime-release.json)

## 第 2 批签收与本地固化

用户已确认第 2 批验收通过。固化前工作树干净，27 个交付文件已在源码提交 `d622a73a6dbab70522fcfc45e060e89bdd9fb7b4` 中。逐一核对 Git 对象与交付摘要，27 项一致；用 67 项实际私有值比对交付内容，匹配数为 0。已再次校验正式服务、源码、24 表恢复记录、#21 回执及配套备份摘要，构建均为上列版本。签收提交使用本地标签 `fish-phase2-20261208`。下文记录首次交付时的状态。另一账号的真实 QQ 私聊投递继续待补验。

## 第 1 批固化

原 36 个交付文件已经位于源码提交 `ca699c9c5786e6fc0c84669068fe2fdd1ac6360f`。逐一比较 Git 对象与验收清单，36 份摘要相同；实际凭证、完整人设和受检的聊天及平台标识均无匹配，运行目录、数据库、备份由 Git 忽略。新增的本地签收提交为 `94a9d679feffe0dc7632f2efe5864a47b19f9bde`，本地标签为 `fish-phase1-20261208`。切换前重新核对了旧构建 `aeda660633e11d1c5d9048b57dfee9e0f8500d6d3378aafdb96e21160ca9ea63`、`0004_agent_identity` 和正式恢复包的 19 表校验结果。第 1 批的另一账号真实 QQ 私聊按用户决定单列待补验，可继续开发。此次 Git 操作均限本地。[第 1 批签收与正式备份](phase1-acceptance.md)

## 现有框架盘点

| 组件 | 第 1 批结束时 | 本批复用与补充 |
| --- | --- | --- |
| Agent Runtime | 部分完成。QQ 和模拟入站能建 Run、绑定身份、生成一次回复并交付 | 沿用 `ReplyRun.id` 作为唯一运行号，接入固定工作区本机任务。逐步核验身份并记录运行状态 |
| Agent Loop | 缺失。原回复服务一次调用模型后直接进入发件箱 | 增加有预算的模型→工具→模型循环，支持一次返回多项调用及跨轮继续推理 |
| Tool Registry | 缺失。上下文引擎原有的 tools provider 只读取已有资料 | 新增两项有版本的内置工具及其结构、权限和可用状态 |
| Tool Executor | 缺失 | 新增校验、执行、取消、超时、结果封装和持久化执行记录 |
| Task Manager | 部分完成。已有 PostgreSQL 租约、同会话串行、幂等入站和事务发件箱 | 在上述队列上增加运行期限、取消、每轮预留用量和工具检查点，本机任务按请求 ID 去重 |
| Event Bus | 部分完成。已有回复状态表、事务游标和 SSE | 同一游标合并结构化运行事件和原投递状态，支持按 Run 查询和断线续读 |

核心入口仍为 `backend/app`。API 接收或查询任务，`ChatService` 绑定身份和会话，`ReplyService` 领取原队列中的 Run，`AgentRuntime` 编排上下文、模型及工具。数据读写经现有或新增的 CRUD、ORM 和网关适配层。原 QQ 监听、消息适配、官方投递、回执、去重和发件箱继续使用。Context Engine 沿用既有的筛选、隔离、预算及本地压缩。[运行入口](../backend/app/service/agent_runtime.py) · [回复与投递](../backend/app/service/replies.py)

## 执行和权限

- 每个推理步骤先持久化轮数和预留 Token，再执行外部请求。每轮重新绑定本次运行的会话、工作区、角色版本、本人匹配、受众及记忆授权。构建上下文、可能的 Token 估算和正式生成处于同一身份策略共享锁保护下。工具执行及历史工具结果再次使用前也检查当前权限。QQ 长期记忆仍按原授权拒绝读取。
- 每次默认最多 **4 轮推理、4 次工具调用、累计 32,768 Token、120 秒运行时间**，单轮最多输出 4,096 Token。收到用量后按网关报告结算，缺少用量时按本轮预留扣减。期限自首次执行起跨重启保留。普通聊天在工具定义挤占必要上下文时可回退到直接作答。
- `add_numbers@1` 对允许聊天的受众开放，接收两个有界整数。`companion_status@1` 仅供已验证的本人 QQ 私聊读取当前工作区、角色编号和版本。同一个人在群里发言仍使用群聊权限。本机设置操作员使用独立身份。
- 工具输入与输出均按 Schema 校验。执行器仅运行登记的无副作用函数，子进程可在超时或取消时终止。值按 `role=tool` 与调用 ID 回传，模型不能注册工具或改动执行策略。失败以类型返回；可恢复的单项错误允许模型继续作答。普通运行事件仅含状态、计数、编号和错误类型，工具参数和结果存于受保护的数据库。
- 普通聊天由模型自行决定是否使用工具。本机任务可填写 `required_tool`，后端先核验该工具的权限和网关能力，再根据实际成功执行的检查点判断任务能否完成。网关支持具名选择时，首个所需工具由协议明确指定。模型跳过必用工具、请求其他工具或无权使用时，任务以具体错误结束。
- 状态包括 `pending`、`running`、`waiting_tool`、`completed`、`failed`、`cancelled`、`timed_out`。`completed` 表示最终回复已写入发件箱。QQ 是否接受继续看单独的 `qq_accepted`、`delivery_unknown` 及腾讯回执。本机任务完成投递标记为 `local_completed`。
- 重启时，已确认的工具结果直接复用。中断时正在执行的纯工具，仅在版本与权限仍相符时重算。网关请求发出后结果不明，运行记为失败并保留证据。明确的连接建立失败或限流可在预算内重试。QQ 发送结果不明沿用原有机制。不同会话可并发，同一会话维持原顺序。[工具协议](../backend/app/skills/tools.py) · [执行器](../backend/app/service/tool_executor.py)

## 运行接口

| 权限 | 接口 | 用途 |
| --- | --- | --- |
| 配置修改 | `POST /v1/settings/tasks` | 接收 `request_id`、`instruction` 以及可选的 `required_tool`，返回运行号。相同内容可幂等重发，重复 ID 改变内容或要求返回冲突 |
| 配置修改 | `POST /v1/settings/tasks/{run_id}/cancel` | 请求取消，已结束任务返回冲突 |
| 监控只读 | `GET /v1/admin/runtime/tasks/{run_id}` | 运行状态、轮次、用量、工具及错误 |
| 监控只读 | `GET /v1/admin/runtime/tools`、`/v1/admin/runtime/capabilities` | 工具描述及当前网关的实测能力 |
| 监控只读 | `GET /v1/admin/runtime/events`、`/v1/admin/runtime/stream` | 按 `run_id`、`after` 读取，SSE 支持 `Last-Event-ID` |
| 原 QQ 监控 | `GET /v1/admin/runs/{run_id}` | 原消息、引用和回执，含升级前已结束的 Run |

事件覆盖 `agent.started`、`model.requested`、`model.completed/failed`、`tool.called/completed`、`task.state`、`task.cancel_requested`、`final.reply` 和 `reply.status`。模型请求事件对应持久化预留，实际生成和估算的阶段摘要在该 Run 的身份审计中。写入业务变更和事件共用数据库事务，读取用同一快照合并原投递事件。正式服务验证了匿名读取和使用监控凭证提交任务均返回 401。[接口实现](../backend/app/api/runtime.py)

## 真实模型与离线验收

| 检查 | 实际结果 |
| --- | --- |
| 自部署 `kimi-k3` | 对已配置的 `llm-gateway.lingjing-os.cn/v1` 发送固定合成问题。流式正文、原生调用、具名工具选择、工具结果回传、带随机枚举值的 JSON Schema 样例均返回 HTTP 200 并通过内容校验 |
| Token 估算 | 估算端点返回 HTTP 404。本地保守计数生效，否定结果按网关地址、模型、认证配置及协议版本对应的指纹持久化。相同配置跨进程复用，更换配置可重新探测。服务端可运行 `scripts/probe_gateway.py --record` 更新实测能力 |
| 真实 Runtime 普通聊天 | 空白临时库、合成人设、QQ 客户端关闭。真实流式生成 1 轮，工具 0 次，得到问候并完成本机交付 |
| 真实 Runtime 工具任务 | 独立空白库中的任务要求 `add_numbers`。Kimi 实际传入 2167 和 4319，执行记录得到 **6486**，第 2 轮收到工具结果并答出 6486。共 1 次工具执行、2 轮模型请求，累计 1,009 Token |
| 自动选择的边界 | 单独实测过自动选择、执行和回传均成功。重复自然语言算术任务时也观察到 Kimi 直接作答、工具 0 次，因此必用工具任务另有执行记录检查 |
| 离线回归 | 原有 **34 项**及本批 **33 项**全部通过，0 跳过。涵盖单次、多次和一轮多项调用，分片解析，错误参数、未知或停用工具、拒绝、执行错误、无效输出、超时、取消、预算、异常中断、重复事件和并发。Starlette 测试客户端产生 1 条弃用提示 |
| 请求内容和授权 | 测试网关截取每轮 HTTP 实际请求体。本人、访客及群聊分别核对 Token 估算、正式生成和工具反馈，未授权记忆从所有请求中排除。轮间撤销绑定、工具结果内的指令性文字、模型绕过指定工具的测试也通过 |
| 上下文评估 | 3 项全部通过。三组的证据召回率和发言人准确率均为 1，越权资料和重复条目均为 0，用量均在预算内 |

[真实模型闭环证据](../backups/phase2/live/runtime-release.json) · [最终离线测试和评估](../backups/phase2/drills/20261208T061319233387Z/result.json)

## 数据库、兼容回退和 QQ

1. 在新增迁移前，从生产 PostgreSQL 的同一只读快照计算表摘要并导出 `pg_dump`，配套归档旧版源码。升级增加 `fish_runtime_tasks`、`fish_inference_steps`、`fish_tool_executions`、`fish_runtime_events`、`fish_gateway_profiles` 五张表。历史 QQ 业务表继续使用，升级前已结束的 Run 保留原有审计粒度。[升级前配套备份](../backups/phase2/pre-upgrade/20261208T055318193154Z/manifest.json) · [迁移文件](../backend/migrations/versions/0005_agent_runtime.py)
2. 演练使用新目录、独立 PostgreSQL、私有 Unix 套接字与离线锁定依赖。操作系统阻断外部 IP、生产后端及 DSH 原目录，演练 QQ 关闭。恢复后核对旧版 19 张表，运行新版、生成一条有工具步骤和模拟回执的 QQ 记录，实际降到 `0004_agent_identity` 启动旧版只读监控，再升到 `0005_agent_runtime`。新增 QQ 消息、回执、工具状态、推理步骤均可核对。[迁移与回退证据](../backups/phase2/drills/20261208T061319233387Z/result.json)
3. 生产切换先确认原后端 PID、工作目录、构建和队列已排空，再停进程。迁移及匹配当前网关的能力记录在同一事务提交。北京时间 **14:14:27** 收到新版 QQ 的 `ready`。升级前后角色、主人绑定和固定会话 **#25** 的设置内容一致。[生产切换证据](../backups/phase2/live/cutover.json)
4. 生产第 **14** 次 QQ 群聊回复的触发消息 **25** 引用消息 **24**，机器人消息 **26** 回复 **25**。正式回执为腾讯 HTTP **200**、投递 **1 次**、追踪字段存在。消息、引用、发件箱和状态事件与升级前完整核对。[第 14 次回复核验](../backups/phase2/live/run14.json)
5. 北京时间 **14:16:33** 收到本人真实私聊 **Run #21**，身份为 `owner_direct`。Kimi K3 推理 **1 轮**，工具 **0 次**，任务完成。QQ 发件箱实际投递 **1 次**，腾讯返回 **HTTP 200**，出站消息编号和追踪字段均存在。该次真实回复也已从正式备份恢复。本批群聊覆盖隔离回归及历史真实群回执，另一账号实际私聊沿用待补验状态。[正式 QQ 核查](../backups/phase2/live/qq-runtime.json)
6. 升级后的正式恢复包由同一数据库快照和配套源码组成。独立断网冷恢复验证了 **24 张表**的行数与内容摘要、已绑定主人、主会话 #25、历史 #14、#18、#19、#20 的腾讯回执，以及新版 #21 的推理状态与腾讯回执。[正式备份清单](../backups/phase2/post-upgrade/20261208T061639424117Z/manifest.json) · [正式备份恢复记录](../backups/phase2/post-upgrade/20261208T061639424117Z/restore-verified.json)

### 运维回退顺序

1. 先保留当前生产快照及源码，核对在途任务。完成或取消生成中的运行，等待投递进入终态，保留 `delivery_unknown` 的原始回执。退出正式进程并核对监听端口。迁移会拒绝回退仍在生成、投递或已建立检查点的待执行任务。
2. 在第 2 批源码下对**当前数据库**执行 `.venv/bin/python -m alembic downgrade 0004_agent_identity`。五张表改名为 `*_saved` 保留数据和关联。在第 1 批配套归档内按既有恢复流程启动 `rollback_monitor:readonly_app`，核对 #14 及切换后新增 QQ 回执。此时可用旧监控查 QQ，新的本机任务详情由第 2 批解释。
3. 恢复时停只读监控，以第 2 批源码对同库执行 `.venv/bin/python -m alembic upgrade head`，核对角色绑定、工作区、检查点及网关能力，再启动正式服务。回退演练使用的就是这条原地路径。整库介质损坏时，从归档恢复到**新库**，合并更新的可恢复数据、核对回执后才切换连接。[原数据库恢复细节](phase1-recovery.md)
4. 本机可在 `backend/` 用 `scripts/phase2_drill.py`、升级前备份目录、`--output` 及 `--uv-cache .runtime/uv-cache` 重演。正式恢复包须保存在私有目录，其中含聊天、角色及工具执行数据。

## 实际文件

相对项目根目录列出本批 27 个交付文件。第 1 批额外改动的签收文件为 `docs/phase1-acceptance.md`。第 2 批源码保存在本地工作树和正式恢复包；本次授权的 Git 提交和标签用于固化第 1 批，远端推送次数为 0。

| 位置 | 文件 |
| --- | --- |
| 装配、路由及监控 | `backend/app/bootstrap.py`、`backend/app/core/version.py`、`backend/app/api/runtime.py`、`backend/app/api/monitor.html` |
| 持久层与类型 | `backend/app/crud/identity.py`、`backend/app/crud/jobs.py`、`backend/app/crud/runtime.py`、`backend/app/models/runtime.py`、`backend/app/enums/chat.py`、`backend/app/schemas/chat.py`、`backend/app/schemas/runtime.py` |
| 业务与工具 | `backend/app/service/chat.py`、`backend/app/service/replies.py`、`backend/app/service/agent_runtime.py`、`backend/app/service/runtime_tasks.py`、`backend/app/service/tool_executor.py`、`backend/app/skills/tools.py` |
| 网关 | `backend/app/stores/kimi.py`、`backend/app/stores/model_stream.py`、`backend/app/stores/gateway_probe.py` |
| 数据库迁移 | `backend/migrations/env.py`、`backend/migrations/versions/0005_agent_runtime.py` |
| 工具与验收 | `backend/scripts/probe_gateway.py`、`backend/scripts/smoke_agent.py`、`backend/scripts/phase2_drill.py`、`backend/tests/test_runtime.py`、`docs/phase2-acceptance.md` |

交付核对覆盖以上 27 个文件。正式备份与演练包里的后端文件均和当前工作树逐份匹配。使用实际配置凭证、完整人设以及长度至少 18 个字符的历史正文和平台标识进行内容比对，未发现匹配；Git 暂存区为空。[本机文件校验清单](../backups/phase2/live/source-check.json)

## 剩余事项

- 另一账号真实 QQ 私聊投递仍按第 1 批结论待补验。个人沙箱维持现有成员。
- 已确认的网关能力对应当前配置和本次样例。网关服务端原址升级后可手动重新探测。模型请求结果不明时，宁可结束该次任务并保留记录，避免重复请求或投递。
- 正式备份位于本机磁盘，整盘损坏仍需独立介质或更新的可恢复副本。真实 QQ 维护窗口中未到达本机的事件取决于腾讯的会话恢复。
- 旧控制台既有 43 项失败沿用第 0 批单独记录。本次实施止于第 2 批，DSH 外部工具化留待第 3 批确认。[旧套件基线](phase0-acceptance.md)
