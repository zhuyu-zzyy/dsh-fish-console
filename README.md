# 小肥鱼 1.2.0 · main-dev

本次发布版本为 `1.2.0`，包含 macOS 桌面端和统一陪伴功能。历史开发基线分别为 `1.3.0rc1` 和 `1.2.0rc1`。两者共用 `backend/app`、数据库迁移及桌宠渲染代码。这里的启动入口仅用于本地开发。

| 目录 | 用途 |
|---|---|
| `apps/macos/Sources/` | 菜单栏、控制中心、单实例与进程管理 |
| `backend/macapp/` | 应用配置、私有 PostgreSQL、子进程和恢复 |
| `backend/app/` | 对话、话题续聊、渠道决策、上下文、记忆、情绪和权限 |
| `backend/migrations/versions/` | 0013 话题、0014 调度、0015 认知授权 |
| `lib/avatar/desktop/` | AppKit 桌宠及双向输入 |
| `packaging/macos/`、`tests/macos/` | 构建、许可及隔离回归 |

[运行架构](docs/macos-app/architecture.md) · [控制中心](docs/macos-app/control-center.md) · [桌宠交互](docs/macos-app/pet-interaction.md) · [桌宠双场景变更与 Windows 复测](docs/desktop-scene-removal.md)

## 本地开发

在 Apple Silicon Mac 上安装命令行开发工具和 Python 3.13。以下命令从项目根目录执行，复用仓库外已按 `backend/uv.lock` 锁定的 Runtime。未准备运行包时先用 `packaging/macos/runtime.py` 和独立的构建输入创建。构建工具默认离线。

```sh
EV="$PWD/../dev/macos-acceptance"
VERSION=$(/usr/bin/plutil -extract version raw -o - package.json)
BUILD="$EV/main-dev/$VERSION/build"
python3.13 -IB packaging/macos/runtime.py "$EV/main-dev/$VERSION/Runtime"
python3.13 -IB packaging/macos/build.py "$VERSION" "$BUILD" --development
python3.13 -IB packaging/macos/verify_delivery.py "$BUILD/小肥鱼.app" "$BUILD" "$BUILD/scan.json"
```

发布版本以 `backend/pyproject.toml` 的 `project.version` 为准，构建时会与 `package.json`、`backend/uv.lock` 核对。macOS 的内部构建号 `tool.fish.macos.build-number` 独立递增。历史开发编号和数据库迁移编号不随产品版本变化。

双击根目录的「启动小肥鱼.command」打开已构建的开发版。启动器核对工作区专属标识和签名，缺少开发版时会停止。应用使用包内源码。修改源码后先退出开发版，将仓库外的 `build` 目录改名留存，再运行上面的命令。构建不会覆盖已有应用。

- 开发版标识为 `local.fish.companion.macos.workspace.dev`，配置、数据库和桌宠文件在 `~/Library/Application Support/FishCompanionMainDev/`，日志在 `~/Library/Logs/FishCompanionMainDev/`。开发版的钥匙串服务、设备密钥和登录会话独立。
- 工作区不自动加载旧 `backend/.env`、`.runtime/local.env` 或 `.runtime/settings-token`。不要复制正式库或凭证，也不要在开发版绑定生产 QQ。启动时无需外部模型密钥。
- 旧服务请使用对应版本的独立安装或恢复副本。不要在工作区对旧数据库执行 Alembic。历史安装说明及曾经使用的端口仅适用于原版本。

## 隔离回归

```sh
python3.13 -IB tests/macos/regression.py --app "$BUILD/小肥鱼.app" --only suite
```

这套回归需要仓库外的 1.2 冻结测试清单、1.3 源码指纹及 `$EV/dev-tools/{site,browser}` 下的测试依赖。可用 `FISH_BROWSER_QA` 指向独立的 Playwright 和 greenlet 安装目录。省略 `--only suite` 可追加合成数据迁移演练，需用 `--legacy` 指定已校验的 1.1.2 源码压缩包。测试不会从正式库抽取聊天记录。

## 历史参考

旧版聊天主入口是 QQ 官方机器人。后台和原生桌宠复用同一个 Agent Runtime、身份系统和 PostgreSQL。内置工具可独立执行。管理员启用外部工具后，已验证的本人私聊可委托 DSH 完成固定的只读检查。

- [安装、配置、进程与恢复](docs/standalone-operations.md)
- [发布验收、架构图与工具扩展接口](docs/standalone-acceptance.md)
- [独立后端接口与开发](backend/README.md)
- [情绪引擎第一阶段验收与复测](docs/emotion-stage1.md)
- [旧控制台迁移与兼容资料](legacy/dsh-console/README.md)
