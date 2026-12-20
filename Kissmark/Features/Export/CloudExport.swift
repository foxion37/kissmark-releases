#if os(macOS)
import Foundation
import Security

/// Secrets for 내보내기 (the Notion integration token, the Google refresh token)
/// live in the login keychain, never in preferences or files.
enum ExportKeychain {
    private static let service = "com.singandmong.kissmark.export"

    static func read(_ account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    static func write(_ value: String, account: String) -> Bool {
        delete(account)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: Data(value.utf8),
        ]
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    static func delete(_ account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

enum CloudExportError: LocalizedError {
    case server(Int, String?)
    case notSignedIn
    case notConfigured
    case denied
    case expired

    var errorDescription: String? {
        switch self {
        case .server(let status, let message):
            if status == 401 { return String.kissmarkLocalized("인증이 거부되었습니다. 토큰이나 로그인을 확인하세요.") }
            if status == 404 { return String.kissmarkLocalized("대상 페이지를 찾을 수 없습니다. 페이지를 연결(공유)했는지 확인하세요.") }
            return String(format: String.kissmarkLocalized("서버 오류 (%lld): %@"), status, message ?? "")
        case .notSignedIn: return String.kissmarkLocalized("먼저 로그인하세요.")
        case .notConfigured: return String.kissmarkLocalized("Google OAuth 클라이언트 ID가 없습니다.")
        case .denied: return String.kissmarkLocalized("로그인이 거부되었습니다.")
        case .expired: return String.kissmarkLocalized("로그인 코드가 만료되었습니다. 다시 시도하세요.")
        }
    }
}

/// Shared HTTP helpers. Only Notion's and Google's API hosts are ever called.
enum CloudHTTP {
    static func json(_ request: URLRequest) async throws -> [String: Any] {
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard (200..<300).contains(status) else {
            let message = (object["message"] as? String)
                ?? (object["error_description"] as? String)
                ?? ((object["error"] as? [String: Any])?["message"] as? String)
                ?? (object["error"] as? String)
            throw CloudExportError.server(status, message)
        }
        return object
    }

    static func form(_ url: URL, _ fields: [String: String]) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        request.httpBody = fields
            .map { key, value in
                "\(key)=\(value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")"
            }
            .sorted()
            .joined(separator: "&")
            .data(using: .utf8)
        return request
    }
}

// MARK: - Notion

/// Notion export with the user's own internal integration token: the page is
/// created under a page the user shared with that integration.
enum NotionExport {
    static let tokenAccount = "notion.token"
    static let pageDefaultsKey = "export.notion.parentPage"
    private static let apiVersion = "2022-06-28"
    private static let base = URL(string: "https://api.notion.com/v1/")!

    /// `plan` is `KissmarkExport.notionRequest(...)`: `{ create, append: [[block]] }`.
    /// Returns the new page's URL.
    static func send(plan: [String: Any], token: String) async throws -> URL? {
        guard let create = plan["create"] else { throw CloudExportError.server(0, "no request") }
        let page = try await request("POST", "pages", body: create, token: token)
        guard let pageID = page["id"] as? String else { throw CloudExportError.server(0, "no page id") }
        for batch in (plan["append"] as? [Any]) ?? [] {
            _ = try await request("PATCH", "blocks/\(pageID)/children", body: ["children": batch], token: token)
        }
        return (page["url"] as? String).flatMap(URL.init(string:))
    }

    private static func request(_ method: String, _ path: String, body: Any, token: String) async throws -> [String: Any] {
        var request = URLRequest(url: base.appendingPathComponent(path))
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(apiVersion, forHTTPHeaderField: "Notion-Version")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await CloudHTTP.json(request)
    }
}

// MARK: - Google Drive

/// Google sign-in with the OAuth device flow ("TVs and Limited Input devices"
/// client): the app shows a code, the user approves it in their browser. Only the
/// `drive.file` scope is asked for, so Kissmark sees only files it created.
enum GoogleDriveExport {
    static let refreshAccount = "google.refreshToken"
    static let clientIDDefaultsKey = "export.google.clientID"
    static let clientSecretDefaultsKey = "export.google.clientSecret"
    static let scope = "https://www.googleapis.com/auth/drive.file"

    struct DeviceCode: Equatable {
        let deviceCode: String
        let userCode: String
        let verificationURL: URL
        let interval: Int
        let expiresAt: Date
    }

    /// The build's client (Info.plist `KissmarkGoogleClientID` / `KissmarkGoogleClientSecret`),
    /// unless the user entered their own in the export sheet.
    static var clientID: String {
        let own = UserDefaults.standard.string(forKey: clientIDDefaultsKey) ?? ""
        return own.isEmpty ? (Bundle.main.object(forInfoDictionaryKey: "KissmarkGoogleClientID") as? String ?? "") : own
    }

    static var clientSecret: String {
        let own = UserDefaults.standard.string(forKey: clientSecretDefaultsKey) ?? ""
        return own.isEmpty ? (Bundle.main.object(forInfoDictionaryKey: "KissmarkGoogleClientSecret") as? String ?? "") : own
    }

    static var isSignedIn: Bool { ExportKeychain.read(refreshAccount) != nil }

    static func signOut() { ExportKeychain.delete(refreshAccount) }

    static func requestCode() async throws -> DeviceCode {
        guard !clientID.isEmpty else { throw CloudExportError.notConfigured }
        let object = try await CloudHTTP.json(CloudHTTP.form(
            URL(string: "https://oauth2.googleapis.com/device/code")!,
            ["client_id": clientID, "scope": scope]
        ))
        guard let device = object["device_code"] as? String,
              let user = object["user_code"] as? String,
              let link = (object["verification_url"] as? String) ?? (object["verification_uri"] as? String),
              let url = URL(string: link) else { throw CloudExportError.server(0, "device code") }
        let interval = (object["interval"] as? NSNumber)?.intValue ?? 5
        let expires = (object["expires_in"] as? NSNumber)?.doubleValue ?? 1800
        return DeviceCode(deviceCode: device, userCode: user, verificationURL: url,
                          interval: max(interval, 1), expiresAt: Date().addingTimeInterval(expires))
    }

    /// Polls until the user approves the code, then keeps the refresh token.
    static func waitForApproval(_ code: DeviceCode) async throws {
        var interval = code.interval
        while Date() < code.expiresAt {
            try await Task.sleep(nanoseconds: UInt64(interval) * 1_000_000_000)
            try Task.checkCancellation()
            let request = CloudHTTP.form(URL(string: "https://oauth2.googleapis.com/token")!, [
                "client_id": clientID,
                "client_secret": clientSecret,
                "device_code": code.deviceCode,
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            ])
            let (data, _) = try await URLSession.shared.data(for: request)
            let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
            if let refresh = object["refresh_token"] as? String {
                ExportKeychain.write(refresh, account: refreshAccount)
                return
            }
            switch object["error"] as? String {
            case "authorization_pending": continue
            case "slow_down": interval += 5
            case "access_denied": throw CloudExportError.denied
            case "expired_token": throw CloudExportError.expired
            default:
                throw CloudExportError.server(0, (object["error_description"] as? String) ?? (object["error"] as? String))
            }
        }
        throw CloudExportError.expired
    }

    private static func accessToken() async throws -> String {
        guard let refresh = ExportKeychain.read(refreshAccount) else { throw CloudExportError.notSignedIn }
        do {
            let object = try await CloudHTTP.json(CloudHTTP.form(URL(string: "https://oauth2.googleapis.com/token")!, [
                "client_id": clientID,
                "client_secret": clientSecret,
                "refresh_token": refresh,
                "grant_type": "refresh_token",
            ]))
            guard let token = object["access_token"] as? String else { throw CloudExportError.notSignedIn }
            return token
        } catch CloudExportError.server(let status, _) where status == 400 || status == 401 {
            // The grant was revoked or expired: sign in again.
            signOut()
            throw CloudExportError.notSignedIn
        }
    }

    /// `upload` is `KissmarkExport.driveUpload(...)`: `{ contentType, base64 }`.
    /// Returns the new Google Doc's web link.
    static func upload(_ upload: [String: Any]) async throws -> URL? {
        guard let contentType = upload["contentType"] as? String,
              let base64 = upload["base64"] as? String,
              let body = Data(base64Encoded: base64) else { throw CloudExportError.server(0, "no upload") }
        let token = try await accessToken()
        var request = URLRequest(url: URL(string: "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink")!)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let file = try await CloudHTTP.json(request)
        return (file["webViewLink"] as? String).flatMap(URL.init(string:))
    }
}
#endif
