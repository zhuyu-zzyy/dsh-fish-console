# 第 0 批 DSH 依赖盘点

独立发布入口是 `启动小肥鱼.command → backend/scripts/start_monitor.py → app.bootstrap:create_app`。后端依赖锁、API、QQ WebSocket、Kimi、上下文引擎、回复 worker、PostgreSQL、监控和数据库迁移均在 `backend/`。正常请求从项目配置和数据库取数据。显式备份命令才读取用户指定的旧 SQLite 文件。

旧插件仍挂在同一工作树。以下按运行时入口、持久化和发布工具列出直接依赖及通过这些入口传入的宿主能力。观察状态与适配登记以代码为准。

| 范围 | 当前依赖与位置 | 后续整改位置 |
|---|---|---|
| 插件安装与装配 | 根 `package.json` 的 DSH 引擎、bundle、client 和 Cordis 设置槽，`cordis.patch.yml`、`install-local.cjs`、`lib/host.js`。本机 profile 的源码链接可能指向仓库。旧补丁在 `patches/` | 最后解除旧安装及开机写入者。此前保留根目录和插件入口，独立服务在 `backend/` 发布 |
| 七页设置前端 | `lib/client.js` 通过 `window.__ModuleLoader__` 获取 React 和 slots，访问 `/fish-console/*`。桌宠、主动提问和备份子页面在 `lib/avatar/*-settings.js`、`lib/memory-backup/panel.js` | 独立前端自带启动、依赖和管理 API。监控只读会话与将来的配置写权限分离 |
| 工作区、身份、主对话 | `lib/catalog.js` 枚举 workspaceRegistry、agents、sessionQuery、projection。 `lib/roles.js`、`private-profile.js`、`private-routing.js`、`private-runtime.js`、`private-connect.js` 依赖当前轮来源和平台目标；`companion-home.js` 用 sessionController 建立或唤醒主会话 | 后端保存稳定的角色修订、本人绑定和主对话。旧 DSH 会话号仅用作来源，官方 QQ 私聊按应用和用户识别 |
| 角色注入、覆盖、工具 | `lib/host.js` 注入 agents、tools、systemPrompt、llm、webServer、workspaceRegistry，经 inbox、system-prompt/assemble、tools guard/pre-execute、llm/stream 获取证据。 `policy.js`、`coverage.js`、`paths.js` 使用宿主会话和组装数据 | 给独立服务添加受众与权限核定、模型入口证据、工具注册/运行步骤。上下文引擎只消费已授权材料 |
| 桌宠、语音、动作 | `lib/avatar/host.js`、`desktop-host.js` 绑定 DSH 会话、任务/工具、模型流、speechController 和工具注册。 `lib/avatar/desktop/` 的 FishPet 使用子进程管道、原生偏好、WebKit。TTS、Live2D、立姿及场景资源在本机 | 保留原生窗口与美术。由独立桌面宿主掌握单实例、事件过滤和声音；转写单独接入 |
| 记忆与备份 | `lib/memory/{host,identity,runtime,companion-host,extraction,extractor}.js` 从 DSH 取得身份、消息/模型事件、授权范围和模型路由。旧数据库/工作区配置、`memory-backup/{service,routes,restore}.js` 依赖 profile、主对话和原会话证据。历史事件、工作记忆代码另在 `lib/memory/` | 在项目库实现正式开放的四类偏好、授权、版本、删除标记和受控召回；独立验证旧导出格式。第 0 批只做数据库级备份 |
| 主动提问与任务 | `lib/proactive/{store,service,reminders,topics}.js` 在 profile 下保存任务与主对话，依赖 DSH 的 agent.followup 和会话调度 | 独立任务状态、领取、投递和取消。迁入已发送任务时保留等待语义 |
| 屏幕感知 | `lib/screen.js` 依赖 DSH 工具及实际模型图片能力、原生附件和会话归属。 `screen-capture.js`、`screen-permissions.js` 调用 macOS 并提供旧宿主权限引导 | 采集和系统引导可以复用，独立服务重新核验每次授权，分别验预览、图片投递及暂停 |
| 外部插件 | `lib/{adapters,integrations,identity-targets,identity-adapters,identity-sync}.js` 读取 DSH 安装版本、已保存及生效的目标，调用插件配置 API。实际名称同步注册项是心情和 B 站。私信绑定另见 `private-connect.js`；旧 QQ 桥与官方 QQ 并存时需核对写入者 | 原功能按需封装为有身份的外部工具，断线只影响相应能力。官方 QQ 由项目后端负责 |
| 旧文件、离线工具与测试 | `DSH_HOME`、`DSH_PROFILE`、`~/.dsh/fish-console`、旧插件配置、profile/node_modules、桌宠原生偏好。 `bin/prepare-memory.mjs`、`scripts/{extract-dsh-test-sdk,verify-memory-*,check-companion-*}.mjs`、`test/dsh-runtime.js`、`test/native-*.test.js` 包含宿主专用准备或验证逻辑 | 确定性导入只读选定来源；宿主 SDK 和桌面界面测试作为兼容性套件，与独立后端的离线验收分别记录 |

本清单覆盖本仓库的旧插件和它连接的宿主接口。DSH 进程、第三方插件内部实现和用户的其他工作区不属于独立后端的源码基线。
