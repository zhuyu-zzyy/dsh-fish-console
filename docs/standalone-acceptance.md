# 小肥鱼独立版 1.0.0 验收报告

2026 年 12 月 8 日，独立版已在这台 Mac 上投入运行。北京时间 17:04 切换完成，正式后端、QQ 官方连接和既有桌宠均已就绪。后端跑在 `127.0.0.1:18764`，数据库修订为 `0009_companion_perception`。发布源码提交为 `f2a3efea6ef37ffab7c964840bec6e1433d59a99`。包含本报告的本地发布标签为 `fish-standalone-v1.0.0`。提交、标签、构建、数据快照和校验文件的精确对应关系保存在[本机发布记录](../backups/phase6/release/fish-standalone-v1.0.0/release-link.json)。

## 1. 实际架构

```mermaid
flowchart TD
    Launcher["启动小肥鱼.command"] --> Backend["独立后端 · FastAPI"]
    Launcher --> Console["监控 /admin 与设置 /settings"]
    Console --> Backend
    QQ["腾讯官方 QQ"] --> Listener["QQ 事件、身份绑定与入站去重"]
    Backend --> Services["身份、角色、会话、工作区、记忆与授权"]
    Listener --> Persist["CRUD / PostgreSQL"]
    Services --> Persist
    Persist --> Worker["回复 Worker / 主动陪伴调度"]
    Worker --> Run["Agent Runtime"]
    Run --> Check["本轮身份、受众和授权核验"]
    Check --> Context["Context Engine"]
    Context --> Gateway["Kimi K3 模型网关"]
    Gateway --> Run
    Run --> Tools["Tool Registry / Tool Executor"]
    Tools --> Builtin["进程隔离的内置工具"]
    Tools -->|"明确授权的本人私聊"| Adapter["DSH Adapter"]
    Adapter -.-> Executor["可选 DSH 执行器"]
    Tools --> Run
    Run --> Persist
    Persist --> Delivery["Outbox / QQ 回执"]
    Delivery --> QQ
    Persist --> Feed["实时事件及桌宠订阅"]
    Feed --> Pet["独立 AppKit / Live2D / 本机声音"]
    Console --> Screen["限域截图与本机预览"]
    Screen -->|"指定用途、会话和单张确认"| Gateway
```

`backend/app/bootstrap.py` 装配唯一的正式应用。浏览器页面经 API 调用 service，业务通过 crud / stores 访问数据库、模型或设备。models、schemas、enums 为共享基础，分层回归遍历 Python 的实际导入并检查循环。桌宠订阅已授权事件，主身份、会话和模型调用均在后端。[逐文件清单及依赖图](standalone-inventory.md) · [分层回归](../backend/tests/test_layers.py)

## 2. 现役模块与功能

| 模块 | 现役能力 |
|---|---|
| API、监控与设置 | QQ 连接、会话、引用与回执、Agent 步骤、工具状态、角色版本与开关；只读监控和配置修改使用独立权限 |
| 身份和会话 | Agent ID、原版小鱼角色修订、一次性 QQ 本人绑定、访客与群聊隔离、固定陪伴主会话、工作区启停 |
| Agent 和上下文 | 运行租约、角色快照、每轮授权、消息与记忆筛选、预算压缩、本地计数回退、继续推理、超时和取消 |
| 工具和事件 | 两个内置能力、可选只读 DSH 自检、参数与返回值校验、去重、持久化步骤及事件查询和订阅 |
| 长期记忆和备份 | 本机偏好提取、候选与确认、独立授权、按相关性召回、证据和版本、删除与防复活、加密导出和冲突恢复 |
| 主动陪伴 | 时区、允许时段、频率、冷却、试问、预约、取消、等待回复、防重复投递、QQ 或桌宠目标 |
| 桌宠与感知 | AppKit 单窗口、四个 Live2D 场景、位置恢复、字幕、本机声音及口型、实时隐私过滤、限域截图与独立外发授权 |
| 运维与持久化 | PostgreSQL 与 Alembic、启动器、离线依赖安装、源码配对快照、逐表验真和保留新数据的回退 |

正式数据和本机文件的位置、依赖安装及完整模块路径可分别查阅[运行手册](standalone-operations.md)和[文件清单](standalone-inventory.md)。

## 3. DSH 解耦

在禁止 IP 通信、禁止访问正式项目与数据目录、旧 DSH 配置和应用程序的临时环境中，两代源码都用独立 PostgreSQL 和 Unix 套接字成功启动。演练屏蔽对其他进程的查询。原生设备另在受限进程树中运行，只向测试端口开放本机 HTTP。该环境中 QQ 无凭证，普通聊天、工具反馈、记忆、排程及桌宠联动通过。真实网关和真实 DSH 在独立的临时数据库中分别验收。[冷启动与回退](../backups/phase6/candidate/20261208T090218872160Z/result.json) · [原生设备边界](../backups/phase6/devices/barrier.json)

DSH 侧自检实际支持能力发现、提交、查询和取消，通过隔离的本地配对 socket 调用。本轮 Kimi 自主选择工具，唯一提交的业务字段为 `request_id`，DSH 完成作业，第二轮模型请求收到结果并输出同一校验码。未启动、错误配对、宿主撤权、断线、取消、重复编号及重启后的不确定状态均已核对。正式执行器开关全程关闭，正式委托表行数为 0。此项使用测试 QQ 传输。[独立 DSH 实测](../backups/phase6/dsh.json)

## 4. 遗留处置与隐私修复

- 旧 DSH 配置的插件链接仍指向本仓库。根 Node 包现为 private，原 Cordis 自动注册及安装入口已归档。实际按现存链接解析了 host 和 client 两个入口，均无注入或启动行为。外部用户配置和已经运行的其他 DSH 进程由原所有者保留。[旧入口验证](../backups/phase6/old-entry.json) · [归档位置](../legacy/dsh-console/)
- 原身份、会话、记忆宿主及旧前端留作历史测试和迁移来源。独立版复用 67 个根 `lib/` 文件，包括美术、动画、字幕声音相关代码、备份编码、本机截图与回访解析。普通启动仅装配正式清单。旧库的读取集中在管理员明确运行的导入流程。[逐路径归类](standalone-inventory.md) · [本机引用位置索引](../backups/phase6/reference-index.json)
- 修正正式 QQ 时间线漏列主动回复的问题。只读监控隐藏私聊发言人、正文、内部任务内容和受保护的引用摘录，同时保留回执查询。监控与设置双重授权可临时查看原文，切走页面、手动锁回或满五分钟即重新隐藏。[监控回归](../backend/tests/test_monitor_privacy.py)
- 主动投递前再次核对角色版本、授权及接收方工作区。解除或变更主人绑定时，在同一事务中撤销原主人的外部工具授权。重复文本能力探测会保留已确认的视觉能力。[主动陪伴测试](../backend/tests/test_companion_scheduler.py) · [工具授权测试](../backend/tests/test_delegations.py) · [视觉能力回归](../backend/tests/test_perception.py)
- 记忆页面曾把迟到的旧记录详情写入另一条记录的编辑框，旧预览也可能在更换备份后重新启用恢复。现按记录、版本、草稿和预览代次核验。真实 Chromium 对照复现了旧行为，通过了修复后的选中记录、保存和预览回归。[浏览器实测](../backups/phase6/legacy-tests/editor-results.json)
- 源码、可达 Git 历史及本机正式日志接受敏感值比对。人工溯源的三类命中为内置默认角色、已签入的模拟用例输入、旧测试的假私钥标记。已知真实凭证、QQ 主体标识、私有人设和正式聊天正文未在本批交付中发现。数据库、记忆文件、本轮设备截图和验收私有证据仅保存在受限本机目录。自动比对有长度与模式边界。[核查记录](../backups/phase6/privacy-final.json)

## 5. 运行方式和生产设置

双击项目根目录的 **启动小肥鱼.command**。实际同时运行两次，均复用后端 PID 54646 和原生桌宠 PID 19443。前一个正式后端已退出。PostgreSQL 使用本机私有套接字。后台 worker 管理 QQ、回复和计划任务，独立 Python 设备进程管理 AppKit 窗口。测试证明关闭桌宠后后端仍接收测试事件并运行 Agent。[日常启动](../启动小肥鱼.command) · [并发启动结果](../backups/phase6/launcher.json)

切换前后授权角色和历史回执摘要一致。正式 QQ 已就绪，桌宠 50%、静音、本人 QQ 私聊字幕开启。DSH 工具、日常主动陪伴和 QQ 长期记忆授权关闭。屏幕感知关闭且暂停，截图外发关闭。[正式服务读回](../backups/phase6/production.json)

## 6. 全仓测试

| 验收对象 | 本轮实测 |
|---|---|
| 独立后端 | 125 项通过，0 失败、0 跳过。覆盖第 5 批原有 118 项。Starlette TestClient 给出 1 条依赖弃用提示。[日志](../backups/phase6/candidate/20261208T090218872160Z/drill.log) |
| Context Engine | 3/3 通过，证据召回与说话人准确率均为 1，越权和重复项均为 0，预算均满足。[评估明细](../backups/phase6/candidate/20261208T090218872160Z/result.json) |
| 真实 Kimi K3 | 普通聊天 1 轮、0 工具；内置加法 2 轮、1 工具，结果核对通过。网关支持流式、结构化输出、原生工具与工具反馈。远程 Token 估算仍不支持，使用本地计数。[模型实测](../backups/phase6/model-runtime.json) |
| 原生桌宠与前端 | 确认原版站姿、秋千、吃饭和睡觉渲染，9 个动作或表情组合、夜间和减弱动态、收回找回及重启几何恢复通过。验证字幕、音频驱动的口型、语音打断、其他会话隔离、隐藏和重连无历史补读。浏览器检查了管理页、监控回执和窄屏布局。[场景结果](../backups/phase6/devices/native.json) · [真实设备](../backups/phase6/devices/device.json) |
| 屏幕与模型视觉 | 受控色卡窗口截得 96 × 96 像素，9 个样点一致；暂停清空预览，此试验外发截图 0 张。另以程序生成色条验证真实 Kimi 图片理解。[本机截图测试](../backups/phase6/devices/screen.json) · [合成视觉测试](../backups/phase6/synthetic-vision.json) |
| 原版控制台与桌宠 | 333 项实际运行，290 通过、43 失败、0 跳过。失败名称与第 0 批一致，其中 22 项已由新系统替代，5 项关联本批已修的现役页面行为，15 项仅属归档实现，1 项受限于旧插件环境。原生桌宠的 7 项历史测试全部通过。[43 项逐项说明及额外旧脚本](standalone-legacy-tests.md) |

本轮没有发送真实 QQ 验收消息。设备和恢复测试使用合成输入，正式 QQ 结论来自切换后的真实连接状态和保存的腾讯回执。

## 7. 恢复与历史 QQ 证据

| 对象 | 核对结果 |
|---|---|
| 第 5 批固化 | 54 个文件，提交 `3d5b03c09a1a010a69eac4c87ef3565048f9e60d`，标签 `fish-phase5-20261208`，构建 `55e6fb68f438e96eb2fe7041164f602948a97ef7f7e003b7859d29705664848c`。原始[第 5 批正式恢复包](../backups/phase5/release/20261208T083649115805Z/)已与生产核对 |
| 切换前快照 | 正式运行的第 5 批源码与新建一致性转储配对，断网恢复 37 表通过。[切换前恢复证据](../backups/phase6/pre-release/20261208T085923179739Z/restore-verified.json) |
| 数据版本 | 两批均为 `0009_companion_perception`，第 6 批无 DDL。正式快照含 37 表、341 行，其中 52 条消息、27 次 Run、24 条 Outbox。完整表内容按行摘要核对。[正式快照清单](../backups/phase6/release/fish-standalone-v1.0.0/manifest.json) |
| 群聊 #14 | 原消息 ID 24 → 引用输入 25 → 发出消息 26。腾讯 HTTP 200、一次提交，有平台引用和 trace |
| 私聊 #21、#24、#25 | 分别关联消息 39、45、47。腾讯 HTTP 200、各一次提交，出站标识和 trace 齐全 |
| 主动 Run #27 | 正式私聊消息 52 和腾讯 HTTP 200 回执均已核对，可从私聊时间线追到 Run。桌宠 #26 与 QQ #27 均已结束等待。[恢复副本中逐条核对](../backups/phase6/release/fish-standalone-v1.0.0/restore-verified.json) |
| 升级后新消息 | 演练内生成新消息和测试回执，旧源码在同一库只读启动，再切回新源码，消息、回执、运行步骤均保留。普通新安装也已从零消息库完成常规备份、恢复及启动。[切换演练](../backups/phase6/candidate/20261208T090218872160Z/result.json) |

## 8. 待补验与运行限制

保留原三项待补验：物理双显示器上的拖动与重连、另一账号的真实 QQ 私聊、通过真实 QQ 消息触发 DSH 工具的完整投递。几何回归使用模拟双屏，DSH 自检使用真实执行器及测试 QQ 传输。当前正式开关已逐项读回。

另有三项运维限制。腾讯主动私聊只有第 5 批已授权的单次成功回执；平台长期额度以每次真实回执为准。旧私有记忆插件 1.4.6 的指定环境仍缺失，属于旧套件复现限制。当前记忆管理列表的大数据量分页性能未做压力验证。现有正式数据保留在本机；磁盘级灾难恢复还需要在独立介质保管恢复包和渠道凭证。

## 9. 发布源码与恢复包

| 项目 | 标识或位置 |
|---|---|
| 本地源码提交 | `f2a3efea6ef37ffab7c964840bec6e1433d59a99` |
| 含验收报告的本地发行标签 | `fish-standalone-v1.0.0`。可用 `git rev-parse 'fish-standalone-v1.0.0^{}'` 核对提交 |
| 正式运行构建 | `386e9dcb0431424510468b62637acabff1bdc53b83e2b75af9a202e07f613704` |
| 正式恢复包 | [backups/phase6/release/fish-standalone-v1.0.0/](../backups/phase6/release/fish-standalone-v1.0.0/) 包含运行源码、PG 转储、校验清单、冷恢复结果和发布对应关系 |
| 美术与本机几何 | [配套素材备份](../backups/phase6/assets/manifest.json) 另存原版美术源工程、原始媒体与旧源码共 55 个文件，已逐文件验真。几何另存。凭证独立保管 |
| 本批改动 | 在仓库执行 `git diff --name-status fish-phase5-20261208 fish-standalone-v1.0.0` 可取得含归档重命名的完整列表 |

## 10. 扩展工具的开发接口

在 `app/skills/tools.py` 定义稳定的名称与版本、严格的输入输出 Schema、风险、授权范围、超时和幂等方式。由 `ToolRegistry` 注册，再由 Runtime 在授权范围内向模型提供工具描述。执行前由 `ToolExecutor` 再校验权限与参数，输出只作为工具数据进入下一轮。外部能力通过 `stores/` 适配协议，在 `service/` 关联内部任务号、外部编号、授权修订、取消和不确定状态。用隔离测试覆盖未知工具、拒绝授权、跨受众、断线、重启及结果反馈。真实外部任务须具备最小参数和独立授权。[开发与回滚手册](standalone-operations.md) · [现有工具注册协议](../backend/app/skills/tools.py)
