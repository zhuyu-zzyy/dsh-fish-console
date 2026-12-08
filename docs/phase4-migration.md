# 第 4 批 · 独立控制台与 macOS 桌宠

双击项目根目录的「启动小肥鱼.command」打开 QQ 监控。进入右上角「陪伴设置与桌宠」，用本机设置令牌解锁，在「桌宠」页点「打开桌宠」。监控的 30 天登录只授予读取权限。首次打开桌宠需要 macOS 12 或以上以及 Xcode Command Line Tools。

## 使用桌宠

| 操作 | 使用方法 |
|---|---|
| 启动与找回 | 「启动小肥鱼时自动打开」由本机设置管理者或桌宠本身设置。已有窗口会被复用。点窗口 × 收回，点「找回到主屏」可以解停靠并移回主屏中央。「关闭窗口」结束桌宠进程。 |
| 移动、大小 | 拖动人物或工具栏。拖向当前屏幕右缘会切为原版探头，向左拖出可恢复。右键开设置，大小可调至 20%–100%。窗口位置与停靠状态保存在本机私有目录。 |
| 四种场景 | 可选聊天立姿、荡秋千、吃白米饭、躺床睡觉或自动。自动模式沿用原版规则，空闲 20 秒后开始轮换，默认秋千 84 秒、吃饭 36 秒。22 时至次日 6 时，空闲满两分钟可进入睡觉。手动场景在一次回复结束后恢复。 |
| 表情与动作 | 原生「大小/动作」可选择该场景支持的表情及随机播放。立姿提供正面待机、双眼闭合、眼球移动与张嘴、小幅转头。系统「减弱动态效果」和桌宠自己的开关都有效。 |
| 字幕和声音 | 在「会话与声音」明确选择固定主会话或已绑定的本人 QQ 私聊。接收新回复后按选项使用 macOS 本地「婷婷」朗读，原版 Web Audio 播放器驱动口型。可关闭朗读或打断当前一句。 |
| 其他会话 | 初始关闭。启用其他会话状态后，只能驱动忙碌、工具等状态。发言者、消息、工具名称、参数、结果及私有人设不会发送给窗口。重新绑定另一位主人后须再次选定授权。 |
| 断线与关闭 | 窗口显示离线并重新连接。每次连接、找回或授权变更会清空旧播放队列并从当前事件位置开始。配置和权限以正式后端为准。 |

## 已接入的页面和代码

| 原版入口或文件 | 独立版使用位置 | 迁移结果 |
|---|---|---|
| `lib/client.js`、`lib/avatar/desktop-settings.js`、`lib/avatar/desktop-client.js` | `backend/app/api/settings.html`、`monitor.html` | 保留监控、设置双权限及卡片、标签、深浅主题、原版桌宠控制设计。网页通过本服务的 API 读写，角色版本、主人绑定、工作区、DSH 审核能力与桌宠都在同一个设置页。 |
| `lib/roles.js`、`lib/private-profile.js`、`lib/private-connect.js`、`lib/private-routing.js`、`lib/companion-home.js` | 既有 `backend/app/api/settings.py`、`service/agent_settings.py`、`crud/identity.py` | 继续使用第 1 批的角色版本、官方 QQ 身份、工作区和主会话。桌宠没有新增一套角色或账号库。 |
| `lib/avatar/host.js`、`lib/avatar/desktop-host.js`、`lib/avatar/activity.js` | `backend/app/api/desktop.py`、`service/desktop.py`、`crud/desktop.py`、`stores/pet_window.py`、`scripts/desktop_pet.py` | 替换 DSH 插件注册、会话订阅、设置目录和宿主进程管理。独立后端投影已授权事件，向本机窗口提供专用设备接口。 |
| `lib/avatar/desktop/FishPet.m`、`pet.html`、`pet.js`、`pet.css`、`right-peek.png` | 同一组源码与资源，加 `lib/avatar/desktop/independent.js` | 复用 AppKit 非激活面板、WKWebView、渲染视图和原版探头。独立构建使用自己的窗口偏好、资源协议白名单和宿主。保留旧二进制、打包脚本和入口。 |
| `lib/avatar/renderer.js`、`core.js`、`purism.wasm`、`actions.js`、`cues.js`、`idle-rotation.js` | 原路径 | 复用现有 Live2D 渲染、Motion3 采样、表情及姿态。 |
| `lib/avatar/controller.js`、`scenes.js` | 原路径 | 增加独立窗口的完整字幕、固定场景恢复以及运行中切换减弱动态效果。旧调用方沿用原默认值。 |
| `lib/avatar/voice.js`、`speech-text.js`、旧 `host.js` 的 `synthesize` | 原版文本分句与 Web Audio 播放，接 `backend/scripts/desktop_pet.py` | 保留同一 macOS 声音、PCM 编码及播放时的嘴型采样。语音通过本地管道和临时文件生成，支持取消，QQ 投递先完成。 |
| `lib/avatar/desktop/Info.plist`、`build.sh`、旧 FishPet | `backend/desktop/Info.plist`、`scripts/build_pet.py` | 独立 macOS 标识和按源码摘要命名的可执行文件。首次本机构建及签名。无需安装旧插件、访问麦克风或启动 DSH。 |
| 原桌宠按钮、`启动小肥鱼.command` | 既有命令文件、`backend/scripts/start_monitor.py` | 单一日常启动入口协调 PostgreSQL、后端、监控与可选桌宠。QQ 连接仍由同一后端持有。 |
| 原版插件的 QQ 或 DSH 管理入口 | 既有 `backend/app/api/routes.py`、`runtime.py`、`delegations.py` 及对应 service | 读回正式收发、引用、腾讯回执、Agent 推理步骤与工具执行。独立设置页复用已审核的 DSH 权限和委托记录。 |

原版的四套 MOC3、纹理、模型定义、表情及所有运行期动作均沿用。共核对 43 个模型目录文件、探头图、WASM 和许可证。另外登记了原地保留的 56 个美术和创作资料文件，包含 PSD、CMO3、参考图及演示影音。运行恢复包包含渲染所需文件，美术源工程继续保存在原目录。[逐文件路径及 SHA-256](phase4-assets.md)

## 控制与数据边界

1. QQ 官方事件进入原有独立后端。Agent Runtime、角色、身份、模型网关和投递不需要桌宠在线。桌宠没有模型和记忆的调用权限。
2. `GET /v1/desktop/live` 使用专用本机设备凭证。后端订阅第 2 批的运行及投递事件。每次授权或角色变化都更新监听起点。只有被选中的会话、当前授权检查通过且已投递的助手回复，才会携带正文。工具事件只提供状态。
3. 设备收到事件后驱动原有控制器。完整字幕来自已投递的助手消息。语音先在 Mac 本机合成 WAV，再通过原生管道送入播放和口型分析。临时音频随播放请求结束而删除。
4. 管理端通过 `/v1/settings/desktop`、`/import` 和 `/window/{action}` 保存选项或操作窗口。设备只可订阅投影和更新外观，无法调整会话授权。监控读权限延续 `/v1/admin` 原规则。
5. PostgreSQL `fish_desktop_preferences` 关联现有 Agent，保存版本化设置和明确导入的初始位置。私有目录 `backend/.runtime/desktop/` 保存原生位置、外观缓存、单实例锁和设备密钥。离线缓存仅含外观选项。当前字幕、私聊历史和语音文本不写入桌宠日志。

## 旧偏好一次性导入

在「桌宠」页选择自己保存的旧 `desktop-pet.json`，确认后导入自动打开、荡秋千及吃饭时长。如果还需要旧窗口的缩放、坐标或右侧停靠状态，首次导入可从 `backend/` 同时指定这两个文件。第一条命令仅预览，第二条写入独立后端。路径换成自己选定的导出文件。

```sh
.venv/bin/python scripts/import_desktop.py --file /path/to/desktop-pet.json --window-plist /path/to/window.plist
.venv/bin/python scripts/import_desktop.py --file /path/to/desktop-pet.json --window-plist /path/to/window.plist --apply
```

导入只复制上述字段。旧会话 ID、声音授权、记忆授权和宿主配置无须提供。默认启动和日常运行均从独立项目读取配置。

## 保留到后续批次的旧代码

`lib/avatar/desktop/recording.js`、旧录音与文字编辑表单保留作原版资料，独立窗口以 QQ 为输入。工作区记忆、主动回访、屏幕感知及其他平台功能分别保留在 `lib/memory/`、`lib/memory-backup/`、`lib/proactive/`、`lib/screen*.js` 和既有旧插件联动代码。本批没有把这些能力注册给桌宠或增加失效的控制按钮。
