// Notice text and timing that main.js wires to #notice. No DOM: node can import this file.
import { t } from "./i18n.js";

/** How long a success notice stays up; the update notice passes its own, longer time. */
export const NOTICE_HIDE_MS = 5000;

/** Why a rename failed, from the IPC error code. An unknown code gets the general file hint. */
export function renameErrorText(code) {
  switch (code) {
    case "invalidName": return t("문서 이름을 다시 확인하세요.");
    case "destinationExists": return t("같은 이름의 문서가 이미 있습니다.");
    case "notFound": return t("문서를 찾을 수 없습니다.");
    case "changedExternally": return t("문서가 Kissmark 밖에서 바뀌었습니다.");
    default: return t("파일이 읽기 전용이거나 다른 프로그램이 사용 중일 수 있습니다.");
  }
}

/**
 * Hides a success notice after `ms`. While `isHeld()` is true (the pointer is over the notice or the focus is in it)
 * the notice stays and the timer runs again. `arm(0)` or `cancel()` stops it: an error notice stays until dismissed.
 * @param {{ hide(): void, isHeld(): boolean, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} d
 * @returns {{ arm(ms: number): void, cancel(): void }}
 */
export function createNoticeTimer({ hide, isHeld, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  function cancel() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }
  function arm(ms) {
    cancel();
    if (!(ms > 0)) return;
    timer = setTimer(() => {
      timer = null;
      if (isHeld()) arm(ms);
      else hide();
    }, ms);
  }
  return { arm, cancel };
}
