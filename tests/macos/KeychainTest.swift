import Foundation
import Security

@main
struct TestStore {
    static func main() throws {
        // Never access the app's real keychain item. Only use the random fixture below.
        let name = "local.fish.companion.fixture." + UUID().uuidString
        let store = KeychainStore(service:name)
        let query: [String:Any] = [kSecClass as String:kSecClassGenericPassword,
                                  kSecAttrService as String:name, kSecAttrAccount as String:"credentials-v1"]
        let initial = try store.load()
        guard initial.isEmpty else { exit(10) }
        var added = false
        defer {
            if added {
                let result = SecItemDelete(query as CFDictionary)
                print("fixture_deleted",result == errSecSuccess)
                if result != errSecSuccess { exit(11) }
            }
        }
        let fixture = ["kimi_key":UUID().uuidString,"qq_secret":UUID().uuidString,
                       "db_password":UUID().uuidString,"target_signature":"{}"]
        try store.save(fixture)
        added = true
        guard try KeychainStore(service:name).load() == fixture else { throw CocoaError(.fileReadCorruptFile) }
        try store.save([:])
        guard try store.load().isEmpty else { throw CocoaError(.fileReadCorruptFile) }
        do { try store.save(["unrelated":"refuse"]); throw CocoaError(.fileReadCorruptFile) }
        catch CocoaError.fileWriteNoPermission { }
        print("isolated_insert_read_update_clear_and_reject",true)
    }
}
