import AppKit
import Darwin
import Security

typealias Object = [String: Any]

struct RuntimeProfile {
    let root: URL
    let logs: URL
    let caches: URL
    let version: String
    let identifier: String
    let test: Bool
    let resources = Bundle.main.resourceURL!
    var status: URL { root.appendingPathComponent("runtime/status.json") }
    var config: URL { root.appendingPathComponent("config/application.json") }

    init() throws {
        let bundle = Bundle.main
        version = bundle.object(forInfoDictionaryKey: "FishRelease") as! String
        identifier = bundle.bundleIdentifier!
        let args = CommandLine.arguments
        let isolated = args.count == 3 && args[1] == "--verify-mac" ? UUID(uuidString: args[2]) : nil
        if args.contains("--verify-mac") && isolated == nil { exit(64) }
        test = isolated != nil
        let profile: String
        switch identifier {
        case "local.fish.companion.macos.workspace.dev": profile = "FishCompanionMainDev"
        case "local.fish.companion.macos.dev": profile = "FishCompanionMacDev"
        case "local.fish.companion.macos.rc": profile = "FishCompanionRC"
        default: throw CocoaError(.fileReadUnknown)
        }
        let suffix = isolated.map { "FishCheck-" + $0.uuidString } ?? profile
        let library = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library")
        root = library.appendingPathComponent("Application Support").appendingPathComponent(suffix)
        logs = library.appendingPathComponent("Logs").appendingPathComponent(suffix)
        caches = library.appendingPathComponent("Caches").appendingPathComponent(suffix)
        for dir in [root, logs, caches,root.appendingPathComponent("runtime"),root.appendingPathComponent("config")] {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            var st = stat()
            guard lstat(dir.path, &st) == 0, st.st_uid == getuid(),
                  st.st_mode & S_IFMT == S_IFDIR, st.st_mode & 0o077 == 0 else {
                throw CocoaError(.fileWriteNoPermission)
            }
        }
    }

    func makeProcess() -> Process {
        let process = Process()
        let core = resources.appendingPathComponent("Core/backend")
        let helper = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/FishPet")
        let bin = resources.appendingPathComponent("Runtime/bin")
        let fm = FileManager.default
        process.executableURL = bin.appendingPathComponent("python3")
        process.arguments = ["-Bsu", "-m", "macapp.supervisor"]
        process.currentDirectoryURL = core
        process.environment = [
            "HOME": fm.homeDirectoryForCurrentUser.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "USER": NSUserName(), "TMPDIR": fm.temporaryDirectory.path, "LANG": "en_US.UTF-8",
            "PYTHONNOUSERSITE": "1", "PYTHONUTF8": "1", "PYTHONSAFEPATH": "1",
            "PYTHONPATH": core.path,
            "FISH_MAC_NATIVE": helper.path, "FISH_HOME": root.path, "FISH_LOGS": logs.path,
            "FISH_NODE": bin.appendingPathComponent("node").path,
            "FISH_PGBIN": bin.path, "FISH_STUDIO_COOKIES": identifier.hasSuffix(".dev") ? "mac130dev" : "mac130",
            "FISH_APP_VERSION": version, "FISH_QA": test ? "1" : "0",
        ]
        return process
    }
}

final class InstanceLock {
    private var fd: Int32 = -1
    func acquire(_ dir: URL) -> Bool {
        fd = Darwin.open(dir.appendingPathComponent("runtime/app.lock").path, O_CREAT|O_RDWR|O_NOFOLLOW, 0o600)
        guard fd >= 0, flock(fd, LOCK_EX | LOCK_NB) == 0 else { return false }
        _ = fcntl(fd,F_SETFD,FD_CLOEXEC)
        return true
    }
    deinit { if fd >= 0 { Darwin.close(fd) } }
}

struct KeychainStore {
    let service: String
    private var query: [String:Any] {
        [kSecClass as String:kSecClassGenericPassword, kSecAttrService as String:service,
         kSecAttrAccount as String:"credentials-v1", kSecAttrSynchronizable as String:false]
    }

    func load() throws -> [String:String] {
        var attributes = query
        attributes[kSecReturnData as String] = true
        var result: CFTypeRef?
        let code = SecItemCopyMatching(attributes as CFDictionary, &result)
        if code == errSecItemNotFound { return [:] }
        guard code == errSecSuccess, let data = result as? Data else { throw CocoaError(.fileReadNoPermission) }
        return try JSONDecoder().decode([String:String].self, from:data)
    }

    func save(_ secrets: [String:String]) throws {
        guard Set(secrets.keys).isSubset(of: ["kimi_key", "qq_secret", "db_password", "target_signature"]) else {
            throw CocoaError(.fileWriteNoPermission)
        }
        let data = try JSONEncoder().encode(secrets)
        let attributes: [String:Any] = [kSecValueData as String:data,
            kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var code = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if code == errSecItemNotFound {
            code = SecItemAdd(query.merging(attributes){$1} as CFDictionary, nil)
        }
        if code != errSecSuccess { throw CocoaError(.fileWriteNoPermission) }
    }
}

