import WebKit

enum EditorNavigationPolicy {
    /// The only page the editor web view loads.
    static let page = Bundle.main.url(forResource: "editor", withExtension: "html", subdirectory: "Editor")
        ?? Bundle.main.url(forResource: "editor", withExtension: "html")

    /// Allows loads and reloads of the bundled editor page and in-page `#anchor`
    /// jumps. Every other navigation is cancelled, including other local files
    /// (a dropped file or a relative link) and a link back to the page itself,
    /// which would reload it.
    static func allows(_ url: URL?, type: WKNavigationType) -> Bool {
        guard let url, url.isFileURL, let page,
              url.standardizedFileURL.path == page.standardizedFileURL.path else { return false }
        return type != .linkActivated || (url.fragment != nil && url.query == nil)
    }
}
