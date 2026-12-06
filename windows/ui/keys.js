const MAP = { KeyO: "openFolder", KeyN: "newDocument", KeyE: "edit", KeyS: "save", KeyF: "find" };

// event: KeyboardEvent-shaped; mode: "read" | "edit". Matches `code` so IME layouts still map.
export function routeKey(event, mode) {
  if (!event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.shiftKey) return event.code === "KeyF" ? "searchFolder" : null;
  const a = MAP[event.code] ?? null;
  return a === "edit" && mode !== "read" ? null : a;
}
