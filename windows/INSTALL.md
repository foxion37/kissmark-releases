# Kissmark for Windows 설치

Kissmark for Windows는 서명하지 않은 설치 파일(`Kissmark-<버전>-windows-x64-setup-<커밋>.exe`)로 배포합니다. 설치에 관리자 권한은 필요 없고, 현재 사용자 계정에만 설치됩니다(`%LOCALAPPDATA%\Kissmark`). `.md` 파일 연결은 바꾸지 않습니다.

## 1. 내려받기

GitHub 릴리스 페이지의 최신 릴리스에서 `Kissmark-<버전>-windows-x64-setup-<커밋>.exe`를 내려받습니다. Mac용 DMG와 같은 릴리스에 올라가며, 버전 번호도 같습니다. 파일 이름 끝의 `<커밋>`은 그 릴리스의 소스 커밋 앞 7자리입니다.

## 2. 체크섬 확인

릴리스에 함께 올라간 `SHA256SUMS`와 내려받은 파일의 SHA-256을 비교합니다. PowerShell에서:

```powershell
Get-FileHash -Algorithm SHA256 .\Kissmark-<버전>-windows-x64-setup-<커밋>.exe
```

출력된 `Hash` 값(대소문자 무관)이 `SHA256SUMS`에 적힌 해당 파일의 값과 같아야 합니다. 다르면 실행하지 말고 다시 내려받습니다.

## 3. 설치

설치 파일을 실행합니다. 설치 화면은 한국어, 영어, 일본어, 간체 중국어를 지원합니다. 마지막 화면에서 **Kissmark 실행하기**와 **바탕화면 바로가기 만들기**를 고를 수 있습니다.

- **SmartScreen이 "Windows의 PC 보호"를 띄우는 경우**: 설치 파일에 유료 인증서로 서명하지 않았기 때문에 처음 실행할 때 나옵니다. **추가 정보**를 누른 뒤 **실행**을 누릅니다.
- **스마트 앱 컨트롤(Smart App Control)이 켜져 있는 경우**: 서명하지 않은 설치 파일은 차단되고 계속할 방법이 없습니다. 설치하려면 Windows 보안 설정에서 스마트 앱 컨트롤을 끈 뒤 다시 실행해야 합니다.
- **WebView2**: Kissmark는 Microsoft Edge WebView2 런타임을 씁니다. 최신 Windows 11에는 이미 있습니다. 없는 PC에서는 설치 중에 내려받으므로 그때 인터넷 연결이 필요합니다.

설치 폴더 `%LOCALAPPDATA%\Kissmark`에 `kissmark.exe`와 `kissmark-mcp.exe`가 함께 설치됩니다. 헬퍼는 에이전트가 Kissmark에 Markdown 문서 열기를 요청하고 연결 상태를 확인하는 데 쓰입니다.

## 4. 새 버전으로 올리기

Kissmark는 앱을 열 때 한 번 공개 릴리스 페이지(`releases/latest`)에 새 버전이 있는지 물어봅니다. 문서나 파일에 관한 정보는 보내지 않고, 이 확인은 **설정 > 일반 > 업데이트 확인**에서 끌 수 있습니다. 새 버전이 있으면 알림과 설정에 표시되고, **업데이트**를 누르면 브라우저로 릴리스 페이지가 열립니다. 앱이 스스로 내려받거나 설치하지는 않으니, 설치 파일을 내려받아 같은 방법으로 설치합니다. 이전 버전 위에 그대로 설치하면 되고, 설정, 고정한 문서, 최근 문서, 저장하지 못한 내용의 복구 파일은 유지됩니다.

- 새 버전 설치 중에 **이미 설치되어 있습니다** 화면이 나오면 **제거하지 않기**를 선택합니다. 헬퍼를 사용 중인 에이전트 세션이 있어도 같은 폴더에 덮어써서 업그레이드할 수 있습니다. 화면에서 권장하는 **설치하기 전에 제거하기**로 진행하려면 에이전트 세션을 먼저 닫고, 제거 화면의 **애플리케이션 데이터 삭제하기**는 선택하지 않습니다.
- 같은 버전을 다시 설치할 때는 **컴포넌트 추가 및 재설치**를 선택합니다. 같은 폴더에 설치하면 헬퍼 경로가 유지되어 에이전트에 다시 등록할 필요가 없습니다. 실행 중이던 헬퍼는 Kissmark를 다시 열면 재연결을 시도합니다.
- 새 버전을 설치하기 전에 Kissmark를 닫습니다. 실행 중이면 실행 중이라는 안내가 나오고, **확인**을 누르면 앱이 저장하지 않고 바로 종료됩니다. 이때 복구되는 것은 저장하지 않은 새 문서와 저장에 실패한 문서의 내용뿐이고, 기존 문서에 방금 입력한 내용은 잃을 수 있습니다.

## 5. 에이전트 연결 등록

PowerShell에서 등록할 클라이언트와 범위에 맞는 명령을 하나씩 실행합니다. 변경 안내를 확인하고 `yes`를 입력하면 해당 클라이언트에 헬퍼의 절대 경로가 등록됩니다. `--dry-run`을 붙이면 변경 내용을 미리 볼 수 있습니다. 등록 후 에이전트가 새 설정을 읽도록 세션을 다시 시작합니다.

사용자 공통 등록

```powershell
$helper = "$env:LOCALAPPDATA\Kissmark\kissmark-mcp.exe"
& $helper install --client claude-code --scope user
& $helper install --client codex --scope user
& $helper install --client omp --scope user
```

프로젝트 등록은 `$project`에 실제 프로젝트의 전체 경로를 넣습니다.

```powershell
$helper = "$env:LOCALAPPDATA\Kissmark\kissmark-mcp.exe"
$project = 'C:\Projects\MyProject'
& $helper install --client claude-code --scope project --project $project
& $helper install --client codex --scope project --project $project
& $helper install --client omp --scope project --project $project
```

## 6. 지원하는 파일

UTF-8로 저장된 Markdown 파일(`.md`, `.markdown`)을 엽니다. CP949나 EUC-KR 같은 옛 한글 인코딩 파일은 열 수 없고, 열 수 없다는 안내만 나옵니다. 파일은 바꾸지 않습니다.

## 7. 제거

1. 에이전트에 등록했다면 Kissmark를 제거하기 전에 등록에 사용한 명령의 `install`을 `uninstall`로 바꿔 실행하고 승인합니다. 클라이언트, 범위, 프로젝트 경로는 등록할 때와 같아야 합니다. 예를 들어 Codex 사용자 공통 등록은 `& "$env:LOCALAPPDATA\Kissmark\kissmark-mcp.exe" uninstall --client codex --scope user`로 지웁니다.
2. Kissmark와 헬퍼를 사용 중인 에이전트 세션을 닫습니다. 그런 다음 Windows 설정의 **앱** > **설치된 앱**에서 Kissmark를 제거합니다. 제거 프로그램은 앱과 헬퍼 파일을 지웁니다. 남은 에이전트 등록은 클라이언트 설정에 남으며, 이후 에이전트가 연결을 시도하면 헬퍼 파일을 찾을 수 없다는 오류가 납니다.
3. 제거 화면에서 **애플리케이션 데이터 삭제하기**를 선택하지 않으면 설정, 복구 파일, 검토 기록, 연결 목록이 남습니다. 이 항목을 선택하면 Kissmark의 앱 데이터가 지워집니다. 작업 폴더의 Markdown 문서는 계속 사용할 수 있습니다.
