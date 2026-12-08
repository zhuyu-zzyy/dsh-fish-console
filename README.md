# 小肥鱼独立陪伴 Agent

在这台 Mac 上，双击 [启动小肥鱼.command](启动小肥鱼.command) 打开 [QQ 监控后台](http://127.0.0.1:18764/admin?channel=qq)。重复启动会复用同一后端和已打开的桌宠。进入[陪伴设置与桌宠](http://127.0.0.1:18764/settings)可管理本人绑定、人设、偏好授权、主动陪伴、屏幕感知和可选外部工具。

独立服务在 `backend/`，聊天主入口是 QQ 官方机器人。后台和原生桌宠复用同一个 Agent Runtime、身份系统和 PostgreSQL。内置工具可独立执行。管理员启用外部工具后，已验证的本人私聊可委托 DSH 完成固定的只读检查。

- [安装、配置、进程与恢复](docs/standalone-operations.md)
- [发布验收、架构图与工具扩展接口](docs/standalone-acceptance.md)
- [独立后端接口与开发](backend/README.md)
- [情绪引擎第一阶段验收与复测](docs/emotion-stage1.md)
- [旧控制台迁移与兼容资料](legacy/dsh-console/README.md)

本仓库根目录的 Node 清单用于本地资源和旧版测试。正式启动使用上方的 Mac 入口。
