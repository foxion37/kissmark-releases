//! Every sentence the registration CLI prints, in Korean and English. Commands, flags, `yes`,
//! error codes and paths never change with the language.

use super::env::Lang;
use super::{Change, Client, Failure, Noop, Scope};

pub(super) fn help(lang: Lang) -> String {
    match lang {
        Lang::Ko => r#"Kissmark MCP
  kissmark-mcp                      인수 없이 실행하면 에이전트용 stdio MCP 서버입니다.
  kissmark-mcp setup [--yes] [--dry-run]
  kissmark-mcp install --client CLIENT --scope user|project [--project 절대경로] [--profile OMP_PROFILE] [--yes] [--dry-run]
  kissmark-mcp uninstall --client CLIENT --scope user|project [--project 절대경로] [--profile OMP_PROFILE] [--yes] [--dry-run]
CLIENT: claude-code, codex, omp
user = 선택한 에이전트의 사용자 공통(global) 설정. 모든 에이전트에 등록하지 않습니다.
--dry-run = 바뀔 내용만 보여 주고 아무것도 쓰지 않습니다.
setup = 현재 사용자의 설치 경로(헬퍼와 앱)만 확인합니다. 파일, 에이전트 설정, 자동 시작은 바꾸지 않습니다."#
            .to_owned(),
        Lang::En => r#"Kissmark MCP
  kissmark-mcp                      without arguments, runs the stdio MCP server for agents.
  kissmark-mcp setup [--yes] [--dry-run]
  kissmark-mcp install --client CLIENT --scope user|project [--project ABSOLUTE_PATH] [--profile OMP_PROFILE] [--yes] [--dry-run]
  kissmark-mcp uninstall --client CLIENT --scope user|project [--project ABSOLUTE_PATH] [--profile OMP_PROFILE] [--yes] [--dry-run]
CLIENT: claude-code, codex, omp
user = the selected agent's user-wide (global) settings. It does not register every agent.
--dry-run = show what would change and write nothing.
setup = only checks the current user's install paths (helper and app). It changes no files, no agent settings and starts nothing."#
            .to_owned(),
    }
}

fn scope_title(lang: Lang, scope: Scope) -> &'static str {
    match (lang, scope) {
        (Lang::Ko, Scope::User) => "사용자 공통",
        (Lang::Ko, Scope::Project) => "선택한 프로젝트",
        (Lang::En, Scope::User) => "user-wide (global)",
        (Lang::En, Scope::Project) => "selected project",
    }
}

pub(super) fn header(lang: Lang, client: &str, scope: Scope, remove: bool) -> String {
    let scope = scope_title(lang, scope);
    match (lang, remove) {
        (Lang::Ko, true) => format!("{client}, {scope} 범위의 kissmark 등록을 제거합니다. 다른 MCP 설정과 실행 중인 세션은 유지합니다."),
        (Lang::Ko, false) => format!("{client}, {scope} 범위의 kissmark 등록을 설정합니다. 다른 MCP 설정과 실행 중인 세션은 유지합니다."),
        (Lang::En, true) => format!("Removing the kissmark registration for {client} in the {scope} scope. Other MCP settings and running sessions are kept."),
        (Lang::En, false) => format!("Setting up the kissmark registration for {client} in the {scope} scope. Other MCP settings and running sessions are kept."),
    }
}

pub(super) fn override_notice(lang: Lang, home: &str) -> String {
    match lang {
        Lang::Ko => format!("테스트 모드: KISSMARK_TEST_USERPROFILE의 임시 사용자 폴더({home})만 사용하며 Claude Code와 Codex 명령은 실행하지 않습니다."),
        Lang::En => format!("Test mode: only the temporary user folder from KISSMARK_TEST_USERPROFILE ({home}) is used, and no Claude Code or Codex command is run."),
    }
}

pub(super) fn unchanged(lang: Lang, noop: Noop) -> &'static str {
    match (lang, noop) {
        (Lang::Ko, Noop::AlreadyRegistered) => "이미 등록되어 있어 바꿀 내용이 없습니다.",
        (Lang::Ko, Noop::NotRegistered) => "등록되어 있지 않아 바꿀 내용이 없습니다.",
        (Lang::En, Noop::AlreadyRegistered) => "Already registered; nothing to change.",
        (Lang::En, Noop::NotRegistered) => "Not registered; nothing to change.",
    }
}

pub(super) fn config_file(lang: Lang, path: &str) -> String {
    match lang {
        Lang::Ko => format!("대상 설정 파일: {path}"),
        Lang::En => format!("Target config file: {path}"),
    }
}

pub(super) fn creates_dir(lang: Lang, path: &str) -> String {
    match lang {
        Lang::Ko => format!("필요하면 폴더를 만듭니다: {path}"),
        Lang::En => format!("Creates the folder if needed: {path}"),
    }
}

pub(super) fn working_dir(lang: Lang, path: &str) -> String {
    match lang {
        Lang::Ko => format!("실행 폴더: {path}"),
        Lang::En => format!("Working folder: {path}"),
    }
}

pub(super) fn command(lang: Lang, shown: &str) -> String {
    match lang {
        Lang::Ko => format!("실행할 명령: {shown}"),
        Lang::En => format!("Command to run: {shown}"),
    }
}

pub(super) fn unverified(lang: Lang) -> &'static str {
    match lang {
        Lang::Ko => "테스트 모드라 기존 kissmark 항목의 소유 여부는 확인하지 않았습니다. 실제 실행에서는 확인합니다.",
        Lang::En => "Test mode: whether an existing kissmark entry is ours was not checked. A real run checks it.",
    }
}

pub(super) fn json_change(lang: Lang, change: Change, entry: Option<&str>) -> String {
    let entry = entry.unwrap_or("");
    match (lang, change) {
        (Lang::Ko, Change::Add) => format!("mcpServers에 kissmark 항목을 추가합니다: {entry}"),
        (Lang::Ko, Change::Replace) => format!("mcpServers의 기존 kissmark 항목(이 헬퍼가 등록한 것)을 바꿉니다: {entry}"),
        (Lang::Ko, Change::Remove) => "mcpServers에서 kissmark 항목만 제거합니다.".to_owned(),
        (Lang::En, Change::Add) => format!("Adds a kissmark entry to mcpServers: {entry}"),
        (Lang::En, Change::Replace) => format!("Replaces the existing kissmark entry in mcpServers (registered by this helper): {entry}"),
        (Lang::En, Change::Remove) => "Removes only the kissmark entry from mcpServers.".to_owned(),
    }
}

pub(super) fn clears_disabled(lang: Lang) -> &'static str {
    match lang {
        Lang::Ko => "disabledServers에서 kissmark를 제거합니다.",
        Lang::En => "Removes kissmark from disabledServers.",
    }
}

pub(super) fn project_note(lang: Lang, client: Client) -> &'static str {
    match (lang, client) {
        (Lang::Ko, Client::ClaudeCode) => "프로젝트 항목은 Claude Code에서 승인해야 사용됩니다.",
        (Lang::Ko, Client::Codex) => "Codex가 이 프로젝트의 .codex 설정을 신뢰하고 읽는지 확인하세요.",
        (Lang::Ko, Client::Omp) => "OMP가 이 프로젝트의 .omp 설정을 읽는지 확인하세요.",
        (Lang::En, Client::ClaudeCode) => "Claude Code asks you to approve a project entry before using it.",
        (Lang::En, Client::Codex) => "Check that Codex trusts and reads this project's .codex settings.",
        (Lang::En, Client::Omp) => "Check that OMP reads this project's .omp settings.",
    }
}

pub(super) fn dry_run_done(lang: Lang) -> &'static str {
    match lang {
        Lang::Ko => "--dry-run: 미리보기만 했습니다. 아무것도 바꾸지 않았습니다.",
        Lang::En => "This was a dry run: nothing was changed.",
    }
}

pub(super) fn prompt(lang: Lang) -> &'static str {
    match lang {
        Lang::Ko => "계속하려면 yes를 입력하세요:",
        Lang::En => "Type yes to continue:",
    }
}

pub(super) fn cancelled(lang: Lang) -> &'static str {
    match lang {
        Lang::Ko => "취소했습니다.",
        Lang::En => "Cancelled.",
    }
}

pub(super) fn done(lang: Lang) -> &'static str {
    match lang {
        Lang::Ko => "설정 변경 완료. 에이전트의 MCP 다시 불러오기 또는 새 세션이 필요할 수 있습니다. 아직 연결 성공으로 확인된 것은 아닙니다.",
        Lang::En => "Settings updated. The agent may need an MCP reload or a new session. The connection is not confirmed yet.",
    }
}

pub(super) fn setup_done(lang: Lang, helper: &str, app: &str, stable: bool) -> String {
    match (lang, stable) {
        (Lang::Ko, true) => format!(
            "현재 사용자의 설치를 확인했습니다. 파일, 에이전트 MCP 설정, 자동 시작은 바꾸지 않았습니다.\n  헬퍼: {helper}\n  앱: {app}\n에이전트에 등록하려면 install --client claude-code|codex|omp --scope user|project 를 실행하세요."
        ),
        (Lang::Ko, false) => format!(
            "현재 사용자의 설치를 확인했습니다. 파일, 에이전트 MCP 설정, 자동 시작은 바꾸지 않았습니다.\n  헬퍼: {helper}\n  앱: {app}\n주의: 헬퍼가 표준 설치 폴더(%LOCALAPPDATA%\\Kissmark)에 있지 않습니다. 개발 빌드이거나 옮긴 설치라면 등록은 위 경로를 가리키며, 옮기면 다시 등록해야 합니다.\n에이전트에 등록하려면 install --client claude-code|codex|omp --scope user|project 를 실행하세요."
        ),
        (Lang::En, true) => format!(
            "Checked the current user's install. No files, agent MCP settings or auto start were changed.\n  Helper: {helper}\n  App: {app}\nTo register with an agent, run install --client claude-code|codex|omp --scope user|project."
        ),
        (Lang::En, false) => format!(
            "Checked the current user's install. No files, agent MCP settings or auto start were changed.\n  Helper: {helper}\n  App: {app}\nNote: the helper is not in the standard install folder (%LOCALAPPDATA%\\Kissmark). For a development build or a moved install, registrations point at the path above and must be redone if it moves.\nTo register with an agent, run install --client claude-code|codex|omp --scope user|project."
        ),
    }
}

/// One line of guidance under `kissmark-mcp: <code>` for the failures a person can fix.
pub(super) fn hint(lang: Lang, failure: Failure) -> Option<String> {
    let text = match (lang, failure) {
        (Lang::Ko, Failure::NameInUse) => "다른 MCP 서버가 이미 kissmark 이름을 쓰고 있어 바꾸지 않았습니다. 해당 에이전트에서 그 항목을 직접 확인하세요.",
        (Lang::Ko, Failure::ConfigUnsafe) => "kissmark 항목이 이 헬퍼가 등록한 것이 아니거나 설정 파일이 안전하지 않아 변경하지 않았습니다. 앱을 옮겼다면 이전 헬퍼로 uninstall 하세요.",
        (Lang::Ko, Failure::ConfigLocked) => "설정 파일이 잠겨 있습니다(.lock 폴더). 다른 프로그램이 쓰는 중인지 확인하세요. 잠금은 지우지 않습니다.",
        (Lang::Ko, Failure::ConfigMalformed) => "설정 파일을 읽을 수 없어 변경하지 않았습니다.",
        (Lang::Ko, Failure::ClientNotFound) => "해당 에이전트의 명령줄 도구를 찾지 못했습니다. 설치하고 PATH에 있는지 확인하세요.",
        (Lang::Ko, Failure::ClientFailed) => "에이전트의 명령줄 도구가 실패했거나 응답이 올바르지 않았습니다. 변경 여부는 에이전트에서 확인하세요.",
        (Lang::Ko, Failure::UnsafeArgument) => "경로에 .cmd 실행기가 안전하게 받을 수 없는 문자(% ^ & | < > ! \")가 있습니다.",
        (Lang::Ko, Failure::TestOverride) => "테스트 모드(KISSMARK_TEST_USERPROFILE)에서는 Claude Code와 Codex를 바꾸지 않습니다. --dry-run으로 확인하세요.",
        (Lang::Ko, Failure::AppNotFound) => "Kissmark 앱(kissmark.exe)을 헬퍼 옆이나 %LOCALAPPDATA%\\Kissmark에서 찾지 못했습니다.",
        (Lang::Ko, Failure::HelperUnresolved) => "이 헬퍼의 실제 경로를 확인하지 못했습니다. 로컬 드라이브의 .exe 파일이어야 합니다.",
        (Lang::Ko, Failure::HomeUnresolved) => "사용자 폴더(USERPROFILE)를 확인하지 못했습니다.",
        (Lang::Ko, Failure::Unsupported) => "지원하지 않는 조합입니다. CLIENT는 claude-code, codex, omp이고 --profile은 omp의 user 범위에서만 씁니다.",
        (Lang::Ko, Failure::InvalidRequest) => "사용법은 --help를 확인하세요.",
        (Lang::Ko, Failure::WriteFailed) => return None,
        (Lang::En, Failure::NameInUse) => "Another MCP server already uses the name kissmark, so nothing was changed. Check that entry in the agent yourself.",
        (Lang::En, Failure::ConfigUnsafe) => "The kissmark entry was not registered by this helper, or the config file is unsafe, so nothing was changed. If you moved the app, uninstall with the previous helper.",
        (Lang::En, Failure::ConfigLocked) => "The config file is locked (a .lock folder exists). Check whether another program is writing it. The lock is not removed.",
        (Lang::En, Failure::ConfigMalformed) => "The config file could not be read, so nothing was changed.",
        (Lang::En, Failure::ClientNotFound) => "The agent's command line tool was not found. Install it and make sure it is on PATH.",
        (Lang::En, Failure::ClientFailed) => "The agent's command line tool failed or answered unexpectedly. Check the agent to see whether anything changed.",
        (Lang::En, Failure::UnsafeArgument) => "A path contains characters a .cmd launcher cannot take safely (% ^ & | < > ! \").",
        (Lang::En, Failure::TestOverride) => "In test mode (KISSMARK_TEST_USERPROFILE) Claude Code and Codex are never changed. Use --dry-run to inspect.",
        (Lang::En, Failure::AppNotFound) => "The Kissmark app (kissmark.exe) was not found next to the helper or in %LOCALAPPDATA%\\Kissmark.",
        (Lang::En, Failure::HelperUnresolved) => "This helper's real path could not be verified. It must be an .exe file on a local drive.",
        (Lang::En, Failure::HomeUnresolved) => "The user folder (USERPROFILE) could not be determined.",
        (Lang::En, Failure::Unsupported) => "Unsupported combination. CLIENT is claude-code, codex or omp, and --profile only applies to omp in user scope.",
        (Lang::En, Failure::InvalidRequest) => "See --help for usage.",
        (Lang::En, Failure::WriteFailed) => return None,
    };
    Some(text.to_owned())
}
