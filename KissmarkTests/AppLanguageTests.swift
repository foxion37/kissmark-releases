import Foundation
import Testing
@testable import Kissmark

@MainActor
struct AppLanguageTests {
    @Test("Language selection changes only its app domain and System removes the override")
    func languagePreferenceStaysAppScoped() throws {
        let domain = "Kissmark.Language.\(UUID().uuidString)"
        let otherDomain = "Kissmark.Language.Other.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: domain))
        let other = try #require(UserDefaults(suiteName: otherDomain))
        defer {
            defaults.removePersistentDomain(forName: domain)
            other.removePersistentDomain(forName: otherDomain)
        }
        defaults.set("saved document", forKey: "unrelated")
        other.set(["ko"], forKey: "AppleLanguages")

        KissmarkLanguage.english.store(in: defaults)
        #expect(KissmarkLanguage.preference(in: defaults, domain: domain) == .english)
        #expect(other.stringArray(forKey: "AppleLanguages") == ["ko"])

        KissmarkLanguage.korean.store(in: defaults)
        #expect(KissmarkLanguage.preference(in: defaults, domain: domain) == .korean)
        KissmarkLanguage.system.store(in: defaults)
        #expect(defaults.persistentDomain(forName: domain)?["AppleLanguages"] == nil)
        #expect(KissmarkLanguage.preference(in: defaults, domain: domain) == .system)
        #expect(defaults.string(forKey: "unrelated") == "saved document")
        #expect(other.stringArray(forKey: "AppleLanguages") == ["ko"])
    }

    @Test("Japanese and Simplified Chinese round-trip; Traditional Chinese falls back to System")
    func japaneseAndChinesePreferences() throws {
        let domain = "Kissmark.Language.CJK.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: domain))
        defer { defaults.removePersistentDomain(forName: domain) }

        KissmarkLanguage.japanese.store(in: defaults)
        #expect(defaults.stringArray(forKey: "AppleLanguages") == ["ja"])
        #expect(KissmarkLanguage.preference(in: defaults, domain: domain) == .japanese)
        KissmarkLanguage.simplifiedChinese.store(in: defaults)
        #expect(defaults.stringArray(forKey: "AppleLanguages") == ["zh-Hans"])
        #expect(KissmarkLanguage.preference(in: defaults, domain: domain) == .simplifiedChinese)

        #expect(KissmarkLanguage.supported(identifier: "ja-JP") == .japanese)
        #expect(KissmarkLanguage.supported(identifier: "zh-Hans-CN") == .simplifiedChinese)
        #expect(KissmarkLanguage.supported(identifier: "zh_CN") == .simplifiedChinese)
        #expect(KissmarkLanguage.supported(identifier: "zh-Hant-TW") == nil)
        #expect(KissmarkLanguage.supported(identifier: "zh-HK") == nil)
        #expect(KissmarkLanguage.supported(identifier: "fr-FR") == nil)
    }
}
