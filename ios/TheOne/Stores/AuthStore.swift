import AuthenticationServices
import Combine
import CryptoKit
import Foundation

@MainActor
final class AuthStore: ObservableObject {
    @Published private(set) var user: NativeUser?
    @Published private(set) var isRestoring = true
    @Published var errorMessage: String?
    @Published var showsLogin = false

    private static let cachedUserKey = "theone.native-auth.cached-user"
    private var activeRestoreTask: Task<Bool, Never>?

    init() {
        APIClient.restorePersistedCookiesIfNeeded()
        if let data = UserDefaults.standard.data(forKey: Self.cachedUserKey),
           let cachedUser = try? JSONDecoder().decode(NativeUser.self, from: data) {
            user = cachedUser
            if KeychainStore.cachedUser == nil {
                KeychainStore.cachedUser = cachedUser
            }
        } else if let keychainUser = KeychainStore.cachedUser {
            user = keychainUser
            if let data = try? JSONEncoder().encode(keychainUser) {
                UserDefaults.standard.set(data, forKey: Self.cachedUserKey)
            }
        } else {
            user = nil
        }

        APIClient.shared.onUnauthorizedRecovery = { [weak self] in
            guard let self else { return false }
            return await self.restoreSession()
        }
    }

    var isAuthenticated: Bool { user != nil }
    var hasPersistentDeviceSession: Bool { KeychainStore.deviceToken != nil }

    @discardableResult
    func restoreSession() async -> Bool {
        if let activeRestoreTask {
            return await activeRestoreTask.value
        }
        let task = Task { @MainActor in
            await self.performRestoreSession()
        }
        activeRestoreTask = task
        let recovered = await task.value
        activeRestoreTask = nil
        return recovered
    }

    private func performRestoreSession() async -> Bool {
        isRestoring = true
        defer { isRestoring = false }

        APIClient.restorePersistedCookiesIfNeeded()

        let retryDelays: [Duration] = [.zero, .milliseconds(700), .seconds(2)]
        for (attempt, delay) in retryDelays.enumerated() {
            if delay != .zero {
                try? await Task.sleep(for: delay)
            }
            do {
                let response: AuthResponse = try await APIClient.shared.request(
                    "/api/mobile/auth",
                    allowsAuthRecovery: false
                )
                if let token = response.deviceToken, !token.isEmpty {
                    KeychainStore.deviceToken = token
                }
                APIClient.persistCurrentAuthenticationCookies()
                setUser(response.user)
                if response.resumed == true {
                    APIClient.notifyAuthenticationCookiesUpdated()
                }
                return response.user != nil
            } catch let error as APIError where error.statusCode == 401 {
                if error.deviceRevoked {
                    // 明确吊销（例如已改密、远程注销或账户被删除）：清除本机持久令牌并退出。
                    clearLocalCredentials()
                    return false
                }
                if let deviceToken = KeychainStore.deviceToken, !deviceToken.isEmpty {
                    return await resumeWithDeviceToken(deviceToken)
                }
                if attempt < retryDelays.count - 1, !APIClient.authenticationCookies().isEmpty {
                    continue
                }
                invalidateSession()
                return false
            } catch {
                // 断网、超时、限流或服务暂时不可用都不是退出登录。
                // 保留上次验证过的本地身份与 Keychain 长期令牌，等待下次恢复时静默续签。
                if attempt == retryDelays.count - 1 {
                    return isAuthenticated
                }
            }
        }
        return isAuthenticated
    }

    private func resumeWithDeviceToken(_ deviceToken: String) async -> Bool {
        do {
            let response: AuthResponse = try await APIClient.shared.request(
                "/api/mobile/auth",
                method: .POST,
                json: [
                    "action": "resume",
                    "deviceToken": deviceToken,
                    "deviceId": KeychainStore.deviceID,
                ],
                allowsAuthRecovery: false
            )
            if let token = response.deviceToken, !token.isEmpty {
                KeychainStore.deviceToken = token
            }
            APIClient.persistCurrentAuthenticationCookies()
            setUser(response.user)
            APIClient.notifyAuthenticationCookiesUpdated()
            return response.user != nil
        } catch let error as APIError where error.statusCode == 401 && error.deviceRevoked {
            clearLocalCredentials()
            return false
        } catch {
            // 网络波动或服务暂不可用时保留 Keychain 长期令牌与本地登录态。
            return isAuthenticated
        }
    }

    func login(email: String, password: String) async -> Bool {
        await perform {
            let response: AuthResponse = try await APIClient.shared.request(
                "/api/mobile/auth",
                method: .POST,
                json: [
                    "action": "login",
                    "email": email,
                    "password": password,
                    "deviceId": KeychainStore.deviceID,
                ],
                allowsAuthRecovery: false
            )
            if let token = response.deviceToken, !token.isEmpty {
                KeychainStore.deviceToken = token
            }
            APIClient.persistCurrentAuthenticationCookies()
            self.setUser(response.user)
            APIClient.notifyAuthenticationCookiesUpdated()
        }
    }

    func loginWithApple(identityToken: String, nonce: String, nickname: String) async -> Bool {
        await perform {
            let response: AuthResponse = try await APIClient.shared.request(
                "/api/mobile/auth",
                method: .POST,
                json: [
                    "action": "apple",
                    "identityToken": identityToken,
                    "nonce": nonce,
                    "nickname": nickname,
                    "deviceId": KeychainStore.deviceID,
                ],
                allowsAuthRecovery: false
            )
            if let token = response.deviceToken, !token.isEmpty {
                KeychainStore.deviceToken = token
            }
            APIClient.persistCurrentAuthenticationCookies()
            self.setUser(response.user)
            APIClient.notifyAuthenticationCookiesUpdated()
        }
    }

    func logout() async {
        var payload: [String: Any] = ["action": "logout"]
        if let token = KeychainStore.deviceToken, !token.isEmpty {
            payload["deviceToken"] = token
        }
        try? await APIClient.shared.request(
            "/api/mobile/auth",
            method: .POST,
            json: payload,
            allowsAuthRecovery: false
        )
        clearLocalCredentials()
    }

    func deleteAccount() async -> Bool {
        await perform {
            try await APIClient.shared.request(
                "/api/mobile/auth",
                method: .DELETE,
                allowsAuthRecovery: false
            )
            self.clearLocalCredentials()
        }
    }

    func invalidateSession() {
        setUser(nil)
    }

    private func clearLocalCredentials() {
        KeychainStore.clearSession()
        APIClient.clearAuthenticationCookies()
        invalidateSession()
    }

    func requireAuthentication() -> Bool {
        if isAuthenticated { return true }
        showsLogin = true
        return false
    }

    private func perform(_ operation: () async throws -> Void) async -> Bool {
        do {
            errorMessage = nil
            try await operation()
            return true
        } catch {
            errorMessage = Self.friendlyMessage(error)
            return false
        }
    }

    private func setUser(_ newUser: NativeUser?) {
        user = newUser
        KeychainStore.cachedUser = newUser
        if let newUser, let data = try? JSONEncoder().encode(newUser) {
            UserDefaults.standard.set(data, forKey: Self.cachedUserKey)
        } else {
            UserDefaults.standard.removeObject(forKey: Self.cachedUserKey)
        }
    }

    static func friendlyMessage(_ error: Error) -> String {
        let raw = error.localizedDescription
        let lower = raw.lowercased()
        if lower.contains("error sending confirmation email")
            || lower.contains("error sending recovery email")
            || lower.contains("unable to send email")
            || lower.contains("error sending email") {
            return "邮件暂时发不出去，请稍后再试。"
        }
        if lower.contains("user already registered") || lower.contains("already been registered") {
            return "该邮箱已注册，请直接登录。若忘记密码，请使用「忘记密码」。"
        }
        return raw
    }

    static func randomNonce() -> String {
        let alphabet = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVXYZabcdefghijklmnopqrstuvwxyz-._")
        return String((0..<32).compactMap { _ in alphabet.randomElement() })
    }

    static func sha256(_ input: String) -> String {
        SHA256.hash(data: Data(input.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
