# Kissmark 2.3.50 (66)

## 한국어

다른 앱에서 끌어온 글을 놓을 때, 놓은 자리에 따라 아무 표시 없이 들어가지 않던 문제를 고쳤습니다.

- **코드 블록 주변:** 편집 모드에서 코드 블록의 도구 줄이나 줄 번호에 글을 놓으면 아무것도 들어가지 않았습니다. 이제 그 코드 블록 안에 들어갑니다.
- **글 아래 빈 곳과 옆 여백:** 글 아래 빈 곳에 놓으면 문서 끝에, 글 옆 여백에 놓으면 가장 가까운 줄에 들어갑니다.
- **그대로인 것:** 원래 문서나 끌어온 앱의 글이 바뀌거나 사라지는 문제는 아니었습니다. 파일을 끌어 놓는 동작과 문서 안에서 글을 옮기는 동작은 바뀌지 않았습니다.
- **Mac용 Word:** 2.3.49에서도 Word의 글이 가끔 들어가지 않았습니다. 이 문제가 원인 가운데 하나일 수 있지만 확정하지는 못했습니다. 글이 들어가지 않으면 다시 끌어 놓거나 복사해서 붙여 넣으세요.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes text dragged from another app being silently refused, depending on where it was dropped.

- **Around a code block:** in Edit Mode, dropping text on a code block's toolbar or line numbers inserted nothing. It now goes into that code block.
- **Empty space below the text and side margins:** a drop below the text goes to the end of the document, and a drop beside the text goes to the nearest line.
- **What stays the same:** the problem did not change or remove anything in your document or in the other app. Dropping files and moving text within a document work as before.
- **Word for Mac:** text dragged from Word still sometimes failed to arrive in 2.3.49. This problem may be one of the reasons, but that is not confirmed. If the text does not appear, drag it again or copy and paste it.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.49 (65)

## 한국어

Mac용 Microsoft Word에서 끌어 놓은 글이 문서에 들어가지 않던 문제를 고쳤습니다.

- **Word에서 끌어 놓기 (Mac):** 편집 모드에서 Word의 글을 끌어다 놓으면 아무것도 들어가지 않았습니다. 이제 본문과 코드 블록에 모두 들어갑니다. 원래 문서와 Word의 글이 바뀌거나 사라지는 문제는 아니었습니다.
- **들어가지 않을 때:** Mac이 몹시 느린 상태에서 시험했을 때 macOS가 끌어 놓기를 취소한 경우가 있었습니다. 글이 들어가지 않았다면 다시 끌어 놓거나 복사해서 붙여 넣으세요.
- **Windows:** 앱의 동작은 2.3.48과 같습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes text dragged from Microsoft Word on a Mac not reaching the document.

- **Dragging from Word (Mac):** in Edit Mode, dropping text dragged from Word inserted nothing. It now goes into both body text and code blocks. The problem did not change or remove anything in your document or in Word.
- **If nothing is inserted:** while testing on a Mac under very heavy load, macOS sometimes cancelled the drag. If the text does not appear, drag it again or copy and paste it.
- **Windows:** the app behaves the same as 2.3.48.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.48 (64)

## 한국어

다른 앱에서 코드 블록으로 끌어다 놓은 글이 저장되지 않던 문제를 고쳤습니다.

- **코드 블록에 끌어 놓기:** 편집 모드에서 다른 앱의 글을 코드 블록에 끌어다 놓으면, 화면에는 보이지만 파일에는 저장되지 않을 수 있었습니다. 그 뒤에 코드 블록에서 이어 친 글자는 다음 문단에 들어갈 수 있었습니다. 이제 놓은 글이 바로 문서에 들어가고, 이어 친 글자도 코드 블록에 남습니다. Mac에서 확인한 문제이며, 같은 편집기를 쓰는 Windows 앱에도 같은 수정이 들어 있습니다.
- **확인해 보세요:** 이전 버전에서 다른 앱의 글을 코드 블록에 끌어다 놓은 적이 있다면, 그 문서를 다시 열어 내용이 맞는지 확인하세요. 복사해서 붙여 넣은 글은 이 문제와 관계없습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes text dragged from another app into a code block not being saved.

- **Dropping text into a code block:** in Edit Mode, text dragged from another app into a code block could show on screen without being saved to the file. Anything typed in the code block after that could end up in the next paragraph. Dropped text now goes into the document right away, and later typing stays in the code block. We confirmed the problem on a Mac. The Windows app uses the same editor and includes the same fix.
- **Worth checking:** if you dragged text from another app into a code block in an earlier version, reopen that document and check its contents. Copied and pasted text is not affected.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.47 (63)

## 한국어

Mac에서 크게 키운 설정 창이 앱을 다시 열면 기본 크기로 돌아가던 문제를 고쳤습니다. Windows 앱의 동작은 2.3.46과 같습니다.

- **macOS 설정 창:** 설정 창을 화면 높이만큼 키워 두고 앱을 종료하면, 다음에 열 때 기본 크기(680×600)로 줄고 화면 가운데로 옮겨질 수 있었습니다. macOS 27에서 확인한 문제입니다. 이제 정해 둔 크기와 위치 그대로 열립니다. 처음 여는 크기와 줄일 수 있는 최소 크기는 그대로입니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes an enlarged Settings window going back to its default size after reopening the app on a Mac. The Windows app behaves as in 2.3.46.

- **Settings window on macOS:** if you made the Settings window as tall as the screen and quit the app, it could shrink to the default size (680×600) and move to the center of the screen the next time you opened it. We confirmed this on macOS 27. It now opens at the size and position you left. The first-time size and the minimum size are unchanged.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.46 (62)

## 한국어

Windows에서 `Ctrl+N`을 누르고 바로 입력한 글자가 드물게 사라지던 문제를 고쳤습니다. macOS 앱의 동작은 2.3.45와 같습니다.

- **Windows 새 문서:** 문서가 열려 있으면 Kissmark는 에이전트의 답글이 있는지 1초마다 확인합니다. 바로 그 순간에 `Ctrl+N`을 누르면 새 문서가 늦게 나타나, 먼저 입력한 글자가 사라질 수 있었습니다. PC가 바쁘거나 느릴수록 잘 생겼습니다. 이제 답글을 확인하는 동안에도 새 문서가 바로 열립니다. 답글 표시와 확인 간격은 그대로입니다.
- **남은 한계:** 앞 문서에 저장할 변경이 있거나 문서 닫기 같은 다른 작업이 진행 중이면, 새 문서가 나타나기 전에 입력한 글자는 여전히 사라질 수 있습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes text typed right after `Ctrl+N` occasionally disappearing on Windows. The macOS app behaves as in 2.3.45.

- **New documents on Windows:** while a document is open, Kissmark checks once a second whether an agent has replied. If you pressed `Ctrl+N` at exactly that moment, the new document appeared late and the first characters could be lost. A busy or slow PC made this more likely. The new document now opens at once even during that check. Replies still appear as before, and the check runs as often as before.
- **Remaining limit:** if the previous document has unsaved changes, or another action such as closing a document is still running, text typed before the new document appears can still be lost.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.45 (61)

## 한국어

Windows의 문서 검색이 PC에 내려받지 않은 파일을 더 확실하게 건너뜁니다. macOS 앱의 동작은 2.3.44와 같습니다.

- **Windows 문서 검색:** OneDrive 같은 클라우드 폴더에는 이름만 보이고 내용은 아직 내려받지 않은 파일이 있습니다. 문서 검색은 이런 파일을 건너뛰고 몇 개인지 알려 주는데, 일부 종류는 알아보지 못해 검색하다가 내려받을 수 있었습니다. 이제 미러 기능과 같은 기준으로 확인합니다. Windows가 "오프라인"으로 표시한 파일도 검색에서 빠집니다.
- **정리:** 쓰지 않는 번역 문구 4개를 지웠습니다. 화면에 보이는 문구는 그대로입니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

Document search on Windows is now stricter about skipping files that are not downloaded to the PC. The macOS app behaves as in 2.3.44.

- **Document search on Windows:** a cloud folder such as OneDrive can list files whose content has not been downloaded yet. Search skips these files and tells you how many there were, but it did not recognize some kinds and could download them while searching. It now uses the same check as the mirror feature. Files that Windows marks as offline are left out of the search too.
- **Cleanup:** four unused translation entries were removed. The text on screen is unchanged.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.44 (60)

## 한국어

Windows에서 새 문서를 저장하지 못했을 때 고친 제목이 이전 제목으로 되돌아가던 문제를 고쳤습니다. macOS 앱의 동작은 2.3.43과 같습니다.

- **Windows 새 문서 제목:** 새 문서를 저장하거나 보관하는 동안 제목을 고치고 이어서 한글을 입력하는데 그 저장이 실패하면, 제목이 고치기 전으로 되돌아갈 수 있었습니다. 그대로 다시 저장하면 파일 이름도 이전 제목이 됐습니다. 이제 저장이 실패해도 고친 제목과 입력하던 글자가 남고, 다시 저장하면 그 제목이 파일 이름이 됩니다. 일본어와 중국어처럼 글자를 조합해 입력하는 언어에도 적용됩니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes an edited title going back to the previous one when a new document could not be saved on Windows. The macOS app behaves as in 2.3.43.

- **New document titles on Windows:** if you changed the title of a new document while it was being saved or archived, went on typing through an IME, and that save failed, the title could go back to the one before your change. Saving again then used the old title as the file name. The changed title and the text you were typing now stay after a failed save, and saving again uses that title as the file name. This applies to other composed input such as Japanese and Chinese.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.43 (59)

## 한국어

2.3.42에 남아 있던 Windows 한글 제목 문제를 고쳤습니다. macOS 앱의 동작은 2.3.42와 같습니다.

- **Windows 한글 제목:** 새 문서를 저장한 직후 앱이 다른 작업을 처리하는 동안 `Ctrl+N`을 누르거나 다른 문서를 열거나 창을 닫고, 그사이에 제목의 마지막 글자를 완성하면 파일 이름이 `한글` 대신 `한그`로 남을 수 있었습니다. 이제 이동하거나 닫기 전에 완성한 제목을 파일 이름에 먼저 반영합니다. 바뀐 이름을 쓸 수 없으면 그 문서에 머물러 알려 줍니다. 일본어와 중국어처럼 글자를 조합해 입력하는 언어에도 적용됩니다.
- **제목 표시:** 파일 이름을 바꾸는 동안에도 제목 칸에 완성한 제목이 그대로 보입니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes the remaining Windows title problem listed in 2.3.42. The macOS app behaves as in 2.3.42.

- **Windows titles typed through an IME:** if you pressed `Ctrl+N`, opened another document or closed the window while the app was still busy right after saving a new document, and finished the last character of the title in that moment, the file could stay named `한그` instead of `한글`. The finished title is now applied to the file name before the app moves on or closes. If the new name cannot be used, the app stays on that document and says so. This applies to other composed input such as Japanese and Chinese.
- **Title field:** the finished title stays visible while the file is being renamed.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.42 (58)

## 한국어

Windows에서 새 문서의 한글 제목 끝 글자가 저장할 때 사라지던 문제를 고쳤습니다. macOS 앱의 동작은 2.3.41과 같습니다.

- **Windows 한글 제목:** 새 문서의 제목을 입력하다가 글자가 완성되기 전에 `Ctrl+S`를 누르면, `한글`이 `한그.md`로 저장되고 이어서 완성한 글자는 반영되지 않았습니다. 이제 완성한 제목으로 파일 이름을 바꿉니다. 저장 직후 다른 문서로 이동하거나 문서를 보관해도 화면에 보이는 제목을 반영합니다. 일본어와 중국어처럼 글자를 조합해 입력하는 언어에도 적용됩니다.
- **남은 한계:** 저장 직후 앱이 다른 작업을 처리하는 동안 문서 이동을 요청하고 그사이에 글자를 완성하면, 드물게 마지막 글자가 파일 이름에 반영되지 않을 수 있습니다. 문서 본문은 그대로 저장되며, 파일 이름은 나중에 바꿀 수 있습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes a new document's title losing its last Korean character when saved on Windows. The macOS app behaves as in 2.3.41.

- **Windows titles typed through an IME:** pressing `Ctrl+S` while a character in a new document's title was still being composed saved `한글` as `한그.md` and ignored the character finished afterwards. The file is now renamed to the finished title. Moving to another document or archiving right after saving also keeps the title shown on screen. This applies to other composed input such as Japanese and Chinese.
- **Remaining limit:** if you ask to move to another document while the app is still busy right after a save, and finish the character in that moment, the last character may rarely be missing from the file name. The document text is saved intact, and the file can be renamed later.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. On a PC without WebView2, use the 2.3.41 installer or later. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.41 (57)

## 한국어

Windows 설치 파일이 WebView2 설치 도우미를 받아 오던 방식을 고치고, Windows에서 새 문서에 바로 입력한 글자가 사라지던 문제를 줄였습니다. macOS 앱의 동작은 2.3.40과 같습니다.

- **Windows 설치 보안:** WebView2가 없는 PC에서 쓰는 Microsoft 설치 도우미를 이제 설치 파일에 포함하고, 빌드할 때 Microsoft 서명을 확인합니다. 2.3.40까지의 설치 파일은 이 도우미를 암호화되지 않은 연결로 내려받아 서명을 확인하지 않고 실행했습니다. WebView2가 없는 PC에는 2.3.41 이후의 설치 파일을 쓰세요. WebView2가 이미 있는 PC는 이 단계를 거치지 않으며, 최신 Windows 11에는 이미 있습니다.
- **Windows 새 문서에 바로 입력:** `Ctrl+N`을 누르거나 복구할 문서를 연 직후에 입력한 글자가 사라지거나 앞 문서에 저장되던 문제를 고쳤습니다. 앞 문서에 저장하지 않은 변경이 있거나 다른 작업이 진행 중이면, 새 문서가 나타나기 전에 입력한 글자는 아직 사라질 수 있습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 WebView2를 내려받으므로 인터넷 연결이 필요합니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release changes how the Windows installer gets the WebView2 setup helper, and reduces text lost when typing right after starting a new document on Windows. The macOS app behaves as in 2.3.40.

- **Windows setup security:** the installer now carries Microsoft's setup helper for PCs without WebView2, and the build checks its Microsoft signature. Installers up to 2.3.40 downloaded this helper over an unencrypted connection and ran it without checking its signature. On a PC without WebView2, use the 2.3.41 installer or later. PCs that already have WebView2 skip this step, and current Windows 11 already has it.
- **Windows typing into a new document:** text typed right after pressing `Ctrl+N` or opening a recovered document could be lost or saved into the previous document. Fixed. If the previous document has unsaved changes or another action is still running, text typed before the new document appears can still be lost.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. If WebView2 is missing, setup downloads it and needs an internet connection. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.40 (56)

## 한국어

Windows에서 새 문서의 제목이 사라지던 문제를 고치고, 내보내기 연결을 바꿀 때 확인을 받습니다. macOS 앱의 동작은 2.3.39와 같습니다.

- **Windows 새 문서 제목:** 제목 칸에 커서가 있는 채로 `Ctrl+S`를 누르면 입력한 제목 대신 `제목 없음.md`로 저장되던 문제를 고쳤습니다. 저장, 다른 문서로 이동, 보관은 제목 칸에 입력 중인 제목을 먼저 반영합니다.
- **Windows 제목만 쓴 새 문서:** 제목을 바꾸고 본문은 비워 둔 새 문서를 떠날 때 묻지 않고 버리던 것을, 저장 / 저장 안 함 / 취소를 묻도록 바꿨습니다.
- **Windows 저장 중 입력한 제목:** 새 문서가 저장되는 동안 입력한 제목이 그다음에 연 다른 문서의 이름을 바꿀 수 있던 문제를 고쳤습니다. 입력한 제목은 그 새 문서의 파일에 적용됩니다.
- **Windows Notion, Google Drive 내보내기:** 새로 입력한 Notion 토큰으로 처음 보낼 때와 Google 계정 연결을 저장할 때 Windows 확인 창이 뜹니다. 기본 선택은 취소입니다. 이미 연결된 계정으로 내보낼 때는 뜨지 않습니다.
- **Windows 폴더 안의 링크:** 폴더 안의 링크가 네트워크 공유를 가리키면 그 서버에 접속하지 않고 열기를 거절합니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 내려받습니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes lost titles of new documents on Windows and asks before an export connection changes. The macOS app behaves as in 2.3.39.

- **Windows new document title:** pressing `Ctrl+S` while the cursor was still in the title field saved the document as `제목 없음.md` instead of the typed title. Fixed. Saving, opening another document and archiving first apply the title still in the field.
- **Windows new document with only a title:** leaving a new document whose title was changed but whose text is empty discarded it without asking. It now asks Save / Don't Save / Cancel.
- **Windows title typed during a save:** a title typed while a new document was being saved could rename the document opened next. Fixed: the title goes to the new document's own file.
- **Windows Notion and Google Drive export:** a Windows confirmation window appears before a newly typed Notion token is used for the first time and before a Google account connection is stored. Cancel is the default. It does not appear when exporting with an account that is already connected.
- **Windows links inside a folder:** when a link inside a folder points to a network share, Kissmark refuses to open it without contacting that server.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. Setup downloads WebView2 if it is missing. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.39 (55)

## 한국어

PDF로 내보낼 때 웹 이미지를 넣을지 묻고, 내보내기와 에이전트 탐색의 보안을 강화했습니다.

- **macOS PDF 내보내기:** 문서에 웹 주소(`https`)의 이미지가 있으면 PDF에 넣을지 먼저 묻습니다. 넣으면 그 이미지가 있는 서버에 요청이 가고, 서버는 IP 주소와 요청 시각을 알 수 있습니다. 기본 선택은 이미지를 빼고 내보내기입니다. 이전 버전은 묻지 않고 요청했습니다.
- **Windows PDF 내보내기:** 웹 주소의 이미지는 PDF에 넣지 않습니다.
- **Windows Notion, Google Drive 내보내기:** 저장된 Notion 토큰과 Google 로그인 정보는 앱 화면 쪽으로 전달되지 않고, 앱이 Notion과 Google의 정해진 주소로만 보냅니다. 이미 연결해 둔 계정은 다시 연결하지 않아도 됩니다.
- **macOS 에이전트 탐색 도우미:** 도우미가 실행할 도구를 앱 폴더의 설정 파일이 아니라 `setup`을 실행했을 때의 환경에서 직접 찾습니다. 탐색 도우미를 설치해 둔 경우 새 앱의 `kissmark-mcp setup`을 다시 실행하거나 다시 로그인하면 적용됩니다.
- **Windows 검토:** 여는 대괄호 `[`가 아주 많은 문단에서 검토 표시가 느려질 수 있던 문제를 고쳤습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 내려받습니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

PDF export now asks before it includes web images, and export and agent discovery are hardened.

- **macOS PDF export:** when a document has images from web (`https`) addresses, Kissmark asks whether to include them. Including them sends requests to those servers, which can see your IP address and the time. The default leaves the images out. Earlier versions requested them without asking.
- **Windows PDF export:** images from web addresses are not included in the PDF.
- **Windows Notion and Google Drive export:** the stored Notion token and Google sign-in are no longer handed to the app's screen; the app sends them only to the fixed Notion and Google addresses. Accounts you already connected stay connected.
- **macOS agent discovery helper:** the helper finds the tools it runs from the environment `setup` was run in, not from the settings file in the app's folder. If you installed the discovery helper, run the new app's `kissmark-mcp setup` again or sign in again for this to apply.
- **Windows review:** a paragraph with very many opening brackets `[` could make review marks slow. Fixed.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. Setup downloads WebView2 if it is missing. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.38 (54)

## 한국어

보안을 강화하고 Windows의 새 문서 입력 문제를 고쳤습니다. 화면과 기능은 2.3.37과 같습니다.

- **macOS 문서 화면:** 문서 화면은 앱에 들어 있는 편집기 페이지만 엽니다. 문서 위에 다른 파일을 끌어다 놓거나 문서 속 상대 링크를 눌러도 화면이 그 파일로 바뀌지 않습니다.
- **Windows 창:** 앱 창은 앱 화면 밖의 주소로 이동하지 않습니다. 파일로 내보내기는 `docx`, `pptx`, `hwpx`로만 저장합니다.
- **Windows 제거:** 제거할 때 앱 데이터 삭제를 고르면 Windows 자격 증명 관리자에 저장된 Notion, Google 내보내기 토큰도 지웁니다.
- **Windows 새 문서:** 문서가 많은 폴더에서 `Ctrl+N` 직후에 입력한 글자가 사라질 수 있던 문제를 고쳤습니다.
- **업데이트 확인:** 새 버전 알림은 공개 저장소의 릴리스 페이지만 엽니다.
- **MCP 설치 명령:** 프로젝트 범위로 설치할 때 설정 폴더나 설정 파일이 프로젝트 밖을 가리키는 심볼릭 링크이면 설치하지 않습니다.
- **설치 안내:** 스마트 앱 컨트롤을 끄라는 안내를 뺐습니다. 스마트 앱 컨트롤이 켜진 PC는 지원하지 않습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 내려받습니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release hardens security and fixes typing into a new document on Windows. Screens and features are the same as 2.3.37.

- **macOS document view:** the document view opens only the editor page inside the app. Dropping another file on a document or clicking a relative link in it no longer replaces the view with that file.
- **Windows window:** the app window does not navigate to addresses outside the app. Export to a file saves only `docx`, `pptx` and `hwpx`.
- **Windows uninstall:** choosing to delete app data during uninstall also deletes the Notion and Google export tokens stored in Windows Credential Manager.
- **Windows new document:** text typed right after `Ctrl+N` in a folder with many documents could be lost. Fixed.
- **Update check:** the new-version notice opens only a release page of the public repository.
- **MCP install command:** a project-scope install refuses a settings folder or file that is a symbolic link pointing outside the project.
- **Installation guide:** it no longer says to turn Smart App Control off. A PC with Smart App Control on is not supported.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. Setup downloads WebView2 if it is missing. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.37 (53)

## 한국어

검토 카드에서 에이전트와 코멘트를 주고받을 수 있습니다. macOS와 Windows에 모두 적용됩니다.

- **에이전트 답장:** 에이전트가 새 MCP 도구 `reply_to_comment`로 코멘트에 답하면 코멘트 바로 아래에 나옵니다. 문서가 닫혀 있거나 앱이 꺼져 있어도 답장은 저장되고, 창이 앞으로 튀어나오지 않습니다.
- **해결로 표시, 다시 열기:** 답장을 받은 코멘트를 해결로 표시하거나 다시 열 수 있습니다. 코멘트를 고치면 자동으로 다시 열립니다.
- **에이전트가 기다리는 중:** 에이전트가 검토 완료를 기다리는 동안 검토 카드에 표시합니다. 다른 앱을 쓰는 중에 기다리기 시작하면 Dock 아이콘이 한 번 튀거나 Windows 작업 표시줄 버튼이 깜빡입니다.
- **다시 바뀐 문단:** 이미 확인한 문단의 뒷부분만 다시 바뀌면 **검토 후 변경**에 나오지 않던 문제를 고쳤습니다.
- **Windows 알림:** 편집한 내용을 앱이 저장할 때 가끔 "다른 곳에서 이 문서가 바뀌었습니다"가 잘못 뜨던 문제를 고쳤습니다.
- **macOS 보관:** 보관 폴더를 고르는 동안 다른 문서로 바뀌면 처음 고른 문서가 아닌 문서가 보관될 수 있던 문제를 고쳤습니다.

새 도구를 쓰려면 에이전트 세션을 새로 시작하세요. Claude Desktop을 사용한다면 새 앱에 포함된 MCPB를 다시 설치해야 답장과 대기 표시가 동작합니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 내려받습니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

You and an agent can now answer each other in the review card, on macOS and Windows.

- **Agent replies:** an agent answers your comment with the new MCP tool `reply_to_comment`, and the answer appears right under it. Replies are saved even when the document is closed or the app is not running, and no window comes to the front.
- **Mark as resolved, Reopen:** resolve an answered comment or open it again. Changing the comment opens it again by itself.
- **Agent is waiting:** the review card says so while an agent waits for you to finish the review. If the wait begins while you use another app, the Dock icon bounces once or the Windows taskbar button flashes.
- **Paragraphs changed again:** a paragraph you had already checked did not return to **Changed since review** when only its later part changed. It does now.
- **Windows notice:** saving your own edits sometimes showed "This Document changed elsewhere" by mistake. Fixed.
- **macOS Archive:** if another document opened while you were choosing the archive folder, that document could be archived instead of the one you asked for. Fixed.

Start a new agent session to use the new tool. Claude Desktop users must reinstall the MCPB from the new app for replies and the waiting label to work.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. Setup downloads WebView2 if it is missing. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.36 (52)

## 한국어

macOS 26에서 생기던 문제 두 가지를 고쳤습니다.

- **설정 창의 탭**을 클릭해도 다른 탭으로 넘어가지 않던 문제를 고쳤습니다.
- **보관**을 눌렀을 때 보관 폴더를 고르는 창이 뜨지 않던 문제를 고쳤습니다. 보관 폴더를 아직 정하지 않은 경우에 생기던 문제입니다.

Windows 앱은 버전 번호만 바뀌었고 기능은 2.3.35와 같습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 내려받습니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. Claude Desktop을 사용한다면 새 앱에 포함된 MCPB를 다시 설치하세요. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

This release fixes two problems on macOS 26.

- **Settings tabs** did not switch when clicked.
- **Archive** did not show the panel for choosing an archive folder when none had been set yet.

The Windows app only changes its version number; its features are the same as in 2.3.35.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. Setup downloads WebView2 if it is missing. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. Claude Desktop users should reinstall the MCPB from the new app. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.35 (51)

## 한국어

### 에이전트와 함께 검토하기

- **자동 갱신:** 읽기 모드에서 저장하지 않은 편집이 없으면, 에이전트가 열린 문서를 고치는 즉시(1초 안) 화면이 새 내용으로 바뀝니다. 편집 중이면 글을 지키고 바깥 변경을 한 번 알려 줍니다.
- **`wait_for_review`:** 에이전트가 사용자의 **검토 완료**를 기다렸다가 결과를 받아 바로 이어서 일할 수 있습니다(Mac·Windows MCP 도우미).
- **내 코멘트:** 읽기 모드에서 본문을 골라 **코멘트**를 남깁니다. 에이전트는 `review_status`로 이 코멘트를 읽습니다.
- **지난번 본 뒤 바뀐 곳:** 문서를 열거나 바깥에서 바뀌면, 마지막으로 본 내용과 비교해 **지난번 본 뒤 바뀐 곳 N개** 카드와 변경 표시를 보여 줍니다. **본 것으로 표시**로 기준을 새로 잡습니다.

### 읽기와 내보내기

- **다이어그램과 수식:** ` ```mermaid ` 코드 블록(흐름도, 시퀀스 다이어그램, 원그래프)은 그림으로, ` ```math `·` ```latex ` 코드 블록은 수식으로 그립니다. 인터넷 연결이 필요 없습니다. 문장 안의 `$…$` 수식은 글자 그대로 둡니다.
- **내보내기:** Mac은 **파일 › 내보내기**, Windows는 더보기 메뉴의 **내보내기**에서 PDF, Word(.docx), PowerPoint(.pptx), 한글(.hwpx)로 저장하거나 Google 드라이브와 Notion으로 보냅니다. 원본 문서는 바꾸지 않습니다. Word·PowerPoint·한글·Notion에서는 다이어그램과 수식이 코드로 들어갑니다. Windows의 PDF는 인쇄 창에서 PDF로 저장합니다. Google 드라이브는 사용자의 OAuth 클라이언트 ID가 필요할 수 있습니다.

### 언어

- **日本語와 简体中文**을 고를 수 있습니다. 시스템 언어가 일본어나 간체 중국어면 자동으로 따라갑니다. 번체 중국어는 아직 지원하지 않습니다.
- 영어 번역을 다듬었고, 영어 화면에 남아 있던 한국어 글꼴 안내를 고쳤습니다. CLI 안내는 한국어와 영어로 나오며, 일본어·중국어 환경에서는 영어로 나옵니다.
- Windows 설치 화면도 일본어와 간체 중국어를 지원합니다.

### 속도와 안정성

- 기억(메모리) 검색과 최근 문서가 훨씬 빨라졌습니다. 문서 1,500개 기준 검색이 약 2.5초에서 0.02초로 줄어, 에이전트가 검색하는 동안 연결이 멈추지 않습니다.
- 앱이 기록을 쓰는 순간에 검토 상태를 읽으면 "검토 없음" 대신 잠시 기다리거나 오류로 알립니다.
- 폴더 검색은 `node_modules`를 건너뛰고, iCloud 문서를 검색 때문에 내려받지 않습니다. 8MB가 넘는 본문은 제목으로만 찾습니다.
- Windows에서 64MB가 넘는 문서는 열지 않고 거절해, 아주 큰 파일 때문에 앱이 꺼지지 않습니다.

### 다듬은 곳

- 빈 폴더, 읽기 실패, 이름 바꾸기 실패 때 무엇이 일어났고 무엇을 하면 되는지 알려 줍니다. 한국어 화면은 "폴더"로 통일했습니다.
- Mac 설정에 **자동으로 업데이트 확인** 스위치와 "최신 버전입니다." 안내가 생겼습니다. 업데이트 스위치가 다른 저장소에 쓰던 문제, 코드 글꼴 칸에 예전 이름이 남던 문제를 고쳤습니다.
- Windows에 F3·Ctrl+G(다음 찾기)와 Shift+F3·Ctrl+Shift+G(이전 찾기)가 생겼고, 성공 알림은 5초 뒤 사라집니다. 업데이트 알림의 버튼 이름이 글자로 섞이던 문제, Escape 한 번에 찾기 막대까지 닫히던 문제, 설정을 불러오지 못하면 탭이 눌리지 않던 문제를 고쳤습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 내려받습니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. Claude Desktop을 사용한다면 새 앱에 포함된 MCPB를 다시 설치하세요. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

### Reviewing with agents

- **Auto-refresh:** in Read Mode with no unsaved edits, the view shows an agent's change to the open document within a second. While you edit, your text is kept and an outside change is announced once.
- **`wait_for_review`:** agents can wait for your **Review complete** and pick up the result right away (Mac and Windows MCP helpers).
- **Your comments:** select text in Read Mode and add a **Comment**. Agents read it through `review_status`.
- **Changes since you last viewed:** when a document opens or changes outside the app, Kissmark compares it with what you last saw and shows an "N changes since you last viewed" card with change marks. **Mark as seen** sets a new baseline.

### Reading and export

- **Diagrams and math:** ` ```mermaid ` code blocks (flowchart, sequence diagram, pie) render as diagrams and ` ```math ` / ` ```latex ` code blocks as formulas, offline. Inline `$…$` stays text.
- **Export:** **File › Export** on the Mac, or **Export** in the overflow menu on Windows, saves PDF, Word (.docx), PowerPoint (.pptx) or Hangul (.hwpx), or sends the document to Google Drive or Notion. The source document is never changed. Word, PowerPoint, Hangul and Notion keep diagrams and math as code. On Windows, PDF is saved from the print dialog. Google Drive may need your own OAuth client ID.

### Languages

- **日本語** and **简体中文** are available and follow a Japanese or Simplified Chinese system language. Traditional Chinese is not supported yet.
- English wording was revised and a Korean font hint left on the English screen was fixed. CLI messages are Korean or English; Japanese and Chinese systems get English.
- The Windows installer also offers Japanese and Simplified Chinese.

### Speed and stability

- Memory search and recent documents are much faster: about 0.02 s instead of 2.5 s for 1,500 documents, so the agent connection no longer stalls during a search.
- Reading review status while the app writes its records now waits briefly or reports an error instead of returning "no review".
- Folder search skips `node_modules`, does not download iCloud documents, and matches bodies over 8 MB by title only.
- On Windows, documents over 64 MB are refused instead of crashing the app.

### Polish

- Empty folders, read failures and rename failures now say what happened and what to do.
- Mac Settings gains a **Check for Updates Automatically** switch and a "You’re up to date." notice. Fixed the update switch writing to the wrong store and the code-font field keeping a stale name.
- Windows gains F3 / Ctrl+G (find next) and Shift+F3 / Ctrl+Shift+G (find previous), and success notices hide after 5 seconds. Fixed the update notice swallowing its button label, one Escape also closing the find bar, and Settings tabs not responding after a failed load.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. Setup downloads WebView2 if it is missing. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. Claude Desktop users should reinstall the MCPB from the new app. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

# Kissmark 2.3.34 (50)

## 한국어

- **Claude Desktop 확장**에 Kissmark 로고가 표시됩니다. 확장 목록과 설치 화면에서 알아보기 쉬워졌습니다.
- **Windows 에이전트 연결**에서 여러 에이전트가 거의 동시에 문서를 열 때 잠깐 '사용 중'으로 거절되던 문제를 고쳤습니다. 연결이 비면 최대 2초 기다렸다가 엽니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 내려받습니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. Claude Desktop을 사용한다면 새 앱에 포함된 MCPB를 다시 설치하세요. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

- **The Claude Desktop extension** now shows the Kissmark logo in the extension list and during installation.
- **Windows agent connections** no longer refuse a document as busy when several agents open documents at almost the same time. The helper waits up to 2 seconds for a free connection.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. Setup downloads WebView2 if it is missing. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. Claude Desktop users should reinstall the MCPB from the new app. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.33 (49)

## 한국어

- **Windows 읽기와 편집**은 문서 확대·축소(50~300%), 문서 새로고침(Ctrl+R 또는 F5), 사이드바의 고정 버튼과 우클릭 메뉴를 지원합니다. 사이드바 표시 단축키는 설정에서 지정할 수 있습니다.
- **Windows 설정**에서 테마와 글꼴, 한국어 또는 영어, Markdown 기본 앱을 설정할 수 있습니다. 언어는 다시 실행하면 적용되며 설치 화면도 한국어와 영어를 지원합니다.
- **Windows 문서 관리**에 텍스트 정리, 보관 폴더로 복사, 미러로 보내기가 추가됐습니다. 미러에서 직접 수정한 복사본은 덮어쓰지 않습니다.
- **Windows 검토와 에이전트 연결**에서 검토 카드와 본문 표시, 에이전트의 검토 요청과 결과 조회를 지원합니다. 설치에 포함된 MCP 헬퍼를 Claude Code, Codex, OMP에 등록할 수 있습니다. Codex의 실행 중인 세션 검색과 MCP 기록 검색 도구는 Windows에서 지원하지 않습니다.
- **Windows 업데이트 확인**은 새 버전을 알려 주고 브라우저에서 릴리스 페이지를 엽니다. 새 설치 파일은 사용자가 내려받아 실행합니다.
- **macOS**에서는 상단 작업 막대와 본문 사이의 간격을 20pt로 늘렸습니다.

Windows 설치 파일은 서명하지 않았습니다. SmartScreen이 경고할 수 있으며 스마트 앱 컨트롤이 켜져 있으면 차단됩니다. WebView2가 없으면 설치 중에 내려받습니다. Windows에서 열 수 있는 Markdown은 UTF-8입니다. macOS DMG는 ad-hoc 서명이고 Apple 공증은 받지 않았습니다. Claude Desktop을 사용한다면 새 앱에 포함된 MCPB를 다시 설치하세요. 설치 방법과 검증 범위는 첨부된 설치 안내와 `validation.json`을 참고하세요. [설치 안내](INSTALL.md)

## English

- **Windows reading and editing** now supports document zoom (50–300%), reload (Ctrl+R or F5), and pin buttons and context menus in the sidebar. You can assign a shortcut to toggle the sidebar in Settings.
- **Windows Settings** includes themes, typography, Korean and English, and a link to choose the default Markdown app. Restart to apply the display language. The installer also supports Korean and English.
- **Windows document management** adds text cleanup, copying to an archive folder, and mirroring. Copying to a mirror preserves files edited directly in the mirror.
- **Windows review and agent connections** support review cards and text highlights, agent review requests, and review status. Register the bundled MCP helper with Claude Code, Codex, or OMP. Windows does not support discovery of running Codex sessions or MCP document-history search tools.
- **Windows update checks** show a notice and open the release page in the browser. Download and run the new installer yourself.
- **macOS** increases the gap below the top action bar to 20 pt.

The Windows installer is unsigned. SmartScreen may show a warning, and Smart App Control blocks it when enabled. Setup downloads WebView2 if it is missing. Windows opens UTF-8 Markdown. The macOS DMG is ad-hoc signed without Apple notarization. Claude Desktop users should reinstall the MCPB from the new app. See the attached installation guide and `validation.json` for installation and verification details. [Installation guide](INSTALL.md)

---

# Kissmark 2.3.32 (48)

## 한국어

처음으로 Windows판을 Mac판과 같은 버전으로 함께 배포합니다. Mac 앱은 2.3.31과 기능이 같고 버전 번호만 올렸습니다.

### 변경 사항

- Windows용 설치 파일 `Kissmark-2.3.32-windows-x64-setup-<커밋>.exe`를 이 릴리스에 함께 올렸습니다. 관리자 권한 없이 현재 사용자에게만 설치되고, `.md` 파일 연결은 바꾸지 않습니다. 읽기와 편집, 코드 보기, 새 문서, 문서 정보, 문서 안 찾기, 문서 검색, 고정됨과 최근 문서를 쓸 수 있습니다.
- 공개 저장소에 Windows판 소스(`windows/`)와 Windows 빌드 워크플로(`.github/workflows/windows.yml`)를 추가했습니다.
- Mac 앱은 2.3.31과 같은 소스로 만들었고, 버전만 2.3.32 (48)로 바뀌었습니다.

### Windows판 제한

- 설치 파일에 서명하지 않았습니다. 처음 실행할 때 SmartScreen 경고가 나오고(**추가 정보** → **실행**), 스마트 앱 컨트롤이 켜진 PC에서는 설치가 차단됩니다.
- 업데이트 확인 기능이 없습니다. 새 버전은 릴리스 페이지에서 직접 받아 이전 버전 위에 설치합니다.
- WebView2 런타임이 없는 PC에서는 설치 중에 내려받으므로 인터넷 연결이 필요합니다.
- UTF-8 Markdown만 엽니다. CP949나 EUC-KR 파일은 열 수 없습니다.
- MCP 연결(에이전트 연결), 검토 카드와 코멘트, 변경 표시, 열어 본 문서(기록) 검색, 테마와 글꼴·글자 크기 설정, 텍스트 정리, 보관, 미러, 설정 창은 없고, 화면은 한국어로만 나옵니다.
- 실제 실행 검증은 Windows 11 x64(빌드 26300, WebView2 158) 한 대에서만 했습니다. Windows 10, WebView2가 없는 PC, OneDrive 폴더 안의 문서, 다른 사용자 계정에서 본 설치 화면, 레이아웃 수정 뒤의 150% 배율, 스마트 앱 컨트롤이 켜진 PC에서의 차단은 확인하지 않았습니다.

### 설치와 지원 범위

Mac은 [설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. Mac 빌드는 ad-hoc 서명이고 공증(notarization)되지 않았습니다. Claude Desktop을 사용하면 앱에 포함된 새 `Contents/Resources/kissmark.mcpb`를 다시 설치하세요. Windows는 설치 안내의 Windows 절을 따르고, 실행 전에 `SHA256SUMS`로 설치 파일의 체크섬을 확인하세요.

## English

This is the first release that ships a Windows build next to the Mac build, with the same version. The Mac app has the same features as 2.3.31; only its version changed.

- Added the Windows installer `Kissmark-2.3.32-windows-x64-setup-<commit>.exe` to this release. It installs for the current user without administrator rights and does not change the `.md` association. It offers reading and editing, source view, new documents, document info, find in document, document search, and pinned and recent documents.
- The public repository now carries the Windows sources (`windows/`) and the Windows build workflow (`.github/workflows/windows.yml`).
- The Mac app is built from the same source as 2.3.31; only its version is now 2.3.32 (48).

Windows limits: the installer is unsigned, so SmartScreen warns on first run (**More info** → **Run anyway**) and Smart App Control blocks it outright. There is no update check; download new versions from the release page and install them over the old one. On a PC without the WebView2 runtime the installer downloads it, which needs an internet connection. Only UTF-8 Markdown opens (not CP949 or EUC-KR). There is no MCP (agent) integration, review cards or comments, change display, Opened Documents (Memory) search, themes or font and text-size settings, text cleanup, archive, mirror or settings window, and the screens are Korean only. Runtime verification was done on one Windows 11 x64 PC (build 26300, WebView2 158) only; Windows 10, a PC without WebView2, documents inside a OneDrive folder, the installer screens seen from another user account, 150% scaling after the layout fix, and the Smart App Control block on a PC that has it on were not checked.

On the Mac, follow [INSTALL.md](INSTALL.md) to replace only the app. You do not need to reset documents, settings, review history or agent connection settings. The Mac build is ad-hoc signed and not notarized. Reinstall the bundled `Contents/Resources/kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension. On Windows, follow the Windows section of INSTALL.md and check the installer against `SHA256SUMS` before running it.

---

# Kissmark 2.3.31 (47)

## 한국어

읽기 모드에서 편집 모드로 바꾼 뒤 코드 블록에 입력되지 않던 문제를 고치고, 사이드바의 고정됨·최근 목록과 문서 등장 모션을 다듬었습니다.

### 변경 사항

- 읽기 모드에서 편집 모드로 바꾼 뒤 코드 블록에 글자가 입력되지 않던 문제를 고쳤습니다. 읽기 모드에서는 코드 블록이 다시 잠깁니다.
- 고정을 해제해 최근으로 옮겨진 문서에 핀 모양이 남던 문제를 고쳤습니다. 고정됨 행에 핀이 보이지 않던 문제도 같은 원인이었습니다.
- 사이드바의 고정됨과 최근 목록에서 순서가 바뀔 때 글자가 겹쳐 움직이거나, 글자는 사라지고 배경 상자만 남던 문제를 고쳤습니다. 행은 바로 제자리로 바뀌고, 선택 표시는 행 사이를 그대로 미끄러집니다.
- 문서를 열 때 본문이 나타나는 모션에서 흐림 효과를 없애고 간격을 40ms에서 20ms로 줄였습니다. 6px 올라오는 움직임은 그대로이고, 움직임 줄이기를 켜면 투명도만 바뀌는 것도 그대로입니다.
- 좁은 열에서 문서 정보 카드의 저장 상태가 제목 아래 줄로 내려오고, 값이 라벨 아래에 놓이도록 했습니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. 이 빌드는 ad-hoc 서명이고 공증(notarization)되지 않았습니다. Claude Desktop을 사용하면 앱에 포함된 새 `Contents/Resources/kissmark.mcpb`를 다시 설치하세요.

## English

This release fixes code blocks that took no input after switching from Read to Edit Mode, and polishes the sidebar's pinned and recent lists and the document arrival motion.

- Fixed code blocks taking no input after switching from Read Mode to Edit Mode. Read Mode locks them again.
- Fixed the pin glyph staying on a document that was unpinned into Recents. The missing pin on Pinned rows had the same cause.
- Fixed row text overlapping while it moved, or vanishing and leaving only the background box, when the Pinned and Recents lists reorder. Rows now change in place and the selection highlight still glides between rows.
- A newly opened document's body no longer blurs in, and its stagger is 20 ms instead of 40 ms. The 6 px rise is unchanged, and Reduce Motion still keeps only opacity.
- In a narrow column the Document Info card puts the save state on its own line under the title and places each value under its label.

Follow [INSTALL.md](INSTALL.md) to replace only the app. You do not need to reset documents, settings, review history or agent connection settings. This build is ad-hoc signed and not notarized. Reinstall the bundled `Contents/Resources/kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.30 (46)

## 한국어

맥 앱으로서 기대하는 기본 창 동작과 문서 확대, 축소 단축키를 넣고, 큰 문서와 CRLF 문서를 다루는 편집기를 고쳤습니다.

### 변경 사항

- 보기 메뉴에 `실제 크기`(⌘0), `확대`(⌘+ 또는 ⌘=), `축소`(⌘-)를 넣었습니다. Safari처럼 문서 화면 전체가 50%에서 300%까지 단계별로 커지고 작아집니다. 확대 수준은 모든 창에 함께 적용되고 다시 실행해도 유지됩니다. 100%일 때는 `실제 크기`가 꺼집니다. 설정의 글자 크기와는 따로 동작합니다.
- 보기 메뉴에 `사이드바 숨기기`/`사이드바 보기`(⌃⌘S)를 넣었습니다.
- 문서 이름이 있는 헤더 줄의 빈 곳을 더블클릭하면 제목 막대를 더블클릭했을 때와 같이 동작합니다. 시스템 설정 > 데스크탑 및 Dock의 제목 막대 이중 클릭 설정(확대/축소, 채우기, 최소화, 아무것도 안 함)을 따릅니다. 버튼과 파일 이름 칸은 원래대로 동작합니다.
- 사이드바 너비를 조절하는 세로선을 더블클릭하면 사이드바가 기본 너비로 돌아갑니다.
- 2 MB가 넘는 문서는 코드 보기로 열어 오래 멈추지 않습니다. 이 경우 렌더 보기 전환은 꺼집니다.
- CRLF 줄끝을 쓰는 문서를 저장해도 줄끝이 바뀌지 않습니다. 코드 보기에서 고친 부분만 저장하고 나머지 바이트는 그대로 둡니다.
- 아주 긴 문단이나 블록이 많은 문서에서 편집기가 느려지던 문제를 줄였습니다.
- 설정 > 단축키에 보기 항목을 추가했습니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. 이 빌드는 ad-hoc 서명이고 공증(notarization)되지 않았습니다. Claude Desktop을 사용하면 앱에 포함된 새 `Contents/Resources/kissmark.mcpb`를 다시 설치하세요.

## English

Kissmark now has the basic window behaviors and document zoom shortcuts expected from a Mac app, and the editor handles large and CRLF documents better.

- The View menu has `Actual Size` (⌘0), `Zoom In` (⌘+ or ⌘=) and `Zoom Out` (⌘-). Like Safari, the whole document scales in steps from 50% to 300%. The level applies to every window and is kept across launches. `Actual Size` is disabled at 100%. It is separate from the Text Size setting.
- The View menu has `Hide Sidebar`/`Show Sidebar` (⌃⌘S).
- Double-clicking an empty part of the header row with the document name does what a title bar double click does, following System Settings > Desktop & Dock (Zoom, Fill, Minimize or Do Nothing). Buttons and the file name field keep their own clicks.
- Double-clicking the sidebar resize separator returns the sidebar to its default width.
- Documents over 2 MB open in the source view so they do not stall. The rendered view toggle is disabled for them.
- Saving a document with CRLF line endings keeps them. Edits in the source view save only the edited span and keep every other byte.
- The editor no longer slows down on very long paragraphs or documents with many blocks.
- Settings > Shortcuts lists the View shortcuts.

Follow [INSTALL.md](INSTALL.md) to replace only the app. You do not need to reset documents, settings, review history or agent connection settings. This build is ad-hoc signed and not notarized. Reinstall the bundled `Contents/Resources/kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.29 (45)

## 한국어

창 크기를 조절할 때 화면이 창 가장자리를 바로 따라오도록 고치고, 마우스를 올린 버튼과 메뉴가 잘 보이게 했습니다.

### 변경 사항

- 창을 좁히거나 넓혀 사이드바가 자동으로 접히고 펼쳐질 때 애니메이션 없이 바로 바뀝니다. 사이드바 버튼으로 직접 여닫을 때는 이전처럼 부드럽게 움직입니다.
- 창 크기를 조절하는 동안 문서 화면의 전환 효과를 멈춥니다. 본문 폭이 바뀌는 경계에서 상자마다 다른 속도로 미끄러지며 잔상이 남던 문제가 사라졌습니다. 조절이 끝나면 설정의 글자 크기, 간격 같은 전환은 그대로 동작합니다.
- 사이드바 너비를 조절하는 세로선에 마우스를 올리면 나타나는 강조선이 폴더 선택 줄에서 끊기던 문제를 고쳤습니다. 이제 위에서 아래까지 한 줄로 이어지고, 폴더 선택 줄 높이에서도 잡고 끌 수 있습니다.
- 툴바 버튼과 폴더 선택에 마우스를 올리면 채움과 테두리가 부드럽게 진해집니다. `>` 더보기 메뉴의 항목도 마우스를 올린 줄에 채움이 나타납니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. 이 빌드는 ad-hoc 서명이고 공증(notarization)되지 않았습니다. Claude Desktop을 사용하면 앱에 포함된 새 `Contents/Resources/kissmark.mcpb`를 다시 설치하세요.

## English

Resizing the window no longer leaves the layout trailing behind the window edge, and the control under the pointer is now easy to see.

- When the window crosses the width where the sidebar collapses or reopens on its own, the sidebar now changes at once. Toggling the sidebar with its button still animates.
- The document stops its transitions while the window is being resized, so boxes no longer glide at different speeds and leave trails when the text column changes width. Transitions such as text size and spacing from Settings work as before once resizing ends.
- The highlight on the sidebar resize separator no longer breaks at the folder control row. It now runs top to bottom in one piece, and the separator can be dragged from that row too.
- Toolbar buttons and the folder control fill in and darken their outline when the pointer is over them. Items in the `>` overflow menu show a fill under the pointer.

Follow [INSTALL.md](INSTALL.md) to replace only the app. You do not need to reset documents, settings, review history or agent connection settings. This build is ad-hoc signed and not notarized. Reinstall the bundled `Contents/Resources/kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.28 (44)

## 한국어

macOS 툴바를 창 너비에 맞게 정리하고, 창을 좁혔을 때 사이드바와 문서 화면이 어긋나던 문제를 고쳤습니다.

### 변경 사항

- 툴바: 창이 넓으면 `새 문서`, `문서 내 검색`, `수정`/`저장`, `고정`, `경로 복사`, `Finder에서 열기`가 바에 바로 보이고 나머지는 `>` 뒤에 모입니다. 창이 좁으면 전부 `>` 뒤로 들어갑니다. 팝오버는 켜져 있는 토글에 체크 표시를 붙입니다.
- 창을 좁힐 때 사이드바와 헤더가 어긋나고 구분선이 잘리던 문제를 고쳤습니다.
- 좁힌 뒤 `문서 정보`, `검토` 카드가 잘리던 문제를 고쳤습니다.
- 액션 바 아래 가로선을 없애고, 사이드바 세로선 양쪽 여백을 넓혔습니다. 파일 이름 글자를 키웠습니다.
- `고정됨`(기본으로 접힘)과 `최근`이 아코디언이 되었습니다. 구분선은 펼친 섹션 아래에만 나타납니다.
- 제목과 크롬 텍스트의 자간을 0으로 맞췄습니다.
- 문서 열이 가운데 정렬되고, 창이 좁아져도 세로선에서 24pt 떨어진 위치를 지킵니다.
- 영어 화면 문구는 앱과 같게 `Changed since review`, `Review complete, including N remaining`으로 표기합니다(2.3.27 영어 노트의 표기 오류 정정).

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. 이 빌드는 ad-hoc 서명이고 공증(notarization)되지 않았습니다. Claude Desktop을 사용하면 앱에 포함된 새 `Contents/Resources/kissmark.mcpb`를 다시 설치하세요.

## English

The macOS toolbar now adapts to the window width, and the sidebar and document no longer drift apart when the window narrows.

- Toolbar: in a wide window `New Document`, `Find in Document`, `Edit`/`Save`, `Pin`, `Copy Path` and `Reveal in Finder` sit in the bar and the rest are behind `>`. In a narrow window everything is behind `>`. The popover marks active toggles with a check.
- Fixed the sidebar and header misaligning and rules being cut off when the window narrowed.
- Fixed the Document Info and Review cards clipping after the window narrowed.
- Removed the hairline under the action bar and added room around the sidebar separator. The file name is larger.
- Pinned (collapsed by default) and Recents are now accordions. Section rules appear only under expanded sections.
- Heading and chrome text use letter-spacing 0.
- The document column is centered and keeps 24pt from the separator when narrow.
- The app's English wording is `Changed since review` and `Review complete, including N remaining`; this corrects the 2.3.27 English notes.

Follow [INSTALL.md](INSTALL.md) to replace only the app. You do not need to reset documents, settings, review history or agent connection settings. This build is ad-hoc signed and not notarized. Reinstall the bundled `Contents/Resources/kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.27 (43)

## 한국어

저장할 때 손대지 않은 줄이 바뀌던 문제를 고치고, 변경 표시와 검토 흐름을 정리했습니다.

### 변경 사항

- 저장할 때 손대지 않은 줄의 바이트를 그대로 보존합니다(#42). 줄 끝의 `\`가 `\\`로 두 배가 되거나, 번호 목록의 이어지는 줄에 들여쓰기가 생기거나, 굵은 줄 뒤 목록 앞에 빈 줄이 끼던 현상이 사라집니다. 실제로 편집한 부분만 다시 직렬화됩니다.
- `변경 표시`를 추가했습니다(⇧⌘D, 툴바의 ± 버튼, 보기 메뉴). 마지막으로 `수정`을 시작한 시점 이후 추가된 단어는 네온 그린 배경, 삭제된 단어는 핫 핑크 취소선으로 보여 줍니다. 테마와 관계없이 같은 색이며 문서 내용에는 영향이 없습니다.
- 타이틀바가 시스템 외 테마의 액션 바 색을 따릅니다(설정 창 포함).
- `최근`과 `고정됨`은 삭제되었거나 옮겨진 파일을 숨깁니다(기록은 유지). 설정 › 일반에서 최근 문서 개수(0~30, 기본 8)를 정할 수 있습니다.
- 사이드바 문서 행에 마우스를 올리면 경로가 툴팁으로 보입니다.
- 고정/해제 상태가 툴바와 행에서 어긋나던 문제를 고쳤습니다.
- 검토: 카드에 설명을 추가하고, 종류 이름을 `검토 후 변경`으로 바꾸었으며, 에이전트가 지정한 문단과 바뀐 문단을 함께 보여 줍니다. `남은 N개 포함 검토 완료`로 일괄 체크하면 직접 체크한 항목과 구분해 기록하고(MCP `review_status`에 `checked_by` 추가), 모두 체크하면 안내가 나옵니다.
- `Finder에서 열기` 버튼(`경로 복사` 다음, 2.3.26에서 도입)이 이제 정본 소스에 포함됩니다. 초안은 파일이 없어 비활성입니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 메모리 DB는 처음 실행할 때 v5로 자동 이전되며 데이터는 유지됩니다. 이 빌드는 ad-hoc 서명이고 공증(notarization)되지 않았습니다. Claude Desktop을 사용하면 앱에 포함된 새 `Contents/Resources/kissmark.mcpb`를 다시 설치하세요.

## English

Saving no longer rewrites lines you did not touch, and Show Changes and Review are reworked.

- Saving preserves the bytes of untouched lines (#42): trailing `\` is no longer doubled, continuation lines in numbered lists are no longer indented, and no blank line is inserted between a bold line and a following list. Only blocks you actually edited are re-serialized.
- New Show Changes (⇧⌘D, the toolbar ± button, View menu): words added since Edit last started are shown with a neon green background and removed words as hot-pink strikethrough. The colors are the same in every theme and the document content is untouched.
- The title bar follows the action-bar color of non-system themes, including the Settings window.
- Recents and Pinned hide deleted or moved files (history is kept). Settings › General sets how many recent documents to show (0–30, default 8).
- Hovering a Document row in the sidebar shows its path as a tooltip.
- Fixed pin/unpin state disagreeing between the toolbar and rows.
- Review: cards now explain themselves, the kind is renamed `Changed after review`, and agent-flagged and changed paragraphs are merged. `Mark review done, including N remaining` records bulk checks separately from your own (MCP `review_status` gains `checked_by`), and a notice appears when everything is checked.
- The `Reveal in Finder` button (after `Copy Path`, introduced in 2.3.26) is now part of the canonical source; it is disabled for a draft because a draft has no file.

Follow [INSTALL.md](INSTALL.md) to replace only the app. The memory database migrates to v5 automatically on first launch and keeps your data. This build is ad-hoc signed and not notarized. Reinstall the bundled `Contents/Resources/kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.26 (42)

## 한국어

문서 툴바에 `Finder에서 열기` 버튼을 추가했습니다.

### 변경 사항

- `경로 복사` 바로 다음에 `Finder에서 열기` 버튼이 붙습니다. Finder에서 문서가 들어 있는 폴더를 열고 해당 문서를 선택해 줍니다.
- FolderControl의 `현재 문서의 폴더 열기…`(앱 안에서 폴더를 워크스페이스로 여는 것)와 이름이 겹치지 않도록 `Finder에서 열기`로 불립니다.
- 문서가 열려 있지 않으면 다른 문서 동작과 마찬가지로 비활성 상태로 보입니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

## English

The document toolbar gains a `Reveal in Finder` button.

- It sits right after `Copy Path` and opens the document's containing folder in Finder with the document selected.
- It is named `Finder에서 열기` (Reveal in Finder) to stay distinct from FolderControl's `현재 문서의 폴더 열기…`, which opens the folder as a workspace inside the app.
- Like the other document actions it stays visible but disabled while no document is open.

Follow [INSTALL.md](INSTALL.md) to replace only the app. No documents, settings, review records, or agent connections need to be reset.

---

# Kissmark 2.3.25 (41)

## 한국어

설정 › 연결의 CLI 설치 버튼을 하나로 정리했습니다.

### 변경 사항

- `연결 검색` 창 안의 `CLI 설치` 버튼을 없앴습니다. 설정 › 연결 맨 위 줄의 `CLI 설치`가 유일한 진입점입니다. 추가한 연결의 `CLI 설치 안내…`는 그 연결의 도구와 프로필을 미리 채우므로 그대로 둡니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. Claude Desktop을 사용하면 앱에 포함된 새 `kissmark.mcpb`를 다시 설치하세요.

## English

Settings › Connections now has a single Install CLI entry.

- The Install CLI button inside the Search Connections sheet is removed; the first-row Install CLI is the single entry. Per-connection CLI setup guidance stays because it prefills that connection's client and profile.

Follow [INSTALL.md](INSTALL.md) to replace only the app. Reinstall the bundled `kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.24 (40)

## 한국어

설정 › 연결의 검색 버튼을 하나로 정리했습니다.

### 변경 사항

- `진단` 안의 `검색` 버튼을 없앴습니다. 맨 위 `연결 검색`과 같은 창을 여는 중복 버튼이었습니다. 진단은 연결 검색 기능의 상태 뱃지만 보여줍니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. Claude Desktop을 사용하면 앱에 포함된 새 `kissmark.mcpb`를 다시 설치하세요.

## English

Settings › Connections now has a single search entry.

- The Search button inside Diagnostics is removed; it opened the same sheet as Search Connections in the first row. Diagnostics only shows the search-service status badge.

Follow [INSTALL.md](INSTALL.md) to replace only the app. Reinstall the bundled `kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.23 (39)

## 한국어

2.3.20 배포에서 빠졌던 2.3.2~2.3.16 기능과 설정 화면 정렬을 다시 반영했습니다.

### 변경 사항

- 설정 › 연결: 행을 클릭할 때 겹쳐 보이던 선택 박스를 없앴습니다. 진단 행은 오른쪽 꺽쇠와 상태 뱃지로 표시하고, 안내 문구와 `연결 검색`·`CLI 설치`를 한 줄에 둡니다.
- 모든 설정 섹션의 안쪽 여백과 섹션 제목 색을 되살리고, 설정 창 너비 제한을 없앴습니다.
- 툴바에 `경로 복사`를 다시 추가했습니다. 열린 문서의 파일 경로를 복사합니다.
- 최근 문서 순서와 멈춘 폴더 선택 창 다시 띄우기를 복구했습니다.
- 글자 크기 단계(아주 작게~아주 크게)와 폴더 컨트롤 표시를 2.3.16 기준으로 되돌렸습니다.
- 코드 블록에 언어 표시와 복사 버튼, VS Code Light+/Dark+ 구문 색을 다시 적용했습니다.
- `영문 글꼴`을 타이포그래피 › 글꼴로 옮기고, 일반의 텍스트 정리 항목을 `AI 슬롭 검사`로 표시합니다.
- 설정값은 기존 키를 그대로 사용하므로 업데이트 후에도 유지됩니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. Claude Desktop을 사용하면 앱에 포함된 새 `kissmark.mcpb`를 다시 설치하세요.

## English

Restores the 2.3.2–2.3.16 features and Settings alignment that were missing from the 2.3.20 release.

- Settings › Connections no longer draws a second selection box; Diagnostics shows a trailing chevron and status badge, and the empty help shares one row with Search and Install CLI.
- Every Settings section regains its row padding and accent section header; the Settings content width cap is removed.
- The Copy Path toolbar action is back.
- Recents ordering and re-presenting a stuck folder prompt are restored.
- The text size ladder and folder control styling match 2.3.16.
- Code blocks regain the language label, Copy button and VS Code Light+/Dark+ syntax colors.
- English Font moves to Typography › Font; the text lint section is labelled AI Slop Check.
- Settings keep their existing keys and survive the upgrade.

Follow [INSTALL.md](INSTALL.md) to replace only the app. Reinstall the bundled `kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.22 (38)

## 한국어

타이포그래피 설정이 복원되고, 설정값이 앱 버전 변경 뒤에도 유지됩니다.

### 변경 사항

- 설정의 `디자인`·`코드` 분리 탭을 `타이포그래피` 하나로 통합했습니다. 코드 글꼴·간격·줄바꿈 설정은 타이포그래피 안에 있습니다.
- 요소 색상은 `테마`에서 라이트·다크별로 관리합니다.
- 타이포그래피 초기화는 테마 요소 색상을 보존합니다.
- `kissmark.textSize`, `kissmark.textAlign`, `kissmark.design-overrides`, `kissmark.theme`, `kissmark.theme-accents`의 안정적인 설정 키를 유지해 다음 앱 버전에도 설정을 이어갑니다.
- 폴더 전환 뒤 같은 문서에 연속으로 들어오는 MCP 검토 요청도 모두 처리합니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다. Claude Desktop을 사용하면 앱에 포함된 새 `kissmark.mcpb`를 다시 설치하세요.

## English

Typography settings are restored and preferences persist across app-version upgrades.

- The separate Design and Code panes are unified as Typography; code font, spacing and wrapping live inside it.
- Element colors are managed in Theme per Light/Dark appearance.
- Typography Reset All preserves theme element colors.
- Stable UserDefaults keys preserve text size, alignment, design overrides, theme and accent settings across versions.
- Repeated MCP review requests for the same document after switching folders are delivered correctly.

Follow [INSTALL.md](INSTALL.md) to replace only the app. Reinstall the bundled `kissmark.mcpb` in Claude Desktop because Desktop keeps its own copied extension.

---

# Kissmark 2.3.21 (37)

## 한국어

현재 개발 정본을 기준으로 공개 소스와 다운로드를 동기화합니다. 로컬 2.3.20의 UI를 유지하고, 배포 검수에서 발견한 반복 MCP 검토 요청 누락을 수정했습니다.

### 검색

- 사이드바의 **문서+돋보기** 버튼으로 문서 검색창을 여닫습니다. 기본은 숨김이며 헤더 구분선 아래 여백을 유지합니다. 폴더 전체와 열어 본 문서를 검색하고 프로젝트·에이전트 조건으로 기록을 좁힐 수 있습니다.
- 오른쪽 위 **돋보기** 또는 ⌘F는 문서 내 검색입니다. 대소문자·단어·정규식, 이전/다음 이동을 지원하며 읽기·편집·코드 보기와 코드 블록에서 결과를 강조합니다.
- 검색 패널을 닫거나 검색창을 숨겨도 검색어를 유지합니다. 좁은 창의 더보기와 접힌 iPad 툴바에서도 검색에 접근할 수 있습니다.
- 폴더를 바꾼 뒤 같은 문서에 연속으로 보내는 MCP 검토 요청이 빠지지 않도록 요청 식별을 수정했습니다. 실제 Release 앱에서 두 요청이 반영되고 문서 원문이 유지되는 것을 검증했습니다.

### 공개 2.3.16과의 차이

이번 배포는 현재 개발 정본의 동작을 그대로 따릅니다. 기존 공개 분기에만 있던 변경을 자동으로 다시 합친 버전은 아닙니다.

- 설정은 **디자인 / 코드**가 분리된 구성입니다. 요소 색은 디자인에서 편집하며 디자인 전체 초기화 시 함께 초기화됩니다.
- 공개판의 **경로 복사** 툴바 항목과 항상 보이는 코드 블록 언어/복사 머리글은 포함하지 않습니다. 코드 도구는 현재 앱의 읽기·편집 보기 방식으로 표시하고, 문법 색은 앱 테마를 따릅니다.
- 글자 크기 단계와 문서 정보·검토 카드 글자 크기가 공개 2.3.16과 다릅니다.
- 오래된 폴더 권한 복원, 반복 폴더 선택 요청, 열기 실패 시 최근 기록과 연결 상태 갱신은 현재 정본의 구현을 따릅니다. 공개판의 별도 보완이 모두 포함되었다고 주장하지 않습니다. 이 차이는 소스 비교 결과이며 모든 조건의 실행 검증을 뜻하지 않습니다.

### 설치와 검증

[설치 안내](INSTALL.md)에 따라 앱만 교체하세요. Claude Desktop 확장을 사용하면 앱에 포함된 새 `kissmark.mcpb`도 다시 설치해야 합니다. 문서·설정·기록·연결을 초기화하지 않습니다.

배포물은 Apple Silicon·Intel용 ad-hoc 서명이며 Apple 공증과 내장 iCloud 권한은 없습니다. 정확한 소스, 아키텍처, 체크섬과 실제 검증 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`을 확인하세요. Intel·macOS 14 실제 실행과 전체 iOS 기능 검증은 수행하지 않았습니다.

## English

Public source and downloads follow the current canonical development state. This keeps the local 2.3.20 interface and fixes a repeated MCP review-delivery failure found by the package gate.

- **Search Documents:** the document-and-magnifier sidebar control reveals a field hidden by default, with spacing below the header divider. Search the Folder or Opened Documents, with project/agent filters for recorded documents.
- **Find in Document:** the top-right magnifier or Cmd-F supports case, whole-word and regex options, next/previous navigation, and highlights in Read/Edit/Source and fenced code.
- Queries survive dismissal and hiding. Search remains reachable through narrow-window overflow and the collapsed iPad toolbar.
- Repeated MCP review requests after changing folders now carry distinct delivery identities even for the same URL. The real Release-app regression consumed both requests without changing document bytes.

### Compatibility with public 2.3.16

This follows the current canonical interface, not an automatic union of public-branch-only changes. Settings have separate **Design / Code** panes; element colors live in Design and are included in its reset. The public **Copy Path** toolbar action and always-visible code language/Copy header are not retained; code tools follow the current Read/Edit presentation and syntax uses app-theme colors. Text-size steps and info/review typography differ. Stale-folder grants, repeated picker requests, failed-open recents and connection refresh follow the canonical implementation; inclusion of every earlier public fix is not claimed. These are static source differences, not exhaustive runtime results.

Follow [INSTALL.md](INSTALL.md), replace only the app, and reinstall its MCPB if using Claude Desktop's copied extension. Signing remains ad-hoc, without notarization or built-in iCloud entitlements. See the manifest, checksums and validation attachment for exact provenance and exercised scope; Intel/macOS 14 runtime and a full iOS functional suite are not verified.

---

# Kissmark 2.3.16 (32)

## 한국어

코드 블록에 언어 이름과 복사 버튼이 있는 머리글을 달고, VS Code처럼 문법 색을 입힙니다.

### 변경 사항

- 코드 블록 위에 머리글 줄을 추가했습니다. 왼쪽에 언어 이름, 오른쪽에 **복사** 버튼이 늘 보이며, 복사하면 잠시 **복사됨**으로 바뀝니다. 편집 모드에서는 언어 이름을 눌러 언어를 바꿀 수 있습니다. 언어가 없는 블록은 읽기 모드에서 이름을 비워 둡니다.
- 코드 색을 VS Code 기본 테마(라이트: Light+, 다크: Dark+)의 토큰 색으로 바꿨습니다. 키워드, 제어문, 함수, 타입과 클래스, 변수와 속성, 상수, 문자열, 숫자, 정규식, 주석, HTML 태그와 속성을 구분해 칠합니다. 연산자와 괄호는 본문 글자색을 씁니다.
- 코드 블록의 기본 글자색을 본문 글자색으로 바꿨습니다. 인라인 코드 색은 그대로입니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Code blocks get a header with the language name and a Copy button, and VS Code-style syntax colors.

### Changes

- A header bar sits above each code block: the language name on the left and an always-visible **Copy** button on the right, which briefly reads **Copied**. In Edit Mode the language name opens the language picker. Blocks without a language leave the name empty in Read Mode.
- Code colors follow VS Code's default themes (Light+ in light, Dark+ in dark): keywords, control flow, functions, types and classes, variables and properties, constants, strings, numbers, regular expressions, comments, and HTML tags and attributes. Operators and brackets use the text color.
- Code block text now defaults to the body text color; inline code keeps its color.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.15 (31)

## 한국어

설정의 디자인을 타이포그래피로 바꾸고, 코드 설정을 그 안에 합치고, 요소 색을 테마로 옮깁니다.

### 변경 사항

- **설정 → 디자인**의 이름을 **타이포그래피**로 바꿨습니다. 글자 크기, 정렬, 글꼴, 간격, 요소별 크기와 굵기를 여기서 조절합니다.
- 2.3.14의 **설정 → 코드**를 타이포그래피 안의 **코드** 섹션으로 합쳤습니다. 설정 상단 항목은 다시 여섯 개입니다.
- 요소별 색(본문, 제목, 코드, 인용, 표, 링크, 구분선)은 **설정 → 테마 → 요소 색**으로 옮겼습니다. 라이트와 다크에 따로 저장하며 모든 테마에 공통으로 적용합니다. 요소마다 **테마 색으로** 버튼이 있습니다.
- 타이포그래피의 **모두 초기화**는 요소 색을 유지합니다. 저장된 값은 형식이 바뀌지 않아 그대로 이어집니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Settings › 디자인 becomes Typography, absorbs the code settings, and element colors move to Theme.

### Changes

- **Settings → Design** is now **Typography**: text size, alignment, fonts, spacing, and per-element size and weight.
- The 2.3.14 **Settings → Code** pane is now the **Code** section inside Typography; the settings header is back to six items.
- Per-element colors moved to **Settings → Theme → Element Colors**, saved separately for Light and Dark and shared by every theme, each with **Use Theme Color**.
- Typography's **Reset All** keeps element colors. Saved values keep their format and carry over.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.14 (30)

## 한국어

코드 블록을 다시 선택하고 복사할 수 있게 하고, 코드 전용 설정을 추가합니다.

### 수정 사항

- 코드 블록을 마우스로 끌어 선택하고 복사할 수 있습니다. 문서를 누르는 순간 본문이 아래로 밀려 선택이 잡히지 않던 문제와 선택 영역이 코드 배경에 가려 보이지 않던 문제를 고쳤습니다. 읽기 모드에서는 코드 안에 커서와 현재 줄 강조를 표시하지 않습니다.
- 라이트 테마에서 코드 블록의 줄 번호가 검은 배경에 회색 글씨로 보이던 문제를 고쳤습니다. 코드 색은 이제 선택한 테마 색을 따릅니다.
- 긴 코드 줄은 블록 너비에서 자동으로 줄을 바꿉니다. 양끝 맞춤 문서에서도 코드 공백이 늘어나지 않습니다.

### 새 기능

- **설정 → 코드**를 추가했습니다. 코드 글꼴(설치된 고정폭 글꼴 목록, 이름 직접 입력, 서체 관리자 열기), 행간, 자간, 장폭, 긴 줄 자동 줄바꿈을 조절합니다. 이전 디자인 탭의 코드 자간은 이 탭으로 옮겼으며 저장된 값은 유지됩니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Code blocks can be selected and copied again, and code gets its own settings pane.

### Fixes

- Dragging across a code block selects it and Copy works. Pressing in the document no longer pushes the page down under the pointer, and the selection is no longer hidden behind the code background. Read Mode shows no caret or active line inside code.
- In light themes the code block's current line number no longer shows gray on a black band; code colors follow the selected theme.
- Long code lines wrap at the block width, and justified documents no longer stretch spaces in code.

### New

- **Settings → 코드** sets the code font (installed monospaced fonts, a typed font name, or Font Book), line height, letter spacing, measure and long-line wrapping. Code letter spacing moved here from 디자인; saved values are kept.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.13 (29)

## 한국어

설정 섹션 머리글 색이 테마를 따라가게 합니다.

### 수정 사항

- 설정 섹션 머리글(본문, 글꼴, 간격 등)이 고정된 액센트 색 대신 선택한 테마의 포인트 색을 따릅니다. 시스템 테마에서는 시스템 액센트를 유지합니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

The settings section headers now follow the selected theme's accent.

### Fixes

- Settings section headers (본문, 글꼴, 간격…) use the chrome palette's accent instead of a fixed tint, so they recolor with the selected theme. 시스템 keeps the platform accent.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.12 (28)

## 한국어

설정 헤더의 섹션 알약을 하나의 캡슐로 묶고 동작 버튼을 정리합니다.

### 수정 사항

- 섹션 알약(일반…미러)을 하나의 캡슐 박스로 묶었습니다. 알약 높이는 닫기 아이콘 버튼과 같은 28pt입니다.
- 초기화·저장 버튼을 없애고 닫기만 오른쪽에 남겼습니다. 설정은 바뀔 때마다 적용되므로 별도 저장 동작이 필요 없습니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Groups the settings section pills into one capsule and trims the actions.

### Fixes

- The section pills (일반…미러) sit inside a single outlined capsule, and their height matches the 닫기 icon button's 28pt.
- 초기화 and 저장 are gone; only 닫기 remains on the right. Settings apply live, so no separate save action is needed.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.11 (27)

## 한국어

연결 탭 배치를 다듬고 설정 섹션 머리글을 본문과 구분합니다.

### 수정 사항

- 진단의 상태(확인 필요 / 응답 확인됨)를 뱃지로 연결 검색 기능 옆에 표시하고, 검색 버튼을 같은 행 오른쪽 끝으로 옮겼습니다.
- 연결 탭의 첫 행에서 안내 텍스트는 왼쪽, 연결 검색·CLI 설치 버튼은 오른쪽 끝에 나란히 배치했습니다. CLI 설치…의 줄임표를 뗐습니다.
- 설정 섹션 머리글(본문, 글꼴, 간격 등)을 작고 굵은 포인트 색으로 바꿔 본문 텍스트와 구분됩니다.
- 설정 행 박스의 안쪽 여백을 다시 넓혔습니다(세로 16pt, 가로 20pt).

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Refines the connections pane layout and distinguishes settings section headers.

### Fixes

- The diagnostics state (확인 필요 / 응답 확인됨) is a small badge next to the 연결 검색 기능 label, and 검색 moves to the row's trailing end.
- The connections pane's first row puts the empty-state text on the left with 연결 검색 · CLI 설치 side by side on the right; CLI 설치… drops its ellipsis.
- Settings section headers (본문, 글꼴, 간격…) render small, semibold and in the accent color so they read as labels, not body text.
- Settings row boxes widen their inner insets again (16pt vertical, 20pt horizontal).

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.10 (26)

## 한국어

설정 헤더의 항목과 동작 버튼 모양을 다듬습니다.

### 수정 사항

- 설정 섹션 항목(일반…미러) 각각이 알약 버튼을 가집니다. 항목 사이 여백이 넓어졌고, 선택한 알약만 유리 채움 위에 살짝 어두운 선택색이 얹힙니다.
- 닫기·초기화·저장이 텍스트에서 아이콘 원형 버튼으로 바뀌었습니다(닫기 ✕, 초기화 ↺, 저장 ✓). 앱 툴바의 아이콘 버튼과 같은 모양입니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Refines the settings header's section pills and action buttons.

### Fixes

- Each settings section item (일반…미러) is its own capsule button now, spaced further apart; only the selected pill carries the glass fill plus a soft ink wash.
- 닫기 · 초기화 · 저장 move from text to icon circle buttons (x / rotate-ccw / check) matching the app's toolbar buttons.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.9 (25)

## 한국어

헤더 폴더 버튼의 아이콘 대비를 높입니다.

### 수정 사항

- 헤더 폴더 버튼의 폴더 아이콘과 양쪽 꺽쇠가 흐린 회색으로 그려져 유리 채움 위에서 잘 보이지 않았습니다. 이제 라벨과 같은 잉크 색으로 그려집니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Raises the contrast of the header folder button's glyphs.

### Fixes

- The folder icon and the up-down switch chevron in the header folder button were drawn in a muted gray that vanished against the glass fill; they render in the label's ink now.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.8 (24)

## 한국어

본문 글자 크기 체계를 다시 잡고, 설정 헤더와 폴더 버튼 모양을 다듬습니다.

### 수정 사항

- 글자 크기 다섯 단계를 12/13/14/18/21px로 다시 정했습니다. 중간(기본)은 이전 기본보다 4px 작아지고, 크게는 이전 기본 크기(18px), 아주 크게는 이전 크기(21px)입니다. 24px 단계는 사라졌습니다.
- 문서 정보와 검토 카드의 글자 크기를 본문과 같게 통일했습니다. 이전에는 본문의 80%로 표시됐습니다. Frontmatter 박스는 종전처럼 한 단계 작게 유지합니다.
- 헤더의 폴더 버튼을 알약 모양으로 바꿨습니다(유리 채움과 테두리 모두).
- 설정 헤더 박스도 알약 모양으로 바꾸고, 섹션 항목은 왼쪽에, 닫기·초기화·저장 세 버튼을 오른쪽 끝에 배치했습니다. 초기화는 한 번 되물은 뒤 화면 모드·테마·글자 크기·간격·언어·글꼴 등 설정을 기본값으로 되돌립니다(폴더·문서·검토 기록은 그대로).

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Re-cuts the body text size ladder and refines the settings header and folder button shapes.

### Fixes

- The five body sizes are now 12/13/14/18/21px at the wide viewport: 중간 (기본) drops 4px from the old 18px default, 크게 takes the old default's 18px, 아주 크게 takes the old 크게's 21px, and the 24px step is gone.
- The 문서 정보 and 검토 cards render at the body size instead of 80% of it. The Frontmatter box keeps its smaller metadata step.
- The header folder button is a full capsule (glass fill and outline).
- The settings header box is a capsule too, with section labels on the left and 닫기 · 초기화 · 저장 on the trailing end. 초기화 asks once and resets the settings keys — appearance, theme, text size, spacing, language, fonts and update checks — never folders, documents or review history.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.7 (23)

## 한국어

설정 창 헤더의 잔움직임을 없애고 행 여백을 넓힙니다.

### 수정 사항

- 설정 헤더를 고정된 박스와 텍스트로 바꾸고, 선택한 항목에만 글래스 캡슐이 부드럽게 이동합니다. 시스템 탭 캡슐의 선택 모핑(항목 폭이 달라 클릭마다 헤더가 흔들리던 것)을 대체합니다. 글래스모피즘은 그대로 유지합니다.
- 설정 창이 처음 열릴 때 화면 전체 크기로 열리던 문제를 고쳤습니다. 680×600 기본 크기로 가운데 정렬해 다시 열립니다.
- 설정의 모든 행(박스) 안쪽 여백을 넓혀 텍스트가 박스에 바짝 붙지 않습니다. 세로 12pt, 가로 16pt.
- 일반 탭에서 텍스트 정리가 머리글과 항목으로 두 번 반복되던 것을 AI 슬롭 검사(머리글) / 슬롭 제거(항목)로 바꿨습니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Calms the Settings header and widens row padding.

### Fixes

- The settings header is now a static box of labels with a glass capsule that glides behind the selected section. This replaces the system tab capsule whose selection morph (labels of different widths) read as the whole header wobbling on every click. The glassmorphism stays.
- A fresh settings window no longer opens at full screen; it opens centered at the 680×600 default.
- Every settings row (box) applies shared inner insets — 12pt vertical, 16pt horizontal — so text no longer hugs the box edges.
- 일반's duplicated 텍스트 정리 header/toggle become AI 슬롭 검사 (header) / 슬롭 제거 (item).

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.6 (22)

## 한국어

설정 창의 주기적인 버벅임을 없애고 여백을 넓힙니다.

### 수정 사항

- 연결 탭은 5초마다 검색 결과를 확인하는데, 내용이 바뀌지 않아도 화면 전체를 다시 그려 설정 창이 주기적으로 버벅였습니다. 이제 변화가 있을 때만 다시 그립니다.
- 설정 행 사이 간격을 8→12pt로, 행 안 내용 블록 사이를 12→16pt로, 디자인 탭 슬라이더 행 안쪽을 4→8pt로 넓혔습니다.
- 연결 탭 진단 행의 꺽쇠를 12pt에서 16pt로 키웠습니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Removes the periodic stutter in the Settings window and widens spacing.

### Fixes

- The connections pane polled discovery every 5 seconds and re-rendered the whole Form even when nothing changed; identical snapshots are skipped now.
- Settings row gaps grow from 8 to 12pt, in-row content blocks from 12 to 16pt, and the design tab's slider rows from 4 to 8pt.
- The diagnostics row chevron grows from 12 to 16pt.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.


# Kissmark 2.3.5 (21)

## 한국어

연결 탭의 진단 공개 행을 고칩니다.

### 수정 사항

- 진단 행의 꺽쇠가 라벨 왼쪽에 있던 것을 오른쪽 끝으로 옮겼습니다. 펼칠 때 꺽쇠가 아래로 회전합니다.
- 진단을 펼쳤을 때 아래 내용 글자가 진단 라벨보다 커 보이던 문제를 고쳤습니다. 라벨을 본문 크기로 명시해 내용과 같은 위계를 가집니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Fixes the diagnostics disclosure row in the 연결 tab.

### Fixes

- The diagnostics row's chevron sat left of the label; it is on the trailing edge now and rotates downward when expanded.
- Expanding 진단 showed body text larger than the label itself; the label is explicitly body-sized, so it holds the same hierarchy as the rows it reveals.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.

# Kissmark 2.3.4 (20)

## 한국어

설정 창의 디자인 문제를 고칩니다.

### 수정 사항

- 설정 창 위 탭 메뉴를 누를 때마다 헤더가 흔들리던 문제를 고쳤습니다. 탭마다 창 제목이 따로 바뀌던 것이 원인이었고, 이제 설정 창 제목은 어떤 탭에서도 설정으로 유지됩니다.
- 연결 탭의 행이 다른 탭과 다른 선택 표시를 함께 그리던 문제를 고쳤습니다. 디자인 탭과 같은 공개 행 구성으로 돌렸습니다.
- 연결 검색 창이 다른 설정 화면과 다른 여백과 행 구성을 쓰던 문제를 고쳤습니다. CLI 설치 창과 같은 grouped Form 스타일로 바꿨습니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Fixes design problems in the Settings window.

### Fixes

- The header no longer wobbles each time a settings tab is clicked. Every tab used to swap the window title, which re-laid out the macOS 26 glass header; the Settings window title now stays 설정 on every tab.
- The rows in the 연결 tab drew a second, custom selection state next to the system disclosure treatment; they are plain disclosure rows like the 디자인 tab again.
- The 연결 검색 sheet used different margins and row construction from every other pane; it is a grouped Form now, matching the CLI 설치 sheet.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.

# Kissmark 2.3.3 (19)

## 한국어

문서 경로를 에이전트에게 바로 넘기는 경로 복사 버튼과, 폴더를 옮겨 다닐 때 최근 목록과 폴더 권한·iCloud 폴더를 안정적으로 유지하는 수정을 담습니다.

### 새 기능

- 툴바에 경로 복사 버튼이 생겼습니다. 보관과 설정 사이에 있고, 열린 문서의 파일 경로를 클립보드에 일반 텍스트와 파일 URL로 동시에 넣습니다. 에이전트 대화창에 바로 붙여 넣을 수 있고, 연결된 에이전트는 MCP의 recent_documents로도 같은 경로를 가져올 수 있습니다. 문서가 없으면 비활성입니다.
- 설정 › 디자인에 글꼴 섹션이 생겼습니다. 영문 글꼴 선택이 여기로 이동했고, 한글은 Pretendard, 코드는 Jetendard로 표시됩니다. 설정 › 일반의 언어 섹션은 앱 언어 선택만 보여줍니다.

### 수정 사항

- 폴더가 바뀌거나 에이전트가 다른 폴더의 문서를 열어도 최근 목록이 사라지지 않고, 열린 문서가 항상 최상위에 기록됩니다. iCloud에서 아직 내려받지 못한 문서처럼 열기가 실패해도 최근에 올라와 나중에 다시 열 수 있습니다.
- 현재 문서의 폴더 열기…(부모 폴더 권한)을 같은 문서에서 다시 요청하면 패널이 다시 나타납니다. 한 번 나타나지 않은 뒤 버튼이 죽어 있던 경우를 막습니다.
- 폴더 선택 패널이 한 번 사라지지 못한 뒤 버튼이 계속 무반응이던 경우를 자가 복구합니다.
- iCloud 폴더의 북마크가 stale로 표시되면 저장된 폴더를 버리지 않고 새 북마크로 갱신합니다. 재실행 시 폴더가 다른 폴더로 조용히 바뀌던 경우를 막습니다.
- 설정 창이 자체 680pt 고정 상한을 두지 않습니다. 넓은 창에서 항목 배경과 스크롤바가 여백 한가운데 끊기지 않습니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요가 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다. 앱 내장 iCloud 폴더는 제공하지 않지만 Finder의 iCloud Drive 폴더는 직접 선택할 수 있습니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Adds a copy-path toolbar action that hands a document path straight to an agent, plus fixes that keep the recents list, folder prompts, and the iCloud folder stable while switching folders.

### New

- A 경로 복사 (copy path) toolbar button sits between Archive and Settings. With a Document open it copies the file path to the clipboard as both plain text and a file URL — paste it straight into an agent chat; a connected agent can also read the same path through the MCP recent_documents tool. It is disabled without an open Document.
- Settings › 디자인 gains a 글꼴 (fonts) section that owns the English font choice; Hangul stays Pretendard and code stays Jetendard. The language section in Settings › 일반 now shows only the app language.

### Fixes

- The recents list survives folder changes and agent opens, and every open — including a failed load such as a not-yet-downloaded iCloud copy — records the Document at the top so it can be retried later.
- Repeating 현재 문서의 폴더 열기… (the parent-folder grant) for the same Document presents the panel again instead of leaving a lost prompt behind.
- The Folder picker un-sticks itself when a previous presentation failed silently.
- A stale iCloud folder bookmark is re-persisted fresh instead of dropping the saved Folder, which used to switch the next launch to a fallback folder.
- Settings no longer imposes its own 680pt width cap, so row washes and the scrollbar do not stop short of the margins on wider windows.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified. The built-in iCloud folder is unavailable, but an iCloud Drive folder can be selected through Finder.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.

# Kissmark 2.3.2 (18)

## 한국어

이미 열린 문서에 MCP로 검토 항목을 추가했을 때 바로 반영되지 않던 문제를 수정합니다.

### 수정 사항

- 다른 폴더의 문서를 연 뒤 같은 문서에 검토 항목을 추가해도 검토 카드와 본문 강조가 갱신됩니다. 다른 문서를 열었다 돌아올 필요가 없습니다.
- 같은 문서에 연속으로 도착하는 검토 요청도 처리합니다.
- 검토 항목을 반영할 때 열려 있는 편집 세션을 그대로 사용합니다. 편집 모드와 미저장 내용을 버리거나 문서를 디스크에서 강제로 다시 읽지 않습니다.
- 실제 앱과 MCP 도구를 사용하는 격리 회귀 검사를 추가했습니다. 문서 파일을 변경하지 않고 검토 요청이 반영되는지 확인합니다.

### 설치와 지원 범위

[설치 안내](INSTALL.md)를 따라 앱만 교체하세요. 문서, 설정, 검토 기록이나 에이전트 연결 설정을 초기화할 필요는 없습니다.

프로젝트 MIT License와 외부 구성요소 고지는 그대로 유지합니다. 배포물은 Apple Silicon·Intel 바이너리를 포함하는 ad-hoc 서명 앱이며 Apple 공증은 없습니다. Intel, macOS 14, iOS 실제 실행과 외부 GUI 설치창의 최종 승인은 미검증입니다. 앱 내장 iCloud 폴더는 제공하지 않지만 Finder의 iCloud Drive 폴더는 직접 선택할 수 있습니다.

정확한 소스 커밋, 체크섬과 검수 범위는 `release-manifest.json`, `SHA256SUMS`, `validation.json`에 기록합니다.

## English

Fixes review points not appearing immediately when an agent adds them through MCP to an already-open document.

### Fixes

- After opening a document in another folder, adding review points to that same document updates the review card and document highlights. Switching to another document and back is no longer required.
- Consecutive review requests for the same document are processed as well.
- Review ingestion keeps the current editing session. It does not discard edit mode or unsaved text, or force a reload from disk.
- Adds an isolated regression check using the real application and MCP helper. It verifies review ingestion without modifying document files.

### Installation and support

Follow the [installation guide](INSTALL.md) to replace only the app. Documents, settings, review history, and agent connection configuration do not need to be reset.

The project MIT License and third-party notices are unchanged. The distribution includes Apple Silicon/Intel binaries with ad-hoc signing and no Apple notarization. Intel, macOS 14, iOS runtime and final approval in external graphical installers remain unverified. The built-in iCloud folder is unavailable, but an iCloud Drive folder can be selected through Finder.

`release-manifest.json`, `SHA256SUMS`, and `validation.json` record the exact source commit, artifact checksums, and verification scope.
