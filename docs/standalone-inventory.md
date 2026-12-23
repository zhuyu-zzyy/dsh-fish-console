# 小肥鱼独立版本文件与依赖清单

2026-12-08 在本项目工作树逐项核对。对照第 5 批本地标签 `fish-phase5-20261208`（`3d5b03c`）、数据库修订 `0009_companion_perception` 及第 6 批发行代码。生产构建、备份位置、切换和全仓测试证据见[独立版本验收报告](standalone-acceptance.md)。本清单以仓库根目录为相对路径。

## 从正式入口追踪

```mermaid
flowchart TD
  L[启动小肥鱼.command] --> S[backend/scripts/start_monitor.py]
  S --> B[Uvicorn 创建 app.bootstrap 应用]
  S --> F[本机浏览器 /admin 与 /settings]
  S -->|按已保存设置| P[独立桌宠设备进程与 AppKit 窗口]
  F --> API[本机 FastAPI 路由]
  QQ[腾讯官方 WebSocket] --> IN[QQListener 与 QQ 事件适配]
  API --> C[ChatService]
  IN --> C
  C --> DB[(PostgreSQL)]
  DB --> W[ReplyService 领取待办]
  W --> R[AgentRuntime]
  R --> A[身份 角色 工作区 记忆与受众授权]
  A --> CTX[Context Engine]
  CTX --> G[由 Runtime 调用统一 Kimi 网关]
  R --> T[ToolRegistry 与 ToolExecutor]
  T -->|已授权的只读自检| D[Delegations 与 DshAdapter]
  D -. 本机认证套接字 .-> X[可选 DSH jobs 执行器]
  W -->|被动回复| Q[QQClient 与腾讯回执]
  Q --> DB
  DB --> CS[CompanionScheduler]
  CS -->|受控内部任务| C
  CS -->|已允许的主动投递| Q
  DB --> E[运行事件与会话投影]
  E --> P
```

双击入口先检查本机后端健康与版本，私有启动锁串行化启动。需要新建进程时才准备数据库、迁移并启动 Uvicorn。后端负责 QQ 单读者、两个回复 worker、主动陪伴及记忆备份 worker。桌宠由 `PetWindow` 和独立设备子进程控制，断线可以重连。`/settings`、`/admin` 都由这一份 FastAPI 应用提供。DSH 配置关闭时，读取本机授权状态即可决定是否向模型公布工具。

## `backend/app` 的现役代码

下表按调用者和职责列出文件。文件名均相对于对应目录，所有包的 `__init__.py` 随包保留。

| 目录 | 文件 | 实际用途 |
|---|---|---|
| `backend/app/` | `bootstrap.py` | 装配运行服务、SQLAlchemy 会话工厂、API、统一模型客户端、外部适配器和后台线程。 |
| `api/` | `routes.py`、`qq_events.py`、`runtime.py` | 监控身份、模拟入站、会话和回执、运行状态和事件。QQ 事件解析函数由官方 WebSocket 监听器注入调用。 |
| `api/` | `settings.py`、`desktop.py`、`memory.py`、`companionship.py`、`delegations.py` | 独立设置、角色、设备事件、记忆及备份、主动提问、屏幕预览与外部工具管理。分别验证设置令牌、设备令牌或监控令牌。 |
| `api/` | `monitor.html`、`settings.html`、`memory-settings.js`、`companion-settings.js` | 同一套独立控制台。设置页面内的模块分别负责记忆备份、主动陪伴与感知。普通监控提供私聊和内部任务元数据。原文临时查看另验设置令牌。 |
| `core/` | `config.py`、`db.py`、`version.py`、`desktop_assets.py`、`memory_assets.py` | 配置、数据库连接、内容构建指纹、窗口资源和 Node 本地辅助模块清单。DSH 路径是适配器可选配置。 |
| `service/` | `chat.py`、`replies.py`、`qq_connection.py`、`monitor_sessions.py` | 入站去重和登记、领取运行和投递、腾讯鉴权后维持 WebSocket、持久化监控登录。 |
| `service/` | `agent_settings.py`、`agent_context.py`、`agent_runtime.py`、`runtime_tasks.py`、`tool_executor.py`、`delegations.py` | 本人绑定及角色版本、受众和记忆授权、多轮模型与工具反馈、运行事件、受控执行、外部任务协调。普通回复和内部任务共用 `AgentRuntime`。 |
| `service/` | `preference_memory.py`、`memory_backup.py` | 规则提取、候选确认、分类和编辑、显式授权、预算召回，管理加密备份、合并、删除标记及冲突回滚。 |
| `service/` | `companion_intake.py`、`companion_scheduler.py`、`desktop.py`、`perception.py` | 从本人消息识别回访，在时区、频率和授权限制内调度。桌宠实时投影。分开校验本机截图与视觉外发。 |
| `crud/` | `timeline.py`、`jobs.py`、`qq.py`、`monitor.py`、`monitor_sessions.py` | 有序消息、租约和 outbox、QQ 状态与回执、按权限组装监控视图及持久登录。主动 QQ 回执可从 `CompanionTask.receipt` 关联收件会话的出站消息。 |
| `crud/` | `identity.py`、`agent_settings.py`、`runtime.py`、`context.py`、`delegations.py` | 事务内授权、角色及绑定、任务/步骤/工具/事件与网关能力、同房间资料、外部委托台账。 |
| `crud/` | `memory.py`、`companionship.py`、`desktop.py` | 记忆授权世代及证据、陪伴可投递条件、桌宠偏好和会话访问。 |
| `models/` | `chat.py`、`identity.py`、`runtime.py`、`delegation.py`、`desktop.py`、`memory.py`、`companionship.py` | 正式数据库 ORM，按会话/QQ、身份及角色、推理和事件、委托、桌宠、偏好记忆、调度与感知保存。 |
| `schemas/` | `chat.py`、`qq.py`、`identity.py`、`runtime.py`、`sources.py`、`delegation.py`、`desktop.py`、`memory.py`、`companionship.py` | 进出数据契约、事件和执行上下文、授权与设置校验。`sources.py` 定义进入上下文引擎的消息及材料。 |
| `domain/`、`enums/`、`utils/` | `domain/conversation.py`、`enums/chat.py`、`utils/clock.py` | 是否应回复和消息冲突规则、消息与运行状态枚举、统一 UTC 时钟。 |
| `skills/` | `companion.py`、`tools.py` | 将已选角色版本渲染成有效人设。注册公开计算 `add_numbers`、本人私聊 `companion_status`，按权限公布可选工具。 |
| `stores/` | `kimi.py`、`model_stream.py`、`gateway_probe.py`、`qq.py`、`qq_gateway.py` | 真实模型请求、流式与非流式结果、固定合成能力试题、腾讯 HTTP 及 WebSocket。 |
| `stores/` | `dsh_adapter.py`、`pet_window.py`、`memory_codec.py`、`reminders.py`、`mac_screen.py` | 外部只读作业客户端、本机设备进程控制、便携备份编解码、中文回访解析、限定区域截图。 |
| `context_engine/` | `builder.py`、`schemas.py`、`policies.py`、`budget.py`、`tokenizer.py` | 统一构建、预算分配、本地计数与可选远端估算。调用方在传入任何可能外发的估算函数前核验授权。 |
| `context_engine/providers/` | `history.py`、`memory.py`、`task_state.py`、`knowledge.py`、`tools.py` | 从授权材料读取各类来源。`knowledge.py` 筛选已有知识材料，仓库没有另行部署知识库服务。多轮工具反馈由 Runtime 从当前 Run 的持久检查点构造。 |
| `context_engine/processors/` | `selector.py`、`compressor.py`、`deduplicator.py`、`resolver.py`、`isolation.py` | 相关性、确定性本地裁剪、去重、最新修订、受众过滤。 |
| `context_engine/evaluation/` | `datasets.py`、`metrics.py`、`runner.py` | 离线评估资料、断言和执行命令，生产聊天调用 `builder`。 |

### 数据出入口

| 操作 | 实际边界 |
|---|---|
| 收发与身份 | `QQListener.dispatch` → `api.qq_events.message` → `ChatService.receive_qq` → `crud.identity`。确认本人需要已验证的官方 C2C 标识及一次性绑定凭据，群昵称与消息文本不构成证明。房间限定引用、数据库租约、幂等入站与腾讯回执分别保留。监控日志的入站错误只含事件名、错误类别。 |
| 模型与记忆 | 每轮 `AgentRuntime.infer_step` 调 `authorized`，`agent_context.for_run` 再按本人、角色版本和同一会话筛选。`mark_exposure` 在预算选择之前记录候选暴露范围。私有偏好由 MemoryEngine 提供，提取和压缩均在本机。文本和估算经过 `Kimi`，视觉由 `Perception.check` 验证指定作用域与外发开关后使用同一个模型客户端。合成图挑战只用于能力探测。 |
| 权限与 UI | `api/runtime.py` 返回状态、工具名等运行元数据。记忆原文、备份、感知预览、角色编辑等经过独立设置鉴权。`DesktopFeed.collect` 从订阅时的实时游标开始，仅向当前授权会话投影正文。主动桌宠交付有独立任务授权。 |
| 持久交付 | `ReplyService` 与 `crud.qq` 的 outbox 区分接受、失败和不确定。主动调度保存实际 QQ 目标、请求去重键、预留状态和平台回执。已预留且结果不明的投递进入待核对，恢复时保留生成与实际渠道投递两个状态。 |

## 桌宠与旧目录中的现役文件

`backend/app/core/desktop_assets.py::desktop_files()` 在本次核查列出 61 个桌宠构建或运行文件。`backend/app/core/memory_assets.py::codec_files()` 列出另外 10 个记忆、回访和感知文件。两份清单共引用根 `lib/` 下 67 个现役文件。正式源码包通过 `backend/scripts/release_source.py::source_files()` 明列这些依赖。[原版美术资源核对表](phase4-assets.md)

| 位置 | 实际消费者与处理 |
|---|---|
| `backend/desktop/Info.plist`、`backend/scripts/{build_pet,desktop_pet}.py`、`lib/avatar/desktop/FishPet.m` | `PetWindow` 启动独立设备宿主，`build_pet.py` 以 `FISH_STANDALONE` 编译原生窗口，本机私有几何文件保存位置和大小。`DSHFishPet…` 是保留的字段名，独立编译分支选择 `PetGeometry`。原版的同名二进制 `lib/avatar/desktop/FishPet`、旧 `Info.plist` 和 `build.sh` 由旧宿主或测试使用，正式启动按源码重建。 |
| `lib/avatar/desktop/{pet.html,pet.css,pet.js,independent.js,right-peek.png}` | 原版界面、右侧探头与独立事件桥。`window.fishIndependent` 装载独立桥、更新启动提示、隐藏旧聊天输入和录音入口。 |
| `lib/avatar/{actions,controller,core,cues,scene-rules,renderer,scenes,speech-text,voice}.js`、`purism.wasm`、`PURISM-LICENSE.txt` | 共用动作、表情、渲染、语音分段及口型。`pet.js` 给语音播放器注入 `requestAudio`，忽略传入的旧 HTTP 地址，实际走原生管道。设备宿主使用本机 `say`。 |
| `lib/avatar/model/**`、`lib/avatar/scenes/**` | `.model3.json` 引用 `.moc3`、纹理、动作及表情。当前运行清单由 lib/avatar/scene-rules.json 定义，仅加载聊天立姿和躺床睡觉，扩展名清单为 `.json`、`.moc3`、`.png`。 |
| `backend/integrations/memory/codec.mjs`、`lib/memory-backup/{encryption,format}.js`、`lib/memory/{grant-scope,companion-evidence,confirmation}.js` | 由 `stores/memory_codec.py` 本机调用。沿用加密、解密、格式与历史确认语义。口令通过标准输入传入短生命周期子进程。 |
| `backend/integrations/companion/reminder.mjs`、`lib/proactive/reminders.js` | `stores/reminders.py` 在指定用户时区解析限定的中文回访表达式。排程、权限、等待和交付由独立数据库及调度器管理。 |
| `backend/integrations/companion/screen.mjs`、`lib/screen-capture.js` | `stores/mac_screen.py` 调用原 Mac 截图工具，截取通过授权的主屏矩形。临时副本随目录清理，后端内存预览受有效期控制。 |

## DSH 外部能力与一次性导入

| 类型 | 文件及调用理由 |
|---|---|
| 已审查的可选外部协议 | `app/stores/dsh_adapter.py` 只接受能力声明及带内部 UUID 的自检作业。通过项目私有 Unix 套接字、受限目录和配对密钥调用 `GET /v1/capabilities`、`POST /v1/checks`、`GET /v1/checks/{id}`、`POST /v1/checks/{id}/cancel`。这些路径由本仓插件定义。 |
| DSH 侧实现 | `backend/integrations/dsh/{plugin.mjs,package.json}` 独立装配 `ctx.jobs`。作业通过 `attachController`、`start`、`get`、`readAt`、`wait`、`kill` 提交、查询、读取及取消。`backend/scripts/start_dsh_executor.py` 是管理员另行运行的启动器，使用隔离执行目录及配对。`smoke_dsh.py` 是外部执行器联调工具。 |
| 核心侧使用位置 | `app/bootstrap.py` 构造适配器并把声明注入统一注册表。`service/delegations.py`、`crud/delegations.py`、`models/delegation.py`、`schemas/delegation.py` 处理授权修订、内部 Run 和外部作业对应关系。`api/delegations.py` 和 `api/settings.html` 提供本机管理。`core/config.py` 声明可选路径。`core/version.py` 将随包插件源码纳入构建摘要。上述 `app/` 均位于 `backend/` 下。 |
| 管理和实际运行 | 工具名为 `dsh_runtime_check`，输入为空，仅发送完成自检必需的随机委托编号。管理员开关与当前本人私聊范围决定是否可用。测试通道验证的真实模型与 DSH 作业结果单列，正式 QQ 触发委托的状态以主报告为准。 |
| 一次性身份导入 | `backend/scripts/migrate_identity.py` 明确选择旧角色配置、历史授权账本与旧主会话信息。确认的导入内容进入独立角色版本及来源台账。运行服务从 PostgreSQL 读取。 |
| 一次性桌宠偏好导入 | `backend/scripts/import_desktop.py` 只解析调用者指定的 JSON、可选窗口 plist，预览后应用。设置页的导入路由校验限定字段。 |
| 一次性记忆导入 | `backend/scripts/import_memory.py` 以 SQLite `mode=ro` 打开选定文件并生成预览摘要。自动记录按显式选择，历史授权保留来源和时间。正常 `.fishmemory` 加密导出及恢复走独立 `MemoryArchives`，不扫描旧宿主目录。 |
| 历史基线与兼容演练 | `backend/scripts/backup_baseline.py` 的原独立 CLI 需要选定旧 SQLite。`backup_agent.py` 复用其中的 PostgreSQL 一致性快照函数。`restore_drill.py`、`phase1_drill.py`、`phase2_drill.py` 保存分期兼容验证，部分使用旧档案或在沙箱规则中明确封锁 DSH。 `0006_external_delegations.py` 的 DSH 工具登记属于数据库历史。 |

## 保留、归档与未迁移的旧功能

| 文件与目录 | 用途和边界 |
|---|---|
| 根 `package.json`、`legacy/dsh-console/inactive.mjs` | 现有本机插件链接解析根包时只加载空 `apply`。根包设为私有，`main`、`.` 和 `./client` 指向这一文件。三个 npm 脚本用于历史测试，日常启动走 `.command`。 |
| `legacy/dsh-console/{package.v0.16.3.json,install-local.cjs.archived,cordis.patch.yml.archived,README.md}` | 保存原始插件导出映射、安装器、Cordis 插槽和操作说明。标签 `fish-phase5-20261208` 可重建原仓布局。 |
| `lib/{host,client,catalog,companion-home,roles,policy,paths,json-store,coverage}.js` | 旧宿主的插件装配、React 插槽、设置页、角色、工作区及主会话、系统提示组装和覆盖观测。`host.js` 的 `inject` 依赖宿主 `agents`、`tools`、`systemPrompt`、`llm`、`webServer`、`workspaceRegistry`。根包已经解除到该文件的注册。 |
| `lib/{private-profile,private-routing,private-runtime,private-connect,adapters,integrations,identity-targets,identity-adapters,identity-sync}.js` | 旧账号映射、平台定向、宿主会话核验、跨插件名称同步。历史插件清单包括旧 QQ 桥、B 站、心情及旧记忆。正式 QQ 入口使用独立官方适配器。 |
| `lib/avatar/{host,desktop-host,desktop-client,desktop-settings,proactive-settings,activity}.js`、`lib/avatar/desktop/recording.js` | 旧宿主的窗口管理、Activity 事件、设置组件、文字和录音能力。本机朗读已由独立设备宿主提供，旧文字输入、麦克风转写、在 DSH 会话内发送属于保留源码。 |
| `lib/memory/` | `config.js`、`identity.js`、`host.js`、`runtime.js`、`companion-host.js`、`store.js`、`worker.js`、`importer.js`、`admin.js`、`client.js` 等服务原 SQLite 和宿主。`companion-*`、`extraction.js`、`extractor.js`、`model-json.js`、`session-policy.js` 等保留旧提取、会话及模型取证。仅上文编解码白名单中的三个纯模块随正式服务使用。 |
| `lib/memory/events/**`、`lib/memory/{retrieval*,semantic,tokenizer,offline-prepare,schema-version}.js` | 事件记忆、语义检索、索引、离线准备及旧 Schema 源码和原测试保留。正式服务使用授权偏好及轻量相关性检索。 |
| `lib/memory-backup/{panel,service,routes,records,restore,history}.js` | 旧 UI、旧专用 SQLite 数据恢复和历史备份管理，现役管理入口在独立设置页。加密与格式模块继续共用。 |
| `lib/proactive/{service,store,topics}.js`、`lib/screen.js`、`lib/screen-permissions.js` | 老主动问候的持久化和 DSH 会话投递、旧工具注入与权限引导。独立调度、屏幕授权及有效视口分别由 `service/`、`stores/` 提供。 |
| `patches/dsh-bili-subagent-0.8.8-volatile.patch` | 历史 B 站插件兼容补丁。本期保留来源和测试，正式后台没有 B 站或游戏执行入口。 |
| `bin/prepare-memory.mjs`、`scripts/{extract-dsh-test-sdk,check-companion-candidates,check-companion-profile,verify-memory-native,verify-memory-package,verify-memory-ui}.mjs` | 旧 SQLite 离线准备、指定 DSH 测试 SDK、候选及画像分析、旧发布包和旧网页测试。原始 bin 在归档的包描述可查，现役源码包单独列出 Python 维护脚本。 |
| `test/`、`test/fixtures/` | 历史 Node 单测、原生兼容测试及夹具。共享渲染、屏幕截取及备份格式仍有交叉覆盖。`test/dsh-runtime.js` 是测试宿主加载器。故障按组件可达性及失败原因分类，完整结果见主报告。 |
| `_archive/v0.2/` | 本机保留的 3 个更早版本 `identity*.js` 写回片段及 2 个 `.retired` 测试和目录说明。没有正式入口或 npm 测试导入此目录。 |
| `artwork/` | 本机保留 55 个非隐藏创作或过程文件，含 PSD/CMO3、六态立绘、三个待机场景工程、视频、朗读样本及设计表。窗口使用 `lib/avatar` 下的运行导出。原始美术与早期片段由根 `.gitignore` 排除，维护原画需另行保存原目录。[资源散列表](phase4-assets.md) |
| `docs/`、`docs/evidence/phase4/` | 阶段验收、历史迁移与技术债，以及 7 张已归档的控制台和桌宠验收截图。`dsh-dependencies.md` 对应第 0 批当时的宿主依赖，历史 `memory-*.md` 记录旧系统。 |
| `backups/`、`backend/.runtime/`、本地 `.env`、`.tmp-console-ui/`、虚拟环境、项目缓存 | 本机恢复包与演练证据、管道和日志、数据库/窗口持久目录、凭证、旧 UI 临时测试工件及构建产物。Git 清点仅记录用途，生产内容保持私有。 |

留在旧宿主或后续规划范围内的能力包括事件记忆、语义检索、全平台账号同步、桌宠文字/录音输入、B 站、游戏及多 Agent。物理双屏、另一账号真实 QQ 私聊、真实 QQ 触发 DSH 工具保留为待补验项目。

## 构建、迁移与测试入口

| 路径及入口 | 实际用途 |
|---|---|
| `backend/pyproject.toml`、`backend/uv.lock`、`backend/.env.example` | Python 依赖与锁、静态前端包资源、无密钥配置模板。本机环境变量优先于 `backend/.env` 和 `backend/.runtime/local.env`。Node 提供原版轻量解析、截屏和备份编解码。 |
| `backend/alembic.ini`、`backend/migrations/{env.py,script.py.mako,versions/*.py}` | 迁移链按数据库初始聊天、QQ、监控登录、身份、Runtime、外部委托、桌宠、偏好、主动陪伴/感知共九次修订。第 6 批审计沿用 `0009_companion_perception`。 |
| `backend/scripts/{backup_agent,release_source,verify_release,rollback_monitor}.py` | 对应在用版本的源文件白名单、一致性数据库归档、无网络冷恢复与监控。支持复核的测试和运维脚本随源码包。 |
| `backend/scripts/{probe_gateway,smoke_kimi,smoke_agent,smoke_dsh}.py` | 显式模型能力探测及链路实测。运行这些脚本时根据参数可能访问已配置的模型或外部执行器。离线 `pytest` 使用合成载荷。 |
| `backend/tests/`、`app/context_engine/evaluation/runner.py` | pytest 覆盖 API、身份与隔离、网关、Runtime、委托、QQ/桌宠、记忆、授权、迁移恢复及调度。`test_layers.py` 对 Python 本地导入进行 AST 遍历并检查环及分层。`check_desktop_device.py`、`check_native_scenes.py`、`check_screen_geometry.py` 和 `check_memory_editor.py` 分别提供真实设备/原生渲染、屏幕几何和浏览器界面检查。 |

## 可复核命令

在仓库根目录执行。第一条只列版本管理文件和未忽略的工作树文件，第二条仅输出含特征的源文件路径。匹配到的文件需继续核对装配或调用链，`lib/avatar/voice.js` 与旧 Cordis 注册文件的用途即有区别。

```sh
git -c core.quotepath=false ls-files --cached --others --exclude-standard
rg -il --type-add 'audit:*.{py,js,mjs,cjs,m,html,json,md,yml,yaml,plist,sh}' -taudit '\bDSH\b|DeepSeek Harness|dsh[-_]|@dsh/|DSH_(HOME|PROFILE)|/fish-console/|__ModuleLoader__|surfcore' backend/app backend/integrations backend/migrations backend/scripts backend/tests lib scripts test legacy docs
rg -n 'create_app|include_router|Thread\(|ToolRegistry|Delegations\(' backend/app/bootstrap.py
rg -n 'FISH_STANDALONE|fishIndependent|attachDesktop|request:|FISH_PET_GEOMETRY' backend/scripts/{build_pet,desktop_pet}.py lib/avatar/desktop/{FishPet.m,pet.js,independent.js}
rg -n '^import|^export .* from' backend/integrations/{companion,memory} lib/memory-backup/{format,encryption}.js
```

以下清单从正式打包函数生成，全程只输出相对路径。分层测试和离线上下文评估均可从 `backend/` 执行。

```sh
cd backend
.venv/bin/python -B - <<'PY'
from pathlib import Path
from scripts.release_source import source_files
from app.core.desktop_assets import desktop_files
from app.core.memory_assets import codec_files
root = Path.cwd().parent
for label, files in (("desktop", desktop_files()), ("shared", codec_files()), ("release", source_files())):
    paths = sorted({p.relative_to(root) for p in files})
    print(label, len(paths))
    for path in paths:
        print(path)
PY
.venv/bin/python -m pytest -q tests/test_layers.py
.venv/bin/python -m app.context_engine.evaluation.runner
```
