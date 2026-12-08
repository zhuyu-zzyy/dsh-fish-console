# 第 6 批历史测试逐项核对

2026-12-08 在 macOS 分两组执行全部 53 个 `test/*.test.js` 文件。47 个文件包含 326 项测试，283 项通过、43 项失败；其余 6 个文件的 7 项原生桌宠测试全部通过。合计 **333 项，290 通过，43 失败，0 跳过，0 取消**。逐条比对第 0 批原始提交 `95941c9` 的 TAP 失败名称及顺序，两次完全一致。包括读取归档清单核对旧版本的 `host-screen.test.js`。本轮保留全部历史断言。[第 0 批基线](phase0-acceptance.md) · [本轮逐项结果](../backups/phase6/legacy-tests/comparison.json) · [普通 TAP](../backups/phase6/legacy-tests/legacy.tap) · [原生 TAP](../backups/phase6/legacy-tests/native.tap)

## 测试条件

Node v25.5.0、临时 HOME、临时 DSH 测试配置和独立的原生窗口标识。准备阶段从已安装程序提取离线 SDK，复制历史测试需要的依赖代码。执行进程受 macOS 文件和网络策略限制，生产项目、数据库和备份、真实 DSH 安装及用户配置均不可读，真实 QQ、模型网关和本机服务端口均不可达。历史插件测试仅加载临时副本中的 SDK（dsh-session 0.2.2-rc.5）、mood 0.8.2、B 站 0.9.2 及合成配置。独立版冷启动、真实模型和原生窗口的验证另见发布报告。[执行环境](../backups/phase6/legacy-tests/environment.json) · [运行脚本](../backups/phase6/legacy-tests/run.py)

下表保留历史测试名称。每一行的旧测试结果均为失败。「由新系统替代」表示当前实现和验收入口已经改变，部分旧语义另在该行注明。「现役对应缺陷已修」标出本次在正式页面中独立复现、修复并实测的相关行为。两种情况均不计入历史通过数。

## 43 项分类

| 序号 | 历史用例 | 归类 | 核对依据 |
|---:|---|---|---|
| 1 | [记忆页等权切换空间，关键词用 POST，来源时间与修订可见](../test/client-memory.test.js#L135) | 由新系统替代 | 独立设置只面向已授权的本人私聊。选定记录可查来源和版本；旧工作空间搜索接口已归档。 |
| 2 | [迟到查询不能跨空间或隐藏后恢复结果，手动草稿按空间保存](../test/client-memory.test.js#L145) | 现役对应缺陷已修 | 在现役页面复现了较慢的甲记录覆盖乙草稿。按选中 ID、版本和编辑代次应用响应，隐藏页面拒收。 |
| 3 | [添加失败重试保留requestId；409保留草稿，刷新后明确重试](../test/client-memory.test.js#L158) | 由新系统替代 | 独立库按授权域和指纹去重，保存携带版本，冲突需刷新。旧 requestId 是 Cordis HTTP 协议。 |
| 4 | [切换空间后迟到的添加成功不能清除当前草稿或显示错空间成功消息](../test/client-memory.test.js#L171) | 现役对应缺陷已修 | 用实际页面延迟甲的保存，切到乙并编辑；甲的提交完成、记录列表更新后，乙的草稿仍在。 |
| 5 | [核心更新带revision；删除必须经内联确认，取消不发送请求](../test/client-memory.test.js#L186) | 由新系统替代 | 独立修改与删除使用记录版本，删除前提示确认，删除标记进入备份保护。旧内联确认组件已归档。 |
| 6 | [开启与会话绑定仅显式保存，角色及工作区来自候选；配置冲突保留编辑](../test/client-memory.test.js#L197) | 由新系统替代 | 授权在独立设置显式保存，带房间 ID 和授权修订号。独立身份服务管理真实 QQ 主人绑定。 |
| 7 | [刷新采用外部的新设置，只保留真正修改过的配置草稿](../test/client-memory.test.js#L212) | 由新系统替代 | 正式设置重新读取有效授权和版本，更新依赖修订号；旧多空间配置草稿的合并约定已退出。 |
| 8 | [列表分页不会重复首页，切换搜索重置页码](../test/client-memory.test.js#L225) | 仅归档实现 | 旧工作／陪伴双空间搜索、页码和 POST 查询属于归档管理器。现役管理列表没有相同分页协议。 |
| 9 | [候选展示原话与来源，确认后进入正式列表，忽略不入库](../test/client-memory.test.js#L232) | 由新系统替代 | 本人新消息才能产生候选，管理者可核证据并确认或删除，候选内容不会直接召回。 |
| 10 | [候选迟到响应不能跨空间或隐藏恢复，审核冲突需刷新后显式重试](../test/client-memory.test.js#L250) | 由新系统替代 | 正式设置按所选记录校验显示和版本；授权范围由后端复核。旧候选审核的双空间接口已归档。 |
| 11 | [自动提取默认关闭且不制造旧配置草稿，显式保存开关与有效限额](../test/client-memory.test.js#L270) | 由新系统替代 | 独立授权的提取、保存、自动保存、召回分别控制，读取默认关闭，Token 限额由独立后端强制执行。 |
| 12 | [候选独立分页，末页审核完成后回到仍有内容的一页](../test/client-memory.test.js#L284) | 仅归档实现 | 老候选的两套分页及审核后回退页面已退出，现役偏好管理使用带状态的统一列表。 |
| 13 | [正式记忆可修订为任务并管理状态，历史独立按空间读取](../test/client-memory.test.js#L292) | 仅归档实现 | 将记忆转换成工作任务及读取旧双空间修订时间线未迁移。现役任务由 Agent Runtime、主动陪伴调度器管理。 |
| 14 | [修订 CAS 冲突保留草稿；刷新不静默改写旧 revision，需要核对后继续](../test/client-memory.test.js#L306) | 由新系统替代 | 独立后端对版本不符的更新拒绝写入。编辑器重新载入需要核对的记录和版本，旧双空间草稿协议已归档。 |
| 15 | [迟到历史与修订不能跨空间显示或清除别的空间草稿](../test/client-memory.test.js#L316) | 现役对应缺陷已修 | 现役记录来源、内容和分类在切换时同步更新。延迟到达的其他记录详情无法重绘当前编辑器。 |
| 16 | [日期、内容类型与任务状态筛选走 POST，重置及换空间清除过滤条件](../test/client-memory.test.js#L328) | 仅归档实现 | 旧工作任务的日期、状态和内容类型组合筛选已退出，独立任务监控与偏好管理分开。 |
| 17 | [导入必须经过预览确认，发送 JSON 文本不含文件路径，输入或设置改变使预览失效](../test/client-memory.test.js#L340) | 现役对应缺陷已修 | 切换备份文件、模式或密码使预览失效。实际浏览器验证切换文件后“按预览恢复”保持禁用。 |
| 18 | [迟到的导入预览、文件读取与提交不能跨空间或隐藏后恢复](../test/client-memory.test.js#L356) | 现役对应缺陷已修 | 旧文件的迟到预览无法使恢复按钮再次生效，文件读取时锁定密码及恢复模式。重新预览选定文件方可恢复。 |
| 19 | [语义检索默认关闭不制造草稿，保存需模型，保留隐藏配置且索引只能显式发起](../test/client-memory.test.js#L367) | 仅归档实现 | 旧远程语义检索与索引重建未启用。现役偏好召回使用同范围的本地轻量检索。 |
| 20 | [索引重建需要内联确认，只提交当前空间且取消不会请求](../test/client-memory.test.js#L385) | 仅归档实现 | 旧向量索引重建的双空间确认 UI 已归档。独立服务无需这项索引。 |
| 21 | [真实 DSH 组装器、工具运行时、LLM 入口：覆盖证据、complete 覆盖与只读观察](../test/dsh-integration.test.js#L37) | 由新系统替代 | 旧 DSH Prompt 组装器拒绝已变化的授权。现役 Runtime、模型闸口与上下文引擎在各轮重新检查授权。 |
| 22 | [both spaces can be managed while recall is off: manual idempotent writes, Chinese search, CAS pin/delete and restart](../test/memory-admin.test.js#L69) | 由新系统替代 | 旧 HTTP 接口拒绝工作双空间。独立库提供范围内写入、自然召回、版本检查和删除；旧置顶语义留档。 |
| 23 | [configuration validates candidates, uses disk CAS, and enables without reloading the plugin](../test/memory-admin.test.js#L104) | 由新系统替代 | 旧双空间插件配置请求得到 400。独立设置将授权和版本写入 PostgreSQL，重启后可读回。 |
| 24 | [management cannot reassign a previously exposed session to another principal](../test/memory-admin.test.js#L123) | 由新系统替代 | 旧配置在建立双空间前返回 400。独立身份绑定使用官方 C2C 标识及绑定代次，授权绑定会话和工作区。 |
| 25 | [failed activation does not persist enabled or retain a closed Worker, and can be retried](../test/memory-admin.test.js#L136) | 仅归档实现 | 旧 SQLite Worker 启动失败的 503/重试契约已经退出。导入器仅显式读取指定的旧库。 |
| 26 | [config save cannot race an outstanding SQLite write and report a committed note as unsaved](../test/memory-admin.test.js#L153) | 由新系统替代 | 旧管理夹具缺少 spaces。独立写入在事务内按授权和修订号检查，浏览器另测在途写入与切换草稿。 |
| 27 | [reviewed imports use frozen space-bound previews, idempotent transactions and cannot revive deleted sources](../test/memory-admin.test.js#L170) | 由新系统替代 | 旧导入夹具没有双空间预览。独立归档预览绑定内容、模式与目标状态，恢复合并尊重删除标记。 |
| 28 | [manual revisions, completed tasks and date filters remain visible in management with scoped history](../test/memory-admin.test.js#L192) | 仅归档实现 | 旧工作任务修订历史、完成状态和日期过滤不属于现役偏好模型，保留旧实现供历史恢复。 |
| 29 | [pending candidate HTTP review cannot cross spaces and acceptance enters the current record list](../test/memory-admin.test.js#L209) | 由新系统替代 | 旧双空间候选目录缺少预期项。独立服务隔离本人、访客、群和工作区，管理者在设置中确认候选。 |
| 30 | [HTTP settings and consecutive writes schedule real SQLite vectors; runtime recalls Chinese synonyms in the right domain](../test/memory-semantic-host.test.js#L89) | 仅归档实现 | 旧宿主拒绝启用双空间和 SQLite 向量配置。原版向量功能从未作为独立版的正式偏好召回入口。 |
| 31 | [explicit rebuild clears vectors and releases old model dimensions; reindex same tag accepts new dimensions](../test/memory-semantic-host.test.js#L106) | 仅归档实现 | 旧向量维数与重建取决于已归档的语义索引接口，独立库没有这项配置或后台流量。 |
| 32 | [config cancellation discards pending vectors and the master switch prevents further embedding traffic](../test/memory-semantic-host.test.js#L126) | 仅归档实现 | 旧 embedding 开关、取消和索引任务已归档。独立召回本地执行；远端估算和生成另验授权。 |
| 33 | [真实 SQLite Worker 保存陪伴和工作中文；来源和事件时间独立保留，无关查询为空](../test/memory-store.test.js#L20) | 由新系统替代 | 旧 SQLite 实际报告 v17，测试预期 v3。现役 PostgreSQL 保留偏好分类、时间及来源，并按当前对话召回。 |
| 34 | [删除校验空间，清除正文和来源摘录，墓碑跨重启阻止来源复活](../test/memory-store.test.js#L102) | 由新系统替代 | 旧召回结果增加了统计字段，完整对象比较失败。现役用删除标记和恢复演练检查不会复活。 |
| 35 | [索引可从正文重建，错误日期及检索表达式不会破坏数据库](../test/memory-store.test.js#L144) | 仅归档实现 | 清空旧 FTS 后仍由其他检索路径命中，旧断言要求重建前无命中。独立数据库没有这套 SQLite 索引。 |
| 36 | [v1→v3 事务迁移保留记忆、索引、墓碑与会话阻断；并发打开只迁移一次](../test/memory-store.test.js#L384) | 仅归档实现 | 旧库已要求离线迁移，测试预期 Worker 在线从 v1 升 v3。独立迁移使用 Alembic。 |
| 37 | [迁移前拒绝部分损坏的 v1，失败迁移不会留下半套 v2 表](../test/memory-store.test.js#L416) | 仅归档实现 | 旧 Worker 返回 MEMORY_MIGRATION_REQUIRED，测试期待 MEMORY_SCHEMA_VERSION；不属于独立库迁移。 |
| 38 | [v2→v3 保留候选和配额，旧任务初始化为open，迁移不编造历史版本](../test/memory-store.test.js#L569) | 仅归档实现 | v2 到 v3 在线升级旧任务的机制已撤出。现役任务模型独立，旧库导入器保留只读路径。 |
| 39 | [实际记忆 1.4.6 按会话读取控制台同步的名字和称呼，不改历史记忆](../test/native-identity.test.js#L41) | 旧环境待补验 | 夹具未安装指定的 dsh-fish-memory 1.4.6，原插件能力仍无本轮证据。现役身份绑定和私聊隔离另测。 |
| 40 | [真实已提交事件到候选审核：默认关闭、双类隔离、仅用户原话、候选不自动成为正式记忆](../test/native-memory-extraction.test.js#L22) | 由新系统替代 | 旧 Cordis 提取状态缺少 enabled。独立提取只接受已授权用户原话，推断存候选，用户确认后可召回。 |
| 41 | [真实插件 apply：默认不建库，显式测试配置接入两类记忆，重载后的归属变化继续拒绝](../test/native-memory.test.js#L156) | 由新系统替代 | 旧插件缺少 companion/work 双空间计数。独立授权绑定本人、角色、工作区和会话，撤销阻止后续外发。 |
| 42 | [真实 Cordis 管理接口：默认关闭后同进程启用、写入两类记忆、置顶与删除刷新实际 AgentLoop 上下文](../test/native-memory.test.js#L305) | 由新系统替代 | 旧 Cordis 管理器未开启两类记忆。独立设置管理偏好、删除和授权，模型网关读取已核验的上下文。 |
| 43 | [切换控制台和记忆子页保留陪伴工作区草稿，重开仍能进入主对话](../test/proactive-settings.test.js#L100) | 由新系统替代 | 旧 UI 断言要求给其他已选私聊共用本人规则。现役验证过的本人私聊独占专属规则，主会话独立保存。 |

## 失败位置与现役覆盖

- 第 1–20 项在 `lib/client.js` 的旧记忆页模拟器中首先遇到 `clearTimeout is not defined`。它们没有执行到各自后续的行为断言。逐项判断依据为对应测试的请求、目标组件和现役实现；未向旧模拟器添置替代定时器来制造通过结果。[旧模拟器](../test/client-memory.test.js)
- 第 30–32 项在全断网运行时首先遇到回环监听被拒。另开三个独立进程仅放行合成 HTTP 服务的一个本机端口，逐项重跑原断言，三次均具体到旧配置接口拒绝双空间，响应 400，原测试预期 200，与第 0 批一致。[限定端口的实测](../backups/phase6/legacy-tests/semantic-local-fixture.tap)
- 独立记忆引擎使用 PostgreSQL；旧库导入和备份格式单独验收。本人身份、群聊隔离以及估算、生成、工具续轮前的撤销检查由独立测试覆盖。旧 SQLite v1/v2 的在线升级与旧远程向量索引均不在正式启动路径。[身份和会话](../backend/tests/test_identity.py) · [偏好和授权](../backend/tests/test_preference_memory.py) · [多轮撤销](../backend/tests/test_memory_rounds.py) · [备份防复活](../backend/tests/test_memory_archives.py) · [兼容旧来源](../backend/tests/test_memory_legacy.py)
- 独立设置页曾把较慢返回的甲记录显示在已选中的乙记录编辑框。使用正式 HTML、JS 和真实 Chromium，在两个合成记录之间切换并延迟响应，修复前复现。修复后依次核对实际 PATCH 的目标和版本、保存期间切换记录保留草稿、旧文件预览晚到继续禁用恢复、新文件预览通过后可恢复、切换恢复模式再次禁用。所有网络响应使用本地测试夹具，未修改生产记忆。[页面修复](../backend/app/api/memory-settings.js) · [浏览器回归](../backend/tests/check_memory_editor.py)
- 本次历史套件中的 7 项原生桌宠回归单独编译并执行。现役四场景动画、屏幕感知和桌宠设备事件有各自独立入口。旧文案与插件 ABI 的测试通过数不能证明生产窗口、真实 QQ 或模型外发的效果。[原生场景回归](../backend/tests/check_native_scenes.py) · [桌宠设备](../backend/tests/check_desktop_device.py) · [屏幕授权](../backend/tests/test_perception.py)

在最终归档清单上单独复测了旧屏幕路由的相同版本断言、权限、暂停及配置并发冲突，1 项通过。另从第 5 批正式恢复包只提取页面源码，在封锁全部 IP 和真实 DSH、生产目录的进程中实跑同一 Chromium 回归。旧页面复现错选，发布候选通过，结果保留两份源码摘要。[旧屏幕接口复测](../backups/phase6/legacy-tests/host-screen-final.tap) · [独立页面对照](../backups/phase6/legacy-tests/editor-results.json)

## 333 项以外的旧版辅助脚本

| 检查 | 第 6 批的实测 |
|---|---|
| 控制模型的画像写入、进程重启及召回 | 在临时 DSH SDK 及合成会话下执行 `check-companion-profile.mjs controlled`，写入阶段和重启阶段均通过。[写入](../backups/phase6/legacy-tests/controlled-write-result.json) · [重启](../backups/phase6/legacy-tests/controlled-restart-result.json) |
| 旧插件的打包与还原 | 在临时副本放回归档清单及旧 Cordis 补丁，离线打包、解包，实际核对包的源码、排除项、SQLite Worker、隔离检索、修订及删除。旧 0.16.3 的检查通过。[旧包验证](../backups/phase6/legacy-tests/legacy-package-check.log) |
| 旧记忆页面 | 真实 Chromium 仅连接本机测试端口，旧 `verify-memory-ui.mjs` 等待「启用会话记忆」控件 30 秒后超时，与第 0 批相同。该脚本调用已归档双空间页面；正式设置页的结果见上。[旧页面结果](../backups/phase6/legacy-tests/legacy-browser.log) |

历史分组计数为 由新系统替代 22 项、现役对应缺陷已修 5 项、仅归档实现 15 项、旧环境待补验 1 项。当前设置页的偏好列表一次读取所有记录，大规模记忆库的分页性能无本轮实测。缺少旧记忆插件 1.4.6 的复现环境仅影响原版接口验证，独立版使用自己的身份和记忆服务。物理双屏、其他账号的真实 QQ 私聊及真实 QQ 触发 DSH 工具保留在正式报告的待补验清单。
