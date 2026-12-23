# Windows 11 x64 开发记录

> 下文是合并前 Windows 候选版的历史记录。当前 main-dev 已按[共享场景规则](../desktop-scene-removal.md)保留聊天立姿和躺床睡觉，支持自动选择。原四场景测试结果仅对应旧构建。

> 本文记录本地候选构建。命令从项目根目录执行，输出目录示例为同级的 `fish-windows-build`。安装包、数据、验收日志和本机交付清单均不随源码上传。

Windows 11 x64 候选版的分阶段记录。使用独立档案、临时数据库与本地模拟通道。正式 QQ 和外接 DSH 禁用。最终结果见 [验收报告](acceptance.md)。

## 0 · 2026-12-22

- 普通用户交互会话 1，Windows 11 x64 22000，64 位 PowerShell，RTX 3060 Laptop，WebView2 134.0.3124.85。原 SDK 6.0.400，另备独立 SDK 10.0.405。Python 3.12.11 隔离测试，嵌入解释器 3.13.12，Node 24.13.1。uv 0.8.20 按原锁文件安装。根版本 1.2.0，迁移目标 0015_companion_cognition。未通过版本推断提交。
- 修改前执行 python -IB work/source.py baseline <源码> .，交付目录 baseline/sha256.json 的 SHA-256 为 9243cc7d2b0ad3437f26044370912fa9503510f5b050ef69fff7c6ad660902ef，648 个文件与 baseline/src 字节一致。未纳入旧二进制、私有设置、缓存。不要再次初始化。
- 已读根说明、三份 macos-app 文档及资源清单。四模型清单与引用共 42 项均可读，WASM、脚本、记忆组件存在。work/evidence/before-import.log 复现 fcntl 导入失败。python -B -m pytest -p no:cacheprovider --collect-only -q 有 31 个收集错误，node --test test/*.test.js 为 247 通过、50 失败、34 跳过。见 before-py.log、before-node.log。无 Mac 冻结清单、Mac 机器与旧版回归包。
- 正在隔离平台导入，准备私有 PostgreSQL 与 WebView2 合成窗口。下一条在 backend 下使用交付目录 work/venv/Scripts/python.exe -B -c "import app.bootstrap"。


## 0A 已通过，0B 调试中

- 修改 backend/app/bootstrap.py 和 stores/pet_window.py，延后平台依赖并允许注入。backend/winapp/database.py、vault.py 负责私有库及 DPAPI。实测 initdb 在中文路径遇到 0xce 0xc4，维护模板改用 SQL_ASCII，业务库明确从 template0 创建为 UTF8。pg_ctl 改为不继承输出管道。仅普通用户运行，不能用沙箱身份读取用户 DPAPI。
- 交付目录运行 work\venv\Scripts\python.exe -IB -X utf8 dsh-fish-console\tests\windows\check.py work 通过。见 work/evidence/boot2.log。健康路由 /health、SQL、新迁移、worker 两种模式、备份恢复、重启和清理通过。追加 --suite 跑全量测试。
- 已编写 apps/windows 下 WPF 窗口、托盘、进程管理和中心，lib/avatar/desktop 与 mac-center.js 增加 WebView2 通道。首次 dotnet publish 通过，实机 TryInitializeD3DImage 报 FileNotFoundException，项目已改为引用 Windows 10.0.19041 SDK。下一步重跑 work\app\FishCompanion.exe --probe 并验证截图。

- 0B 已修复缺少 WinRT 依赖。SDK 10.0.405 自包含发布成功。实机 WebView2 合成窗口加载原立姿及 WASM，截图 fish-windows-build\work\evidence\probe.png，初始窗口入口 fish-windows-build\启动小肥鱼-开发版.cmd。尚未判定点击穿透、IME、多屏已通过。下一步完成 winapp.service 与设备事件连接，开发入口切换 --dev。

## 1 至 3 · 可运行节点

- 已接入 winapp/service、device、screen，Windows 当前用户 DPAPI、Job Object、单实例、原生通知、共享 WebView2 控制中心、独立设备与预览。共享变更涉及 bootstrap、native_runtime、macapp 的注入点、desktop_pet、pet_window、companion_presence、WebView2 消息、Node 调用及工具执行。未改动 Mac 编译入口、版本号或迁移链。
- work/app/FishCompanion.exe --qa --verify 已在实机完成一次完整运行。日志 work/evidence/desktop.log，四场景截图 main/swing/eat_rice/sleep.png，以及 center-home/system/setup.png。125% 实机 165Hz 初测，启动至服务就绪 17.1 秒。11 个页面有内容，服务退出码 0。记录到聊天框异常收起，着手修复，并限制 Windows 渲染帧率以降低占用。
- 首次 --suite 290 通过 35 失败 4 跳过，结束时 pg_ctl 另报超时。正在修正 Windows SystemRoot、spawn 初始化、独立设备密钥、临时目录与停机等待；重跑输出 work/evidence/suite2.log。构建脚本 packaging/windows/stage.py，工作目录之外禁止生成其他安装产物。下一步运行 --qa --verify --interaction 检查真实点击，补足打包验收入口。

## 4 至 5 · 首次安装、交互和故障回归

- 第二轮后端 325 通过，另跑 4 个 Edge 用例全过。pytest 同进程停库失败，check.py 调整为子进程收回连接后停库。第三轮完整运行中，查看交付目录 work\evidence\suite3.log。仅测试临时数据。Node 桌宠 24/24。旧版 Node 单独跟踪，memory-store.test.js 在第十项后出现 V8 Fatal，未当作通过。
- 第一版独立安装在 work 下临时中文空格路径，系统目录 PATH，验证双开、11 页、四场景、同版重装、卸载保留档案。见 install-check.log、installed.log。仅为本机测试，非干净机证明。
- 新增 tests/windows/private.py、gateway.py、Install.ps1。内置加密组件、DPAPI、信号失效保护、端口冲突、库锁、拒绝坏备份、一次性票据、暂停重连、拒绝外部库和正式 QQ、配置重载通过，见 private.log。QA 故意结束当前测试所属后端，约 8.7 秒恢复服务，退出码 0，见 fault.log。
- 实机 125% 检测到透明点命中另一个进程、角色命中自身。下层计数 1→2，点击角色后仍为 2。成功输入合成中文、Esc 收起、右键菜单展开、自动切到秋千。见 interaction.log。快速拖动初测坐标未变，改用 screenX/Y 的事件差值，正复测。未确认中文 IME 回车选词、多屏、其他 DPI 或长期性能。
- 目前构建工作目录为 fish-windows-build\work，执行其中 app\FishCompanion.exe --qa --verify 可复跑。请勿使用早期安装包覆盖正式环境，需按最新源码重制验证并生成增量包。

## 5 · 2026-12-22 本地候选封版记录

- 交付位置 fish-windows-build\artifacts。版本 1.2.0-win.rc1，安装器 FishCompanion-1.2.0-win.rc1-x64-Setup.exe，442351253 字节，SHA-256 为 67ac6baf0edd3137565cac605982ab6f392db3d1a420d20abc8e90c389b2f964，未签名。用户入口是安装后的桌面「小肥鱼」。开发入口位于交付目录上一级。未对外发布，未保留测试安装或切换真实服务。
- 修正后端读取管道关闭、快速拖动丢失、首次开聊无响应与首次数据库缺少可用会话。角色窗口按事件坐标移动，透明点击 0→1，角色点击后仍为 1，拖动 (47,-31) 个物理像素并反向复位。见 work\evidence\交互复测.md、drag.log 和点击计数。后续只调整新建 Windows 库的本机主会话初值和原生依赖，未改共享迁移。凭据模块最终在 backend/app/core/win_vault.py。
- 安装包使用缓存内官方 VSIX 的三份 x64 CRT，逐个核验微软签名，随 PostgreSQL 放置。构建脚本执行逐项交付扫描。Prepare.ps1 -Offline 已验离线缓存，Build.ps1 -Offline 复建及扫描通过，Build.ps1 -SignaturesOnly 可重做签名清单。源树外保留 previous-* 暂存以供追溯，运行时在 work\app。不得将 work、baseline/src、档案、日志放入源码增量。
- suite3.log 记录 329 项后端通过和清理成功。最终回归另存 suite-final.log。验收入口两次运行分别为 accept-20261222-155157（-Quick -Fault -Install）与 accept-20261222-155705（-Quick），全部所选项通过。后一次补充 3 项随机话题/同文引用、4 项本地聊天逻辑和中文语音合成。旧 Node 断言失败集合与基线相同，另见历史 SQLite Worker 持锁超时测试 V8 崩溃。没有将未运行项记为通过。
- 实测终版二次安装与卸载、服务异常退出恢复、11 个页面、四场景、私有授权、纯本机 Agent 回复和字幕、重复请求去重。0014 → 0015 → 0014 → 0015 临时库回退演练保留新增聊天与回执编号。更多细节见 acceptance.md、操作与回归.md。
- 暂未覆盖干净系统、真正断网、缺失 WebView2 时的安装、真实旧版 EXE 升级、Mac 原生、其他 DPI/混合显示器、系统睡眠与锁屏、真实 IME 候选回车、口型与朗读打断、长时间占用、截图弹窗、登录项与外部业务联调。禁用真实 QQ 消费，未实现跨设备全局互斥。禁止把当前 RC 当作正式交接版本。
- 重跑命令如下。第一条仅检查本机独立档案与合成数据，去掉 -Quick 跑后端全套。第二条在基线和留存证据仍在时重新生成本地交付文件。接续时先检查 SHA256SUMS 和现有记录，不重新建立基线。源码增量 37 新增、23 修改、0 删除，验收包中的 delta-replay.txt 记录冲突和干净副本试应用。

```powershell
$Repo = (Get-Location).Path
$Work = Join-Path (Split-Path -Parent $Repo) 'fish-windows-build\work'
pwsh -NoProfile -File "$Repo\tests\windows\Accept.ps1" -Work $Work -Quick
& "$Work\venv\Scripts\python.exe" -IB -X utf8 "$Repo\packaging\windows\deliver.py" $Work accept-20261222-155157 --supplement accept-20261222-155705
```

本次目标为本地候选交付。下次接续从缺项的真实环境验证开始，正式渠道必须另获授权。
