// Mirrors KissmarkMetrics.documentZoomLevels and DocumentZoom.swift.
const LEVELS = [0.5, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3];
const ACTUAL_SIZE = 1;
const TOLERANCE = 0.001;
const STORAGE_KEY = "kissmark.documentZoom";

export class DocumentZoom {
  #storage;
  #level;

  constructor(storage) {
    this.#storage = storage;
    const stored = Number(storage.getItem(STORAGE_KEY)?.trim() || ACTUAL_SIZE);
    this.#level = Number.isFinite(stored) ? Math.min(Math.max(stored, LEVELS[0]), LEVELS.at(-1)) : ACTUAL_SIZE;
  }

  get level() { return this.#level; }

  /** @param {"zoomIn"|"zoomOut"|"actualSize"} command */
  perform(command) {
    const level = this.#level;
    let next;
    switch (command) {
      case "zoomIn": next = LEVELS.find((step) => step > level + TOLERANCE); break;
      case "zoomOut": next = LEVELS.findLast((step) => step < level - TOLERANCE); break;
      case "actualSize": if (Math.abs(level - ACTUAL_SIZE) >= TOLERANCE) next = ACTUAL_SIZE; break;
    }
    if (next === undefined) return false;
    this.#level = next;
    this.#storage.setItem(STORAGE_KEY, String(next));
    return true;
  }
}
