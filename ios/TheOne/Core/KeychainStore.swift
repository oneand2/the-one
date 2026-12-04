import Foundation
import Security

/// iOS Keychain 持久化存储。
/// 使用 `AfterFirstUnlockThisDeviceOnly` 保证锁屏后/后台切回和版本更新时
/// 始终可稳定读取长期设备会话令牌与最新认证 Cookie 快照。
enum KeychainStore {
    private static var service: String {
        (Bundle.main.bundleIdentifier ?? "com.theone.er") + ".auth"
    }

    private enum Account {
        static let deviceToken = "device-session-token"
        static let deviceID = "device-installation-id"
        static let cachedUser = "cached-user"
        static let authCookies = "auth-cookies-snapshot"
    }

    private struct PersistedCookie: Codable {
        let name: String
        let value: String
        let domain: String
        let path: String
        let expiresAt: TimeInterval?
        let isSecure: Bool
        let sameSitePolicy: String?

        init(cookie: HTTPCookie) {
            name = cookie.name
            value = cookie.value
            domain = cookie.domain
            path = cookie.path
            expiresAt = cookie.expiresDate?.timeIntervalSince1970
            isSecure = cookie.isSecure
            sameSitePolicy = cookie.sameSitePolicy?.rawValue
        }

        func toHTTPCookie() -> HTTPCookie? {
            if let expiresAt, Date(timeIntervalSince1970: expiresAt) <= Date() {
                return nil
            }
            var properties: [HTTPCookiePropertyKey: Any] = [
                .name: name,
                .value: value,
                .domain: domain,
                .path: path,
            ]
            if let expiresAt {
                properties[.expires] = Date(timeIntervalSince1970: expiresAt)
            }
            if isSecure {
                properties[.secure] = "TRUE"
            }
            if let sameSitePolicy, !sameSitePolicy.isEmpty {
                properties[.sameSitePolicy] = HTTPCookieStringPolicy(rawValue: sameSitePolicy)
            }
            return HTTPCookie(properties: properties)
        }
    }

    static var deviceToken: String? {
        get { readString(for: Account.deviceToken) }
        set {
            if let value = newValue?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
                writeString(value, for: Account.deviceToken)
            } else {
                delete(for: Account.deviceToken)
            }
        }
    }

    static var deviceID: String {
        if let existing = readString(for: Account.deviceID), !existing.isEmpty {
            return existing
        }
        let generated = UUID().uuidString.lowercased()
        writeString(generated, for: Account.deviceID)
        return generated
    }

    static var cachedUser: NativeUser? {
        get {
            guard let data = readData(for: Account.cachedUser) else { return nil }
            return try? JSONDecoder().decode(NativeUser.self, from: data)
        }
        set {
            if let newValue, let data = try? JSONEncoder().encode(newValue) {
                writeData(data, for: Account.cachedUser)
            } else {
                delete(for: Account.cachedUser)
            }
        }
    }

    static func saveAuthCookies(_ cookies: [HTTPCookie]) {
        guard !cookies.isEmpty else { return }
        let snapshots = cookies.map(PersistedCookie.init(cookie:))
        guard let data = try? JSONEncoder().encode(snapshots) else { return }
        writeData(data, for: Account.authCookies)
    }

    static func loadAuthCookies() -> [HTTPCookie] {
        guard let data = readData(for: Account.authCookies),
              let snapshots = try? JSONDecoder().decode([PersistedCookie].self, from: data) else {
            return []
        }
        return snapshots.compactMap { $0.toHTTPCookie() }
    }

    static func clearAuthCookies() {
        delete(for: Account.authCookies)
    }

    /// 退出登录、注销账户或改密踢出时清除本机持久会话，保留稳定的 deviceID。
    static func clearSession() {
        delete(for: Account.deviceToken)
        delete(for: Account.authCookies)
        delete(for: Account.cachedUser)
    }

    private static func baseQuery(for account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private static func readString(for account: String) -> String? {
        guard let data = readData(for: account) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func writeString(_ value: String, for account: String) {
        writeData(Data(value.utf8), for: account)
    }

    private static func readData(for account: String) -> Data? {
        var query = baseQuery(for: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else { return nil }
        return result as? Data
    }

    private static func writeData(_ data: Data, for account: String) {
        let query = baseQuery(for: account)
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess { return }

        if updateStatus != errSecItemNotFound {
            SecItemDelete(query as CFDictionary)
        }
        var addQuery = query
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(addQuery as CFDictionary, nil)
    }

    private static func delete(for account: String) {
        SecItemDelete(baseQuery(for: account) as CFDictionary)
    }
}
