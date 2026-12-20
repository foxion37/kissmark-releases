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

func documentsResult(_ documents: [[String: Any]]) -> [String: Any] {
    let json = ["documents": documents]
    let text = (try? JSONSerialization.data(withJSONObject: json, options: [.withoutEscapingSlashes, .sortedKeys]))
        .flatMap { String(data: $0, encoding: .utf8) } ?? "{\"documents\": []}"
    return toolResult(text, isError: false)
}
