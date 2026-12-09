# 小肥鱼独立陪伴 Agent

双击项目根目录的「启动小肥鱼.command」进入 QQ 监控主页。已经运行的后端会被复用。登录后可以进入陪伴设置和情绪控制台。[本机监控](http://127.0.0.1:18764/admin?channel=qq) · [情绪版本验收与回滚](docs/emotion-release-acceptance.md)

独立服务在 `backend/`，聊天主入口是 QQ 官方机器人。后台和原生桌宠复用同一个 Agent Runtime、身份系统和 PostgreSQL。内置工具可独立执行。管理员启用外部工具后，已验证的本人私聊可委托 DSH 完成固定的只读检查。

- [安装、配置、进程与恢复](docs/standalone-operations.md)
- [发布验收、架构图与工具扩展接口](docs/standalone-acceptance.md)
- [独立后端接口与开发](backend/README.md)
- [情绪引擎第一阶段验收与复测](docs/emotion-stage1.md)
- [旧控制台迁移与兼容资料](legacy/dsh-console/README.md)

本仓库根目录的 Node 清单用于本地资源和旧版测试。正式 QQ 后端继续使用原项目目录的启动器。
