import Foundation

extension Notification.Name {
    static let theOneNativeAuthCookiesDidChange = Notification.Name("theone.native-auth-cookies-did-change")
    static let theOneNativeAuthenticationRejected = Notification.Name("theone.native-authentication-rejected")
}

enum HTTPMethod: String { case GET, POST, PATCH, DELETE }

struct APIError: LocalizedError {
    let statusCode: Int
    let message: String
    var needCoins: Int?
    var deviceRevoked: Bool = false
    var errorDescription: String? { message }
}

private struct ErrorEnvelope: Decodable {
    let error: String?
    let needCoins: Int?
    let deviceRevoked: Bool?
    enum CodingKeys: String, CodingKey {
        case error
        case needCoins = "need_coins"
        case deviceRevoked
    }
}

final class APIClient: @unchecked Sendable {
    static let shared = APIClient()
    static var baseURL: URL {
#if DEBUG
        if let value = ProcessInfo.processInfo.environment["THEONE_API_BASE_URL"],
           let url = URL(string: value), !value.isEmpty {
            return url
        }
#if targetEnvironment(simulator)
        // simctl 直接启动不会读取 Xcode Scheme 中的环境变量。
        // 调试模拟器默认连接本机 Web/API，避免误连线上地址后长时间停在启动页。
        return URL(string: "http://127.0.0.1:3000")!
#endif
#endif
        return URL(string: "https://www.the-one-and-the-two.com")!
    }

    private let session: URLSession
    private let decoder: JSONDecoder
    @MainActor var onUnauthorizedRecovery: (@MainActor () async -> Bool)?

    private init() {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 40
        configuration.timeoutIntervalForResource = 150
        configuration.httpCookieAcceptPolicy = .always
        configuration.httpCookieStorage = .shared
        configuration.httpAdditionalHeaders = [
            "Accept": "application/json",
            "X-TheOne-Client": "ios-native/1.0"
        ]
        session = URLSession(configuration: configuration)
        decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        Self.restorePersistedCookiesIfNeeded()
    }

    @MainActor
    func request<T: Decodable>(
        _ path: String,
        method: HTTPMethod = .GET,
        json: Any? = nil,
        query: [URLQueryItem] = [],
        allowsAuthRecovery: Bool = true
    ) async throws -> T {
        let request = try makeRequest(path, method: method, json: json, query: query)
        let (data, response) = try await perform(request)
        do {
            try validate(response, data: data, request: request, notifyUnauthorized: !allowsAuthRecovery)
        } catch let error as APIError
            where error.statusCode == 401
                && allowsAuthRecovery
                && path != "/api/mobile/auth"
                && onUnauthorizedRecovery != nil {
            if await onUnauthorizedRecovery?() == true {
                return try await self.request(
                    path,
                    method: method,
                    json: json,
                    query: query,
                    allowsAuthRecovery: false
                )
            }
            throw error
        }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError(statusCode: 0, message: "服务器返回的数据格式异常，请稍后重试")
        }
    }

    @MainActor
    func request(
        _ path: String,
        method: HTTPMethod = .GET,
        json: Any? = nil,
        query: [URLQueryItem] = [],
        allowsAuthRecovery: Bool = true
    ) async throws {
        let request = try makeRequest(path, method: method, json: json, query: query)
        let (data, response) = try await perform(request)
        do {
            try validate(response, data: data, request: request, notifyUnauthorized: !allowsAuthRecovery)
        } catch let error as APIError
            where error.statusCode == 401
                && allowsAuthRecovery
                && path != "/api/mobile/auth"
                && onUnauthorizedRecovery != nil {
            if await onUnauthorizedRecovery?() == true {
                try await self.request(
                    path,
                    method: method,
                    json: json,
                    query: query,
                    allowsAuthRecovery: false
                )
                return
            }
            throw error
        }
    }

    private func perform(_ request: URLRequest) async throws -> (Data, URLResponse) {
        let cookieFingerprint = Self.authenticationCookieFingerprint()
        do {
            let result = try await session.data(for: request)
            Self.publishAuthenticationCookieChange(ifDifferentFrom: cookieFingerprint)
            return result
        } catch let error as URLError {
            throw APIError(statusCode: 0, message: Self.describe(error))
        }
    }

    private static func describe(_ error: URLError) -> String {
        let host = baseURL.host() ?? "服务器"
        switch error.code {
        case .notConnectedToInternet, .networkConnectionLost:
            return "设备当前没有可用的网络连接"
        case .timedOut:
            return "连接 \(host) 超时，请检查网络后重试"
        case .cannotFindHost, .dnsLookupFailed:
            return "找不到服务器 \(host)，请检查网络或域名解析"
        case .cannotConnectToHost:
            return "无法连接服务器 \(host)（服务可能未启动或端口不通）"
        case .appTransportSecurityRequiresSecureConnection:
            return "系统安全策略（ATS）拒绝了非 HTTPS 连接"
        case .secureConnectionFailed, .serverCertificateUntrusted:
            return "与 \(host) 的安全连接失败（证书问题）"
        default:
            return "网络错误（\(error.code.rawValue)）：\(error.localizedDescription)"
        }
    }

    @MainActor
    func streamText(
        _ path: String,
        json: Any,
        allowsAuthRecovery: Bool = true,
        onText: @escaping @MainActor (String) -> Void
    ) async throws {
        let request = try makeRequest(path, method: .POST, json: json)
        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            let cookieFingerprint = Self.authenticationCookieFingerprint()
            (bytes, response) = try await session.bytes(for: request)
            Self.publishAuthenticationCookieChange(ifDifferentFrom: cookieFingerprint)
        } catch let error as URLError {
            throw APIError(statusCode: 0, message: Self.describe(error))
        }
        guard let http = response as? HTTPURLResponse else {
            throw APIError(statusCode: 0, message: "服务器响应无效")
        }
        guard (200..<300).contains(http.statusCode) else {
            var data = Data()
            for try await byte in bytes { data.append(byte) }
            if http.statusCode == 401, allowsAuthRecovery, onUnauthorizedRecovery != nil {
                if await onUnauthorizedRecovery?() == true {
                    try await streamText(path, json: json, allowsAuthRecovery: false, onText: onText)
                    return
                }
            }
            try validate(http, data: data, request: request, notifyUnauthorized: !allowsAuthRecovery)
            return
        }
        // 网页端 /api/chat 是纯文本字节流（非 SSE、非按行）。
        // 按字节缓冲并在 UTF-8 字符边界处增量解码，保持与浏览器 TextDecoder(stream: true) 一致的出字节奏。
        var buffer = Data()
        for try await byte in bytes {
            buffer.append(byte)
            if buffer.count >= 64, let decoded = Self.decodeCompleteUTF8Prefix(&buffer), !decoded.isEmpty {
                onText(decoded)
            }
        }
        if !buffer.isEmpty {
            onText(String(decoding: buffer, as: UTF8.self))
        }
    }

    /// 从缓冲区取出可完整解码的 UTF-8 前缀，末尾不完整的多字节序列留在缓冲区。
    private static func decodeCompleteUTF8Prefix(_ buffer: inout Data) -> String? {
        var end = buffer.count
        var index = buffer.count - 1
        var trailing = 0
        while index >= 0, trailing < 4 {
            let byte = buffer[buffer.startIndex + index]
            if byte & 0b1100_0000 == 0b1000_0000 {
                trailing += 1
                index -= 1
                continue
            }
            let expected: Int
            if byte & 0b1000_0000 == 0 { expected = 1 }
            else if byte & 0b1110_0000 == 0b1100_0000 { expected = 2 }
            else if byte & 0b1111_0000 == 0b1110_0000 { expected = 3 }
            else if byte & 0b1111_1000 == 0b1111_0000 { expected = 4 }
            else { expected = 1 }
            if trailing + 1 < expected { end = index }
            break
        }
        guard end > 0 else { return nil }
        let prefix = buffer.prefix(end)
        buffer.removeFirst(end)
        return String(decoding: prefix, as: UTF8.self)
    }

    private func makeRequest(
        _ path: String,
        method: HTTPMethod,
        json: Any?,
        query: [URLQueryItem] = []
    ) throws -> URLRequest {
        guard var components = URLComponents(url: Self.baseURL.appending(path: path), resolvingAgainstBaseURL: false) else {
            throw APIError(statusCode: 0, message: "请求地址无效")
        }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw APIError(statusCode: 0, message: "请求地址无效") }
        var request = URLRequest(url: url)
        request.httpMethod = method.rawValue
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        if path == "/api/mobile/auth" {
            request.setValue(KeychainStore.deviceID, forHTTPHeaderField: "X-TheOne-Device-Id")
            if let deviceToken = KeychainStore.deviceToken, !deviceToken.isEmpty {
                request.setValue(deviceToken, forHTTPHeaderField: "X-TheOne-Device-Token")
            }
        }
        if let json { request.httpBody = try JSONSerialization.data(withJSONObject: json) }
        return request
    }

    private func validate(
        _ response: URLResponse,
        data: Data,
        request: URLRequest? = nil,
        notifyUnauthorized: Bool = true
    ) throws {
        guard let http = response as? HTTPURLResponse else {
            throw APIError(statusCode: 0, message: "服务器响应无效")
        }
        guard (200..<300).contains(http.statusCode) else {
            if notifyUnauthorized, http.statusCode == 401, request?.url?.path != "/api/mobile/auth" {
                DispatchQueue.main.async {
                    NotificationCenter.default.post(name: .theOneNativeAuthenticationRejected, object: nil)
                }
            }
            if let envelope = try? decoder.decode(ErrorEnvelope.self, from: data) {
                let message = (envelope.error?.isEmpty == false)
                    ? envelope.error!
                    : Self.fallbackMessage(for: http.statusCode)
                throw APIError(
                    statusCode: http.statusCode,
                    message: message,
                    needCoins: envelope.needCoins,
                    deviceRevoked: envelope.deviceRevoked ?? false
                )
            }
            throw APIError(statusCode: http.statusCode, message: Self.fallbackMessage(for: http.statusCode))
        }
    }

    private static func fallbackMessage(for statusCode: Int) -> String {
        switch statusCode {
        case 401:
            return "登录状态已失效，请重新登录（401）"
        case 403:
            return "没有权限执行此操作（403）"
        case 404:
            return "接口不存在（404）：服务器可能尚未部署此功能的最新版本"
        case 429:
            return "请求过于频繁，请稍后再试（429）"
        case 500...599:
            return "服务器内部错误（\(statusCode)），请稍后重试"
        default:
            return "请求失败（HTTP \(statusCode)），请稍后重试"
        }
    }

    static func isAuthenticationCookie(_ cookie: HTTPCookie) -> Bool {
        let name = cookie.name.lowercased()
        guard name.hasPrefix("sb-"), name.contains("-auth-token") else { return false }
        guard let expectedHost = baseURL.host?.lowercased() else { return false }
        let domain = cookie.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
        if domain == expectedHost { return true }
        let loopback: Set<String> = ["localhost", "127.0.0.1", "0.0.0.0", "::1"]
        return loopback.contains(domain) && loopback.contains(expectedHost)
    }

    static func authenticationCookies() -> [HTTPCookie] {
        (HTTPCookieStorage.shared.cookies(for: baseURL) ?? [])
            .filter(isAuthenticationCookie)
    }

    static func clearAuthenticationCookies() {
        let cookies = authenticationCookies()
        cookies.forEach { HTTPCookieStorage.shared.deleteCookie($0) }
        KeychainStore.clearAuthCookies()
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: .theOneNativeAuthCookiesDidChange, object: nil)
        }
    }

    static func persistCurrentAuthenticationCookies() {
        let cookies = authenticationCookies()
        guard !cookies.isEmpty else { return }
        KeychainStore.saveAuthCookies(cookies)
    }

    static func restorePersistedCookiesIfNeeded() {
        guard authenticationCookies().isEmpty else { return }
        let saved = KeychainStore.loadAuthCookies().filter(isAuthenticationCookie)
        saved.forEach { HTTPCookieStorage.shared.setCookie($0) }
    }

    static func notifyAuthenticationCookiesUpdated() {
        persistCurrentAuthenticationCookies()
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: .theOneNativeAuthCookiesDidChange, object: nil)
        }
    }

    /// 解析 Supabase SSR Cookie 内部真正的 session `expires_at`（Unix 秒）。
    /// 不依赖 `HTTPCookie.expiresDate`，避免 WebKit 7 天脚本 Cookie 上限造成新旧倒挂。
    static func sessionExpirationTimestamp(from cookies: [HTTPCookie]) -> TimeInterval {
        let authCookies = cookies.filter(isAuthenticationCookie)
        guard !authCookies.isEmpty else { return 0 }

        var grouped: [String: [(Int, String)]] = [:]
        for cookie in authCookies {
            if let dotIndex = cookie.name.lastIndex(of: "."),
               let chunkIndex = Int(cookie.name[cookie.name.index(after: dotIndex)...]) {
                let base = String(cookie.name[..<dotIndex])
                grouped[base, default: []].append((chunkIndex, cookie.value))
            } else {
                grouped[cookie.name, default: []].append((-1, cookie.value))
            }
        }

        var latestExpiry: TimeInterval = 0
        for (_, parts) in grouped {
            let combined = parts
                .sorted { $0.0 < $1.0 }
                .map(\.1)
                .joined()
            if let expiry = decodeSupabaseExpiresAt(from: combined) {
                latestExpiry = max(latestExpiry, expiry)
            }
        }
        return latestExpiry
    }

    private static func decodeSupabaseExpiresAt(from rawValue: String) -> TimeInterval? {
        let jsonString: String
        if rawValue.hasPrefix("base64-") {
            var base64 = String(rawValue.dropFirst("base64-".count))
                .replacingOccurrences(of: "-", with: "+")
                .replacingOccurrences(of: "_", with: "/")
            let remainder = base64.count % 4
            if remainder != 0 {
                base64 += String(repeating: "=", count: 4 - remainder)
            }
            guard let decoded = Data(base64Encoded: base64),
                  let text = String(data: decoded, encoding: .utf8) else {
                return nil
            }
            jsonString = text
        } else {
            jsonString = rawValue
        }

        guard let data = jsonString.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        if let expiresAt = object["expires_at"] as? TimeInterval {
            return expiresAt
        }
        if let expiresAtInt = object["expires_at"] as? Int {
            return TimeInterval(expiresAtInt)
        }
        return nil
    }

    private static func authenticationCookieFingerprint() -> [String] {
        authenticationCookies()
            .map { cookie in
                let expiry = cookie.expiresDate?.timeIntervalSince1970 ?? 0
                return "\(cookie.name)|\(cookie.domain)|\(cookie.path)|\(expiry)|\(cookie.value)"
            }
            .sorted()
    }

    private static func publishAuthenticationCookieChange(ifDifferentFrom previous: [String]) {
        let currentCookies = authenticationCookies()
        // 被动请求若意外收到空 Cookie（例如竞态中的旧 401），不广播去清空 WebView；
        // 只有明确登出/吊销时才通过 clearAuthenticationCookies() 广播清空。
        guard !currentCookies.isEmpty else { return }
        guard authenticationCookieFingerprint() != previous else { return }
        KeychainStore.saveAuthCookies(currentCookies)
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: .theOneNativeAuthCookiesDidChange, object: nil)
        }
    }
}
