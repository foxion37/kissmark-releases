// Tool-call plumbing shared by the kissmark-mcp tool handlers: the error type, argument
// parsing and result shaping. No dependence on main.swift's top-level state.
import Foundation

enum ToolError: Error { case message(String) }

/// JSON-safe optional string (nil becomes NSNull, which serializes as null).
func jsonValue(_ string: String?) -> Any { string ?? NSNull() }

/// Validates the `points` tool argument; nil when absent or empty.
func pointsArgument(_ arguments: [String: Any]) throws -> [[String: Any]]? {
    guard let raw = arguments["points"] else { return nil }
    guard let list = raw as? [[String: Any]] else {
        throw ToolError.message("points must be an array of point objects")
    }
    guard list.count <= 20 else {
        throw ToolError.message("At most 20 review points, got \(list.count)")
    }
    var points: [[String: Any]] = []
    for item in list {
        guard let quote = item["quote"] as? String, !quote.isEmpty else {
            throw ToolError.message("Each review point needs a non-empty quote")
        }
        guard quote.count <= 500 else {
            throw ToolError.message("Review point quotes are limited to 500 characters")
        }
        points.append(["heading": jsonValue(item["heading"] as? String),
                       "quote": quote,
                       "note": jsonValue(item["note"] as? String)])
    }
    return points.isEmpty ? nil : points
}

let replyBodyLimit = 2000
let replyAgentLimit = 64

/// Validates every `reply_to_comment` argument except `path`.
func replyArguments(_ arguments: [String: Any]) throws -> (point: Int64, body: String, agent: String?, resolved: Bool?) {
    // JSON booleans and numbers are both NSNumber, and each casts to the other's Swift type.
    func isBoolean(_ value: Any?) -> Bool { (value as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false }
    guard !isBoolean(arguments["point_id"]), let point = arguments["point_id"] as? Int64 else {
        throw ToolError.message("point_id must be an integer")
    }
    let body = (arguments["body"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !body.isEmpty else { throw ToolError.message("body must be a non-empty string") }
    guard body.count <= replyBodyLimit else {
        throw ToolError.message("body is limited to \(replyBodyLimit) characters")
    }
    let resolved = arguments["resolved"]
    guard resolved == nil || isBoolean(resolved) else { throw ToolError.message("resolved must be true or false") }
    var name = String.UnicodeScalarView()
    name.append(contentsOf: (arguments["agent"] as? String ?? "").unicodeScalars
        .filter { $0.properties.generalCategory != .control })
    let agent = String(String(name).trimmingCharacters(in: .whitespacesAndNewlines).prefix(replyAgentLimit))
    return (point, body, agent.isEmpty ? nil : agent, resolved as? Bool)
}

func optionalArgument(_ arguments: [String: Any], _ name: String) -> String? {
    guard let value = arguments[name] as? String, !value.isEmpty else { return nil }
    return value
}

func limitArgument(_ arguments: [String: Any]) -> Int {
    let raw = (arguments["limit"] as? NSNumber)?.intValue ?? 20
    return min(max(raw, 1), 100)
}

func toolResult(_ text: String, isError: Bool) -> [String: Any] {
    ["content": [["type": "text", "text": text]], "isError": isError]
}

/// The text a thrown tool error is reported with.
func errorText(_ error: Error) -> String {
    if case ToolError.message(let message) = error { return message }
    return "\(error)"
}

/// Runs one tool body; a thrown error becomes an `isError` tool result.
func toolCall(_ body: () throws -> [String: Any]) -> [String: Any] {
    do {
        return try body()
    } catch {
        return toolResult(errorText(error), isError: true)
    }
}

func documentsResult(_ documents: [[String: Any]]) -> [String: Any] {
    let json = ["documents": documents]
    let text = (try? JSONSerialization.data(withJSONObject: json, options: [.withoutEscapingSlashes, .sortedKeys]))
        .flatMap { String(data: $0, encoding: .utf8) } ?? "{\"documents\": []}"
    return toolResult(text, isError: false)
}
