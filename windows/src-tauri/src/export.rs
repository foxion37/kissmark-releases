//! 내보내기. The shell converts the Document with the shared export library (Kissmark/Resources/Export, loaded by
//! ui/export.js); Rust only writes the finished bytes where the user picked, and carries the HTTPS calls and the
//! secrets of the two cloud destinations, Notion and Google Drive. Nothing here reads or changes the Document.

use tauri_plugin_dialog::DialogExt;

/// The only hosts `export_http` reaches: Notion's API and Google's OAuth and Drive endpoints.
const ALLOWED_HOSTS: &[&str] = &["api.notion.com", "oauth2.googleapis.com", "www.googleapis.com"];
/// Headers the shell may set on those calls.
const ALLOWED_HEADERS: &[&str] = &["authorization", "content-type", "notion-version"];
/// Pages `export_open_link` opens in the browser: the exported page, and Google's device sign-in page.
/// On `www.google.com` that page is the only one.
const LINK_HOSTS: &[&str] = &["www.notion.so", "notion.so", "docs.google.com", "drive.google.com", "www.google.com"];
/// The formats `export_save` writes, as ui/export.js sends them (PDF goes through the print dialog).
const SAVE_EXTENSIONS: &[&str] = &["docx", "pptx", "hwpx"];
/// Names of the secrets kept in Windows Credential Manager (as `Kissmark/<name>`).
const SECRET_NAMES: &[&str] = &["notion.token", "google.refreshToken"];

/// Standard base64 (with or without padding, whitespace ignored). `None` on any other character.
pub(crate) fn decode_base64(text: &str) -> Option<Vec<u8>> {
    fn value(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let mut buffer = 0u32;
    let mut bits = 0u32;
    let mut padding = false;
    for &c in text.as_bytes() {
        if c.is_ascii_whitespace() {
            continue;
        }
        if c == b'=' {
            padding = true;
            continue;
        }
        if padding {
            return None; // data after padding
        }
        buffer = (buffer << 6) | value(c)?;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// `https://<allowed host>/<path>` split into host and path (with query). Anything else is refused.
pub(crate) fn split_allowed_url(url: &str) -> Option<(&'static str, String)> {
    let rest = url.strip_prefix("https://")?;
    let (authority, path) = match rest.find('/') {
        Some(at) => (&rest[..at], &rest[at..]),
        None => (rest, "/"),
    };
    let host = ALLOWED_HOSTS.iter().find(|h| authority.eq_ignore_ascii_case(h))?;
    if path.chars().any(|c| c.is_control() || c == ' ' || c == '#') {
        return None;
    }
    Some((host, path.to_string()))
}

/// A header the shell may send: an allowed name and a value with no line breaks.
pub(crate) fn header_allowed(name: &str, value: &str) -> bool {
    ALLOWED_HEADERS.iter().any(|h| name.eq_ignore_ascii_case(h)) && !value.contains(['\r', '\n'])
}

/// An `https://` link on one of `LINK_HOSTS`, with nothing that could break out of a shell argument.
pub(crate) fn link_allowed(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let authority = rest.split(['/', '?']).next().unwrap_or("");
    LINK_HOSTS.iter().any(|h| authority.eq_ignore_ascii_case(h))
        // Google's redirectors (`/url`, `/amp/`) live on this host and lead anywhere.
        && (!authority.eq_ignore_ascii_case("www.google.com") || rest[authority.len()..].split('?').next() == Some("/device"))
        && !url.chars().any(|c| c.is_control() || c.is_whitespace() || c == '"')
}

/// The file extension filter for the save dialog: one of `SAVE_EXTENSIONS`.
pub(crate) fn clean_extension(extension: &str) -> Option<&'static str> {
    let ext = extension.trim_start_matches('.');
    SAVE_EXTENSIONS.iter().find(|allowed| ext.eq_ignore_ascii_case(allowed)).copied()
}

/// Asks where to save, then writes `base64` there. `Ok(None)` when the user cancels.
#[tauri::command]
pub async fn export_save(
    app: tauri::AppHandle,
    file_name: String,
    extension: String,
    filter_name: String,
    base64: String,
) -> Result<Option<String>, &'static str> {
    let ext = clean_extension(&extension).ok_or("exportInvalidFormat")?;
    let bytes = decode_base64(&base64).ok_or("exportInvalidData")?;
    let mut name: String = file_name.chars().filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') && !c.is_control()).collect();
    // The suggested name must not pick the file's type instead of the list above.
    if !name.to_ascii_lowercase().ends_with(&format!(".{ext}")) {
        name = format!("{name}.{ext}");
    }
    let Some(picked) = app
        .dialog()
        .file()
        .set_file_name(name)
        .add_filter(filter_name, &[ext])
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|_| "exportInvalidPath")?;
    std::fs::write(&path, bytes).map_err(|_| "exportWriteFailed")?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Opens the exported page (or Google's sign-in page) in the default browser.
#[tauri::command]
pub fn export_open_link(url: String) -> Result<(), &'static str> {
    if !link_allowed(&url) {
        return Err("exportLinkRefused");
    }
    #[cfg(windows)]
    if crate::shell_open(&url) {
        return Ok(());
    }
    Err("exportLinkFailed")
}

#[derive(serde::Serialize)]
pub struct HttpReply {
    status: u32,
    body: String,
}

/// One HTTPS call to Notion or Google for the cloud export. `body` is base64 (Drive uploads are binary).
#[tauri::command]
pub async fn export_http(
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
) -> Result<HttpReply, &'static str> {
    if !matches!(method.as_str(), "GET" | "POST" | "PATCH") {
        return Err("exportHttpRefused");
    }
    let (host, path) = split_allowed_url(&url).ok_or("exportHttpRefused")?;
    if !headers.iter().all(|(n, v)| header_allowed(n, v)) {
        return Err("exportHttpRefused");
    }
    let payload = match body {
        Some(b) => decode_base64(&b).ok_or("exportInvalidData")?,
        None => Vec::new(),
    };
    tauri::async_runtime::spawn_blocking(move || http::send(&method, host, &path, &headers, &payload))
        .await
        .map_err(|_| "exportHttpFailed")?
}

#[tauri::command]
pub fn export_secret_get(name: String) -> Result<Option<String>, &'static str> {
    if !SECRET_NAMES.contains(&name.as_str()) {
        return Err("exportSecretRefused");
    }
    secrets::read(&name)
}

#[tauri::command]
pub fn export_secret_set(name: String, value: String) -> Result<(), &'static str> {
    if !SECRET_NAMES.contains(&name.as_str()) {
        return Err("exportSecretRefused");
    }
    secrets::write(&name, &value)
}

#[tauri::command]
pub fn export_secret_delete(name: String) -> Result<(), &'static str> {
    if !SECRET_NAMES.contains(&name.as_str()) {
        return Err("exportSecretRefused");
    }
    secrets::delete(&name)
}

#[cfg(windows)]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
mod http {
    use super::{wide, HttpReply};
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
        WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption,
        WINHTTP_OPTION_REDIRECT_POLICY, WINHTTP_OPTION_REDIRECT_POLICY_NEVER,
    };

    const ACCESS_TYPE_AUTOMATIC_PROXY: u32 = 4;
    const FLAG_SECURE: u32 = 0x0080_0000;
    const QUERY_STATUS_CODE: u32 = 19;
    const QUERY_FLAG_NUMBER: u32 = 0x2000_0000;
    const HTTPS_PORT: u16 = 443;
    /// Notion and Google answer with small JSON; anything larger is not one of their replies.
    const MAX_REPLY: usize = 16 * 1024 * 1024;

    /// Closes a WinHTTP handle when dropped.
    struct Handle(*mut c_void);
    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: The handle came from WinHTTP and is closed once.
                unsafe { WinHttpCloseHandle(self.0) };
            }
        }
    }

    pub fn send(method: &str, host: &str, path: &str, headers: &[(String, String)], body: &[u8]) -> Result<HttpReply, &'static str> {
        let agent = wide("Kissmark");
        let host_w = wide(host);
        let verb = wide(method);
        let object = wide(path);
        let header_text: String = headers.iter().map(|(n, v)| format!("{n}: {v}\r\n")).collect();
        let header_w: Vec<u16> = header_text.encode_utf16().collect();
        let body_len = u32::try_from(body.len()).map_err(|_| "exportHttpFailed")?;

        // SAFETY: Every string is a terminated wide string that outlives the calls; every handle is checked for null
        // and closed by `Handle`; the read buffer's length is passed with it.
        unsafe {
            let session = Handle(WinHttpOpen(agent.as_ptr(), ACCESS_TYPE_AUTOMATIC_PROXY, null(), null(), 0));
            if session.0.is_null() {
                return Err("exportHttpFailed");
            }
            let connection = Handle(WinHttpConnect(session.0, host_w.as_ptr(), HTTPS_PORT, 0));
            if connection.0.is_null() {
                return Err("exportHttpFailed");
            }
            let request = Handle(WinHttpOpenRequest(connection.0, verb.as_ptr(), object.as_ptr(), null(), null(), null(), FLAG_SECURE));
            if request.0.is_null() {
                return Err("exportHttpFailed");
            }
            // The host allowlist covers this URL only: a redirect comes back as its status and is not followed.
            let redirects = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            if WinHttpSetOption(
                request.0,
                WINHTTP_OPTION_REDIRECT_POLICY,
                (&redirects as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            ) == 0
            {
                return Err("exportHttpFailed");
            }
            let sent = WinHttpSendRequest(
                request.0,
                if header_w.is_empty() { null() } else { header_w.as_ptr() },
                header_w.len() as u32,
                if body.is_empty() { null() } else { body.as_ptr().cast() },
                body_len,
                body_len,
                0,
            );
            if sent == 0 || WinHttpReceiveResponse(request.0, null_mut()) == 0 {
                return Err("exportHttpFailed");
            }
            let mut status = 0u32;
            let mut size = std::mem::size_of::<u32>() as u32;
            if WinHttpQueryHeaders(
                request.0,
                QUERY_STATUS_CODE | QUERY_FLAG_NUMBER,
                null(),
                (&mut status as *mut u32).cast(),
                &mut size,
                null_mut(),
            ) == 0
            {
                return Err("exportHttpFailed");
            }
            let mut out = Vec::new();
            loop {
                let mut available = 0u32;
                if WinHttpQueryDataAvailable(request.0, &mut available) == 0 {
                    return Err("exportHttpFailed");
                }
                if available == 0 {
                    break;
                }
                if out.len() + available as usize > MAX_REPLY {
                    return Err("exportHttpFailed");
                }
                let start = out.len();
                out.resize(start + available as usize, 0);
                let mut read = 0u32;
                if WinHttpReadData(request.0, out[start..].as_mut_ptr().cast(), available, &mut read) == 0 {
                    return Err("exportHttpFailed");
                }
                out.truncate(start + read as usize);
                if read == 0 {
                    break;
                }
            }
            Ok(HttpReply { status, body: String::from_utf8_lossy(&out).into_owned() })
        }
    }
}

#[cfg(not(windows))]
mod http {
    use super::HttpReply;

    pub fn send(_: &str, _: &str, _: &str, _: &[(String, String)], _: &[u8]) -> Result<HttpReply, &'static str> {
        Err("exportHttpFailed")
    }
}

#[cfg(windows)]
mod secrets {
    use super::wide;
    use std::ptr::null_mut;
    use windows_sys::Win32::Security::Credentials::{CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW};

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;
    const ERROR_NOT_FOUND: u32 = 1168;

    fn target(name: &str) -> Vec<u16> {
        wide(&format!("Kissmark/{name}"))
    }

    pub fn read(name: &str) -> Result<Option<String>, &'static str> {
        let target = target(name);
        let mut credential: *mut CREDENTIALW = null_mut();
        // SAFETY: `target` is a terminated wide string; a returned credential is read within its blob size and freed.
        unsafe {
            if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) == 0 {
                return if windows_sys::Win32::Foundation::GetLastError() == ERROR_NOT_FOUND {
                    Ok(None)
                } else {
                    Err("exportSecretFailed")
                };
            }
            let c = &*credential;
            // An empty secret has no blob to point at: it reads as none.
            let bytes = (c.CredentialBlobSize > 0)
                .then(|| std::slice::from_raw_parts(c.CredentialBlob, c.CredentialBlobSize as usize).to_vec());
            CredFree(credential.cast());
            Ok(bytes.and_then(|bytes| String::from_utf8(bytes).ok()))
        }
    }

    pub fn write(name: &str, value: &str) -> Result<(), &'static str> {
        let mut target = target(name);
        let mut user = wide("Kissmark");
        let mut blob = value.as_bytes().to_vec();
        // SAFETY: Every pointer in the struct points at a live buffer for the duration of the call.
        unsafe {
            let mut credential: CREDENTIALW = std::mem::zeroed();
            credential.Type = CRED_TYPE_GENERIC;
            credential.TargetName = target.as_mut_ptr();
            credential.UserName = user.as_mut_ptr();
            credential.CredentialBlobSize = u32::try_from(blob.len()).map_err(|_| "exportSecretFailed")?;
            credential.CredentialBlob = blob.as_mut_ptr();
            credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
            if CredWriteW(&credential, 0) == 0 {
                return Err("exportSecretFailed");
            }
        }
        Ok(())
    }

    pub fn delete(name: &str) -> Result<(), &'static str> {
        let target = target(name);
        // SAFETY: `target` is a terminated wide string.
        unsafe {
            if CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) == 0
                && windows_sys::Win32::Foundation::GetLastError() != ERROR_NOT_FOUND
            {
                return Err("exportSecretFailed");
            }
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod secrets {
    pub fn read(_: &str) -> Result<Option<String>, &'static str> {
        Ok(None)
    }
    pub fn write(_: &str, _: &str) -> Result<(), &'static str> {
        Err("exportSecretFailed")
    }
    pub fn delete(_: &str) -> Result<(), &'static str> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips_standard_text() {
        assert_eq!(decode_base64("").unwrap(), b"");
        assert_eq!(decode_base64("TWFu").unwrap(), b"Man");
        assert_eq!(decode_base64("TWE=").unwrap(), b"Ma");
        assert_eq!(decode_base64("TQ==").unwrap(), b"M");
        assert_eq!(decode_base64("7JWI64WV").unwrap(), "안녕".as_bytes());
        assert_eq!(decode_base64("UEsD\nBA==").unwrap(), [0x50, 0x4b, 0x03, 0x04]);
        assert!(decode_base64("TQ==TQ").is_none());
        assert!(decode_base64("a-b_").is_none());
    }

    #[test]
    fn only_the_cloud_api_hosts_are_reachable() {
        assert_eq!(split_allowed_url("https://api.notion.com/v1/pages"), Some(("api.notion.com", "/v1/pages".into())));
        assert_eq!(
            split_allowed_url("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart"),
            Some(("www.googleapis.com", "/upload/drive/v3/files?uploadType=multipart".into()))
        );
        assert!(split_allowed_url("http://api.notion.com/v1/pages").is_none());
        assert!(split_allowed_url("https://api.notion.com.evil.test/v1").is_none());
        assert!(split_allowed_url("https://user@api.notion.com/v1").is_none());
        assert!(split_allowed_url("https://api.notion.com:8443/v1").is_none());
        assert!(split_allowed_url("https://example.com/").is_none());
        assert!(split_allowed_url("https://api.notion.com/v1/a b").is_none());
    }

    #[test]
    fn only_export_result_pages_open() {
        assert!(link_allowed("https://www.notion.so/Report-0123456789abcdef0123456789abcdef"));
        assert!(link_allowed("https://docs.google.com/document/d/abc/edit"));
        assert!(link_allowed("https://www.google.com/device"));
        assert!(!link_allowed("https://www.google.com/url?q=https://evil.test"));
        assert!(!link_allowed("https://www.google.com/amp/s/evil.test"));
        assert!(!link_allowed("https://www.google.com/device/../url"));
        assert!(!link_allowed("https://www.google.com"));
        assert!(!link_allowed("http://www.notion.so/x"));
        assert!(!link_allowed("https://www.notion.so.evil.test/x"));
        assert!(!link_allowed("https://evil.test/?u=https://docs.google.com"));
        assert!(!link_allowed("https://docs.google.com/a b"));
        assert!(!link_allowed("file:///C:/Windows"));
    }

    #[test]
    fn headers_and_extensions_are_checked() {
        assert!(header_allowed("Authorization", "Bearer x"));
        assert!(header_allowed("Notion-Version", "2022-06-28"));
        assert!(!header_allowed("Cookie", "a"));
        assert!(!header_allowed("Content-Type", "a\r\nX: y"));
        assert_eq!(clean_extension(".DOCX").as_deref(), Some("docx"));
        assert_eq!(clean_extension("hwpx").as_deref(), Some("hwpx"));
        assert!(clean_extension("../x").is_none());
        assert!(clean_extension("bat").is_none());
        assert!(clean_extension("exe").is_none());
        assert!(clean_extension("").is_none());
    }
}
