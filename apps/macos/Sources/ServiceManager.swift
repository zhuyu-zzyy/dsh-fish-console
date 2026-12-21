import Foundation

final class ServiceManager {
    let profile: RuntimeProfile
    private let vault: KeychainStore
    private let queue = DispatchQueue(label:"fish.lifecycle")
    private let reader = DispatchQueue(label:"fish.events")
    private var child: Process?
    private var input: FileHandle?
    private var ending = false
    private var loadingKeys = false
    private let security = DispatchQueue(label:"fish.private-store")
    private var restarting = false
    private var failures = [Date]()
    var onEvent: ((Object) -> Void)?
    var onExit: (() -> Void)?

    init(_ p: RuntimeProfile) {
        profile = p
        vault = KeychainStore(service:p.identifier + ".vault")
    }

    private func publish(_ value:Object) {
        DispatchQueue.main.async { self.onEvent?(value) }
    }

    func start() { queue.async { self.launch() } }

    private func launch() {
        guard !ending, !loadingKeys, child == nil else { return }
        if profile.test { spawn([:]); return }
        loadingKeys = true
        security.async {
            let result = Result { try self.vault.load() }
            self.queue.async {
                self.loadingKeys = false
                guard !self.ending else { return }
                switch result {
                case .success(let data): self.spawn(data)
                case .failure:
                    self.publish(["kind":"fault","message":"钥匙串未解锁或暂不可用。请解锁后从菜单栏重新连接。"])
                }
            }
        }
    }

    private func spawn(_ data:[String:String]) {
        let p = profile.makeProcess()
        let commands = Pipe()
        let events = Pipe()
        p.standardInput = commands
        p.standardOutput = events
        do {
            let file = profile.logs.appendingPathComponent("launcher.log")
            let fm = FileManager.default
            if let size = try? fm.attributesOfItem(atPath: file.path)[.size] as? Int, size > 524288 {
                let previous = file.appendingPathExtension("1")
                try? fm.removeItem(at:previous)
                try fm.moveItem(at:file,to:previous)
            }
            let fd = Darwin.open(file.path,O_CREAT|O_WRONLY|O_APPEND|O_NOFOLLOW,0o600)
            guard fd >= 0 else { throw CocoaError(.fileWriteNoPermission) }
            let errors = FileHandle(fileDescriptor:fd,closeOnDealloc:true)
            p.standardError = errors
            p.terminationHandler = { [weak self] task in self?.handleExit(task) }
            try p.run()
            child = p
            input = commands.fileHandleForWriting
            write(["action":"start","vault":data])
            reader.async {
                var pending = Data()
                let handle = events.fileHandleForReading
                while true {
                    let chunk = handle.availableData
                    if chunk.isEmpty { break }
                    pending.append(chunk)
                    while let stop = pending.firstIndex(of:10) {
                        if let value = try? JSONSerialization.jsonObject(with:pending[..<stop]) as? Object {
                            self.accept(value, from:p)
                        }
                        pending.removeSubrange(...stop)
                    }
                    if pending.count > 131072 { break }
                }
            }
        } catch {
            try? commands.fileHandleForWriting.close()
            publish(["kind":"fault","message":"未能启动，请检查钥匙串、日志与应用完整性"])
        }
    }

    private func accept(_ obj:Object, from task:Process) {
        queue.async {
            guard self.child === task else { return }
            if obj["kind"] as? String == "vault" {
                guard !self.profile.test, let values = obj["data"] as? [String:String] else {
                    self.write(["action":"vaultResult","ok":false])
                    return
                }
                self.security.async {
                    let ok = (try? self.vault.save(values)) != nil
                    self.queue.async {
                        if self.child === task { self.write(["action":"vaultResult","ok":ok]) }
                    }
                }
            } else {
                self.publish(obj)
            }
        }
    }

    private func handleExit(_ p:Process) {
        queue.async {
            guard self.child === p else { return }
            self.child = nil
            self.input = nil
            self.publish(["kind":"disconnected"])
            if self.ending {
                RunLoop.main.perform(inModes:[.default,.modalPanel,.common]) { self.onExit?() }
            } else if self.restarting {
                self.restarting = false
                self.launch()
            } else {
                self.failures = self.failures.filter { Date().timeIntervalSince($0) < 300 }
                if self.failures.count < 3 {
                    let wait = [2,5,15][self.failures.count]
                    self.failures.append(Date())
                    self.queue.asyncAfter(deadline:.now() + .seconds(wait)) { self.launch() }
                } else {
                    self.publish(["kind":"fault","message":"服务多次中断，已暂停重启。请检查诊断信息。"])
                }
            }
        }
    }

    private func write(_ value:Object) {
        guard let input = input, var data = try? JSONSerialization.data(withJSONObject:value) else { return }
        data.append(10)
        try? input.write(contentsOf:data)
    }
    func command(_ name:String, _ fields:Object = [:]) {
        queue.async {
            if name == "quit" { self.ending = true }
            if name == "restart" { self.restarting = true; self.failures = [] }
            if self.child == nil {
                if self.ending { RunLoop.main.perform(inModes:[.default,.modalPanel,.common]) { self.onExit?() } }
                else if name == "restart" || name == "retry" { self.restarting = false; self.launch() }
                return
            }
            self.write(fields.merging(["action":name == "restart" ? "quit" : name]) { _,v in v })
        }
    }
}

