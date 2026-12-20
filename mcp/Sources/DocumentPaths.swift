// Path helpers shared by the kissmark-mcp tool handlers.
import Foundation

/// The one normalized path form shared with the app.
func normalizedPath(_ rawPath: String) -> String {
    let expanded = (rawPath as NSString).expandingTildeInPath
    let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
    return URL(fileURLWithPath: expanded, relativeTo: cwd)
        .standardizedFileURL.resolvingSymlinksInPath().path.precomposedStringWithCanonicalMapping
}

/// The `project` argument, else the git root of the working directory, else the working directory.
func derivedProject() -> String {
    let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
        .standardizedFileURL.resolvingSymlinksInPath()
    var dir = cwd
    while FileManager.default.fileExists(atPath: dir.appendingPathComponent(".git").path) == false {
        guard dir.path != "/" else { return cwd.path }
        dir = dir.deletingLastPathComponent()
    }
    return dir.path
}
