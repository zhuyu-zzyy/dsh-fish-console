# 本机新版记忆接入

用户选择“先接入新版，旧记忆暂不迁移”。2026-11-09 已在原目录 `/Users/zhuyu/大肥鱼/dsh-fish-console` 合入 0.16.0，并通过 DSH 插件页停用/启用完成重载。现有安装软链接及 profile 的依赖配置不变。

已在真实界面打开“设置 → 大肥鱼工作区 → 记忆”。运行中 `/fish-console/screen` 返回 `runtimeVersion: 0.16.0`；`/fish-console/memory/status` 返回 schemaVersion 3、无错误、总开关关闭，陪伴/工作各 0 个绑定，自动提取与语义检索关闭。没有为本次接入创建测试会话、正式记忆或新数据库。

旧 `dsh-fish-memory` 的启用状态保留，旧记忆未迁移。现有角色、屏幕、桌宠、旧记忆配置及 desktop profile package.json 共 5 个文件的 SHA-256 与更新前一致。日后为会话开启新系统时，应先明确选择归属，并处理旧系统对同一会话的重复注入。

更新前备份与文件清单位于 `/Users/zhuyu/大肥鱼/deployments/memory-0.16.0-20261109-140542`。`before/` 保存被替换的原源码，`settings-before/` 保存原设置，`deployment.json` 记录新增/替换路径及前后摘要。回退时先停用控制台，按清单恢复旧源码并移除本次新增代码，然后重新启用；不要覆盖之后的新设置或新增记忆。

在现用源码目录执行记忆前端、原生 DSH 与屏幕接口的定向回归，全部通过；验证使用临时目录和合成数据，不向真实会话发送测试消息。结果保存在备份目录 `installed-checks.log`。完整开发验收记录仍在隔离副本 `docs/validation/`。
