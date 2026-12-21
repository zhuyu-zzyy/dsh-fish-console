import AppKit
import UniformTypeIdentifiers
import ServiceManagement
import Network

class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let lock = InstanceLock()
    private var manager: ServiceManager!
    private var statusItem: NSStatusItem!
    private var state = Object()
    private var stopping = false
    private var readyToQuit = false
    private var systemPending = false
    private var profile: RuntimeProfile!
    private var fault = ""
    private var center: ControlCenter?
    private var requestedSection: String?
    private var native = ""
    private var port = 0
    private var bell: String { profile.identifier + ".recall" + (profile.test ? profile.root.lastPathComponent : "") }
    private var observers = [NSObjectProtocol]()
    private let path = NWPathMonitor()
    private let networkQueue = DispatchQueue(label:"fish.connection")

    func applicationDidFinishLaunching(_ notification:Notification) {
        do {
            profile = try RuntimeProfile()
        } catch {
            showAlert("小肥鱼无法访问专用数据目录。请核对文件夹所有者和权限。")
            exit(2)
        }
        if !lock.acquire(profile.root) {
            DistributedNotificationCenter.default().postNotificationName(.init(bell),object:nil,userInfo:nil,deliverImmediately:true)
            exit(0)
        }
        statusItem = NSStatusBar.system.statusItem(withLength:NSStatusItem.variableLength)
        statusItem.button?.image = NSImage(systemSymbolName:"fish.fill",accessibilityDescription:"小肥鱼")
        if statusItem.button?.image == nil { statusItem.button?.title = "小肥鱼" }
        statusItem.button?.toolTip = "小肥鱼 · 正在打开"
        let menu = NSMenu()
        menu.delegate = self
        statusItem.menu = menu
        manager = ServiceManager(profile)
        manager.onExit = { [weak self] in
            guard let self = self else { return }
            self.readyToQuit = true
            if self.systemPending { NSApp.reply(toApplicationShouldTerminate:true) }
            else { NSApp.terminate(nil) }
        }
        manager.onEvent = { [weak self] in self?.event($0) }
        manager.start()
        observers.append(DistributedNotificationCenter.default().addObserver(forName:.init(bell),object:nil,queue:.main) { [weak self] _ in
            self?.performAction("recall")
        })
        observeLifecycle()

    }

    func applicationShouldHandleReopen(_ sender:NSApplication, hasVisibleWindows flag:Bool) -> Bool {
        if manager != nil && !stopping { performAction("open") }
        return false
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication) -> Bool { false }
    func applicationShouldTerminate(_ sender:NSApplication) -> NSApplication.TerminateReply {
        if readyToQuit || manager == nil { return .terminateNow }
        systemPending = true
        stopOwnedServices()
        return .terminateLater
    }
    func stopOwnedServices() {
        guard !stopping else { return }
        stopping = true
        center?.close()
        path.cancel()
        manager.command("quit")
    }

    func event(_ obj:Object) {
        switch obj["kind"] as? String {
        case "reload": center?.close(); manager.command("restart")
        case "bound":
            native = obj["native"] as? String ?? ""
            port = obj["port"] as? Int ?? 0
            manager.command("login",["enabled":login])
        case "state":
            if state["online"] as? Bool == true, obj["online"] as? Bool != true { center?.close() }
            state = obj
            if obj["online"] as? Bool == true { fault = "" }
            statusItem.button?.toolTip = "小肥鱼 · " + summary
            if obj["online"] as? Bool == true, let name = requestedSection { openCenter(name) }
        case "fault":
            fault = obj["message"] as? String ?? "服务异常"
            statusItem.button?.toolTip = fault
            if obj["component"] as? String == "action", !profile.test { showAlert(fault) }
        case "action":
            if let name = obj["name"] as? String { performAction(name) }
        case "disconnected":
            native = ""
            state = [:]
            port = 0
            center?.close()
        case "notice": if !profile.test { showAlert(obj["message"] as? String ?? "已完成") }
        default: break
        }
    }

    var summary: String {
        if !fault.isEmpty { return fault }
        return state["online"] as? Bool == true ? "本机服务已连接" : "正在准备本机服务…"
    }
    var login: Bool { SMAppService.mainApp.status == .enabled }
    func menuNeedsUpdate(_ menu:NSMenu) {
        menu.removeAllItems()
        func row(_ title:String,_ op:String?=nil,_ key:String="") {
            let item = NSMenuItem(title:title, action:op == nil ? nil : #selector(selected(_:)), keyEquivalent:key)
            item.target = self
            item.representedObject = op
            menu.addItem(item)
        }
        func section() { menu.addItem(.separator()) }
        row("小肥鱼  " + profile.version)
        row(summary)
        row("QQ  ·  " + (state["qq_state"] as? String ?? "等待服务"))
        row("Kimi K3  ·  " + (state["kimi_state"] as? String ?? "等待服务"))
        if let last = state["kimi_last"] as? String, last != "未调用" { row("上次调用  " + last) }
        section()
        row("和小肥鱼聊天","chat")
        row("显示桌宠","show")
        row("隐藏桌宠","hide")
        row("找回桌宠","recall")
        row("仅关闭桌宠","close")
        section()
        row("控制中心…","center",",")
        row((state["muted"] as? Bool ?? true) ? "开启朗读" : "静音","mute")
        row((state["dnd"] as? Bool ?? false) ? "关闭免打扰" : "开启免打扰","dnd")
        row(login ? "取消登录启动" : "登录时自动启动","login")
        row("诊断信息","diagnostics")
        row("重新连接服务","retry")
        if state["retry_stopped"] as? Bool == true {
            row("恢复本地连接…","local")
            row("备份后升级独立库…","upgrade")
        }
        section()
        row("退出小肥鱼","quit","q")
    }
    @objc func selected(_ sender:NSMenuItem) {
        if let op = sender.representedObject as? String { performAction(op) }
    }
    func performAction(_ op:String) {
        if profile.test {
            switch op {
            case "qaNetwork": manager.command("network"); return
            case "qaRestart": manager.command("restart"); return
            case "qaShowPet": manager.command("show"); return
            case "qaRetry": manager.command("retry"); return
            case "qaRecover": manager.command("local"); return
            case "qaLock","qaUnlock","qaSleep","qaWake": suspend(String(op.dropFirst(2)).lowercased()); return
            default: break
            }
        }
        switch op {
        case "local":
            let panel = NSAlert()
            panel.messageText = "切回内置数据库，恢复本地模式？"
            panel.informativeText = "将原连接设置留在专用备份目录。不会迁移或删除数据。网关及 QQ 将停用，须重新配置。"
            panel.addButton(withTitle:"恢复本地模式")
            panel.addButton(withTitle:"取消")
            if panel.runModal() == .alertFirstButtonReturn { manager.command("local") }
        case "quit": stopOwnedServices()
        case "qaHide", "qaShow", "qaDnd", "qaClose", "qaMute":
            if profile.test { center?.exercise(op) }
        case "diagnostics":
            let fields = ["version","schema","build","app_pid","supervisor_pid","backend_pid","pg_pid","pid","port","pet_s","ready_s"]
            let labels = ["版本","数据库","源码","应用","主管","后台","数据库进程","桌宠","本机端口","桌宠启动秒数","服务就绪秒数"]
            let lines = zip(fields,labels).compactMap { field,title in self.state[field].map { title + "   " + String(describing:$0) } }
            showAlert(([summary]+lines+[profile.logs.path]).joined(separator:"\n"))
        case "login":
            if profile.test { return }
            let change = NSAlert()
            change.messageText = login ? "取消登录时自动启动？" : "以后每次登录时打开小肥鱼？"
            change.addButton(withTitle:"确认")
            change.addButton(withTitle:"取消")
            if change.runModal() == .alertFirstButtonReturn {
                do {
                    if login { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
                    if SMAppService.mainApp.status == .requiresApproval { showAlert("请在系统设置的登录项中允许小肥鱼。") }
                } catch { showAlert("更改失败，请将应用安装到「应用程序」并检查系统登录项权限。") }
                manager.command("login", ["enabled":login])
            }
        case "logs","folder": NSWorkspace.shared.open(op == "logs" ? profile.logs : profile.root)
        case "chat","show","open","hide","close","recall","mute","dnd","collapse","settings","retry":
            manager.command(op)
        case "center","role","memory","pet","active","chatPage","emotion","agent","qq","system","setup":
            openCenter(op == "center" ? "home" : (op == "chatPage" ? "chat" : op))
        case "restart": center?.close(); manager.command("restart")
        case "backup","restore","import","export","upgrade": maintenance(op)
        default: break
        }
    }
    func openCenter(_ name:String) {
        guard !stopping, state["online"] as? Bool == true, port > 0, !native.isEmpty else {
            requestedSection = name
            if !fault.isEmpty { showAlert(fault) }
            return
        }
        requestedSection = nil
        if center == nil {
            let directory = profile.test ? profile.root.appendingPathComponent("runtime") : nil
            center = ControlCenter(port:port,secret:native,evidence:directory,action:{ [weak self] action in
                self?.performAction(action)
            },close:{ [weak self] in self?.center = nil })
        }
        center?.show(name)
    }
    func maintenance(_ op:String) {
        let choices = ["backup":"将当前库备份到应用专用备份目录？","restore":"恢复到独立副本并核验？",
                       "import":"导入不包含密钥的本机偏好？","export":"导出不含凭证的配置？","upgrade":"备份后升级当前独立库？"]
        guard let text = choices[op] else { return }
        let alert = NSAlert()
        alert.messageText = text
        if op == "restore" || op == "upgrade" {
            alert.informativeText = "将暂时断开本机服务，自动备份。只有校验通过且没有遗漏新数据时才会切换到副本，原库会保留。"
        } else if op == "import" || op == "export" {
            alert.informativeText = "只处理桌宠外观和自动打开偏好，保留朗读、身份、连接和授权。"
        } else {
            alert.informativeText = "数据库包含个人记录，备份使用本机身份密钥加密。请勿分享备份和密钥。"
        }
        alert.addButton(withTitle:"继续")
        alert.addButton(withTitle:"取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        if op == "import" || op == "restore" {
            let panel = NSOpenPanel()
            panel.directoryURL = profile.root.appendingPathComponent("backups")
            panel.canChooseDirectories = false
            panel.allowedContentTypes = [UTType(filenameExtension:op == "restore" ? "fishdb" : "fishconfig") ?? .data]
            panel.allowsMultipleSelection = false
            if panel.runModal() == .OK, let url = panel.url {
                manager.command(op,["path":url.path])
            }
        } else { manager.command(op) }
    }
    func showAlert(_ text:String) {
        let alert = NSAlert()
        alert.messageText = "小肥鱼"
        alert.informativeText = text
        alert.addButton(withTitle:"知道了")
        alert.runModal()
    }

    func observeLifecycle() {
        let nc = NSWorkspace.shared.notificationCenter
        for (name, op) in [(NSWorkspace.willSleepNotification,"sleep"),(NSWorkspace.didWakeNotification,"wake"),
                           (NSWorkspace.sessionDidResignActiveNotification,"lock"),(NSWorkspace.sessionDidBecomeActiveNotification,"unlock")] {
            observers.append(nc.addObserver(forName:name,object:nil,queue:.main) { [weak self] _ in self?.suspend(op) })
        }
        for (name, op) in [("com.apple.screenIsLocked","lock"),("com.apple.screenIsUnlocked","unlock")] {
            observers.append(DistributedNotificationCenter.default().addObserver(forName:.init(name),object:nil,queue:.main) { [weak self] _ in self?.suspend(op) })
        }
        path.pathUpdateHandler = { [weak self] value in
            if value.status == .satisfied { DispatchQueue.main.async { self?.manager.command("network") } }
        }
        path.start(queue:networkQueue)
    }
    func suspend(_ op:String) {
        manager.command(op)
        if op == "lock" || op == "sleep" { center?.close() }
    }
}

