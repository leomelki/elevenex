import Foundation
import Security

struct KeychainVault: ConnectVault {
    let service: String

    private var item: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "Connect",
            kSecAttrSynchronizable as String: false,
        ]
    }

    func read() throws -> String? {
        var query = item
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = result as? Data,
            let value = String(data: bytes, encoding: .utf8), !value.isEmpty
        else { throw MobileError.unavailable }
        return value
    }

    func write(_ value: String?) throws {
        guard let value else {
            let status = SecItemDelete(item as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw MobileError.unavailable }
            return
        }
        let attributes: [String: Any] = [
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecValueData as String: Data(value.utf8),
        ]
        let status = SecItemUpdate(item as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            let record = item.merging(attributes) { _, updated in updated }
            guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else { throw MobileError.unavailable }
        } else if status != errSecSuccess {
            throw MobileError.unavailable
        }
    }
}
