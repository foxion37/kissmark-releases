import { t } from "./i18n.js";

const LATEST_RELEASE_API = "https://api.github.com/repos/foxion37/kissmark-releases/releases/latest";
const MAX_VERSION_PART = 9223372036854775807n;
export const newVersionText = (version) => t("새 버전 %@", version);
export const openReleaseFailedText = () => t("릴리스 페이지를 열지 못했습니다.");

const withoutV = (version) => version.replace(/^[vV]/, "");

// Match KissmarkVersionOrdering: skip empty parts, read leading numbers, and zero-pad.
function versionParts(version) {
  return withoutV(version).split(".").filter(Boolean).map((part) => {
    const digits = part.match(/^\p{Number}+/u)?.[0];
    if (!digits || !/^\d+$/.test(digits)) return 0n;
    const value = BigInt(digits);
    return value <= MAX_VERSION_PART ? value : 0n;
  });
}

export function compareVersions(candidate, current) {
  const left = versionParts(candidate);
  const right = versionParts(current);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const a = left[i] ?? 0n;
    const b = right[i] ?? 0n;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

export async function checkForUpdate(current, enabled, request = globalThis.fetch) {
  if (enabled === false) return null;
  if (!current) return { message: t("업데이트를 확인하지 못했습니다.") };
  try {
    const response = await request(LATEST_RELEASE_API, {
      headers: { Accept: "application/vnd.github+json" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404) return { message: t("게시된 버전이 없습니다.") };
    if (response.ok) {
      const { tag_name: tag } = await response.json();
      if (typeof tag === "string" && tag) {
        const latest = withoutV(tag);
        return compareVersions(tag, current) > 0 ? { latest } : {};
      }
    }
  } catch {
    // The settings status is the only surface for a failed network check.
  }
  return { message: t("업데이트를 확인하지 못했습니다.") };
}

// Share this run's status between the two local app windows, including late-opened Settings.
export function createUpdateChecker(onStatus) {
  const channel = new BroadcastChannel("kissmark-updates");
  let status = {};
  const receive = (next) => {
    status = next;
    onStatus?.(next);
  };
  channel.onmessage = ({ data }) => {
    if (data === "status") channel.postMessage(status);
    else receive(data);
  };
  if (onStatus) channel.postMessage("status");
  const publish = (next) => {
    receive(next);
    channel.postMessage(next);
  };
  return async (current, enabled) => {
    if (enabled === false || status.checking) return null;
    publish({ checking: true });
    const result = await checkForUpdate(current, enabled);
    publish(result);
    return result;
  };
}

export function openReleasePage() {
  return window.__TAURI__.core.invoke("open_release_page");
}
