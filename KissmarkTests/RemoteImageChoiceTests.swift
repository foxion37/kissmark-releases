#if os(macOS)
import Testing
@testable import Kissmark

@MainActor
struct RemoteImageChoiceTests {
    @Test func onlyAPDFWithAWebImageAsks() {
        #expect(RemoteImageChoice.isNeeded(for: .pdf, result: ["remoteImages": true]))
        #expect(!RemoteImageChoice.isNeeded(for: .pdf, result: ["remoteImages": false]))
        #expect(!RemoteImageChoice.isNeeded(for: .pdf, result: [:]))
        for format in ExportFileFormat.allCases where format != .pdf {
            #expect(!RemoteImageChoice.isNeeded(for: format, result: ["remoteImages": true]))
        }
    }

    @Test func choicesMapToTheConverterOption() {
        #expect(RemoteImageChoice.exclude.remoteImages == false)
        #expect(RemoteImageChoice.include.remoteImages == true)
        #expect(RemoteImageChoice.cancel.remoteImages == nil)
    }

    /// The flag and the option both cross the WKWebView bridge.
    @Test func convertedPDFAllowsWebImagesOnlyWhenIncluded() async throws {
        let markdown = "![a](https://example.invalid/a.png)"
        let excluded = try await ExportEngine.shared.convert(.pdf, markdown: markdown, title: "a")
        #expect(RemoteImageChoice.isNeeded(for: .pdf, result: excluded))
        #expect((excluded["html"] as? String)?.contains("img-src data: file:") == true)
        let included = try await ExportEngine.shared.convert(.pdf, markdown: markdown, title: "a", remoteImages: true)
        #expect((included["html"] as? String)?.contains("img-src data: https: file:") == true)
    }
}
#endif
