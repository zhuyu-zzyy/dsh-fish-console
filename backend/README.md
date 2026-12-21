# 小肥鱼陪伴聊天后端

> 以下为 1.1 系列的历史运维说明。main-dev 只使用[开发版启动与隔离回归说明](../README.md)，请勿用下面的旧命令启动或迁移当前工作区。

## 本机正式入口

双击项目根目录的「启动小肥鱼.command」进入 QQ 监控。独立后端在 18764 端口提供监控、设置与情绪页面。情绪数据授权在「情绪与心情 → 高级管理 → 会话情绪数据授权」按会话保存。模拟窗口使用独立设备密钥和数据目录。[情绪发布验收](../docs/emotion-release-acceptance.md)

## 独立后端正式版参考

这是独立运行的 Python 服务。用户可以在 QQ 私聊小肥鱼、在群里 @ 它或引用它的发言。后端连接 QQ 官方机器人和配置的 Kimi K3 网关，PostgreSQL 保存收发记录及投递结果。浏览器中的 `/admin` 用于只读监控。开发时也可通过模拟渠道提交消息。

## 启动

独立版安装、备份和源码回退见[运行与恢复手册](../docs/standalone-operations.md)。全仓现役模块、共享资源及历史 DSH 引用见[文件清单](../docs/standalone-inventory.md)。

**这台 Mac 的日常用法**：在 Finder 的项目根目录双击 [启动小肥鱼.command](../启动小肥鱼.command)。它会按需启动项目自带的 PostgreSQL，启动后端时自动执行数据库迁移，等服务就绪后在默认浏览器打开 QQ 监控。后端已运行时再次双击会直接复用。关闭启动器窗口后，后端继续运行，启动日志在 `.runtime/backend.log`。

macOS 12 及以上可从监控页进入「陪伴设置 → 桌宠」。首次打开使用 Xcode Command Line Tools 编译原生窗口。角色与身份、工作区、外部工具和桌宠沿用独立设置令牌。窗口×可收回，设置页的「找回到主屏」可以移回屏幕中央。勾选启动时自动打开后，再次双击启动器会复用已经打开的窗口。[桌宠外观、字幕、语音及旧设置导入](../docs/phase4-migration.md)

需要 Python 3.11+ 和 PostgreSQL。以下命令从本目录运行。数据库使用普通应用账号，建表前需要为该账号授予目标数据库 schema 的建表权限。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -e '.[test]'
cp -n .env.example .env
```

使用 uv 时，`uv sync --locked --extra test` 可以按仓库的锁文件创建同一套依赖。

在 `.env` 中填写以下设置。新建数据库可以使用 `createdb fish_companion`。已配置的本机实例会从私有的 `.runtime/local.env` 读取数据库和管理令牌，保留已有的 `.env` 即可。

| 设置 | 用途 |
|---|---|
| `FISH_DATABASE_URL` | SQLAlchemy PostgreSQL 连接串，例如 `postgresql+psycopg://localhost/fish_companion` |
| `FISH_INGEST_TOKEN` | 模拟渠道的写入令牌 |
| `FISH_ADMIN_TOKEN` | 监控页面和监控 API 的只读令牌 |
| `FISH_SETTINGS_TOKEN` | 角色与身份设置的写入权限，至少 24 个字符，须与其他令牌不同。本机也可从权限为 0600 的 `.runtime/settings-token` 读取 |
| `LLM_API_BASE` | 网关 API 根地址，当前为 `https://llm-gateway.lingjing-os.cn/v1/` |
| `LLM_API_KEY` | 该网关签发的密钥 |
| `QQ_APP_ID` | QQ 开放平台上机器人的 AppID |
| `QQ_APP_SECRET` | 与该 AppID 配对的 AppSecret。两项均填好后，服务启动时自动连接 QQ。 |

三个令牌分别生成。进程环境优先于 `.env`，其次读取 `.runtime/local.env`。从启动器进入监控后可直接打开「陪伴设置」，也可收藏[设置页](http://127.0.0.1:18764/settings)。首次绑定主人时，在设置页生成指令，由本人 QQ 私聊同一机器人发送，十分钟内有效。手工输入独立设置令牌仍可单独解锁当前页面。

以下命令仅用于开发调试。请为开发进程配置独立数据库和端口，并移除真实 QQ 凭证。

```sh
.venv/bin/alembic upgrade head
.venv/bin/uvicorn app.bootstrap:create_app --factory --host 127.0.0.1 --port 18766 --no-access-log
```

双击启动器会在默认浏览器打开[QQ 监控主页](http://127.0.0.1:18764/admin?channel=qq)。启动票据有效 60 秒且仅可兑换一次，兑换后地址栏回到可收藏的普通网址。只读与设置权限分开保存 30 天，设置会话还绑定当前浏览器的站点数据。后端和浏览器重启后可从书签进入。「锁定设置」保留只读监控，「退出监控」同时注销这台浏览器的两种权限。换浏览器、清除网站数据或到期后再双击启动器。手工使用监控令牌只授予只读查看，仍可选择保持登录 30 天。

选择会话可看收发方向、引用关系及投递状态。本人或访客私聊、内部任务和记忆证据的正文默认遮蔽。管理员可在监控页面临时解锁原文，5 分钟、页面隐藏或手动锁回时重新遮蔽。点击消息状态可查看模型、用量、耗时、状态变化和回执。管理页每 3 秒刷新一次。

当前开发实例的 PostgreSQL 使用项目私有套接字。电脑重启后，如果 `pg_ctl -D .runtime/pgdata status` 显示库已停止，可从本目录运行以下命令，再按上面的方式启动 API。

```sh
pg_ctl -D .runtime/pgdata -l .runtime/postgres.log -o "-k '$PWD/.runtime/socket' -c listen_addresses='' -p 18765" -w start
```

## QQ 官方机器人沙箱

1. 在 QQ 开放平台的机器人应用中配置单聊、群聊使用场景。在沙箱配置中加入测试 QQ 和测试群，用测试 QQ 添加机器人，并将机器人加入该群。
2. 将同一应用的 AppID 和 AppSecret 填入上表对应的环境变量，启动或重启服务。后端主动建立 WebSocket 长连接，订阅群聊和 C2C 消息。此配置可直接在本机运行，无需提供公网回调地址。[官方鉴权说明](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html) · [官方 WebSocket 说明](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html)
3. 打开 [QQ 对话监控](http://127.0.0.1:18764/admin?channel=qq)，输入 `FISH_ADMIN_TOKEN`，确认显示「QQ 已连接」。从测试 QQ 发私聊，再在群内通过成员选择器 @ 小肥鱼。测试引用时，对小肥鱼刚发的群消息使用 QQ 客户端的「回复」操作，保留引用卡片。QQ 推送引用事件后，后台可将引用指向同群的原消息。[单聊事件](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/c2c_message_create.html) · [群聊 @ 事件](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_at_message_create.html)
4. 如果需要后台看到群内普通发言，需在平台开通「接收所有消息」能力。群里单独引用、没有 @ 时，能否被后台看到取决于 QQ 是否推送该事件。只有 @ 事件可用时，使用原生引用并在同条消息里 @ 小肥鱼。[普通群消息事件](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html)

在时间线点击消息旁的状态，可以核对生成正文、实际模型、发送次数、QQ HTTP 状态、QQ 返回的消息 ID 和引用索引。「QQ 已接受」表示 QQ 已返回成功回执和消息 ID。客户端是否展示或已读需在 QQ 内确认。明确拒绝记为「回复失败」，请求发出后回执丢失会记为「QQ 投递结果未知」，以免重复发到群里。模拟渠道另用 `simulated_delivered` 表示已写入其时间线。[单聊发送](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html) · [群聊发送与引用](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html)

## 通过模拟渠道验证 Kimi K3

服务启动后在本目录另开终端运行以下命令。每次会新建两个测试会话，发送五条合成用户消息，正常情况下产生四次真实模型回复。

```sh
.venv/bin/python scripts/smoke_kimi.py
```

脚本检查私聊追问、群内两位成员的发言归属、群内引用小鱼后继续提问、重复入站、私聊隔离、实际模型名、token 用量和模拟渠道回执。每次都输出会话与回复编号，可以立即在后台核对。模型通过 OpenAI 兼容的 `POST /chat/completions` 调用，固定请求 `kimi-k3` 及 `reasoning_effort=low`。只保存最终正文和运行元数据。

## 接口

| 接口 | 调用方式 |
|---|---|
| `POST /v1/simulator/messages` | 渠道 Bearer 令牌。返回 HTTP 202、会话 ID、消息 ID、回复运行 ID 和当时的状态。相同事件重推复用原运行，内容冲突返回 409。 |
| `POST /v1/admin/session` | 使用管理 Bearer 令牌登录，JSON 字段 `remember` 控制是否保持 30 天。返回 204 并设置限管理接口使用的 Cookie。 |
| `DELETE /v1/admin/session` | 撤销当前浏览器的会话并清除 Cookie，返回 204。 |
| `GET /v1/admin/channels/qq` | 管理 Bearer 令牌。显示 QQ 连接状态、最近事件、更新时间及连接错误。 |
| `GET /v1/admin/conversations` | 管理 Bearer 令牌。按会话 ID 游标分页，支持 `after`、`limit` 和渠道筛选 `channel=qq` 或 `channel=simulator`。 |
| `GET /v1/admin/conversations/{id}/messages` | 管理 Bearer 令牌。按房间消息序号分页，返回正文、作者、引用、回复运行及当前状态。 |
| `GET /v1/admin/runs/{id}` | 管理 Bearer 令牌。返回模型执行、上下文选择、失败原因和状态变化。`delivery` 包含 QQ 发送正文及实际回执。 |
| `GET /v1/admin/events` | 管理 Bearer 令牌。SSE 事件名为 `reply.status`。断线时以 `Last-Event-ID` 恢复，也可用 `after` 指定起点。 |
| `GET /health` | 服务存活状态。完整接口模型见 [OpenAPI](http://127.0.0.1:18764/docs)。 |

以下输入表示阿岚在群里提及小肥鱼，同时引用了林禾的消息。

```json
{
  "bot_id": "fish",
  "kind": "group",
  "conversation_key": "weekend",
  "message_id": "group-message-2",
  "sender_id": "lan",
  "display_name": "阿岚",
  "text": "我带了雪梨。刚才林禾说她带了什么？",
  "mentions": ["fish"],
  "reply_to": "group-message-1"
}
```

私聊使用 `kind=direct`，一个私聊房间只绑定一位用户。群聊按平台身份字段和本房间内的引用决定是否回复。收到的普通群消息会入库，状态为 `skipped`。渠道、私聊、群聊和机器人账号分别划定会话范围。

## 分层和恢复

`api` 适配 HTTP 和 QQ 入站事件，`service` 编排入站、生成和投递，`domain` 判定应答条件，`crud` 负责数据库事务内的数据访问，`stores` 封装模型网关、QQ 长连接及发送接口。`models` 保存 ORM 映射，`schemas` 定义契约，`enums` 定义状态。`core` 提供配置与连接，`utils` 提供通用函数，`skills` 定义陪伴角色。`bootstrap.py` 装配这些实现。

`context_engine` 接收本轮输入快照，检查会话、受众、消息截止序号和材料版本，优先选取触发消息、引用链及最近发言，输出模型消息和选择记录。五类来源分别为历史、记忆、任务、知识和工具。本人 QQ 私聊按当前授权和话题相关性读取少量偏好，每轮重新校验授权。私聊和群聊分别使用 4096、8192 的输入预算，接近上限时尝试网关估算，网关未提供此接口时使用本地保守计数。

入站消息和回复任务原子提交。每个房间按触发顺序处理，不同房间可由不同 worker 并行领取。生成期间不占用数据库事务。成功生成的正文与待投递记录一起提交，模拟投递和时间线写入属于另一个原子事务。worker 中断后，未完成的生成租约可被接管。网络中断可能产生额外模型调用，最终回复在本地时间线只写一次。可重试失败最多尝试三次，管理接口保留终态与错误代码。

同一 AppID 只持有一个 QQ 网关连接。事件和恢复游标一起提交，重放事件按房间及 QQ 消息标识去重。每次被动回复使用触发消息 ID 和固定的 `msg_seq`。发送期间不持有数据库事务，QQ 回执和最终消息在同一事务入库。可确认尚未发出的暂时故障复用已生成的正文重试。

## 记忆、主动陪伴与屏幕感知

从本机监控进入「陪伴设置」，使用设置令牌解锁。只读监控显示任务数量、记忆召回次数和感知状态。查看私人证据、管理权限及执行试问都需要设置权限。[本机设置](http://127.0.0.1:18764/settings)

- 在「陪伴记忆」分别授权本人 QQ 私聊的提取、保存和召回。可查看候选及原始证据、确认或删除偏好。「加密备份与恢复」支持输入口令导出、上传后预览、选择冲突版本、执行恢复及撤销可逆变更。加密档可下载到其他介质保存。旧 SQLite 的一次性导入使用 `scripts/import_memory.py --help`；先预览，再选择要导入的自动保存项。[记忆验收](../docs/phase5-memory-acceptance.md)
- 在「主动陪伴」选择时区、可打扰时段、渠道、空闲时间、话题和频率。日常投递默认关闭。「15 秒后向所选目标试问一次」会单独确认，仍受时段、冷却和每日总量约束。收到本人回复后结束等待，也可手动取消预约或结束等待。腾讯主动私聊的实际结果在任务回执中查看。
- 在「屏幕感知」指定本人会话、用途和主屏矩形。预览限时保存在本机，暂停会清除预览。「用合成色块验证网关识图」只发送随机生成的图片。外发实际截图还需开启该用途的授权，并对当前预览逐张确认。

独立版数据库和恢复包的配对、冷启动及切换步骤见[运行与恢复手册](../docs/standalone-operations.md)。

## 回归验证

```sh
.venv/bin/python -m app.context_engine.evaluation.runner
.venv/bin/python -m pytest -q
```

数据库回归使用单独的 `FISH_TEST_DATABASE_URL`。测试会在该库创建并清理随机命名的 schema，覆盖并发、旧租约回收、进程间交接、重试、访问权限和跨会话隔离。未配置测试库时，pytest 会明确列出跳过的数据库用例。离线上下文评估与上面的真实 Kimi 联调可分别执行。
