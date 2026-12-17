import ClerkKit
import Foundation
import Observation
import OSLog
import Security

/// Signs the app in with a QR code from signed-in Chrome.
///
/// The phone sends an email, every signed-in Chrome for that account shows a
/// notification, and the clicked computer shows a one-time QR. The QR only
/// works together with the request secret this store keeps in Keychain/memory,
/// so a photo of the screen is useless on any other phone.
@MainActor
@Observable
final class QRSignInStore {
    enum Phase: Equatable {
        case enteringEmail
        case requesting
        case waitingForScan(expiresAt: Date)
        case signingIn
    }

    static let signInHosts: Set<String> = ["clover.juanquenga.com", "donut.juanquenga.com", "voltresale.app"]
    static let signInPath = "/app-sign-in"
    private static let emailDefaultsKey = "volt.qrSignIn.lastEmail"
    private static let logger = Logger(subsystem: "com.volt.mobile", category: "QRSignIn")

    var isPresented = false
    var email: String
    private(set) var phase: Phase = .enteringEmail
    private(set) var errorMessage: String?
    private(set) var scanHint: String?

    @ObservationIgnored private let apiClient: MobileSignInAPIClient
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var requestSecret: String?

    init(apiClient: MobileSignInAPIClient, defaults: UserDefaults = .standard) {
        self.apiClient = apiClient
        self.defaults = defaults
        email = defaults.string(forKey: Self.emailDefaultsKey) ?? ""
        if let pending = QRSignInKeychain.load(), pending.expiresAt > .now {
            requestSecret = pending.requestSecret
            phase = .waitingForScan(expiresAt: pending.expiresAt)
        } else {
            QRSignInKeychain.clear()
        }
    }

    var canSubmit: Bool {
        phase != .requesting && Self.normalizedEmail(email) != nil
    }

    func present() {
        if case .waitingForScan(let expiresAt) = phase, expiresAt <= .now {
            startOver(message: "That request expired. Send a new one.", notifyServer: false)
        }
        isPresented = true
    }

    func requestSignIn() async {
        guard phase != .requesting else { return }
        guard let normalized = Self.normalizedEmail(email) else {
            errorMessage = "Enter the email you use for Clover."
            return
        }
        email = normalized
        defaults.set(normalized, forKey: Self.emailDefaultsKey)
        errorMessage = nil
        scanHint = nil
        phase = .requesting
        do {
            let request = try await apiClient.requestSignIn(email: normalized)
            requestSecret = request.requestSecret
            QRSignInKeychain.save(requestSecret: request.requestSecret, expiresAt: request.expiresAt)
            phase = .waitingForScan(expiresAt: request.expiresAt)
        } catch {
            requestSecret = nil
            QRSignInKeychain.clear()
            phase = .enteringEmail
            errorMessage = Self.message(for: error)
        }
    }

    /// Handles a value from the in-app scanner. Returns true once it has been
    /// accepted, so the scanner can pause.
    @discardableResult
    func handleScannedValue(_ value: String, clerk: Clerk) async -> Bool {
        guard case .waitingForScan = phase else { return false }
        guard let url = URL(string: value.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            scanHint = "That isn't a Clover sign-in QR code."
            return false
        }
        if Self.isAppClipURL(url) {
            scanHint = "That's the App Clip QR. Click the Clover notification in Chrome to show the sign-in QR."
            return false
        }
        guard let code = Self.signInCode(from: url) else {
            scanHint = "That isn't a Clover sign-in QR code."
            return false
        }
        await redeem(code: code, clerk: clerk)
        return true
    }

    /// Handles a sign-in link opened from the Camera app. Returns true when the
    /// URL was a sign-in link, whether or not it could be used.
    func handleIncomingURL(_ url: URL, clerk: Clerk) -> Bool {
        guard let code = Self.signInCode(from: url) else { return false }
        // Never switch accounts from a link.
        guard clerk.user == nil else { return true }
        isPresented = true
        guard case .waitingForScan(let expiresAt) = phase, requestSecret != nil, expiresAt > .now else {
            startOver(message: "Enter your email first, then scan the QR code Chrome shows.", notifyServer: false)
            return true
        }
        Task { await redeem(code: code, clerk: clerk) }
        return true
    }

    func handleExpired() {
        guard case .waitingForScan(let expiresAt) = phase, expiresAt <= .now else { return }
        startOver(message: "That request expired. Send a new one.", notifyServer: false)
    }

    func startOver(message: String? = nil, notifyServer: Bool = true) {
        let previousSecret = requestSecret
        requestSecret = nil
        QRSignInKeychain.clear()
        scanHint = nil
        errorMessage = message
        phase = .enteringEmail
        if notifyServer, let previousSecret {
            Task { await apiClient.cancel(requestSecret: previousSecret) }
        }
    }

    private func redeem(code: String, clerk: Clerk) async {
        guard let requestSecret, case .waitingForScan(let expiresAt) = phase else { return }
        scanHint = nil
        phase = .signingIn
        do {
            // Ensure Clerk is initialized before consuming the one-time QR on
            // the backend, so a cold launch cannot burn the ticket.
            if clerk.environment == nil {
                try await clerk.refreshEnvironment()
            }
            let ticket = try await apiClient.redeem(requestSecret: requestSecret, code: code)
            let signIn = try await clerk.auth.signInWithTicket(ticket)
            guard signIn.status == .complete, let sessionId = signIn.createdSessionId else {
                startOver(message: "This account needs regular sign-in. Use Sign in instead.", notifyServer: false)
                return
            }
            if clerk.client?.lastActiveSessionId != sessionId {
                try await clerk.auth.setActive(sessionId: sessionId)
            }
            self.requestSecret = nil
            QRSignInKeychain.clear()
            phase = .enteringEmail
            isPresented = false
        } catch MobileSignInAPIError.rejected(_, .some("invalid_code")) {
            // Usually a QR shown for an older request; this request is still open.
            phase = .waitingForScan(expiresAt: expiresAt)
            scanHint = "That QR code is for a different request. Reopen the QR from the Chrome notification."
        } catch MobileSignInAPIError.rejected(503, _) {
            // Transient Clerk outage: backend reopened the request so the same QR can be scanned again.
            phase = .waitingForScan(expiresAt: expiresAt)
            scanHint = "Sign-in service is temporarily busy. Scan the QR code again in a moment."
        } catch {
            let failure = error as NSError
            Self.logger.error("QR sign-in failed: \(failure.domain, privacy: .public) \(failure.code)")
            startOver(message: Self.message(for: error), notifyServer: false)
        }
    }

    static func normalizedEmail(_ value: String) -> String? {
        let email = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard email.count <= 320,
              email.wholeMatch(of: /[^\s@]+@[^\s@]+\.[^\s@]+/) != nil else { return nil }
        return email
    }

    /// `https://clover.juanquenga.com/app-sign-in#code=…` → the code. The code rides in
    /// the fragment so it never reaches a web server.
    static func signInCode(from url: URL) -> String? {
        guard url.scheme == "https",
              let host = url.host()?.lowercased(),
              signInHosts.contains(host),
              url.path().trimmingTrailingSlash == signInPath,
              let fragment = url.fragment(),
              let code = URLComponents(string: "?\(fragment)")?
                .queryItems?
                .first(where: { $0.name == "code" })?
                .value,
              !code.isEmpty,
              code.count <= 128 else { return nil }
        return code
    }

    static func isAppClipURL(_ url: URL) -> Bool {
        guard let host = url.host()?.lowercased() else { return false }
        return signInHosts.contains(host) && url.path().hasPrefix("/clip")
    }

    private static func message(for error: Error) -> String {
        switch error {
        case MobileSignInAPIError.rejected(429, _):
            return "Too many sign-in requests. Wait a few minutes and try again."
        case MobileSignInAPIError.rejected(_, .some("invalid_email")):
            return "Enter the email you use for Clover."
        case MobileSignInAPIError.rejected(_, .some("request_expired")):
            return "That request expired or was declined in Chrome. Send a new one."
        case MobileSignInAPIError.rejected(_, .some("account_not_allowed")):
            return "This account can't use QR sign-in. Use Sign in instead."
        case is URLError:
            return "Couldn't reach Clover. Check your connection and try again."
        default:
            return "QR sign-in didn't work. Try again, or use Sign in instead."
        }
    }
}

private extension String {
    var trimmingTrailingSlash: String {
        count > 1 && hasSuffix("/") ? String(dropLast()) : self
    }
}

enum MobileSignInAPIError: Error, Equatable {
    case invalidResponse
    case rejected(statusCode: Int, code: String?)
}

private struct MobileSignInFailure: Decodable {
    let error: String?
}

struct MobileSignInRequest: Equatable, Sendable {
    let requestSecret: String
    let expiresAt: Date
}

actor MobileSignInAPIClient {
    private let baseURL: URL
    private let urlSession: URLSession

    init(baseURL: URL, urlSession: URLSession = .shared) {
        self.baseURL = baseURL
        self.urlSession = urlSession
    }

    func requestSignIn(email: String) async throws -> MobileSignInRequest {
        struct Response: Decodable {
            let requestSecret: String
            let expiresAt: Double
            let expiresInMs: Double?
        }
        let response: Response = try await post("api/mobile/sign-in/request", body: ["email": email])
        let resolvedExpiry: Date
        if let expiresInMs = response.expiresInMs, expiresInMs.isFinite, expiresInMs > 0 {
            resolvedExpiry = Date().addingTimeInterval(expiresInMs / 1_000)
        } else {
            resolvedExpiry = Date(timeIntervalSince1970: response.expiresAt / 1_000)
        }
        return MobileSignInRequest(
            requestSecret: response.requestSecret,
            expiresAt: resolvedExpiry
        )
    }

    func cancel(requestSecret: String) async {
        struct Response: Decodable { let cancelled: Bool? }
        let _: Response? = try? await post("api/mobile/sign-in/cancel", body: ["requestSecret": requestSecret])
    }

    func redeem(requestSecret: String, code: String) async throws -> String {
        struct Response: Decodable { let ticket: String }
        let response: Response = try await post(
            "api/mobile/sign-in/redeem",
            body: ["requestSecret": requestSecret, "code": code]
        )
        return response.ticket
    }

    private func post<Response: Decodable>(_ path: String, body: [String: String]) async throws -> Response {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await urlSession.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw MobileSignInAPIError.invalidResponse }
        guard (200..<300).contains(response.statusCode) else {
            let code = (try? JSONDecoder().decode(MobileSignInFailure.self, from: data))?.error
            throw MobileSignInAPIError.rejected(statusCode: response.statusCode, code: code)
        }
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            throw MobileSignInAPIError.invalidResponse
        }
    }
}

/// Short-lived Keychain storage for an in-flight QR sign-in request secret so
/// switching to the system Camera app or background eviction doesn't discard it.
private enum QRSignInKeychain {
    private static let service = "com.volt.mobile.qrSignIn"
    private static let account = "pendingRequest"

    private struct Record: Codable {
        let requestSecret: String
        let expiresAt: Date
    }

    static func save(requestSecret: String, expiresAt: Date) {
        guard let data = try? JSONEncoder().encode(Record(requestSecret: requestSecret, expiresAt: expiresAt)) else {
            return
        }
        clear()
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecValueData: data,
        ]
        SecItemAdd(query as CFDictionary, nil)
    }

    static func load() -> (requestSecret: String, expiresAt: Date)? {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecReturnData: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data,
              let record = try? JSONDecoder().decode(Record.self, from: data) else {
            return nil
        }
        return (record.requestSecret, record.expiresAt)
    }

    static func clear() {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
