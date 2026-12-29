#if os(macOS)
import Testing
@testable import Kissmark

@MainActor
struct ExportEngineTests {
    @Test func aScriptExceptionBecomesAConversionErrorWithItsMessage() async {
        do {
            _ = try await ExportEngine.shared.call(
                "notionRequest", markdown: "a", options: ["title": "t", "parentPageId": ""]
            )
            Issue.record("A missing Notion page must fail")
        } catch ExportError.conversion(let detail) {
            #expect(detail.contains("Notion page link or id is missing"))
        } catch {
            Issue.record("Unexpected error: \(error)")
        }
    }
}
#endif
