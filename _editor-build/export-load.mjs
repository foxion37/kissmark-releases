// Loads the plain-script export library (Kissmark/Resources/Export) the way the
// apps do: every file in order, core first, into one global namespace.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export const exportDir = join(dirname(fileURLToPath(import.meta.url)), "..", "Kissmark", "Resources", "Export");
/** The reader's diagram and math renderers live with the editor; the export draws code blocks with them too. */
export const readerDir = join(exportDir, "..", "Editor");
const dirOf = (file) => (file.startsWith("reader-") ? readerDir : exportDir);

/** Script load order, shared with export.html and the Windows shell. */
export const EXPORT_SCRIPTS = ["reader-mermaid.js", "reader-math.js", "reader-blocks.js", "export-core.js", "export-docx.js", "export-pptx.js", "export-hwpx.js", "export-html.js", "export-cloud.js", "export.js"];

/** @returns the `KissmarkExport` namespace, loaded into a fresh context. */
export function loadExport(files = EXPORT_SCRIPTS) {
  const context = vm.createContext({ TextEncoder, TextDecoder, Uint8Array, Uint32Array, DataView, Buffer, console, Date, Math, JSON });
  for (const file of files) {
    vm.runInContext(readFileSync(join(dirOf(file), file), "utf8"), context, { filename: file });
  }
  return context.KissmarkExport;
}
