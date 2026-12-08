# 小肥鱼第 1 批验收报告

## 核心验收签收与本地固化

用户确认第 1 批核心验收通过。另一账号真实 QQ 私聊投递保留为待补验项，后续批次可继续。原 36 个文件已全部包含在源码提交 `ca699c9c5786e6fc0c84669068fe2fdd1ac6360f` 中。固化时逐一比对 Git 对象与验收文件清单，36 份 SHA-256 全部一致。已检查实际密钥、完整私有人设、聊天内容和平台标识，并核对私有配置、运行目录和备份的跟踪状态，未发现上述内容进入此次提交。下面的“本机工作树”记录描述首次交付时的状态。

本地标签 `fish-phase1-20261208` 标识包含本报告签收记录的版本。正式服务、恢复归档和源码运行构建均为 `aeda660633e11d1c5d9048b57dfee9e0f8500d6d3378aafdb96e21160ca9ea63`，数据库为 `0004_agent_identity`。已重新校验下列最终备份中的源码包、PostgreSQL 快照及 19 张表的恢复记录。

2026 年 12 月 8 日，北京时间。第 1 批已在本机启用，本批实施停止。独立后端、原角色导入、权限隔离、恢复回退、浏览器设置、真实 QQ 本人私聊和群聊均已验证。当前个人沙箱无法加入第二位测试成员，另一账号的真实 C2C 投递保留为待补验。

## 本机版本和数据

| 项目 | 实际记录 |
|---|---|
| 第 0 批参考 | Git `16989f40bc2533bf52b5ec481c6384a6cf3f2845`，已有标签 `fish-phase0-20261208` 指向 `3357355b91c866ca83dd16dafdd42f741114ee21` |
| 第 1 批源码 | 本机工作树。生产健康接口与[隔离演练结果](../backups/phase1/drills/20261208T035526484702Z/result.json)的构建均为 `aeda660633e11d1c5d9048b57dfee9e0f8500d6d3378aafdb96e21160ca9ea63`。本批 Git 提交、标签和远端推送均为 0 |
| 离线源码包 | 演练用[源码归档](../backups/phase1/drills/20261208T035526484702Z/working-source.tar.gz)，SHA-256 为 `9ef562f7a82a380285a1f634c2f486b39dcd498deea8a57ee9080323b92d3c13` |
| 升级前备份 | [私有备份清单](../backups/phase1/pre-upgrade/20261208T033822169940Z-16989f40bc25/manifest.json)。同一 PostgreSQL 快照导出并校验原有 10 张表，另有两份 SQLite 在线备份、升级前及回退源码。角色与历史授权另存私有导入文件 |
| 生产数据库迁移 | PostgreSQL 18.3，`0003_monitor_sessions → 0004_agent_identity`。迁移与首次角色导入在同一生产数据库事务中提交 |
| 升级后配套备份 | [最终生产库和工作树归档清单](../backups/phase1/post-upgrade/20261208T040422154061Z/manifest.json)。在阻断联网和原目录访问的全新实例恢复该快照，**19 张表**行数、内容摘要全部一致。由配套归档冷启动，已绑定主人、固定会话 #25、真实 #14、#18、#19、#20 回执均可读。[最终恢复证据](../backups/phase1/post-upgrade/20261208T040422154061Z/restore-verified.json) |
| 角色与主会话 | 稳定 Agent ID `fish`，名称「小鱼」，当前角色 `role-default@2`。固定陪伴工作区 `home` 已启用，独立数据库会话 **#25**。旧配置 v7 的通用人设 685 字、私聊补充 284 字、专属启用状态、称呼与占位符经逐字段比较。保留旧通用和私聊修订号以及主会话来源 |
| 配置入口 | [角色与身份](http://127.0.0.1:18764/settings) 与 [QQ 监控](http://127.0.0.1:18764/admin?channel=qq)。配置写入使用独立设置令牌。监控令牌访问设置实测 HTTP 401 |

## 架构与权限

官方 QQ 接收、回复排队、幂等、房间内顺序、Kimi 流式调用、发件箱、引用关联和腾讯回执沿用独立后端。QQ 适配器额外传递官方 C2C 事件中的 `author.user_openid`。管理员签发限时、单次、绑定 AppID 的指令，账号经同一机器人的真实 C2C 事件确认。绑定控制消息在入库前脱敏，跳过模型。通用 `author.id`、模拟渠道、群成员号和显示昵称均不能获得主人权限。

角色、工作区和会话设置由独立页面调用 `api → service → crud`。角色内容采用追加版本，保存时核对期望修订，过期编辑得到 HTTP 409。旧版本可查。关闭角色或 Agent 可阻止生成及待发投递。陪伴工作区单独启停、可改名，始终引用原固定会话。QQ、模拟渠道与陪伴主会话分别归属各自工作区，房间继续以渠道、应用、会话类型及会话标识区分。

每个新回复任务在入站事务内保存官方身份来源、用户、会话、工作区、受众、主人匹配、角色版本和记忆决策。生成前重新核对授权，数据库共享锁覆盖上下文选择、压缩、网关 Token 估算、正式生成和写发件箱。配置修改取得同一 Agent 的排他锁，实际投递前再作检查。只有已绑定本人私聊可以渲染专属称呼和私聊规则。正式程序的角色正文来自数据库。普通监控可查版本、模型结果与请求摘要，设置令牌持有人才能读取角色配置。

原「聊天日志」授权保留工作区、角色、身份、记忆空间、会话绑定及毫秒级时间。原工作区授权起点为 12 月 2 日 15:20:59.129，自动写入起点为 16:14:53.789，自然召回起点为 17:43:33.846。导入时核对原授权元数据全文相等。第 1 批保留授权记录，QQ 的长期记忆读取和写入均未开放。已有私聊历史仍在监控中可查；模型回看私聊仅采用具备同一受众、身份和角色版本证据的轮次。

## 隔离验收

| 验证项 | 结果 |
|---|---|
| 恢复、迁移及角色导入 | 全新集群恢复生产备份；升级前 10 张表的行数和内容摘要与原快照一致。迁移后两次执行同一导入，角色只增加一个源修订。通用及本人私聊文本、授权和主会话来源一致 |
| 断开 DSH 与真实网络 | 新目录、单独 PostgreSQL 和 Unix 套接字冷启动。内核阻止读取生产后端、旧 DSH 目录和应用，阻止连接生产端口与外部 IP。正常 ASGI 启动，测试服务 QQ 关闭 |
| 保留新增 QQ 数据的回退 | 升级后经正常 QQ 适配与发件箱生成测试消息、回复及模拟腾讯回执。实际降级后，旧版只读监控可读新增消息、状态和回执，模拟写入返回 503。再次升级后，身份审计、角色版本、主人绑定及主会话逐项一致 |
| 历史第 14 次回复 | 触发消息 **25** 引用消息 **24**，机器人消息 **26** 回复 **25**。腾讯 HTTP **200**，发送 **1 次**，追踪字段存在。最终实测中群聊最新序号从 6 增至 10。用升级前快照的房间序号复算，整条证据摘要 `9dd8507d623f7b902ef1c58deba41c0d62ea47bc2058fdef16f5ac6993ce0ec4` 完全吻合，运行、原消息、出站回复、回执、状态事件和其他房间字段均保留。[生产逐项核对](../backups/phase1/live/run14.json) |
| 原有和新增测试 | **34 通过，0 跳过**，其中原有 28 项、新增 6 项。覆盖单次绑定、伪造身份来源、过期与撤销、三类受众、角色版本冲突、授权期间并发修改、投递前撤权、重启和 Schema 回滚。有一条 Starlette 测试客户端弃用提示 |
| 两条网关路径 | 使用真实 Kimi 客户端和本机 HTTP 测试传输，分别截取估算与生成序列化的请求体。逐一验证本人私聊、其他人私聊、群聊及缺少官方字段的私聊。核对专属规则和称呼仅出现在已绑定本人请求中，未授权记忆在两条路径均不存在。请求摘要与实际序列化系统消息相符 |
| 自部署网关实测 | 另在临时库使用合成角色和合成输入，走正式服务的授权与上下文链路，在 HTTPS 发出前检查实际 JSON。估算端点返回 **HTTP 404**，后端使用本地字节上界；`chat/completions` 返回 **HTTP 200**，实际模型 `kimi-k3`。两个请求均携带公开样例，均未携带专属规则。[两次实际请求的脱敏记录](../backups/phase1/live/gateway.json) |
| Context Engine | **3/3 通过**，每例证据召回和发言人准确率均为 1，越权与重复均为 0，预算符合约束 |
| 前端 | Chromium 使用临时 PostgreSQL、合成角色和真实 ASGI API。实测监控令牌被拒、编辑与保存、历史版本、固定主会话、选取整行绑定指令、刷新已绑定状态及锁定。375 像素宽度和深色显示通过检查 |
| 旧控制台 | 第 0 批已记录 333 项中 43 项失败，本批沿用该基线并保留原清单。未更改旧控制台或桌宠代码。[旧套件记录](phase0-acceptance.md) |

## 真实 QQ

| 场景 | 当前实测 |
|---|---|
| 绑定前本人的私聊 | **#15**。官方 C2C 字段存在，主人尚未绑定。按普通私聊处理，使用 `role-default@2`、`kimi-k3`，腾讯 HTTP 200，一次投递，追踪字段存在 |
| 原测试群 @ | **#16** 与后续的 **#19** 均按群聊处理，主人匹配为否，使用 `role-default@2`、`kimi-k3`，腾讯 HTTP 200。#19 的实际生成请求摘要与通用角色一致，回复显示名和引用指向也已核对。#16 在首轮上线时产生，后续新增的摘要字段保留为空 |
| 已验证主人私聊 | **#17** 为官方 C2C 绑定事件，已消费一次性证明，模型请求 **0**。**#18、#20** 均命中已验证主人，实际生成使用 `role-default@2` 的专属提示词，按库内角色重算的摘要与模型请求记录一致。QQ 本地显示名与角色自称一致，出站回复关联正确，腾讯 HTTP **200** |
| 另一账号私聊 | **待真实补验**。用户确认当前个人账号无法向沙箱加入另一位成员。#15 与 #18 的官方私聊身份相同，#15 记录的是绑定前的结果。隔离测试用不同官方账号标识通过完整估算、生成与投递流程，证实另一账号收不到专属规则；尚无第二个真实账号的腾讯回执 |

正式服务在 #18 后再次重启。重启前后的设置 API 完整响应逐项一致，包含角色版本、已绑定主人状态、工作区和固定会话 #25。QQ 在新进程启动后重新进入 `ready`。[逐次脱敏的真实 QQ 验收记录](../backups/phase1/live/qq-acceptance.json)

## 本机改动文件

以下是相对项目根目录的 36 个实际改动文件。核查工作树时，将实际密钥、完整通用及私聊人设，以及长度至少 18 个字符的实际消息和平台标识与改动文件比对，均未匹配。Git 暂存区为空。私有数据库、导入文件和设置密钥位于 Git 忽略的目录中。[逐文件 SHA-256](../backups/phase1/live/changed-files.json)

- `backend/.env.example`
- `backend/README.md`
- `backend/app/api/monitor.html`
- `backend/app/api/qq_events.py`
- `backend/app/api/routes.py`
- `backend/app/api/settings.html`
- `backend/app/api/settings.py`
- `backend/app/bootstrap.py`
- `backend/app/core/config.py`
- `backend/app/core/version.py`
- `backend/app/crud/agent_settings.py`
- `backend/app/crud/context.py`
- `backend/app/crud/identity.py`
- `backend/app/crud/jobs.py`
- `backend/app/crud/monitor.py`
- `backend/app/crud/qq.py`
- `backend/app/models/identity.py`
- `backend/app/schemas/chat.py`
- `backend/app/schemas/identity.py`
- `backend/app/schemas/qq.py`
- `backend/app/service/agent_context.py`
- `backend/app/service/agent_settings.py`
- `backend/app/service/chat.py`
- `backend/app/service/replies.py`
- `backend/app/skills/companion.py`
- `backend/migrations/env.py`
- `backend/migrations/versions/0004_agent_identity.py`
- `backend/pyproject.toml`
- `backend/scripts/backup_agent.py`
- `backend/scripts/migrate_identity.py`
- `backend/scripts/phase1_drill.py`
- `backend/scripts/restore_drill.py`
- `backend/scripts/rollback_monitor.py`
- `backend/tests/test_identity.py`
- `docs/phase1-acceptance.md`
- `docs/phase1-recovery.md`

## 运行边界

- 生产库最多一个当前绑定主人。更换账号需先解绑，旧私聊专属上下文随即对新轮次关闭。旧角色里的 QQ 号与本地会话号仅作来源留存。
- 早期群聊及绑定前私聊已有真实平台回执。腾讯接受投递只证明平台接受了请求；终端是否已读由 QQ 客户端决定。
- 备份位于本机磁盘，包含聊天与角色明文，目录 0700、文件 0600。同盘备份不能抵御整盘损坏。生产回退进入只读监控；恢复真实收发时须核对腾讯重连及维护窗口的事件。[原地回退和灾难恢复](phase1-recovery.md)
- 本批止于身份、角色、会话及权限基础设施。后续批次待用户确认。
