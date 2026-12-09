# 情绪引擎第二阶段验收报告

2026-12-08。开发版 `1.1.0a2` 已在独立环境完成情绪状态显示、性格管理、历史查询和模拟实验室。正式小肥鱼继续运行无感登录版本。此次验收未执行 Git 操作。

## 打开开发版

双击开发副本里的「启动小肥鱼.command」即可进入「情绪与心情」。已有开发登录的浏览器也可以直接打开书签。首次进入会看到「等待第一条记录」，因为这个库只有一个启用的开发陪伴主会话，情绪事件、情绪状态、消息和回复运行数都为 0。想看表现变化，可在「高级管理」里打开模拟实验室。[开发启动器](</Users/zhuyu/大肥鱼/dev/dsh-fish-console-emotion-stage2/启动小肥鱼.command>) · [开发控制台](http://localhost:18784/emotions)

| 环境 | 实际运行版本与构建 | 数据库及连接 |
| --- | --- | --- |
| 开发副本 | `1.1.0a2` · `6c4bb8a6c09d62dfdc0f40b700b5037268bec5a6f6cbafd6369afeff553f2d26` | `0011_emotion_console`，HTTP 18784，专用 PostgreSQL 通过私有 Unix 套接字访问 |
| 正式后端 | 健康接口自报 `1.0.0` · `282e81df4df46b9c0b972147d7825780ea32aab973b1363c5a8825746900e02c` | `0009_companion_perception`，HTTP 18764，情绪表 0 张 |
| 截图、浏览器测试和恢复演练 | 同一开发源码，分别使用一次性 PostgreSQL 集群 | 仅有合成输入，浏览器截图标明「验收库 · 合成样本」 |

开发源码位于 `/Users/zhuyu/大肥鱼/dev/dsh-fish-console-emotion-stage2`。开发启动器复用既有的本机一次性登录和浏览器会话，使用独立密钥、主机名、数据库和端口。重启开发后端后，开发库中的两条长期登录授权仍有效。开发进程没有 QQ 或模型凭证，后台任务线程关闭，只开放情绪管理及登录相关写入。实际请求其他业务写入口返回 HTTP 403。

## 界面和行为

| 页面 | 可见内容与操作 |
| --- | --- |
| 日常陪伴 | 当前选中会话的持续心情、即时情绪、模拟活力、主要表现，最近四条事件的简短故事，以及过去 24 小时的愉悦度与活力。四条故事可以早于图表起点。 |
| 高级管理 | 两组五维坐标分别表示持续心情和即时情绪，包含愉悦、唤醒、掌控、亲和、新奇。可查看状态快照、即时强度、衰减半衰期、历史、作用域、状态版本与性格版本。 |
| 性格管理 | 七项参数均为 0–100 的整数。支持保存、取消修改、填入默认值并确认保存。多页编辑以角色编号和版本核验，陈旧保存返回 409。参数由同一角色共享，保存时对该角色的会话重新建立计算起点，原始角色人设保持原版本。 |
| 会话管理 | 总开关暂停时冻结状态并拒绝新事件，恢复时从冻结值继续。重置只作用于选中会话，保留历史与去重记录。临时覆盖只改变管理者看到的主要表现，可选 1–60 分钟，随时撤销，到期自动退出。 |
| 模拟实验室 | 可排列最多 32 个合成事件，指定强度和分钟，推进最多 7 天。使用第一阶段正式计算函数和独立内存状态。16 种表现预览各有可验证的基准或事件输入。 |

**实拍界面。** 以下截图来自真实 Chromium 页面。开发书签里的空库与生成截图的验收库分开。

![日常陪伴，合成样本的最近一天曲线与事件故事](evidence/emotion-stage2/daily.png)

![高级管理，两组五维坐标和实际衰减参数](evidence/emotion-stage2/advanced.png)

[性格与管理控件](evidence/emotion-stage2/parameters.png) · [模拟实验与 16 种表现](evidence/emotion-stage2/lab.png) · [空状态](evidence/emotion-stage2/empty.png) · [已授权的只读视图](evidence/emotion-stage2/readonly.png) · [窄屏显示](evidence/emotion-stage2/mobile.png)

## 会话隔离与数据来源

- 管理端每次请求按 Agent、角色、工作区、会话、受众以及适用的主人绑定代次重新核验。本人私聊、不同访客、不同群和陪伴主会话分别读取。切换作用域先清除上一会话内容，刷新后保留所选范围及模式。
- 只读监控默认没有可见范围。管理员只能逐群授权脱敏概览，返回整体心情、主要表现、活力档位。本人私聊、访客和陪伴主会话不能共享。猜测其他范围编号返回 404。只读权限不能读取数值、事件、性格、审计或调试覆盖，也不能修改设置或运行实验。
- 历史实点来自已保存的事件结果。曲线使用该时刻之前最近的完整状态和当时性格做时间推算，每个查询最多 49 个采样位置。第一阶段有历史事件但缺少精确计算起点的时段留白。每次查询最多 31 天、100 条事件，超出时提示缩小范围。
- 状态读取和自然演化无需模型或定时写库。实际重复轮询、模拟和 16 种预览期间，数据库驱动观测到的 INSERT、UPDATE、DELETE 为 0。原因使用受限事件代码。审计保存管理员身份类型、时间、范围、操作与必要的参数变化，数据结构不接收聊天原文。

## API

页面入口为 `GET /emotions`。下表中 `R` 代表 `/v1/admin/emotions`，`A` 代表 `/v1/settings/emotions`。沿用控制台会话及写入来源检查，管理 API 需要设置权限。业务响应禁止缓存。

| 方法 | 路径 | 返回或作用 |
| --- | --- | --- |
| GET | `R` | 枚举已授权群聊 |
| GET | `R/scopes/{key}` | 单个已授权群的脱敏概览 |
| GET | `A` | 可用范围、引擎开关和版本、当前角色、性格和默认值 |
| GET | `A/scopes/{key}` | 单一作用域的快照、连续值、衰减、近期故事、版本、调试状态 |
| GET | `A/scopes/{key}/history` | 带时区的 `start`、`end` 和可选 `limit`，分别返回真实事件与推算采样 |
| GET | `A/audit` | 当前角色和引擎的管理记录。传入 `scope` 可查询该会话的管理记录，支持时间过滤 |
| GET / PUT | `A/personality` | 读取或完整保存七项参数，写入携带角色编号和版本 |
| PUT | `A/engine` | 按开关版本暂停或恢复引擎 |
| POST | `A/scopes/{key}/reset` | 重置当前范围，保留事件历史 |
| PUT / DELETE | `A/scopes/{key}/override` | 应用或撤销有限时长的调试表现 |
| PUT | `A/scopes/{key}/monitor-access` | 单独授予或撤销一个群的脱敏概览 |
| POST | `A/simulate` | 由合成步骤、性格及结束分钟计算独立时间线 |
| GET | `A/previews` | 默认性格下的 16 种计算结果 |

会话修改须带最近一次读取返回的 `stamp` 和 `version`。过期版本返回 409，非法参数返回 422。真实情绪事件没有对外写入接口。

## 模拟实验实测

使用默认性格，先在第 0 分钟输入「顺利完成任务」，第 60 分钟输入「得知对方遇到困难」，两次强度均为 0.85，再推进至第 240 分钟。以下数值取自开发引擎实际输出。[输入及完整结果](evidence/emotion-stage2/simulation.json)

| 时刻 | 整体心情 | 即时情绪 | 即时强度 | 愉悦度 | 模拟活力 |
| --- | --- | --- | ---: | ---: | ---: |
| 初始 | 平稳 | 自然 | 0.000 | 65 | 68 |
| 0 分钟，任务成功后 | 开心 | 得意 | 0.841 | 80 | 64 |
| 60 分钟，遇到困难后 | 平稳 | 担心 | 0.832 | 58 | 62 |
| 240 分钟，自然演化 | 平稳 | 自然 | 0.000 | 65 | 65 |

即时反应已消退时，模拟活力仍低于起点的 68。连续两次运行相同输入得到相同结果。整个实验没有创建情绪事件、消息、记忆、工具执行或任务记录。

## 回归、隐私与恢复验收

| 项目 | 实测结果 |
| --- | --- |
| 第一阶段原始基准 | 从验收源码包独立复测，147 项后端测试及 3 项上下文评估全部通过。 |
| 第二阶段最终构建 | 153 项后端测试全部通过，包含原 147 项和新增 6 项。3 项上下文评估全部通过，越权内容数均为 0，预算均达标。保留一条既有的 Starlette 测试客户端弃用提示。 |
| 浏览器 | 从监控与陪伴设置均可进入。实测刷新恢复、两页保存冲突、取消和恢复默认值、模拟序列、16 种预览、临时覆盖撤销和实际等待一分钟到期、逐群授权与撤销、只读视图、窄屏布局。未出现页面脚本异常。[浏览器记录](evidence/emotion-stage2/browser.json) |
| 权限 | 已验证主人、访客、两个独立群及绑定撤销。只读身份直接访问管理 API 被拒绝，携带管理 Cookie 的跨来源写入被拒绝。 |
| 正式环境 | 开工与终检时后端 PID 均为 60041，QQ 均为 `ready`。桌宠 PID 均为 19443，已连接，50%、静音、字幕来源为已绑定本人 QQ。只读核对日常主动陪伴、QQ 长期记忆、屏幕感知、截图外发及 DSH 开关均关闭。 |

**数据库演练。** 使用归档的第一阶段源码和合成数据库，实际执行 `0010 → 0011 → 0010 → 0011`。首次升级前 40 张表中，除迁移版本表外的 39 张业务表内容摘要全部一致。新版本增加引擎开关、作用域控制、历史计算起点及管理审计四张表。

用 PostgreSQL 导出的同一一致性快照创建备份，恢复至另一个空库，44 张表的逐表行数与内容摘要全部一致。新解释器在相同时刻读回的参数版本、状态、曲线、事件、群授权、调试期限和审计也全部相同。降级时封存新增的四张表，归档的第一阶段程序在降级窗口成功写入两条新事件。再次升级后，主会话的五条事件版本为 1–5，重复事件未重算，已过期的覆盖没有重新生效。恢复样本只包含本次合成数据。[恢复校验记录](evidence/emotion-stage2/recovery.json)

可复用的已校验样本保存在开发副本的 `backend/.runtime/emotion-recovery/`，文件名是样本的 SHA-256。复现演练的命令从开发副本 `backend/` 执行。脚本自行创建临时数据库，源码参数指向第一阶段验收包中的源码文件。

```bash
PYTHONPATH=.:scripts .venv/bin/python -B tests/check_emotion_console.py
PYTHONPATH=.:scripts .venv/bin/python -B tests/check_emotion_recovery.py \
  /Users/zhuyu/大肥鱼/dsh-fish-console/backups/emotion-stage1/v1.1.0a1-accepted/working-source.tar.gz \
  --retain-dump
```

## 源码边界与剩余限制

以下为相对第一阶段源码包逐文件比对的开发改动。网页复用独立后端的前端和身份系统。正常计算路径为 `api/emotions.py → service/emotion_console.py → crud/emotion_console.py → PostgreSQL`，模拟路径为 `api → service/emotion_lab.py → emotion_engine`。第一阶段的计算模块、Context Engine、Agent Runtime、回复服务、Kimi 客户端和桌宠动作代码沿用原文件。

| 位置 | 文件 |
| --- | --- |
| 页面与 API | 新增 `backend/app/api/emotions.html`、`emotions.css`、`emotions.js`、`emotions.py`。在 `monitor.html`、`settings.html` 增加入口。 |
| 编排与数据 | 新增 `backend/app/service/emotion_console.py`、`emotion_lab.py` 及 `crud/`、`models/`、`schemas/` 各自的 `emotion_console.py`。在原 `service/emotions.py` 同一事务内维护计算起点、性格版本和审计。 |
| 注册与迁移 | 更新 `backend/app/bootstrap.py`、`app/core/version.py`、`migrations/env.py`，新增 `migrations/versions/0011_emotion_console.py`。 |
| 开发入口与交付 | 开发副本的 `启动小肥鱼.command`、`backend/scripts/start_emotion_dev.py`、`scripts/release_source.py`、`backend/pyproject.toml`、`backend/uv.lock`、`package.json`。根目录和 `backend/` 的 `README.md` 说明如何打开本副本。 |
| 测试 | `backend/tests/test_emotion_console.py`、`check_emotion_console.py`、`check_emotion_recovery.py`，以及本报告和配套证据。 |

第一阶段只保存最新完整计算起点，更早的事件点仍可查，无法精确还原的区间保留空白。退回第一阶段源码期间，该程序按第一阶段的事件规则运行，第二阶段的开关和调试配置在再次升级时恢复。调试覆盖和 16 种预览作用于控制台展示，真实 QQ 聊天、Kimi 评估、正式模型上下文和 Live2D 动作均未接入。本次验收止于第二阶段。
