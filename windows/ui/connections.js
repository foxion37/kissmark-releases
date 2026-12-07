import { discoverConnectionClients, listConnectionInstances, probeConnectionInstance } from "./ipc.js";
import { t } from "./i18n.js";

// Mac refresh interval and the Windows broker's proof lifetime, respectively.
const REFRESH_MS = 5_000;
const FRESH_MS = 15_000;
const CLIENTS = { "claude-code": "Claude Code", codex: "Codex", omp: "OMP" };
const NAMES = new Map([
  ["claude code", "claude-code"], ["claude-code", "claude-code"],
  ["codex", "codex"], ["codex-cli", "codex"], ["openai codex", "codex"], ["codex-mcp-client", "codex"],
  ["omp", "omp"], ["oh-my-pi", "omp"], ["omp-coding-agent", "omp"],
]);
const STATE = {
  connected: () => t("연결됨"), disconnected: () => t("연결 끊김"), needsProbe: () => t("연결 확인 필요"),
  running: () => t("실행 중"), needsSessionCheck: () => t("실행 세션 확인 필요"), unavailable: () => t("확인 불가"),
};
const PROVIDER = {
  available: () => t("검색 완료"), unsupported: () => t("실행 세션 검색 미지원"),
  unavailable: () => t("설치 여부 확인 필요"), failed: () => t("검색 실패"),
};
const REASON = {
  unavailable: () => t("실행 파일이나 로컬 서버를 찾을 수 없습니다."),
  unsupported: () => t("이 Windows 클라이언트의 실행 세션 조회를 지원하지 않습니다."),
  unsafeEndpoint: () => t("로컬 검색 연결의 소유자나 접근 권한을 확인할 수 없습니다."),
  malformed: () => t("검색 결과 형식을 확인할 수 없습니다."), oversized: () => t("검색 결과가 허용 크기를 초과했습니다."),
  timeout: () => t("검색 응답 시간이 초과됐습니다."), clientFailed: () => t("에이전트의 검색 명령이 실패했습니다."),
  accessDenied: () => t("클라이언트 경로에 접근할 권한이 없습니다."),
  busy: () => t("다른 확인 요청이 진행 중입니다. 잠시 후 다시 시도하세요."),
  unknownInstance: () => t("MCP 인스턴스를 더 이상 찾을 수 없습니다."), disconnected: () => t("MCP 연결이 종료됐습니다."),
  timedOut: () => t("MCP 연결 확인 시간이 초과됐습니다."), peerUnconfirmed: () => t("MCP 세션의 응답을 확인하지 못했습니다."),
  pipeUnavailable: () => t("MCP 통신 연결을 사용할 수 없습니다."),
};
const reasonText = (reason) => Object.hasOwn(REASON, reason) ? REASON[reason]() : t("확인 불가");
const selectionKey = ({ client, profile }) => profile ? `${client}:${profile}` : client;
const orderSelections = (entries) => entries.sort((a, b) => selectionKey(a).localeCompare(selectionKey(b)));
const selectionTitle = ({ client, profile }) => profile ? `${CLIENTS[client]} (${profile})` : CLIENTS[client];

export function applySelection(entries, { client, profile }, selected) {
  const key = selectionKey({ client, profile });
  const index = entries.findIndex((entry) => selectionKey(entry) === key);
  if (selected === (index >= 0)) return entries;
  const updated = entries.slice();
  if (selected) {
    updated.push(profile ? { client, profile } : { client });
    orderSelections(updated);
  } else updated.splice(index, 1);
  return updated;
}

export const instanceClient = (name) => NAMES.get(name.trim().toLowerCase());

export function recordProbe(proofs, id, result, now) {
  if (result?.instance?.id === id && result.reason === null && result.instance.state === "connected") {
    proofs.set(id, now);
  } else if (result?.reason !== "busy") proofs.delete(id);
}

export function instanceState(instance, proofs, now) {
  if (instance.state === "disconnected") return "disconnected";
  const at = proofs.get(instance.id);
  if (instance.state === "connected" && at !== undefined && now - at < FRESH_MS) return "connected";
  return "needsProbe";
}

export function selectionState(states, provider, discoveryFresh, wasConnected) {
  if (states.includes("connected")) return "connected";
  if (states.includes("needsProbe")) return "needsProbe";
  if (states.includes("disconnected") || wasConnected) return "disconnected";
  if (provider?.status !== "available") return "unavailable";
  return discoveryFresh && provider.sessions.length ? "running" : "needsSessionCheck";
}

// Windows Terminal / PowerShell. Single-quoted arguments prevent variable and command expansion.
const quote = (value) => `'${value.replace(/['\u2018-\u201b]/g, (char) => char + char)}'`;
const absoluteWindowsPath = (value) => typeof value === "string" && /^(?:[a-z]:[\\/]|\\\\)/i.test(value) && !/[\x00-\x1f"]/u.test(value);

export function installCommand(helper, { client, profile }, scope, project) {
  if (!absoluteWindowsPath(helper) || !Object.hasOwn(CLIENTS, client)) return null;
  const command = `& ${quote(helper)} install --client ${client} --scope ${scope}`;
  if (scope === "project") return absoluteWindowsPath(project) ? `${command} --project ${quote(project)}` : null;
  if (scope !== "user") return null;
  if (client !== "omp" || !profile) return command;
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) && !profile.endsWith(".")
    ? `${command} --profile ${quote(profile)}` : null;
}

export function connectionText(element, ...pieces) {
  element.textContent = pieces.join(" ");
  return element;
}

function focusTarget(container, key) {
  return [...container.querySelectorAll("[data-connection-focus]:not(:disabled)")]
    .find((control) => control.dataset.connectionFocus === key);
}

function replaceKeepingFocus(container, children, fallback) {
  const active = container.ownerDocument.activeElement;
  const key = container.contains(active) && active.dataset.connectionFocus;
  container.replaceChildren(...children);
  if (key && container.ownerDocument.activeElement !== active) {
    (focusTarget(container, key) ?? fallback)?.focus({ preventScroll: true });
  }
}

export function createConnectionsTab({ h, group, row, call }) {
  const button = (label, onclick, attrs) => h("button", { type: "button", onclick, ...attrs }, label);
  const caption = (body, attrs) => h("p", { class: "foot", ...attrs }, body);
  const value = (label, text) => h("div", { class: "row km-connection-value" }, h("span", {}, label),
    connectionText(h("span", { class: "val" }), text));
  const sectionHeading = (label) => h("h3", {}, label);

  let entries = [];
  let providers = [];
  let instances = [];
  let discoveredAt = -Infinity;
  let selectionsLoaded = false;
  let selectionError = "";
  let listError = "";
  let searchError = "";
  let saving = false;
  let searching = false;
  let refreshing = false;
  let disposed = false;
  let listAvailable = false;
  let timer;
  let visibilityCheck = 0;
  const proofs = new Map();
  const reasons = new Map();
  const verified = new Set();
  const views = new Map();

  function sheet(name, title, ...contents) {
    const id = `km-connections-${name}-title`;
    const dialog = h("dialog", { class: "km-connections-sheet", "aria-labelledby": id, "data-connections-dialog": name },
      h("header", {}, h("h2", { id }, title), button(t("닫기"), () => dialog.close(), { "data-connections-close": true })),
      h("div", { class: "km-connections-sheet-body" }, ...contents));
    return dialog;
  }

  const searchResults = h("div", { class: "km-connections-stack" });
  const searchMessage = caption("", { role: "status" });
  const searchAgain = button(t("다시 검색"), () => void search());
  const searchSheet = sheet("search", t("연결 검색"),
    group(null, [h("div", { class: "row" }, searchMessage, searchAgain)]), searchResults);

  const installClient = h("select", { "data-connection-install-client": true },
    Object.entries(CLIENTS).map(([client, label]) => h("option", { value: client }, t(label))));
  const installScope = h("select", { "data-connection-install-scope": true },
    h("option", { value: "user" }, t("사용자 공통 (global)")), h("option", { value: "project" }, t("특정 프로젝트")));
  const installProfile = h("input", { type: "text", maxLength: 64, spellcheck: false });
  const profileRow = row(t("OMP 프로필 (선택)"), installProfile);
  const projectLabel = h("span", { class: "val" });
  const projectButton = button(t("프로젝트 선택…"), async () => {
    projectButton.disabled = true;
    try {
      const selected = await call("pick_connection_project", { title: t("프로젝트 선택…") });
      if (selected) { project = selected; updateCommand(); }
    } catch {
      installFeedback.textContent = t("프로젝트 폴더를 선택하지 못했습니다.");
    } finally { projectButton.disabled = false; }
  });
  const projectRow = h("div", { class: "row km-connection-value" }, h("span", {}, t("프로젝트")),
    h("div", { class: "ctl" }, projectLabel, projectButton));
  const commandEl = h("code", { "data-connection-command": true });
  const installFeedback = caption("", { role: "status" });
  const copy = button(t("명령 복사"), async () => {
    const current = command;
    try {
      await navigator.clipboard.writeText(current);
      if (command === current) copy.textContent = t("복사됨");
    } catch {
      if (command === current) installFeedback.textContent = t("명령을 복사하지 못했습니다.");
    }
  }, { "data-connection-copy": true });
  const installSheet = sheet("install", t("CLI 설치"), group(null, [
    row(t("에이전트"), installClient), row(t("등록 범위"), installScope), projectRow, profileRow,
  ], t("선택한 에이전트의 kissmark 항목만 등록합니다.")),
  group(t("PowerShell에서 직접 실행"), [
    h("div", { class: "row km-connection-command" }, commandEl, installFeedback, copy),
  ], t("복사한 명령을 PowerShell에서 실행한 뒤 등록 내용을 확인하고 승인하세요.")));

  let helperPath;
  let helperLoading = false;
  let project = null;
  let command = null;
  function updateCommand() {
    const scope = installScope.value;
    const client = installClient.value;
    projectRow.hidden = scope !== "project";
    profileRow.hidden = client !== "omp" || scope !== "user";
    connectionText(projectLabel, project ?? t("선택 필요"));
    command = installCommand(helperPath, { client, profile: installProfile.value }, scope, project);
    connectionText(commandEl, command ?? "");
    commandEl.hidden = !command;
    copy.disabled = !command;
    copy.textContent = t("명령 복사");
    installFeedback.textContent = command ? ""
      : helperLoading ? t("MCP 도우미를 확인하는 중…")
      : !helperPath ? t("설치된 Kissmark MCP 도우미를 찾을 수 없습니다.")
      : scope === "project" ? t("프로젝트 폴더를 선택하세요.")
      : t("유효한 OMP 프로필 이름을 입력하세요.");
  }
  installClient.addEventListener("change", updateCommand);
  installScope.addEventListener("change", updateCommand);
  installProfile.addEventListener("input", updateCommand);
  async function openInstall(entry = { client: "claude-code" }) {
    installClient.value = entry.client;
    installScope.value = "user";
    installProfile.value = entry.profile ?? "";
    project = null;
    helperPath = null;
    helperLoading = true;
    updateCommand();
    installSheet.showModal();
    try { helperPath = await call("connection_helper_path"); }
    catch { helperPath = null; }
    finally { helperLoading = false; updateCommand(); }
  }

  let removing;
  const removeSheet = sheet("remove", t("연결 목록에서 제거할까요?"),
    caption(t("제거는 이 PC의 연결 목록에만 적용됩니다.")),
    h("div", { class: "ctl" }, button(t("목록에서 제거"), () => {
      const entry = removing;
      removeSheet.close();
      void setSelection(entry, false);
    }, { "data-connection-confirm": true })));

  const empty = h("div", { class: "km-connections-empty" }, h("strong", {}, t("추가한 연결이 없습니다.")),
    caption(t("이 PC에서 검색한 후보를 직접 추가하세요.")));
  const managed = h("div", { class: "km-connections-stack" });
  const diagnosticsBody = h("div", { class: "rows inner" });
  const diagnostics = h("details", { class: "acc" }, h("summary", {}, t("진단")), diagnosticsBody);
  const error = caption("", { class: "foot err", role: "status" });
  const retry = button(t("다시 불러오기"), () => void loadSelections());
  retry.hidden = true;
  const searchButton = button(t("연결 검색"), () => {
    searchSheet.showModal();
    void search();
  }, { "data-connections-search": true });
  const element = h("div", { class: "km-connections km-connections-stack" },
    group(null, [h("div", { class: "row km-connections-actions" }, empty, h("div", { class: "ctl" }, searchButton,
      button(t("CLI 설치"), () => void openInstall(), { "data-connections-install": true })))]),
    h("div", { class: "ctl km-connections-error" }, error, retry), managed, group(null, [diagnostics]),
    searchSheet, installSheet, removeSheet);

  function showErrors() {
    error.textContent = selectionError;
    retry.hidden = selectionsLoaded || !selectionError;
    searchMessage.textContent = selectionError || searchError || (searching ? t("검색 중입니다…") : "");
  }

  function providerRows() {
    return providers.map((provider) => value(t(CLIENTS[provider.client]),
      [PROVIDER[provider.status](), provider.reason && reasonText(provider.reason)].filter(Boolean).join(" / ")));
  }

  function renderSearch() {
    searchAgain.disabled = searching;
    showErrors();
    const candidate = (entry, runtime, source, metadata) => {
      const key = selectionKey(entry);
      const added = entries.some((saved) => selectionKey(saved) === key);
      return h("div", { class: "row km-connection-candidate" },
        h("div", { class: "km-connection-name" }, connectionText(h("span"), selectionTitle(entry)),
          metadata && connectionText(caption(""), metadata)),
        h("div", { class: "ctl" }, h("span", { class: "val" }, runtime),
          button(added ? t("추가됨") : t("추가"), () => void setSelection(entry, true),
            { disabled: added || saving || !selectionsLoaded, "data-connection-add": key,
              "data-connection-focus": JSON.stringify([key, source]) })));
    };
    const live = providers.flatMap(({ client, sessions }) => sessions.map((session) =>
      candidate({ client }, t("실행 중"), [session.instance, session.session], session.session ?? session.instance)));
    const installed = providers.filter(({ installed }) => installed).map(({ client }) => candidate({ client }, t("설치됨"), "installed"));
    const discoveredClients = new Set(providers.filter(({ installed, sessions }) => installed || sessions.length).map(({ client }) => client));
    const transportClients = new Map();
    for (const instance of instances) {
      const client = instanceClient(instance.clientName);
      if (client && instance.state !== "disconnected" && !discoveredClients.has(client)) transportClients.set(client, instance);
    }
    const transports = [...transportClients].map(([client, instance]) => candidate({ client }, STATE.needsProbe(), "transport",
      t("MCP 인스턴스 %@", instance.id.slice(0, 8))));
    replaceKeepingFocus(searchResults, [
      group(t("실행 중이거나 로드된 후보"), live.length ? live : [h("div", { class: "row" },
        searching ? t("검색 중입니다…") : t("확인된 후보가 없습니다."))]),
      group(t("설치된 도구"), installed.length ? installed : [h("div", { class: "row" },
        searching ? t("검색 중입니다…") : t("확인된 후보가 없습니다."))]),
      ...(transports.length ? [group(t("MCP 연결"), transports)] : []),
      ...(providers.length ? [group(t("검색 범위"), providerRows())] : [])],
    searchAgain.disabled ? searchSheet.querySelector("[data-connections-close]") : searchAgain);
  }

  function renderDiagnostics() {
    diagnosticsBody.replaceChildren(value(t("연결 확인"), listError || (listAvailable ? t("응답 확인됨") : t("확인 필요"))),
      ...(searchError ? [value(t("연결 검색"), searchError)] : providerRows()));
  }

  function createEntry(entry) {
    const key = selectionKey(entry);
    const state = h("span", { class: "val" });
    const body = h("div", { class: "rows inner km-connection-details" });
    const summary = h("summary", { "data-connection-focus": `summary:${key}` }, h("span", { class: "km-connection-summary" },
      connectionText(h("span"), selectionTitle(entry)), state));
    const details = h("details", { class: "acc", "data-connection-client": key }, summary, body);
    const actions = h("div", { class: "row" }, button(t("CLI 설치 안내…"), () => void openInstall(entry),
      { "data-connection-focus": `install:${key}` }),
      button(t("목록에서 제거…"), () => { removing = entry; removeSheet.showModal(); },
        { "data-connection-remove": key, "data-connection-focus": `remove:${key}` }));
    let previous;
    return {
      node: group(null, [details]),
      update(provider, matched, now) {
        const shown = matched.map((instance) => ({ ...instance, display: instanceState(instance, proofs, now), reason: reasons.get(instance.id) }));
        if (shown.some(({ display }) => display === "connected")) verified.add(key);
        const status = listAvailable
          ? selectionState(shown.map(({ display }) => display), provider, now - discoveredAt < FRESH_MS, verified.has(key))
          : "unavailable";
        if (state.dataset.connectionState !== status) {
          state.dataset.connectionState = status;
          state.textContent = STATE[status]();
        }
        const next = JSON.stringify([shown, provider]);
        if (next === previous) return;
        previous = next;
        const transports = shown.flatMap((item) => [
          h("div", { class: "row km-connection-value" }, h("span", {}, t("MCP 인스턴스 %@", item.id.slice(0, 8))),
            h("div", { class: "ctl" }, h("span", { class: "val" }, STATE[item.display]()),
              button(t("연결 확인"), () => void refresh(), { disabled: refreshing || item.display === "disconnected",
                "data-connection-probe": item.id, "data-connection-probe-state": item.display,
                "data-connection-focus": `probe:${key}:${item.id}` }))),
          item.workingDirectory ? value(t("작업 폴더"), item.workingDirectory) : null,
          item.reason && value(t("진단"), reasonText(item.reason)),
        ]);
        const sessions = provider?.sessions.map((session) => value(t("발견한 실행 인스턴스"), session.session ?? session.instance)) ?? [];
        replaceKeepingFocus(body, [sectionHeading(t("MCP 연결")),
          ...(transports.length ? transports : [h("div", { class: "row" }, caption(t("응답을 확인한 MCP 연결이 없습니다.")))]),
          ...(sessions.length ? [sectionHeading(t("검색에서 발견한 실행 세션")), ...sessions] : []),
          provider?.reason && value(t("진단"), reasonText(provider.reason)), actions].filter(Boolean), summary);
      },
    };
  }

  function renderManaged() {
    empty.hidden = !selectionsLoaded || entries.length > 0;
    const now = performance.now();
    for (const entry of entries) {
      const key = selectionKey(entry);
      if (!views.has(key)) views.set(key, createEntry(entry));
      const matched = instances.filter(({ clientName }) => instanceClient(clientName) === entry.client);
      const provider = providers.find(({ client }) => client === entry.client);
      views.get(key).update(provider && entry.profile ? { ...provider, sessions: [] } : provider, matched, now);
    }
    const keys = new Set(entries.map(selectionKey));
    for (const key of views.keys()) {
      if (keys.has(key)) continue;
      views.delete(key);
      verified.delete(key);
    }
    const nodes = entries.map((entry) => views.get(selectionKey(entry)).node);
    if (nodes.length !== managed.childElementCount || nodes.some((node, index) => node !== managed.children[index])) {
      replaceKeepingFocus(managed, nodes, searchButton);
    }
  }

  async function setSelection(entry, selected) {
    if (saving || !selectionsLoaded || applySelection(entries, entry, selected) === entries) return;
    saving = true;
    selectionError = "";
    showErrors();
    try { entries = orderSelections(await call("set_connection_selection", { entry, selected })); }
    catch { selectionError = t("이 PC의 연결 목록을 저장하지 못했습니다."); }
    finally { saving = false; }
    if (disposed) return;
    showErrors();
    renderManaged();
    if (searchSheet.open) renderSearch();
    void syncPolling();
  }

  async function loadSelections() {
    retry.disabled = true;
    try {
      entries = orderSelections(await call("load_connection_selections"));
      selectionsLoaded = true;
      selectionError = "";
    } catch { selectionError = t("이 PC의 연결 목록을 불러오지 못했습니다."); }
    finally { retry.disabled = false; }
    if (disposed) return;
    showErrors();
    renderManaged();
    if (searchSheet.open) renderSearch();
    void syncPolling();
  }

  async function search() {
    if (searching) return;
    searching = true;
    searchError = "";
    renderSearch();
    try {
      providers = await discoverConnectionClients();
      discoveredAt = performance.now();
    } catch (reason) { searchError = reasonText(reason); }
    finally { searching = false; }
    if (disposed) return;
    renderSearch();
    renderManaged();
    renderDiagnostics();
  }

  function stopPolling() {
    clearInterval(timer);
    timer = undefined;
  }

  async function syncPolling() {
    const check = ++visibilityCheck;
    if (disposed || document.hidden) { stopPolling(); return; }
    if (!selectionsLoaded) return;
    let visible;
    try {
      const settingsWindow = window.__TAURI__.window.getCurrentWindow();
      visible = await settingsWindow.isVisible() && !(await settingsWindow.isMinimized());
    } catch {
      visible = false;
    }
    if (disposed || check !== visibilityCheck) return;
    if (!visible || document.hidden) { stopPolling(); return; }
    timer ??= setInterval(syncPolling, REFRESH_MS);
    void refresh();
  }

  function syncProbeButtons() {
    for (const control of managed.querySelectorAll("[data-connection-probe]")) {
      control.disabled = refreshing || control.dataset.connectionProbeState === "disconnected";
    }
  }

  async function refresh() {
    if (disposed || refreshing || timer === undefined || document.hidden) return;
    refreshing = true;
    const active = document.activeElement;
    const activeProbe = managed.contains(active) && active.hasAttribute("data-connection-probe");
    const activeRow = activeProbe ? active.closest("details") : null;
    const summary = activeRow?.querySelector("summary");
    summary?.focus({ preventScroll: true });
    syncProbeButtons();
    try {
      instances = await listConnectionInstances();
      if (disposed || timer === undefined || document.hidden) return;
      listAvailable = true;
      listError = "";
      const clients = new Set(entries.map(({ client }) => client));
      const active = new Set(instances.filter(({ clientName, state }) => state !== "disconnected"
        && clients.has(instanceClient(clientName))).map(({ id }) => id));
      for (const id of proofs.keys()) if (!active.has(id)) proofs.delete(id);
      for (const id of reasons.keys()) if (!instances.some((instance) => instance.id === id)) reasons.delete(id);
      renderManaged();
      const updates = await Promise.all([...active].map(async (id) => {
        const result = await probeConnectionInstance(id).catch((reason) => ({ reason }));
        recordProbe(proofs, id, result, performance.now());
        if (result.reason) reasons.set(id, result.reason);
        else reasons.delete(id);
        return [id, result];
      }));
      const byId = new Map(updates);
      instances = instances.flatMap((item) => {
        const result = byId.get(item.id);
        if (result?.reason === "unknownInstance") return [];
        return [result?.instance?.id === item.id ? result.instance : item];
      });
    } catch {
      listAvailable = false;
      listError = t("MCP 인스턴스를 확인할 수 없습니다.");
      instances = [];
      proofs.clear();
    } finally {
      refreshing = false;
      if (!disposed) {
        renderManaged();
        renderDiagnostics();
        syncProbeButtons();
        if (summary && document.activeElement === summary && timer !== undefined) {
          focusTarget(activeRow, active.dataset.connectionFocus)?.focus({ preventScroll: true });
        }
      }
    }
  }

  window.addEventListener("focus", syncPolling);
  document.addEventListener("visibilitychange", syncPolling);
  void loadSelections();
  return {
    element,
    dispose() {
      disposed = true;
      stopPolling();
      window.removeEventListener("focus", syncPolling);
      document.removeEventListener("visibilitychange", syncPolling);
    },
  };
}
