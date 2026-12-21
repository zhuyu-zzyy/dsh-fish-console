# 运行边界

```mermaid
flowchart TD
 A[Swift AppKit 菜单与单实例] -->|私有父子管道| S[Python 主管]
 A --> W[WKWebView 非持久会话]
 S -->|受控子进程| B[FastAPI 与既有 Agent Runtime]
 S --> D[私有 PostgreSQL 或指定独立本地库]
 S -->|独立设备密钥| H[desktop_pet.py]
 H <-->|JSON 管道| P[原生 FishPet · WebKit · AVFoundation]
 H <-->|私有 Unix socket| B
 W <-->|回环与一次性登录| B
 B --> D
 B --> C[身份与用途授权 · Context Engine · 情绪 · 工具 · 记忆]
 C -->|具备授权时| K[Kimi K3]
 B -->|单消费者与显式启用| Q[QQ 官方渠道]
```

窗口、后台和数据库分开管理。主线程只操作 AppKit，服务启动、数据库准备、备份和退出在后台完成。隐藏桌宠会断开设备流，关闭桌宠会回收渲染进程，退出应用只回收该主管拥有的服务。已有库不接管进程。显示和消息入站走不同权限，Agent、情绪、记忆、QQ 与调度均由原服务提供。

## 入口及故障归属

| 模块 | 实际职责与连接 |
|---|---|
| [Swift AppDelegate](../../apps/macos/Sources/AppDelegate.swift) 与 [RuntimeProfile](../../apps/macos/Sources/RuntimeProfile.swift) | 识别普通、开发、QA 档案，持有进程锁。菜单、单实例找回、主动打开管理窗口、睡眠及网络通知。打包入口为 FishCompanion。 |
| [ServiceManager](../../apps/macos/Sources/ServiceManager.swift) 与 [主管](../../backend/macapp/supervisor.py) | 使用包内解释器、指定目录和显式环境，在私有管道上交换状态。主管退出的五分钟窗口内最多重试三次，间隔 2、5、15 秒。主管对子服务和桌宠各自限三次，间隔 1、3、10 秒。达到上限保留诊断与人工重试。 |
| [数据管理](../../backend/macapp/database.py)、[看护](../../backend/macapp/pg_guard.py) 与 [恢复](../../backend/macapp/recovery.py) | 自管 PG 使用自己的标记、目录、私有 Unix 套接字和父管道。已有 PG 仅经审核连接。后端在线锁避免同库双写。备份认证和切库与普通启动分开。 |
| [本机服务](../../backend/macapp/service.py) | 在主管预先占用的回环套接字和私有 Unix 套接字上运行 FastAPI。路径、Host、请求源、会话和凭证共同限定访问范围。拒绝代理转发身份。预览和普通设备独立。 |
| [ControlCenter](../../apps/macos/Sources/ControlCenter.swift) 与 [中心 API](../../backend/app/api/mac_center.py) | 非持久 WKWebView，原生入口只允许本轮地址与限定路径。原生命令逐项许可，验证可见窗口、主框架和来源，再核对服务用一次随机挑战签出的许可。中心统计通过 service/mac_center.py 与 crud/mac_center.py 读取。 |
| [连接与授权](../../backend/macapp/preferences.py) | Swift 操作钥匙串。密钥与网关、机器人 ID 或数据库连接目标关联。变更目标时不重用旧密钥。QQ 需要启用、有效凭证、无旧端口冲突和按当前用户与 AppID 加锁。旧端口只尝试绑定，不查询旧服务。 |
| [桌宠宿主](../../backend/scripts/desktop_pet.py)、[窗口](../../lib/avatar/desktop/FishPet.m) | 继承既有设备意图签名和事件游标。预编译程序由匿名管道收发。显示回执与新的会话输入独立。隐藏、仅关桌宠、退出主管有不同路径。 |
| [业务装配](../../backend/app/bootstrap.py) | 复用已有 api → service → crud/stores、Agent Runtime、授权后的 Context Engine、工具、长期记忆、情绪、任务调度和 QQ 消息关联。无授权的模型、工具和主动功能不因打开控制中心而启用。 |

管理页的本机原生入口和旧版浏览器会话不同。登录窗口不复用旧浏览器数据。菜单显示最近模型请求结果，不定时调用模型。配置损坏时先保留原始字节。主管启动时检查日志体积，Python 日志达到 1 MiB 时在重新打开前保留一代 .1。持续运行中没有硬性磁盘上限，长测另记录实际体积。

## 打包边界

应用包内为 Contents/MacOS/FishCompanion、Helpers/FishPet、Resources 下的 Core、Runtime、图标和声明。命令行脚本、开发目录、测试凭证、原始工程、资料库、桌宠私有密钥和诊断证据均不随应用安装。固定 18764、18801 不用作应用的监听或转发目标。工作区开发版使用单独的 `FishCompanionMainDev` 档案，详见[工作区说明](../../README.md)。
