# Kissmark: 설치 / Installation

## 한국어

### 다운로드와 설치

1. [최신 릴리스](https://github.com/foxion37/kissmark-releases/releases/latest)에서 DMG와 `SHA256SUMS`를 받습니다. 버전·빌드 번호와 파일 이름의 커밋 값은 같은 릴리스의 `release-manifest.json`으로 확인할 수 있습니다.
2. 다운로드한 폴더에서 아래 명령으로 DMG의 체크섬을 확인합니다. 결과가 `OK`일 때만 계속합니다. 소스 ZIP도 받았다면 같은 명령으로 함께 검사합니다.
3. 기존 Kissmark에서 편집을 저장하고 앱을 종료합니다. DMG를 열고 `Kissmark.app`을 Applications로 복사합니다. 기존 설치본이 있다면 앱만 교체하며, 문서나 설정을 초기화할 필요는 없습니다.
4. Applications의 Kissmark를 실행합니다. 설정 → 일반에서 한국어·영어와 영문 글꼴을 선택할 수 있습니다. 언어와 영문 글꼴 변경은 다음 실행부터 적용됩니다.

```sh
shasum -a 256 -c SHA256SUMS --ignore-missing
```

### 첫 실행의 보안 승인

이 배포물은 **ad-hoc 서명이며 Apple 공증은 없습니다.** macOS가 실행을 막으면 다운로드 출처와 체크섬을 확인한 뒤 시스템 설정 → 개인정보 보호 및 보안에서 해당 앱의 실행을 승인합니다. macOS 보안 기능 전체를 끄지 마세요.

신뢰한 앱을 명령으로 승인해야 하는 경우에만 다음을 실행합니다. 이 명령은 Kissmark와 내장 MCP 실행 파일의 격리 표시를 제거합니다. 다른 앱이나 다운로드 폴더 전체에 적용하지 마세요.

```sh
xattr -dr com.apple.quarantine /Applications/Kissmark.app
```

### MCP 연결

설정 → 연결에서 이 Mac의 후보를 검색하고 필요한 항목만 추가합니다. CLI 설치나 MCP 등록은 표시된 명령과 대상 에이전트, 사용자 공통(global) 또는 프로젝트 범위를 확인한 뒤 직접 승인합니다. 검색과 목록 추가만으로 설치하거나 기존 세션을 강제로 바꾸지 않습니다.

직접 MCP 클라이언트를 설정할 때의 실행 파일은 다음과 같습니다. Claude Desktop 확장 파일은 `/Applications/Kissmark.app/Contents/Resources/kissmark.mcpb`에 있습니다.
앱 업데이트 후 Claude Desktop 확장을 사용한다면 새 `kissmark.mcpb`를 다시 설치하세요. Desktop은 확장을 복사해 보관하므로 앱 교체만으로 그 복사본이 갱신되지는 않습니다.


```text
/Applications/Kissmark.app/Contents/Helpers/kissmark-mcp
```

### Windows 설치

Windows용은 서명하지 않은 설치 파일 `Kissmark-<버전>-windows-x64-setup-<커밋>.exe`로, Mac용 DMG와 같은 릴리스에 같은 버전 번호로 올라갑니다. 파일 이름 끝의 `<커밋>`은 그 릴리스 소스 커밋의 앞 7자리입니다. 관리자 권한 없이 현재 사용자에게만 설치되고(`%LOCALAPPDATA%\Kissmark`), `.md` 파일 연결은 바꾸지 않습니다.

1. [최신 릴리스](https://github.com/foxion37/kissmark-releases/releases/latest)에서 설치 파일과 `SHA256SUMS`를 받습니다.
2. PowerShell에서 체크섬을 확인합니다. 출력된 `Hash` 값(대소문자 무관)이 `SHA256SUMS`에 적힌 그 파일의 값과 같을 때만 계속하고, 다르면 실행하지 말고 다시 받습니다.

   ```powershell
   Get-FileHash -Algorithm SHA256 .\Kissmark-<버전>-windows-x64-setup-<커밋>.exe
   ```

3. 설치 파일을 실행합니다. 설치 화면은 한국어입니다. 마지막 화면에서 **Kissmark 실행하기**와 **바탕화면 바로가기 만들기**를 고를 수 있습니다.
   - **SmartScreen이 "Windows의 PC 보호"를 띄우는 경우**: 유료 인증서로 서명하지 않아서 처음 실행할 때 나옵니다. **추가 정보**를 누른 뒤 **실행**을 누릅니다.
   - **스마트 앱 컨트롤(Smart App Control)이 켜져 있는 경우**: 서명하지 않은 설치 파일은 차단되고 계속할 방법이 없습니다. Windows 보안 설정에서 스마트 앱 컨트롤을 끈 뒤에만 설치할 수 있습니다.
   - **WebView2**: Kissmark는 Microsoft Edge WebView2 런타임을 씁니다. 최신 Windows 11에는 이미 있고, 없는 PC에서는 설치 중에 내려받으므로 그때 인터넷 연결이 필요합니다.
4. **새 버전으로 올리기**: Windows판에는 업데이트 확인 기능이 없습니다. 새 버전은 릴리스 페이지(`releases/latest`)에서 직접 확인하고(GitHub 저장소의 Watch에서 Releases를 고르면 알림을 받습니다) 같은 방법으로 이전 버전 위에 설치합니다. 설치 전에 Kissmark를 닫습니다. 실행 중이면 안내가 나오고, **확인**을 누르면 앱이 저장하지 않고 바로 종료되어 기존 문서에 방금 입력한 내용을 잃을 수 있습니다. "이미 설치되어 있습니다" 화면에서는 기본 선택인 **설치하기 전에 제거하기**로 진행하고, 이어지는 제거 화면의 **애플리케이션 데이터 삭제하기**는 선택하지 않아야 설정, 고정한 문서, 최근 문서와 복구 파일이 남습니다.
5. **지원하는 파일**: UTF-8로 저장된 Markdown 파일(`.md`, `.markdown`)만 엽니다. CP949나 EUC-KR 같은 옛 한글 인코딩 파일은 열 수 없다는 안내만 나오고, 파일은 바꾸지 않습니다.
6. **삭제**: Windows 설정의 **앱** → **설치된 앱**에서 Kissmark를 제거합니다. **애플리케이션 데이터 삭제하기**를 고르면 설정과 복구 파일도 지워지고, 고르지 않으면 남습니다. 폴더의 Markdown 문서는 어느 쪽이든 건드리지 않습니다.

Windows판에는 MCP 연결(에이전트 연결), 검토 카드와 코멘트, 변경 표시, 열어 본 문서(기록) 검색, 테마와 글꼴·글자 크기 설정, 텍스트 정리, 보관, 미러, 설정 창이 없고, 화면은 한국어로만 나옵니다. 실제 실행 검증은 Windows 11 x64(빌드 26300, WebView2 158) 한 대에서만 했고, Windows 10, WebView2가 없는 PC의 설치, OneDrive 폴더 안의 문서, 다른 사용자 계정에서 본 설치 화면, 레이아웃 수정 뒤의 150% 화면 배율, 스마트 앱 컨트롤이 켜진 PC에서의 차단은 확인하지 않았습니다. 확인한 항목과 확인하지 않은 항목은 릴리스의 `validation.json`에 있습니다.

### 지원 범위와 고지

- macOS 14 이상용 arm64·x86_64 바이너리를 제공합니다. 실제 실행 검수 범위는 릴리스의 `validation.json`에 기록합니다. Intel, macOS 14, iOS에서의 실제 실행은 미검증입니다.
- 앱 내장 iCloud 폴더는 제공하지 않습니다. Finder의 iCloud Drive 폴더를 직접 선택할 수는 있습니다.
- 앱의 `Contents/Resources/Kissmark-LICENSE.txt`에 MIT 전문이 있습니다. `ThirdPartyNotices.txt`, 폰트 OFL 고지문과 `Jetendard-Upstream-Notices.txt`도 함께 포함됩니다.
- 소스와 빌드 안내: [README](README.md). 이번 변경: [릴리스 노트](RELEASE_NOTES.md).

## English

### Download and install

1. Download the DMG and `SHA256SUMS` from the [latest release](https://github.com/foxion37/kissmark-releases/releases/latest). Its `release-manifest.json` records the version, build and full source commit corresponding to the filename.
2. Run the command below in the download directory to verify the DMG. Continue only when it reports `OK`. If you also downloaded the source ZIP, the same command checks it too.
3. Save edits and quit the existing Kissmark app. Open the DMG and copy `Kissmark.app` to Applications. Replace only the existing app; documents and settings do not need to be reset.
4. Launch Kissmark from Applications. Settings → General lets you choose Korean/English and an English font. Language and English-font changes take effect on the next launch.

```sh
shasum -a 256 -c SHA256SUMS --ignore-missing
```

### First-launch security approval

This distribution is **ad-hoc signed and not notarized by Apple.** If macOS blocks it, check the download source and checksum, then approve the app in System Settings → Privacy & Security. Do not disable macOS security globally.

Only if you need to approve this trusted app from the command line, run the following. It removes quarantine attributes from Kissmark and its bundled MCP executable. Do not apply it to other apps or your entire Downloads folder.

```sh
xattr -dr com.apple.quarantine /Applications/Kissmark.app
```

### MCP integration

Use Settings → Connect to search this Mac and add only the candidates you need. Explicitly approve CLI installation or MCP registration after checking the displayed command, agent, and global or project scope. Searching and adding a list entry do not install anything or forcibly modify existing sessions.

For manual MCP client setup, use the executable below. The Claude Desktop extension is at `/Applications/Kissmark.app/Contents/Resources/kissmark.mcpb`.
After updating the app, reinstall the new `kissmark.mcpb` if you use the Claude Desktop extension. Desktop keeps its own copy, which replacing the app alone does not update.


```text
/Applications/Kissmark.app/Contents/Helpers/kissmark-mcp
```

### Windows installation

The Windows build is an unsigned installer, `Kissmark-<version>-windows-x64-setup-<commit>.exe`, attached to the same release as the macOS DMG with the same version number. The `<commit>` at the end is the first seven characters of the release's source commit. It installs for the current user only, without administrator rights (`%LOCALAPPDATA%\Kissmark`), and does not change the `.md` file association.

1. Download the installer and `SHA256SUMS` from the [latest release](https://github.com/foxion37/kissmark-releases/releases/latest).
2. Check the checksum in PowerShell. Continue only when the printed `Hash` (case-insensitive) equals that file's value in `SHA256SUMS`; otherwise do not run it and download it again.

   ```powershell
   Get-FileHash -Algorithm SHA256 .\Kissmark-<version>-windows-x64-setup-<commit>.exe
   ```

3. Run the installer. Its screens are in Korean. The last screen offers to launch Kissmark and to create a desktop shortcut.
   - **SmartScreen shows "Windows protected your PC"**: the installer is not signed with a paid certificate, so this appears on first run. Click **More info**, then **Run anyway**.
   - **Smart App Control is on**: unsigned installers are blocked with no way to continue. Installing requires turning Smart App Control off in Windows Security.
   - **WebView2**: Kissmark uses the Microsoft Edge WebView2 runtime. Current Windows 11 already has it; on a PC without it the installer downloads it, which needs an internet connection at that time.
4. **Upgrading**: the Windows build has no update check. Look for new versions on the release page (`releases/latest`; choosing Releases under Watch on the GitHub repository sends notifications) and install the new version over the old one the same way. Close Kissmark first. If it is running the installer says so, and **OK** ends the app at once without saving, so text just typed into an existing document can be lost. On the "already installed" screen keep the default (uninstall before installing), and leave the uninstall screen's delete-application-data box unticked to keep settings, pinned and recent documents and recovery files.
5. **Supported files**: only UTF-8 Markdown files (`.md`, `.markdown`) open. Legacy Korean encodings such as CP949 or EUC-KR show a cannot-open message, and the file is not changed.
6. **Uninstall**: remove Kissmark in Windows Settings → **Apps** → **Installed apps**. Ticking the delete-application-data box also removes settings and recovery files; leaving it unticked keeps them. Markdown documents in your folders are never touched.

The Windows build has no MCP (agent) integration, review cards or comments, change display, Opened Documents (Memory) search, themes or font and text-size settings, text cleanup, archive, mirror or settings window, and its screens are Korean only. Runtime verification was done on one Windows 11 x64 PC (build 26300, WebView2 158) only; Windows 10, installing on a PC without WebView2, documents inside a OneDrive folder, the installer screens seen from another user account, 150% display scaling after the layout fix, and the Smart App Control block on a PC that has it on were not checked. The release's `validation.json` lists what was and was not checked.

### Support and notices

- The app includes arm64/x86_64 binaries targeting macOS 14 or later. The release's `validation.json` records the runtime checks actually performed. Intel, macOS 14, and iOS runtime remain unverified.
- The built-in iCloud folder is unavailable. You can select an iCloud Drive folder through Finder.
- The full MIT license is at `Contents/Resources/Kissmark-LICENSE.txt`. The app also includes `ThirdPartyNotices.txt`, font OFL notices, and `Jetendard-Upstream-Notices.txt`.
- Source and build instructions: [README](README.md). Changes in this version: [release notes](RELEASE_NOTES.md).
