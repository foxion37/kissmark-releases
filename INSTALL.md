# Kissmark: 설치 / Installation

## 한국어

### 다운로드와 설치

1. [최신 릴리스](https://github.com/foxion37/kissmark-releases/releases/latest)에서 DMG와 `SHA256SUMS`를 받습니다. 버전·빌드 번호와 파일 이름의 커밋 값은 같은 릴리스의 `release-manifest.json`으로 확인할 수 있습니다.
2. 다운로드한 폴더에서 아래 명령으로 DMG의 체크섬을 확인합니다. 결과가 `OK`일 때만 계속합니다. 소스 ZIP도 받았다면 같은 명령으로 함께 검사합니다.
3. 기존 Kissmark에서 편집을 저장하고 앱을 종료합니다. DMG를 열고 `Kissmark.app`을 Applications로 복사합니다. 기존 설치본이 있다면 앱만 교체하며, 문서나 설정을 초기화할 필요는 없습니다.
4. Applications의 Kissmark를 실행합니다. 설정 → 일반에서 한국어·영어·일본어·간체 중국어와 영문 글꼴을 선택할 수 있습니다. 언어와 영문 글꼴 변경은 다음 실행부터 적용됩니다.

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

3. 설치 파일을 실행합니다. 설치 화면은 한국어, 영어, 일본어, 간체 중국어를 지원합니다. 마지막 화면에서 **Kissmark 실행하기**와 **바탕화면 바로가기 만들기**를 고를 수 있습니다. 설치 폴더에 `kissmark.exe`와 `kissmark-mcp.exe`가 함께 설치됩니다.
   - **SmartScreen이 "Windows의 PC 보호"를 띄우는 경우**: 유료 인증서로 서명하지 않아서 처음 실행할 때 나옵니다. **추가 정보**를 누른 뒤 **실행**을 누릅니다.
   - **스마트 앱 컨트롤(Smart App Control)이 켜져 있는 경우**: 서명하지 않은 이 설치 파일은 차단됩니다. 스마트 앱 컨트롤이 켜진 PC는 현재 지원하지 않습니다.
   - **WebView2**: Kissmark는 Microsoft Edge WebView2 런타임을 씁니다. 최신 Windows 11에는 이미 있고, 없는 PC에서는 설치 중에 내려받으므로 그때 인터넷 연결이 필요합니다. WebView2를 설치하지 못했다는 안내와 함께 설치가 중단되면 설치 파일을 다시 실행하세요.
4. **새 버전으로 올리기**. 기본적으로 앱을 열 때 한 번 새 버전을 확인합니다. **설정 → 일반 → 업데이트 확인**에서 끌 수 있습니다. 새 버전 알림에서 **업데이트**를 누르면 브라우저에 릴리스 페이지가 열립니다. 설치 파일을 내려받은 뒤 편집 중인 문서를 저장하고 Kissmark를 닫으세요. 설치 프로그램이 실행 중인 Kissmark를 닫으면 저장하지 않은 편집 내용이 사라질 수 있습니다. **이미 설치되어 있습니다** 화면에서 **제거하지 않기**를 선택하면 같은 폴더에 덮어씁니다. 먼저 제거하려면 헬퍼를 쓰는 에이전트 세션을 닫고 **애플리케이션 데이터 삭제하기**는 선택하지 마세요. 같은 버전을 다시 설치하려면 **컴포넌트 추가 및 재설치**를 선택합니다.
5. **지원하는 파일**. UTF-8로 저장된 Markdown 파일(`.md`, `.markdown`)을 엽니다. CP949나 EUC-KR 같은 인코딩을 사용한 파일에는 열 수 없다는 안내가 표시됩니다.
6. **제거**. 에이전트 등록을 해제하려면 아래 등록 명령에서 `install`을 `uninstall`로 바꾸고 같은 클라이언트와 범위, 프로젝트 경로를 사용하세요. Kissmark와 헬퍼를 사용 중인 세션을 닫고 Windows 설정의 **앱 → 설치된 앱**에서 Kissmark를 제거합니다. **애플리케이션 데이터 삭제하기**를 선택하면 설정, 복구 파일, 검토 기록, 연결 목록과 Windows 자격 증명 관리자에 저장한 Notion, Google 내보내기 토큰이 지워집니다. 작업 폴더의 Markdown 문서는 계속 사용할 수 있습니다.

#### Windows 에이전트 연결 등록

PowerShell에서 필요한 명령만 실행하고 안내를 확인한 뒤 `yes`를 입력합니다. `--dry-run`을 붙이면 변경을 미리 볼 수 있습니다. 등록 후에는 에이전트 세션을 다시 시작합니다. Codex에 헬퍼를 등록할 수 있으며 Windows에서 실행 중인 Codex 세션 검색은 지원하지 않습니다.

```powershell
$helper = "$env:LOCALAPPDATA\Kissmark\kissmark-mcp.exe"
& $helper install --client claude-code --scope user
& $helper install --client codex --scope user
& $helper install --client omp --scope user
```

프로젝트에 등록할 때는 `$project`를 실제 프로젝트의 전체 경로로 바꿉니다.

```powershell
$helper = "$env:LOCALAPPDATA\Kissmark\kissmark-mcp.exe"
$project = 'C:\Projects\MyProject'
& $helper install --client claude-code --scope project --project $project
& $helper install --client codex --scope project --project $project
& $helper install --client omp --scope project --project $project
```

Windows Server 2025(GitHub 러너)와 Windows Server 2022 가상 머신에서 검증합니다. Windows 11 PC에서는 이번 릴리스를 확인하지 않았습니다. Windows 10, WebView2가 없는 Windows 10·11 PC, 다른 표준 사용자, 그래픽 설치·제거 화면, 로그인한 데스크톱에서 시험 설치본 실행, 기존 설치 위 업그레이드, SmartScreen 경고와 스마트 앱 컨트롤 차단, 150% 배율, 물리 키보드와 한글 IME, SMB·FAT·exFAT, OneDrive 등 실제 클라우드 저장소, 실제 Claude Code·Codex·OMP 설정 등록, 두 번째 사용자와의 MCP 연결은 이번 릴리스의 검증 범위 밖입니다. 실행 환경과 결과는 `validation.json`에 기록합니다. 게시된 2.3.41 설치 파일은 WebView2가 없는 Windows Server 2022 가상 머신에서 조용한 설치, 실행, 제거를 3회 확인했습니다.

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
4. Launch Kissmark from Applications. Settings → General lets you choose Korean, English, Japanese or Simplified Chinese, and an English font. Language and English-font changes take effect on the next launch.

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

3. Run the installer. It supports Korean, English, Japanese and Simplified Chinese and offers to launch Kissmark or create a desktop shortcut. Setup places `kissmark.exe` and `kissmark-mcp.exe` in the install folder.
   - **SmartScreen shows "Windows protected your PC"**: the installer is not signed with a paid certificate, so this appears on first run. Click **More info**, then **Run anyway**.
   - **Smart App Control is on**: this unsigned installer is blocked. PCs with Smart App Control on are not currently supported.
   - **WebView2**: Kissmark uses the Microsoft Edge WebView2 runtime. Current Windows 11 already has it; on a PC without it the installer downloads it, which needs an internet connection at that time. If setup stops with a message that WebView2 could not be installed, run the installer again.
4. **Upgrading**. Kissmark checks for a new version once at launch by default. Use **Settings → General → Check for Updates** to turn it off. The update button opens the release page in your browser. Download the installer, save your documents, and close Kissmark. If the installer closes a running copy of Kissmark, unsaved edits can be lost. If setup says the app is already installed, choose **Do not uninstall** to install over the same folder. If you uninstall first, close agent sessions using the helper and leave **Delete the application data** unchecked. To reinstall the same version, choose **Add/Reinstall components**.
5. **Supported files**. Kissmark opens UTF-8 Markdown files (`.md`, `.markdown`). It shows a message for files using legacy encodings such as CP949 or EUC-KR.
6. **Uninstall**. To remove an agent registration, run its registration command below with `uninstall` in place of `install`, using the same client, scope and project path. Close Kissmark and agent sessions using the helper, then remove Kissmark from Windows **Settings → Apps → Installed apps**. **Delete the application data** removes settings, recovery files, review history, the managed connections list, and the Notion and Google export tokens stored in Windows Credential Manager. Your Markdown files stay in their folders.

#### Register the Windows MCP helper

Run only the command you need in PowerShell. Review the changes and enter `yes` to proceed. Add `--dry-run` to preview them. Restart the agent session afterward. Windows supports Codex MCP registration. Discovery of running Codex sessions is unsupported.

```powershell
$helper = "$env:LOCALAPPDATA\Kissmark\kissmark-mcp.exe"
& $helper install --client claude-code --scope user
& $helper install --client codex --scope user
& $helper install --client omp --scope user
```

For project registration, set `$project` to the full path of your project.

```powershell
$helper = "$env:LOCALAPPDATA\Kissmark\kissmark-mcp.exe"
$project = 'C:\Projects\MyProject'
& $helper install --client claude-code --scope project --project $project
& $helper install --client codex --scope project --project $project
& $helper install --client omp --scope project --project $project
```

Validation runs on Windows Server 2025 (GitHub-hosted) and a Windows Server 2022 virtual machine. This release was not checked on a Windows 11 PC. Windows 10, a Windows 10 or 11 PC without WebView2, a second standard user, graphical install and uninstall screens, launching the test copy on the signed-in desktop, upgrading an existing installation, SmartScreen and Smart App Control prompts or blocks, 150% scaling, physical keyboard input and Hangul IME, SMB/FAT/exFAT, real cloud storage such as OneDrive, real Claude Code/Codex/OMP configuration registration, and cross-user MCP connections are outside this release's verification scope. See `validation.json` for the runtime and results. The published 2.3.41 installer was installed silently, launched and uninstalled three times on a Windows Server 2022 virtual machine without WebView2.

### Support and notices

- The app includes arm64/x86_64 binaries targeting macOS 14 or later. The release's `validation.json` records the runtime checks actually performed. Intel, macOS 14, and iOS runtime remain unverified.
- The built-in iCloud folder is unavailable. You can select an iCloud Drive folder through Finder.
- The full MIT license is at `Contents/Resources/Kissmark-LICENSE.txt`. The app also includes `ThirdPartyNotices.txt`, font OFL notices, and `Jetendard-Upstream-Notices.txt`.
- Source and build instructions: [README](README.md). Changes in this version: [release notes](RELEASE_NOTES.md).
