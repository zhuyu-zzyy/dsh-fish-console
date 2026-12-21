# 小肥鱼独立版运行与恢复手册

> 以下为 1.1 系列的历史运维说明。main-dev 只使用[开发版启动与隔离回归说明](../README.md)，请勿用下面的旧命令启动或迁移当前工作区。

## 正式启动

在项目根目录双击 **启动小肥鱼.command**。启动器用文件锁协调并发启动，识别本机独立服务和构建号，打开 QQ 监控。桌宠按照已保存的自动打开设置启动。可在设置的「桌宠」页单独打开、收回或找回。后端与桌宠各自运行，浏览器可以关闭。[启动器](../启动小肥鱼.command) · [只读监控](http://127.0.0.1:18764/admin) · [设置](http://127.0.0.1:18764/settings)

安装需 macOS、Python 3.11 以上、uv、与数据库相同主版本的 PostgreSQL 客户端及服务端。Node 24 用于三个本地子进程，包括加密记忆文件编解码、约定回访解析和本机截图。桌宠需要 macOS 12 以上和 Xcode Command Line Tools。仓库已带有 Live2D 资源和许可文件。

从根目录进入独立后端并安装锁定的依赖：

```sh
cd backend
uv sync --locked --extra test
(umask 077 && cp -n .env.example .env)
chmod 600 .env
```

新安装可在已有 PostgreSQL 服务上用应用账号建立空库 `createdb fish_companion`，该账号需要在库的 public schema 建表。填写 `FISH_DATABASE_URL`，例如 `postgresql+psycopg://localhost/fish_companion`。正式启动会执行 `alembic upgrade head`。本机既有安装使用 `.runtime/pgdata` 与 `.runtime/socket`，由启动器按需启动相应版本的 pg_ctl。外部数据库由其管理员启动。先取备份再切换已运行的构建。

配置按进程环境、`backend/.env`、`backend/.runtime/local.env` 的顺序读取。分别生成监控和模拟写入令牌（各至少 20 字符），以及独立设置令牌（至少 24 字符）。已有安装复用原值。设置令牌也可存放在权限 0600 的 `.runtime/settings-token`。本人 QQ 身份通过管理端配对和官方单聊事件绑定。

双击启动器，通过一次性本机授权进入 QQ 监控，点击「陪伴设置」可直接管理。可收藏 `http://127.0.0.1:18764/admin?channel=qq` 或 `/settings`，使用同一浏览器资料时登录有效 30 天。只读监控令牌独立有效。私聊正文默认隐藏，点击「临时显示 5 分钟」才会显示，切换页面或手动隐藏会提前锁回。「锁定设置」仅注销配置权限，「退出监控」同时注销浏览器的监控和管理会话。

`LLM_API_BASE` 和 `LLM_API_KEY` 配置获授权的 HTTPS 模型网关。QQ 需要同时填写 `QQ_APP_ID` 与 `QQ_APP_SECRET`。恢复演练使用不含这些凭证的新环境。正常关闭的 DSH、主动问候、记忆授权和屏幕外发均由独立后端保存；在设置页分别核对。

## 文件和运行数据

| 位置 | 用途 |
|---|---|
| `backend/app/`、`backend/migrations/`、`backend/uv.lock` | API、业务、模型网关、Agent、Alembic 与锁定依赖 |
| `backend/app/api/` | 正式监控与设置页面及本地静态脚本 |
| `lib/avatar/`、`backend/desktop/` | 独立版实际编译和加载的 AppKit、Live2D、动作及立绘 |
| `backend/integrations/` | 本地记忆编解码、提醒与截图子进程，以及可选 DSH 协议插件 |
| PostgreSQL | 人设与版本、身份、QQ 消息和回执、任务、授权、偏好、加密记忆归档及桌宠外观选项 |
| `backend/.runtime/desktop/` | 窗口位置 geometry.plist、设备凭证、编译缓存、套接字及日志 |
| `backend/.runtime/dsh-executor/` | 显式配对的外部工具凭证、运行账本及套接字 |
| `backend/.runtime/backend.log`、`postgres.log` | 本机运行诊断。运维目录和正式备份仅对当前用户开放 |
| `backups/` | 私有恢复包及验收证据，由本机保管 |
| `test/`、`_archive/`、`legacy/dsh-console/` | 旧控制台回归测试、旧源码快照及归档清单 |

## 配套备份和隔离验真

下列命令均在 `backend/` 执行。选择有足够空间、仅管理员可读的目录。数据库由同一个 PostgreSQL 可重复读事务导出快照，pg_dump 和逐表 SHA-256 使用这个快照。源码按实际运行文件及恢复工具的清单打包。

```sh
.venv/bin/python scripts/backup_agent.py --output ../backups/manual
.venv/bin/python scripts/verify_release.py ../backups/manual/时间戳 --uv-cache .runtime/uv-cache
```

此 Mac 可在第一条命令上加 `--historic-qq`，将原始群聊 #14 的引用和投递回执纳入强校验。空库或新用户可直接采用常规备份。发布演练另外传入 `--drill-result` 绑定已测构建。可通过 `uv sync --locked --extra test --cache-dir .runtime/uv-cache` 预热离线轮子缓存。验真工具在临时目录创建全新 PostgreSQL、逐表核对行数及摘要、启动归档中的服务并验证页面和 QQ 禁用状态，结果写入同包 `restore-verified.json`。

把 `--qq-runs 14 21 24 25 27` 加在验真命令末尾，可在这台 Mac 的恢复副本中额外核对指定回执的时间线、关联 Run、授权正文一致性与私聊遮蔽。其他安装按自己的实际 Run ID 选择。

完整恢复包包含 `working-source.tar.gz`、`chat.pgdump` 及 `manifest.json`。正式数据库和恢复包均含私有对话。设置文件、QQ 和模型凭证、备份解密口令另行在本机密码管理或加密设备备份中保管。此次发布把原画、工程、美术影音资源、旧源码快照及窗口位置另存于 `backups/phase6/assets/`。需要恢复位置时，关闭桌宠，将 `geometry.plist` 复制回 `backend/.runtime/desktop/` 并设置权限 0600。设备密钥可重新配对。跨机恢复要重新核对网关、QQ 应用和 macOS 的屏幕权限。

## 故障恢复和回退

1. 先以 `verify_release.py` 验证选定的管理员自有恢复包。在新目录解压对应源码，以新的数据库名和受限的连接串操作。验收时先关闭渠道凭证，封锁外部联网。
2. 对全新空库执行 `pg_restore --single-transaction --exit-on-error --no-owner --no-acl --dbname=新库 chat.pgdump`，核对 `alembic current`、manifest 的逐表校验和与 `/health` 中的版本。在受保护的演练副本中完成引用、回执与工作区校验。
3. 软件回退优先保留当前数据库，新起旧版源码的只读监控。启动前撤下写入者，以 `uvicorn rollback_monitor:readonly_app --factory --app-dir scripts --host 127.0.0.1` 读取同库。只读模式阻断入站与后台发送。第 5、6 批使用同一 Schema，此次源码回退无需降级。
4. 跨 Schema 回退前，保全升级后的现库和消息，从现库建副本演练对应 Alembic 降级、旧版只读启动、重新升级，核对新增 QQ 输入、引用、回执和任务步骤。若迁移不兼容，继续保留现库并修复前滚，禁止用早期转储覆盖现库。来源不明确的 QQ 或外部工具投递先核对回执及外部任务号。
5. 确认目标库、网关和应用身份后，停止旧写入者，切换配置，再从唯一启动器启动；查看 QQ 就绪、桌宠连接和权限开关。源码首次引导产生的默认角色可在设置页编辑。涉及旧版私有角色或记忆的导入需要单独选择来源、范围和授权。

## 可选外部执行器和开发边界

在确需使用的 Mac 上显式运行 `.venv/bin/python scripts/start_dsh_executor.py`，以独立、最小配置启动配对执行器；需要已安装的 DSH CLI。执行端用 `--permission allow` 或 `revoke` 调整许可，在独立设置页另行开启「DSH 工具」。换绑主人后需重新授权。关闭开关后不探测外部工具。专用 socket、配对 key 和提交账本均属本机私有文件。已审核能力是只读作业自检，只传内部生成的请求 ID。详情见仓库内 `docs/phase3-acceptance.md`。

新工具在 `app/skills/tools.py` 声明名称、版本、输入输出 Pydantic Schema、授权范围、超时和幂等策略。无副作用的内置工具由现有 ToolExecutor 调用。外部工具在 `stores/` 实现严格协议，由 `service/` 校验当前身份、授权版本并持久化任务，再由 AgentRuntime 接收不可信结果。在针对私聊、群聊、撤权、断线和未知投递结果的隔离回归通过后才可开放。桌宠、前端和外部执行器仅消费独立后端接口。
