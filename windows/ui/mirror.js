// Settings › 미러 logic. Mac counterpart: MirrorSettingsView over MirrorCoordinator. No DOM: settings-window.js renders
// `describeMirror(model)` and calls the controller. The backend (mirror.rs) owns the targets and their results; every
// call answers with the same state: { hasFolder, targets: [{ path, result: null | { timeMs, sent, skipped, failures: [{ path, code }] } }] }.
import { normalizePath } from "./settings.js";
import { formatNumber, t } from "./i18n.js";

export const targetName = (path) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

// Same-name file found the first time and a copy changed outside the app are both left alone, for different reasons.
const REASONS = {
  overlap: () => t("미러 폴더가 Folder와 겹칩니다."),
  unsafePath: () => t("링크, 네트워크 경로, 장치, 일반 파일이 아닌 항목은 미러에 쓸 수 없습니다."),
  unavailable: () => t("미러 폴더를 다시 고르세요."),
  alreadyAdded: () => t("이미 추가한 미러 폴더입니다."),
  noFolder: () => t("먼저 Folder를 여세요."),
  existingFile: () => t("같은 이름의 파일이 이미 있어 덮어쓰지 않았습니다."),
  changedExternally: () => t("사본이 Kissmark 밖에서 바뀌어 덮어쓰지 않았습니다."),
  notUtf8: () => t("UTF-8 문서가 아니어서 보내지 않았습니다."),
  readFailed: () => t("원본을 읽지 못했습니다."),
  writeFailed: () => t("미러 폴더에 쓰지 못했습니다."),
  onlineOnlyCopy: () => t("온라인 전용 대상이라 사본을 쓰지 못했습니다."),
  storageFailed: () => t("미러 설정을 저장하지 못했습니다."),
};
// For a code the table does not know: what the failed step could not do.
const FALLBACK = {
  load: () => t("설정을 불러오지 못했습니다."),
  add: () => t("폴더를 추가하지 못했습니다."),
  remove: REASONS.storageFailed,
  send: REASONS.writeFailed,
};
export const reasonText = (code, fallback = FALLBACK.send) => (Object.hasOwn(REASONS, code) ? REASONS[code] : fallback)();

// Mac: Date.FormatStyle(date: .abbreviated, time: .shortened) in the app language.
export const formatTime = (ms, locale = globalThis.document?.documentElement.lang) =>
  new Intl.DateTimeFormat(locale || "ko", { dateStyle: "medium", timeStyle: "short" }).format(ms);

function describeResult(r, locale) {
  const omitted = Number.isFinite(r.omittedFailures) && r.omittedFailures > 0 ? Math.floor(r.omittedFailures) : 0;
  const failed = r.failures.length + omitted > 0;
  const time = formatTime(r.timeMs, locale);
  return {
    failed,
    status: failed
      ? t("실패 %@: %@", time, [...new Set(r.failures.map((f) => reasonText(f.code)))].join(" "))
      : t("마지막으로 쓴 시각 %@", time),
    counts: t("보냄 %@, 내려받지 않아 건너뜀 %@, 실패 %@", formatNumber(r.sent), formatNumber(r.skipped), formatNumber(r.failures.length + omitted)),
    omitted: omitted ? t("목록에 표시하지 않은 실패 %@건", formatNumber(omitted)) : null,
    failures: r.failures.map((f) => ({ path: f.path, reason: reasonText(f.code) })),
  };
}

/** What the section shows for a model; text is final, in the app language. */
export function describeMirror(m, locale) {
  const { targets } = m.state;
  const failing = targets.filter((x) => x.result && (x.result.failures.length || x.result.omittedFailures > 0));
  let message = null;
  if (m.busy === "send") message = { text: t("보내는 중…"), error: false };
  else if (m.message?.error) message = { text: m.message.error, error: true };
  // Derived from the state on screen: a later failure on one target must not sit under "sent to all".
  else if (m.message?.sent) {
    message = failing.length
      ? { text: t("일부 미러 폴더에 쓰지 못했습니다: %@", failing.map((x) => targetName(x.path)).join(", ")), error: true }
      : { text: t("모든 미러 폴더에 보냈습니다."), error: false };
  }
  return {
    loading: !m.loaded && !m.loadFailed,
    loadError: m.loadFailed,
    empty: m.loaded && !targets.length,
    canAdd: m.loaded && !m.busy,
    canSend: targets.length > 0 && !m.busy,
    message,
    targets: targets.map((x) => ({
      path: x.path,
      name: targetName(x.path),
      removeLabel: t("미러 폴더 제거: %@", targetName(x.path)),
      result: x.result ? describeResult(x.result, locale) : null,
    })),
  };
}

/**
 * One controller per Settings window. `changed` runs after every model change; a load never overwrites a newer
 * result (a later load, or an operation that started after it), and loads requested during an operation wait for it.
 * @param {{ api: { load(): Promise<object>, pick(): Promise<object | null>, remove(path: string): Promise<object>, sendAll(): Promise<object> }, changed(): void }} d
 */
export function createMirror({ api, changed }) {
  const m = { loaded: false, loadFailed: null, state: { hasFolder: false, targets: [] }, busy: null, message: null };
  let seq = 0;
  let pending = false;
  const adopt = (state) => { Object.assign(m, { state, loaded: true, loadFailed: null }); };

  async function refresh() {
    if (m.busy) { pending = true; return; }
    const mine = ++seq;
    if (m.loadFailed) { m.loadFailed = null; changed(); } // a retry shows as loading again
    try {
      const state = await api.load();
      if (mine !== seq) return;
      adopt(state);
    } catch (e) {
      // After a good load a failing refresh keeps what is shown; the next focus or send tries again.
      if (mine !== seq || m.loaded) return;
      m.loadFailed = reasonText(e?.code, FALLBACK.load);
    }
    changed();
  }

  // `done`: the message after success. A null state is a cancelled picker: nothing changes and nothing is said.
  async function run(busy, call, fallback, done = null) {
    if (m.busy) return;
    seq++; // a load already in flight predates this operation
    const previousMessage = m.message;
    Object.assign(m, { busy, message: null });
    changed();
    try {
      const state = await call();
      if (state) { adopt(state); m.message = done; }
      else m.message = previousMessage;
    } catch (e) {
      m.message = { error: reasonText(e?.code, fallback) };
    }
    m.busy = null;
    changed();
    if (pending) { pending = false; await refresh(); }
  }

  return {
    model: m,
    refresh,
    add: () => run("add", api.pick, FALLBACK.add),
    remove: (path) => run("remove", () => api.remove(path), FALLBACK.remove),
    sendAll: () => run("send", api.sendAll, FALLBACK.send, { sent: true }),
  };
}

/**
 * The main shell's mirror sends: one chain per normalized path, so sends for a path (a reopened Document included)
 * stay in order while other paths and the editor never wait. A Document close waits for its path; the app exit
 * waits for every queued send, including work queued while it is waiting.
 * A failed send is Rust's to report (the `mirror-failures` event), so it never rejects here.
 * @param {(path: string) => Promise<unknown>} send
 */
export function createMirrorQueue(send) {
  const chains = new Map();
  return {
    enqueue(path) {
      const key = normalizePath(path);
      const run = () => Promise.resolve().then(() => send(path)).catch(() => {});
      const tail = (chains.get(key) ?? Promise.resolve()).then(run);
      chains.set(key, tail);
      void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
      return tail;
    },
    async idle(path) {
      if (path != null) {
        const key = normalizePath(path);
        while (chains.has(key)) await chains.get(key);
      } else {
        while (chains.size) await Promise.all([...chains.values()]);
      }
    },
  };
}

/** The main notice for a `mirror-failures` payload (full target paths); null when it names nothing. */
export function failureNotice(paths) {
  const names = Array.isArray(paths) ? [...new Set(paths.filter((p) => typeof p === "string" && p).map(targetName))] : [];
  return names.length ? t("미러 폴더에 쓰지 못했습니다: %@", names.join(", ")) : null;
}
