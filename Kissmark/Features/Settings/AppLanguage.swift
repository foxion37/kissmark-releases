import Foundation
import SwiftUI

/// The app-specific override is also the platform's per-app language preference.
nonisolated enum KissmarkLanguage: String, CaseIterable, Identifiable {
    case system
    case korean = "ko"
    case english = "en"
    case japanese = "ja"
    case simplifiedChinese = "zh-Hans"

    var id: String { rawValue }
    /// Each language is listed in its own name, so a user who switched by mistake can find theirs.
    var displayName: LocalizedStringKey {
        switch self {
        case .system: "시스템"
        case .korean: "한국어"
        case .english: "English"
        case .japanese: "日本語"
        case .simplifiedChinese: "简体中文"
        }
    }

    /// Maps a language identifier (`ja-JP`, `zh-Hans-CN`, `zh_CN`) to a supported app language.
    /// Traditional Chinese (`zh-Hant`, `zh-TW`, `zh-HK`, `zh-MO`) has no catalogue and returns nil.
    static func supported(identifier: String) -> Self? {
        let parts = identifier.split(whereSeparator: { $0 == "-" || $0 == "_" }).map { $0.lowercased() }
        guard let code = parts.first else { return nil }
        switch code {
        case "ko": return .korean
        case "en": return .english
        case "ja": return .japanese
        case "zh":
            let rest = Set(parts.dropFirst())
            return rest.isDisjoint(with: ["hant", "tw", "hk", "mo"]) ? .simplifiedChinese : nil
        default: return nil
        }
    }

    static func preference(in defaults: UserDefaults, domain: String) -> Self {
        guard let languages = defaults.persistentDomain(forName: domain)?["AppleLanguages"] as? [String],
              let first = languages.first else { return .system }
        return supported(identifier: first) ?? .system
    }

    func store(in defaults: UserDefaults) {
        if self == .system {
            defaults.removeObject(forKey: "AppleLanguages")
        } else {
            defaults.set([rawValue], forKey: "AppleLanguages")
        }
    }
}

nonisolated enum KissmarkEnglishFont: String, CaseIterable, Identifiable {
    case system
    case inter

    static let storageKey = "kissmark.englishFont"
    static let active = Self(rawValue: KissmarkDefaults.app.string(forKey: storageKey) ?? "") ?? .system
    var id: String { rawValue }
    var displayName: LocalizedStringKey {
        switch self {
        case .system: "OS 기본"
        case .inter: "Inter"
        }
    }
}

/// Values are captured before the first scene renders. Pending settings never
/// replace an editor/session or change its current-language messages.
nonisolated enum KissmarkLocalization {
    /// `ko`, `en`, `ja` or `zh-Hans`: the catalogue language the bundle resolved at launch.
    static let languageCode: String = {
        let preferred = Bundle.main.preferredLocalizations.first ?? "ko"
        guard let language = KissmarkLanguage.supported(identifier: preferred), language != .system else { return "ko" }
        return language.rawValue
    }()
    static let locale = Locale(identifier: languageCode)
    static let bundle: Bundle = {
        guard let path = Bundle.main.path(forResource: languageCode, ofType: "lproj"),
              let localized = Bundle(path: path) else { return .main }
        return localized
    }()

    static func captureLaunchPreferences() {
        _ = languageCode
        _ = locale
        _ = bundle
        _ = KissmarkEnglishFont.active
    }
}

extension String {
    nonisolated static func kissmarkLocalized(_ value: String.LocalizationValue) -> String {
        String(localized: value, bundle: KissmarkLocalization.bundle, locale: KissmarkLocalization.locale)
    }
}
