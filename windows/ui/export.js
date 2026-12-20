import { t } from "./i18n.js";

// 내보내기: PDF, Word, PowerPoint, 한글 files, and Google 드라이브 / Notion. The conversion is the shared export library
// (Kissmark/Resources/Export, copied flat into dist/editor/ by sync-editor.mjs), the same code the Mac app runs; this
// file loads it on first use, asks for what the destination needs and hands bytes and HTTPS calls to Rust (export.rs).
// Node can import this file: `document` and `window` are only touched inside functions.

/** Load order of the shared library; export.html on the Mac lists the same files. */
export const EXPORT_SCRIPTS = ["reader-mermaid.js", "reader-math.js", "reader-blocks.js", "export-core.js", "export-docx.js", "export-pptx.js", "export-hwpx.js", "export-html.js", "export-cloud.js", "export.js"];

/** The choices of the 내보내기 dialog, in order. */
export const EXPORT_CHOICES = [
  { id: "pdf", label: () => t("PDF…") },
  { id: "docx", label: () => t("Word 문서(.docx)…") },
  { id: "pptx", label: () => t("PowerPoint 프레젠테이션(.pptx)…") },
  { id: "hwpx", label: () => t("한글 문서(.hwpx)…") },
  { id: "googleDrive", label: () => t("Google 드라이브…") },
  { id: "notion", label: () => t("Notion…") },
];

/** The save dialog's filter name per file format. */
export const FILTER_NAMES = { docx: "Word", pptx: "PowerPoint", hwpx: "Hangul (HWPX)" };

/** A Google OAuth client built into this app ("TVs and Limited Input devices" type). Empty: the user enters their own. */
export const BUILD_GOOGLE_CLIENT = { id: "", secret: "" };

const NOTION_VERSION = "2022-06-28";
const GOOGLE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const STORE = { notionPage: "km.export.notionPage", googleId: "km.export.googleClientId", googleSecret: "km.export.googleClientSecret" };

/** `application/x-www-form-urlencoded` body. */
export function formBody(fields) {
  return Object.entries(fields).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

/** UTF-8 text as base64, the body encoding `export_http` takes. */
export function textBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * What one poll of Google's token endpoint means for the device sign-in:
 * { done: refreshToken } | { wait: seconds } | { error: message key }.
 */
export function googlePollStep(reply, interval) {
  let body = {};
  try { body = JSON.parse(reply.body || "{}"); } catch { /* not JSON */ }
  if (reply.status >= 200 && reply.status < 300 && body.refresh_token) return { done: body.refresh_token };
  switch (body.error) {
    case "authorization_pending": return { wait: interval };
    case "slow_down": return { wait: interval + 5 };
    case "access_denied": return { error: t("로그인이 거부되었습니다.") };
    case "expired_token": return { error: t("로그인 코드가 만료되었습니다. 다시 시도하세요.") };
    default: return { error: body.error_description || body.error || t("Google 로그인에 실패했습니다.") };
  }
}

/** A readable reason for a failed Notion or Google reply. */
export function replyError(reply) {
  if (reply.status === 401) return t("인증이 거부되었습니다. 토큰이나 로그인을 확인하세요.");
  if (reply.status === 404) return t("대상 페이지를 찾을 수 없습니다. 페이지를 연결(공유)했는지 확인하세요.");
  let message = "";
  try {
    const body = JSON.parse(reply.body || "{}");
    message = body.message || body.error_description || body.error?.message || (typeof body.error === "string" ? body.error : "");
  } catch { /* not JSON */ }
  return t("서버 오류 (%lld): %@", reply.status, message);
}

/** Loads the shared library once, in order. Resolves with `window.KissmarkExport`. */
let libraryLoad = null;
export function loadExportLibrary(base = "editor/") {
  libraryLoad ??= EXPORT_SCRIPTS.reduce((chain, name) => chain.then(() => new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = base + name;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`load ${name}`));
    document.head.append(s);
  })), Promise.resolve()).then(() => window.KissmarkExport).catch((e) => { libraryLoad = null; throw e; });
  return libraryLoad;
}

/**
 * Prints the export library's print HTML through WebView2 (its print dialog offers Save as PDF). The page goes into an
 * about:blank frame, which the shell's frame-src allows; its fonts are rewritten to the editor folder they live in.
 */
export function printHtml(html) {
  return new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    document.body.append(frame);
    const doc = frame.contentDocument;
    doc.open();
    doc.write(html.replace(/url\("(?![a-z]+:|\/)([^"]+\.woff2)"\)/g, 'url("editor/$1")'));
    doc.close();
    const win = frame.contentWindow;
    const opener = document.activeElement;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      frame.remove();
      if (opener?.isConnected) opener.focus();
      resolve();
    };
    win.addEventListener("afterprint", () => setTimeout(done, 0));
    // Load every font face first: `fonts.ready` alone can settle before layout has asked for the woff2 files.
    const faces = doc.fonts ? [...doc.fonts].map((f) => f.load().catch(() => {})) : [];
    Promise.all(faces).then(() => doc.fonts?.ready).then(() => {
      win.focus();
      win.print();
      // Chromium's print() returns once its dialog closes; afterprint may not fire when the user dismissed it.
      setTimeout(done, 0);
    });
  });
}

/**
 * @param {{ host: HTMLElement, notice(text: string, ok?: boolean): void, invoke?: (cmd: string, args?: object) => Promise<any> }} options
 * `host` (the shell's #app) is inert while the dialog is up.
 */
export function createExporter({ host, notice, invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args) }) {
  const mk = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; parent?.append(e); return e; };
  const el = mk("div", "");
  el.id = "export-dialog";
  el.hidden = true;
  const panel = mk("div", "km-dialog km-export", el);
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  const head = "export-dialog-title";
  let close = null;
  let busy = false;
  // Bumped whenever the dialog opens or closes: work started under an older run stops touching the dialog.
  let run = 0;
  const stale = (mine) => mine !== run;

  const http = (method, url, headers, body) => invoke("export_http", { method, url, headers, body: body ?? null });
  const secret = {
    get: (name) => invoke("export_secret_get", { name }),
    set: (name, value) => invoke("export_secret_set", { name, value }),
    delete: (name) => invoke("export_secret_delete", { name }),
  };
  const openLink = (url) => invoke("export_open_link", { url }).catch(() => notice(t("링크를 열지 못했습니다.")));

  function show(build) {
    const opener = el.hidden ? document.activeElement : null;
    panel.replaceChildren();
    build(panel);
    if (el.hidden) {
      const wasInert = host.inert;
      close = () => { close = null; el.hidden = true; host.inert = wasInert; if (opener?.isConnected) opener.focus(); };
      host.inert = true;
      el.hidden = false;
    }
    panel.querySelector("input, button")?.focus();
  }
  function finish() { run++; busy = false; close?.(); }

  const heading = (parent, text) => {
    const h = mk("h2", "", parent);
    h.id = head;
    h.textContent = text;
    panel.setAttribute("aria-labelledby", head);
    return h;
  };
  const para = (parent, text, cls = "") => { const p = mk("p", cls, parent); p.textContent = text; return p; };
  const actionButton = (parent, label, onClick, cls = "km-action") => {
    const b = mk("button", cls, parent);
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", onClick);
    return b;
  };
  const field = (parent, label, { type = "text", value = "", placeholder = "" } = {}) => {
    const wrap = mk("label", "km-export-field", parent);
    const caption = mk("span", "", wrap);
    caption.textContent = label;
    const input = mk("input", "", wrap);
    input.type = type;
    input.value = value;
    input.placeholder = placeholder;
    input.spellcheck = false;
    input.autocomplete = "off";
    return input;
  };
  const status = (parent) => { const p = mk("p", "km-export-status", parent); p.setAttribute("role", "status"); p.hidden = true; return p; };
  const setStatus = (p, text, error = false) => { p.hidden = !text; p.textContent = text ?? ""; p.classList.toggle("error", error); };

  /** The choice list. */
  function open(doc) {
    run++;
    busy = false;
    show((p) => {
      heading(p, t("내보내기"));
      para(p, doc.title);
      const list = mk("div", "km-export-choices", p);
      for (const choice of EXPORT_CHOICES) {
        actionButton(list, choice.label(), () => choose(choice.id, doc), "km-action km-export-choice");
      }
      const actions = mk("div", "km-dialog-actions", p);
      actionButton(actions, t("취소"), finish);
    });
  }

  async function choose(id, doc) {
    if (id === "notion") return notionForm(doc);
    if (id === "googleDrive") return googleForm(doc);
    finish();
    try {
      const lib = await loadExportLibrary();
      const out = lib.convert(id, doc.markdown, { title: doc.title });
      if (id === "pdf") { await printHtml(out.html); return; }
      const saved = await invoke("export_save", { fileName: out.fileName, extension: out.extension, filterName: FILTER_NAMES[id], base64: out.base64 });
      if (saved) notice(t("내보냈습니다: %@", saved), true);
    } catch (e) {
      console.error(e);
      notice(t("내보내지 못했습니다"));
    }
  }

  async function done(p, link) {
    p.replaceChildren();
    heading(p, t("내보냈습니다."));
    const actions = mk("div", "km-dialog-actions", p);
    if (link) actionButton(actions, t("열기"), () => openLink(link));
    actionButton(actions, t("닫기"), finish);
    actions.querySelector("button")?.focus();
  }

  // ---- Notion: the user's own internal integration token, and a page shared with that integration ----
  async function notionForm(doc) {
    const mine = run;
    const saved = await secret.get("notion.token").catch(() => null);
    if (stale(mine) || close === null) return; // closed while the token was read
    show((p) => {
      heading(p, t("Notion으로 내보내기"));
      para(p, t("Notion에서 내부 통합을 만들고, 내보낼 상위 페이지의 … 메뉴 › 연결에서 그 통합을 추가하세요. 토큰은 이 PC의 자격 증명 관리자에만 저장됩니다."));
      const token = field(p, t("통합 토큰"), { type: "password", placeholder: saved ? t("저장된 토큰 사용") : "ntn_…" });
      const page = field(p, t("상위 페이지 링크"), { value: localStorage.getItem(STORE.notionPage) ?? "", placeholder: "https://www.notion.so/…" });
      const line = status(p);
      const actions = mk("div", "km-dialog-actions", p);
      if (saved) actionButton(actions, t("저장된 토큰 지우기"), async () => {
        if (busy) return;
        await secret.delete("notion.token").catch(() => {});
        if (!stale(mine)) notionForm(doc);
      });
      actionButton(actions, t("취소"), finish);
      actionButton(actions, t("내보내기"), async () => {
        if (busy) return;
        busy = true;
        setStatus(line, t("내보내는 중…"));
        try {
          const typed = token.value.trim();
          const key = typed || saved;
          if (!key) throw new Error(t("먼저 로그인하세요."));
          localStorage.setItem(STORE.notionPage, page.value.trim());
          const lib = await loadExportLibrary();
          const plan = lib.notionRequest(doc.markdown, { title: doc.title, parentPageId: page.value.trim() });
          const headers = [["Authorization", `Bearer ${key}`], ["Notion-Version", NOTION_VERSION], ["Content-Type", "application/json"]];
          const created = await http("POST", "https://api.notion.com/v1/pages", headers, textBase64(JSON.stringify(plan.create)));
          if (created.status < 200 || created.status >= 300) throw new Error(replyError(created));
          // A typed token is kept only once Notion accepted it.
          if (typed) await secret.set("notion.token", typed).catch(() => {});
          const pageInfo = JSON.parse(created.body);
          for (const batch of plan.append) {
            const r = await http("PATCH", `https://api.notion.com/v1/blocks/${pageInfo.id}/children`, headers, textBase64(JSON.stringify({ children: batch })));
            if (r.status < 200 || r.status >= 300) throw new Error(replyError(r));
          }
          if (stale(mine)) return;
          busy = false;
          done(p, pageInfo.url);
        } catch (e) {
          if (stale(mine)) return;
          busy = false;
          setStatus(line, e?.message || t("내보내지 못했습니다"), true);
        }
      }, "km-action primary");
    });
  }

  // ---- Google Drive: OAuth device sign-in (drive.file scope), then a multipart upload converted to a Google Doc ----
  const googleClient = () => ({
    id: localStorage.getItem(STORE.googleId) || BUILD_GOOGLE_CLIENT.id,
    secret: localStorage.getItem(STORE.googleSecret) || BUILD_GOOGLE_CLIENT.secret,
  });
  const form = [["Content-Type", "application/x-www-form-urlencoded"]];

  async function googleToken() {
    const refresh = await secret.get("google.refreshToken");
    if (!refresh) return null;
    const c = googleClient();
    const r = await http("POST", "https://oauth2.googleapis.com/token", form,
      textBase64(formBody({ client_id: c.id, client_secret: c.secret, refresh_token: refresh, grant_type: "refresh_token" })));
    if (r.status === 400 || r.status === 401) { await secret.delete("google.refreshToken").catch(() => {}); return null; }
    if (r.status < 200 || r.status >= 300) throw new Error(replyError(r));
    return JSON.parse(r.body).access_token ?? null;
  }

  async function googleSignIn(p, line, mine) {
    const c = googleClient();
    if (!c.id) throw new Error(t("Google OAuth 클라이언트 ID가 없습니다."));
    const r = await http("POST", "https://oauth2.googleapis.com/device/code", form, textBase64(formBody({ client_id: c.id, scope: GOOGLE_SCOPE })));
    if (r.status < 200 || r.status >= 300) throw new Error(replyError(r));
    const code = JSON.parse(r.body);
    const url = code.verification_url || code.verification_uri;
    const box = mk("div", "km-export-code", p);
    para(box, t("브라우저에서 아래 코드를 입력하고 허용하세요."));
    const value = mk("strong", "", box);
    value.textContent = code.user_code;
    const row = mk("div", "km-dialog-actions", box);
    actionButton(row, t("복사"), () => navigator.clipboard.writeText(code.user_code).catch(() => {}));
    actionButton(row, t("브라우저 열기"), () => openLink(url));
    void openLink(url);
    setStatus(line, t("허용을 기다리는 중…"));
    let interval = Math.max(1, Number(code.interval) || 5);
    const deadline = Date.now() + (Number(code.expires_in) || 1800) * 1000;
    while (Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, interval * 1000));
      if (stale(mine)) return false;
      const poll = await http("POST", "https://oauth2.googleapis.com/token", form, textBase64(formBody({
        client_id: c.id, client_secret: c.secret, device_code: code.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      })));
      const step = googlePollStep(poll, interval);
      if (step.done) { await secret.set("google.refreshToken", step.done); box.remove(); return true; }
      if (step.error) throw new Error(step.error);
      interval = step.wait;
    }
    throw new Error(t("로그인 코드가 만료되었습니다. 다시 시도하세요."));
  }

  async function googleForm(doc) {
    const mine = run;
    const signedIn = !!(await secret.get("google.refreshToken").catch(() => null));
    if (stale(mine) || close === null) return; // closed while the sign-in state was read
    show((p) => {
      heading(p, t("Google 드라이브로 내보내기"));
      para(p, t("문서를 Google 문서로 변환해 내 드라이브에 올립니다. Kissmark는 자신이 만든 파일만 볼 수 있습니다."));
      let id = null;
      let sec = null;
      if (signedIn) {
        para(p, t("Google에 로그인되어 있습니다."));
      } else {
        para(p, t("Google Cloud에서 'TV 및 입력이 제한된 기기' 유형 OAuth 클라이언트를 만들고 Drive API를 켜세요."), "km-export-hint");
        id = field(p, t("클라이언트 ID"), { value: localStorage.getItem(STORE.googleId) ?? BUILD_GOOGLE_CLIENT.id });
        sec = field(p, t("클라이언트 보안 비밀"), { type: "password", value: localStorage.getItem(STORE.googleSecret) ?? "" });
      }
      const line = status(p);
      const actions = mk("div", "km-dialog-actions", p);
      if (signedIn) actionButton(actions, t("로그아웃"), async () => {
        if (busy) return;
        await secret.delete("google.refreshToken").catch(() => {});
        if (!stale(mine)) googleForm(doc);
      });
      actionButton(actions, t("취소"), finish);
      actionButton(actions, t("내보내기"), async () => {
        if (busy) return;
        busy = true;
        try {
          if (id) localStorage.setItem(STORE.googleId, id.value.trim());
          if (sec) localStorage.setItem(STORE.googleSecret, sec.value.trim());
          setStatus(line, t("내보내는 중…"));
          let token = await googleToken();
          if (!token) {
            if (!(await googleSignIn(p, line, mine))) return;
            token = await googleToken();
            if (!token) throw new Error(t("먼저 로그인하세요."));
          }
          if (stale(mine)) return;
          setStatus(line, t("내보내는 중…"));
          const lib = await loadExportLibrary();
          const upload = lib.driveUpload(doc.markdown, { title: doc.title });
          const r = await http("POST", "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink",
            [["Authorization", `Bearer ${token}`], ["Content-Type", upload.contentType]], upload.base64);
          if (r.status < 200 || r.status >= 300) throw new Error(replyError(r));
          if (stale(mine)) return;
          busy = false;
          done(p, JSON.parse(r.body).webViewLink);
        } catch (e) {
          if (stale(mine)) return;
          busy = false;
          setStatus(line, e?.message || t("내보내지 못했습니다"), true);
        }
      }, "km-action primary");
    });
  }

  return {
    el,
    open,
    get isOpen() { return close !== null; },
    /** The shell's key handler hands every key to this while the dialog is up. */
    handleKey(e) {
      if (e.key === "Enter" && !e.isComposing && e.target?.tagName === "INPUT") {
        e.preventDefault();
        panel.querySelector(".km-action.primary")?.click();
        return;
      }
      if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); finish(); return; }
      if (e.key !== "Tab") return;
      const items = [...panel.querySelectorAll("input, button")].filter((n) => !n.disabled);
      if (!items.length) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement);
      items[(at + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    },
  };
}
