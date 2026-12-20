import Foundation

/// Language of the helper's own terminal prompts only; commands, IDs, `yes` and error codes never change.
enum ClientLanguage: String {
    case ko, en

    /// KISSMARK_LANGUAGE wins when it names a supported language; otherwise the first supported process language, else Korean.
    /// Japanese and Chinese, which the app UI supports but these prompts do not, read English rather than Korean.
    static func resolve(environment: [String: String], preferred: [String] = Locale.preferredLanguages) -> ClientLanguage {
        if let value = environment["KISSMARK_LANGUAGE"], let language = supported(value) { return language }
        for identifier in preferred {
            if let language = supported(identifier) { return language }
        }
        return .ko
    }

    private static func supported(_ identifier: String) -> ClientLanguage? {
        guard let code = identifier.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map({ String($0).lowercased() }) else { return nil }
        switch code {
        case "ko": return .ko
        case "en", "ja", "zh": return .en
        default: return nil
        }
    }

    func text(korean: String, english: String) -> String { self == .ko ? korean : english }
}
