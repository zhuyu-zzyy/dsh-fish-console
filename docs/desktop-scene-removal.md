# 桌宠双场景变更与验收

2026-12-22 · 1.2.0 本地开发版 · macOS 26.3.1 / Apple Silicon

**本机开发包和共享代码通过本轮专项检查。Windows 11 原生验收待做，最终美术效果由使用者验收。** 保留原项目版本号。正式应用没有替换，正式进程、数据库、聊天、凭证和授权未操作。未运行 Git 命令，未提交、推送或发布。

## 开发入口与范围

- 本机证据根目录 `E` 为项目旁的 `../dev/macos-acceptance/scene-removal-20261222/`。下文所有证据路径相对 E，截图及增量压缩包均在源码树外。
- 双击 `E/启动小肥鱼-双场景验收.command`。脚本核对开发版标识和签名，用固定专用 `FishCheck-<UUID>` 档案打开 `E/build/小肥鱼.app`，可重复打开验证设置。直接打开 app 会走另一套工作区档案，验收请用脚本。无需配置 QQ、模型或导入个人数据。
- 实际工作区为 `dsh-fish-console`。参考 `main-dev / f4c547b` 仅作定位，未检出或覆盖旧快照。变更前按本地现状复制了 652 个文件，共 16,649,094 字节，逐文件复核 SHA-256。`before.json`、`before/`、`retired/` 为本机恢复用，排除了运行数据、密钥、历史备份、原画及验收素材。本次只处理两项场景。
- 本机找到 `apps/macos/Sources`、`lib/avatar/desktop/FishPet.m` 和 `packaging/macos`。没有 Windows 宿主项目、WPF/XAML 源文件或 Windows 安装脚本。`tests/macos/windows.py` 操作的是 macOS 窗口。未新建空壳或替换其他机器的 Windows 移植进度。

## 选择与渲染

| 选择 | 实际行为 |
| --- | --- |
| 自动 `auto` | 只代表选择模式。无有效作息提示时，日间持续立姿，沿用本地 22 时至次日 6 时且连续空闲至少 120 秒才睡觉的既有条件。取消空闲 20 秒后的计时交替，未增加新睡眠计时器。 |
| 聊天立姿 `main` | 保留暖色面部着色、原图、动作轨、眼神、眨眼、口型、自然呼吸、发梢物理与随机动作。 |
| 躺床睡觉 `sleep` | 可手选。复用床、被面、呼吸、Zzz 和闭眼资源。接受 16 种情绪输入，按现有模型能力保留睡姿，无可用面部通道时不叠加立姿面部参数。 |

`lib/avatar/scene-rules.json` 是选项、显示名和模型路径清单。JS、原生菜单和打包器读取该文件。后端类型声明及静态 HTML 的可选项有构建校验和跨平台一致性测试。后端节律关闭时不发提示，开启时只有原来的夜间阶段偏向睡觉，其余时段均为立姿。保留原手选优先、忙碌处理、减弱动态、作息防抖、冷却和淡入淡出。随机表情只在当前模型的能力范围内选择。

| 位置 | 处理 |
| --- | --- |
| `lib/avatar/{scenes,cues,expression-engine,renderer}.js` | 删除定时轮换模块依赖。过滤过时的工具提示、idleCue 和 life.scene。即使收到旧场景提示也保留合法动作、情绪、进度与字幕。渲染仅接受清单中的模型，不为无效值加载文件。 |
| `lib/avatar/desktop/`、`desktop-host.js`、`desktop-settings.js`、`host.js` | 桌宠设置、右键、原生资源路由、控制命令、旧宿主及预加载统一收窄。移除时长表单、提交及关闭前等待旧字段的逻辑。保留关闭确认和其余独立设置。 |
| `backend/app/api/`、`emotion_engine/life.py`、`service/life_lab.py` | 控制中心、网页设置、情绪实验室和节律模拟只列有效选项。初次设置、托盘和菜单没有另留旧入口。 |
| `backend/app/enums/desktop.py`、`schemas/{desktop,pet_expression}.py` | 实时修改、设备写入和预览外观提交 `swing` 或 `eat_rice` 均返回 HTTP 422，错误定位到 scene，原修订和设置不变。 |
| `crud/desktop.py`、`service/desktop.py`、`backend/scripts/desktop_pet.py`、`backend/macapp/recovery.py` | 仅在旧数据读取、导入及重连时兼容。旧选择回退 main，失配的场景表情回到默认，保留随机模式及合法 auto/main/sleep。忽略旧时长。只读操作不改库，下一次正常保存再写规范值。保留位置、缩放、静音、字幕来源、身份及授权边界。 |
| `backend/app/core/desktop_assets.py`、`stores/expression_assets.py`、`backend/scripts/release_source.py` | 两套模型及传递依赖按清单收集，应用构建和恢复源码共用资源入口。未变更数据库 Schema。 |

未修改 `lib/avatar/actions.js` 中的 `ParamHairSwing`，未改写饮食记忆或聊天话题。保留非专属目录中的表情文件，只有实际需要的 `scenes/expressions/closed.exp3.json` 进入睡觉场景资源。历史验收文档反映各自当时的版本，当前规则以本页为准。

## 本机实测

| 检查 | 结果与证据 |
| --- | --- |
| 干净构建 | 1.2.0 / 13011，arm64，开发标识 `local.fish.companion.macos.workspace.dev`，本地 ad-hoc 签名。2,688 个包内文件，259 个 Core 文件逐项匹配，清单及敏感信息扫描 0 问题。见 `build/build.json`、`build/scan.json`、`final-compare.json`。 |
| 独立启动 | 用启动脚本打开全新专用档案，核实应用、管理进程、后端、PostgreSQL、桌宠宿主及渲染进程均来自本次构建。50%、静音、自动、实际 main，QQ 未配置，Kimi 未调用。仅退出该 QA 实例。见 `launch.json`。 |
| 应用回归 | 333 项后端测试通过，保留原 329 项用例标识并增加 4 项，跳过 0。3 项上下文评估，20 项渲染回归及 8 项带临时库的 Node 相关复查通过。临时集群已清理。见 `regression.log` 与 `../data-drill/20261222-162247-2bddf2/summary.json`。 |
| 双场景与时钟 | Node 专项 28/28，含上行的 20 项及另 8 项情绪合成与节律检查，不重复累计。覆盖 20 秒前后、午间、开心、高活力、长空闲、跨午夜、夜间门槛、唤醒、对话、任务、口型、减弱动态和旧事件。见 `node.log`、`renderer/resources.json`。 |
| 新包原生窗口 | 首次设置、桌宠管理、情绪页及手选和重启画面取自开发包。`restore/` 保留实际窗口快照。`pet/pet-bundle.json` 记录 6 次本地模型模拟及 6 次 QQ 模拟，真实渠道和监听关闭。新字幕 1 条、播放 0、访客及群聊回放 0，服务重连及窗口重启不补播。 |
| 两场景各 16 种情绪 | 直接运行签名包内的 FishPet 和 Core 目录，32 组输入及另外 3 次旧绑定或重连采样通过。主模型收到面部参数，睡觉保持闭眼。35 次采样不代表 35 种造型。`trace.json` 保留帧状态和 WKURLSchemeHandler 本地请求的路径、字节数。 |
| 请求与文件 | 原生请求 44 个，逐项与新包文件大小核对。独立 Chromium 也为 44 个请求，两套旧资源尝试均为 0。无缺失、可见黑屏、页面错误或控制台错误。`browser/network.json` 为本地拦截记录，浏览器测试只适配来源、CSP 协议和原生桥，不代表 Windows WebView2。 |
| 菜单与兼容窗口 | `interaction/interaction.json` 来自临时编译的同源 AppKit 测试副本，合成右键触发原生子菜单弹出和关闭，核对 3 个选项、控制中心指令、输入和拖拽。没有模拟真人操作系统鼠标。`native-legacy.log` 中 6 项通过，`legacy.log` 中 37 项通过，`hosts.log` 中 21 项及 4 个子检查通过。 |
| 控制中心与实验室 | `center/browser-test.json` 记录 11 个页面的深浅主题、窄窗、首次设置、保存、情绪预览与节律实验，错误 0。浏览器测试使用真实本地 API、临时 PostgreSQL 及模拟系统接口。 |
| 旧档、加密恢复 | 两种旧选择分别验证离线缓存、数据库、重复绑定、.fishconfig 及加密 .fishdb。两次恢复各校验 53 张表，旧选择均回退立姿，分别保留 54% 和 57% 缩放、静音和减弱动态。备份原字节未变化。另存 50% 睡觉后重启仍是睡觉、静音，无重播。见 `restore/lifecycle.json`。 |

构建时应用清单 SHA-256 为 `4b3f7b97e6b649c49e5e798f729bed7331bfbef568bffe31a6b1eb2c0bc070d5`。运行核心标识 `ae766d9579fef5d712afad37e2baf6c4afce569d212654103517a8c01603aa89`，测试库 Schema 为 `0015_companion_cognition`。构建之后补充了测试和说明，运行源码与构建产物另行核对。保留了最初调试中修正的检查项，包括原生菜单关闭后的异步事件顺序及离线宿主没有 HTTP 客户端时的测试清理。

本机截图可从 `E/restore/` 查看。`setup.png` 是首次设置，`pet.png` 是控制中心，`emotion.png` 是情绪页面，`app-main.png`、`app-sleep.png` 是两个实际场景，`settings.png` 是桌宠设置。`E/pet/caption.png` 是合成字幕。原始截图不进入源码和增量包。

## 复测命令

以下从项目根目录运行。节点版本以本次 Node 25.5.0 为验证基线。Mac 构建依赖沿用本机既有离线工具链及仓库外的 Runtime 与测试依赖。输出应另选新目录，避免覆盖本次证据。

```bash
EV="$PWD/../dev/macos-acceptance"
E="$(mktemp -d "$EV/scene-repeat.XXXXXX")"
B="$E/build"
A="$B/小肥鱼.app"
R="$A/Contents/Resources"
python3.13 -IB tests/cross_platform/check_scenes.py
FISH_SCENE_EVIDENCE="$E/renderer" node --test test/avatar.test.js test/idle-scenes.test.js backend/tests/check_expression_render.mjs backend/tests/check_life_render.mjs
node --test test/avatar-preferences.test.js test/desktop-pet.test.js test/desktop-settings.test.js test/client-screen.test.js
python3.13 -IB packaging/macos/build.py 1.2.0 "$B" --development
python3.13 -IB tests/cross_platform/check_scenes.py --installed "$A"
python3.13 -IB packaging/macos/verify_delivery.py "$A" "$B" "$B/scan.json"
python3.13 -IB tests/macos/regression.py --app "$A" --only suite
python3.13 -IB tests/macos/test_pet_bundle.py "$A" "$E/pet"
python3.13 -IB tests/macos/test_pet_interaction.py "$E/interaction"
python3.13 -IB tests/macos/scene_trace.py "$A" "$E/trace.json"
"$R/Runtime/bin/python3" -Bs tests/macos/scene_restore.py "$A" "$E/restore"
FISH_CONSOLE_NATIVE_LAYOUT=1 node --test --test-concurrency=1 test/native-desktop-{rotation,layout,settings,toolbar,scenes}.test.js
PYTHONPATH="$PWD/backend:$EV/dev-tools/site:$EV/dev-tools/browser" PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 "$R/Runtime/bin/python3" -B -m pytest -p no:cacheprovider -q tests/macos/test_center_policy.py tests/macos/test_pet_host.py
```

浏览器脚本需要本地 Playwright。将 `NODE_PATH` 指向已经安装 Playwright 的 node_modules。`tests/macos/test_center.py` 还需使用本机回归环境中的测试依赖。

```bash
export FISH_TEST_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
node tests/cross_platform/pet_browser.mjs "$R/Core/lib/avatar" "$E/browser"
PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 PATH="$R/Runtime/bin:/usr/bin:/bin" FISH_TEST_BACKEND="$R/Core/backend" PYTHONPATH="$EV/dev-tools/site:$EV/dev-tools/browser" "$R/Runtime/bin/python3" -B tests/macos/test_center.py "$E/center"
```

## 交接与 Windows 11 待验收

`E/fish-1.2.0-desktop-scenes-delta.zip` 旁有同名 `.sha256` 文件。`E/handoff/` 内的 `added.txt`、`modified.txt`、`deleted.txt` 分列 10 个新增、64 个修改、12 个删除。`changes.json` 记录前后指纹，`changes.diff` 供逐处核对。`files/` 仅含新增和修改文件。未附旧模型、安装包、凭证、私聊、备份或截图。

在 Windows 上先校验压缩包，解压到源码树外。以下以 `D:\scene-delta` 为例，在当前项目根目录运行。`apply.py` 默认只读，先列出冲突再决定是否应用。任意路径存在第三种内容时整批拒绝写入，按差异手工核对，保留 Windows 现有修改。仅在确认无冲突时运行写入命令，备份目录必须是工程外的新目录。禁止对正式安装目录执行。

```powershell
Get-FileHash -Algorithm SHA256 D:\fish-1.2.0-desktop-scenes-delta.zip
py -3 -IB D:\scene-delta\apply.py .
# 核对 changes.json 且预检无冲突后
py -3 -IB D:\scene-delta\apply.py . --apply --backup-dir D:\scene-backup-20261222
py -3 -IB D:\scene-delta\apply.py .
py -3 -IB tests\cross_platform\check_scenes.py
$env:FISH_SCENE_EVIDENCE = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
node --test test/avatar.test.js test/idle-scenes.test.js backend/tests/check_expression_render.mjs backend/tests/check_life_render.mjs
```

这台 Mac 已用变更前副本演练冲突拒写、CRLF、备份、应用及幂等复查。第二次待处理 0，目标端额外文件未变。详情见 `delta-check.json`。构造过期菜单的负例仅用于验证扫描器。

**未运行 Windows 原生编译及安装验证。** 以下命令只在目标机有实际工程时使用。`$Project` 选择实际 WPF 文件，若项目已有指定的构建流程则优先沿用原流程。`$Installed` 选择使用该机现有安装器安装到隔离测试位置后的展开目录，要求包含共享清单及 Core。不要选用户在用的正式目录。

```powershell
Get-ChildItem -Recurse -Filter *.csproj | Select-Object -ExpandProperty FullName
$Project = Read-Host "本机小肥鱼 WPF 项目文件"
$WinHost = Split-Path -Parent $Project
py -3 -IB tests\cross_platform\check_scenes.py --windows-host "$WinHost"
dotnet build "$Project" --configuration Debug
# 沿用该工程的开发启动器、隔离档案和安装流程
$Installed = Read-Host "安装后的隔离开发应用目录"
py -3 -IB tests\cross_platform\check_scenes.py --windows-host "$WinHost" --installed "$Installed"
```

1. 检查 WPF 菜单、托盘、首次设置和 WebView2 桥是否按共享清单生成选项。若存在另一份菜单定义，按目标机实际代码接入清单并重建。扫描器只能筛出已知旧资源和入口，不能替代实机检查。
2. 使用空开发档案、独立临时库，QQ 与外部模型不接入。检查默认、手选两种场景、静音、缩放、保存、重启、右键和情绪实验。验证每个场景 16 种输入，检查脚本控制台、WebView2 网络记录、文件访问及安装目录。
3. 分别喂入两种旧缓存和备份，验证立姿回退、字幕与授权保留。新请求须被拒绝，重连不补播。实测旧资源访问应为 0，保留 Windows 本机截图及日志。本机 Mac 的测试不能代替这些步骤。

## 本次删除的文件

仅删除两个专属目录的 11 个文件及一个计时模块。下列文件在 `before/` 和 `retired/` 均有可验证的原件。主模型、睡觉模型及其共用闭眼表情逐文件对比不变。

```text
lib/avatar/idle-rotation.js
lib/avatar/scenes/eat_rice/eat_rice.cdi3.json
lib/avatar/scenes/eat_rice/eat_rice.moc3
lib/avatar/scenes/eat_rice/eat_rice.model3.json
lib/avatar/scenes/eat_rice/motions/idle_eat.motion3.json
lib/avatar/scenes/eat_rice/textures/atlas.png
lib/avatar/scenes/swing/motions/idle_swing.motion3.json
lib/avatar/scenes/swing/swing.cdi3.json
lib/avatar/scenes/swing/swing.moc3
lib/avatar/scenes/swing/swing.model3.json
lib/avatar/scenes/swing/textures/atlas-scalloped-socks.png
lib/avatar/scenes/swing/textures/atlas.png
```

本机撤回时，先核对现有文件与 `changes.json` 的改后值。仅对仍匹配的路径从 `before/` 恢复修改和删除项，将本次新增文件移至工程外。已产生其他改动时应逐处合并。不得覆盖整个项目、已安装应用或正式数据库。
