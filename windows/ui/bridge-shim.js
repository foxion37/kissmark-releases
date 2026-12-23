// Runs inside the editor frame before editor.bundle.js. It gives the unchanged
// bundle the WebKit contract it expects, backed by plain same-origin calls into
// the shell (parent). Synchronous on purpose: setMode("read") posts its final
// change before it returns, and the shell must see it by then.
(() => {
  const boot = parent.__kissmarkBoot ?? {};
  window.__KISSMARK_INITIAL_MODE__ = boot.mode === "read" ? "read" : "edit";
  window.__KISSMARK_INITIAL_VIEW__ = boot.viewMode === "source" ? "source" : "render";
  window.__KISSMARK_INITIAL_MARKDOWN__ = typeof boot.text === "string" ? boot.text : "";
  const { language = "ko", t = (key) => key } = parent.__kissmarkLocalization ?? {};
  // Same keys as DocumentUILocalization.swift, including the editor's raw format strings.
  const keys = [
    "문서 읽기", "문서 편집", "원문",
    "문서 정보", "폴더", "수정일", "생성일", "선택한 폴더",
    "검토", "검토 완료됨", "검토할 포인트가 없습니다.", "검토 완료", "코멘트 (선택)",
    "남은 %lld개 포함 검토 완료", "에이전트가 확인을 요청한 곳입니다.", "Kissmark가 고른 확인할 곳입니다.",
    "에이전트가 확인을 요청한 곳과, 지난 검토 완료 뒤 바뀐 문단입니다.",
    "확인한 항목을 체크하면 에이전트가 체크와 코멘트를 읽을 수 있습니다.",
    "검토 완료는 남은 항목까지 모두 체크하고, 지금 내용을 다음 비교의 기준으로 저장합니다.",
    "모두 확인했습니다. 검토 완료를 누르면 지금 내용이 다음 비교의 기준이 됩니다.",
    "에이전트", "결정", "경고", "실패", "다음", "할 일", "검토 후 변경",
    "내 코멘트", "삭제", "해결로 표시", "해결됨", "다시 열기", "에이전트가 기다리는 중", "코멘트", "코멘트 남기기", "본문을 골라 코멘트를 남길 수 있습니다.",
    "지난번 본 뒤 바뀐 곳 %lld개", "본 것으로 표시",
    "바뀐 부분을 표시했습니다. 본 것으로 표시하면 다음부터 지금 내용과 비교합니다.",
    "블록 전환", "블록 검색", "전환",
    "텍스트", "제목 1", "제목 2", "제목 3", "제목 4", "제목 5",
    "할 일 목록", "글머리 기호 목록", "번호 매기기 목록", "인용", "콜아웃",
    "구분선", "목록", "고급", "코드 블록", "표",
    "내용을 입력하세요…", "링크를 붙여넣으세요…",
    "굵게", "기울임", "취소선", "코드", "링크",
    "언어 검색", "복사", "복사됨", "결과 없음",
    "미리보기", "코드 펼치기", "코드 접기",
  ];
  window.__KISSMARK_UI__ = { language, messages: Object.fromEntries(keys.map((key) => [key, t(key)])) };
  document.documentElement.lang = language;
  window.webkit = {
    messageHandlers: {
      kissmark: {
        postMessage: (m) => {
          try { parent.__kissmarkReceive(m); } catch (e) { console.error(e); }
        },
      },
    },
  };
  // A link press must never navigate the frame (EditorNavigationPolicy on the Mac).
  const stop = (e) => { if (e.target instanceof Element && e.target.closest("a[href]")) e.preventDefault(); };
  addEventListener("click", stop, true);
  addEventListener("auxclick", stop, true);
  // The default menu only where copy and paste need it.
  // Elsewhere it would offer Back and Refresh, which reload the shell and drop a Draft.
  addEventListener("contextmenu", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    const editable = t && (t.isContentEditable || t.closest("input, textarea"));
    if (!editable && getSelection().isCollapsed) e.preventDefault();
  }, true);
})();
