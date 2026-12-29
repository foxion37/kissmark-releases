//! 내보내기. The shell converts the Document with the shared export library (Kissmark/Resources/Export, loaded by
//! ui/export.js); Rust writes the finished bytes where the user picked, and makes the HTTPS calls to the two cloud
//! destinations, Notion and Google Drive. Nothing here reads or changes the Document.
//!
//! The webview never gets a stored token back: it can ask whether one exists or delete it, and Rust puts it on the
//! fixed request it belongs to. Token fields are removed from every reply the webview sees.

use serde_json::Value;
use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri_plugin_dialog::DialogExt;

const NOTION_HOST: &str = "api.notion.com";
const NOTION_VERSION: &str = "2022-06-28";
const GOOGLE_AUTH_HOST: &str = "oauth2.googleapis.com";
const GOOGLE_API_HOST: &str = "www.googleapis.com";
const GOOGLE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
/// Reply fields that hold a credential.
const SECRET_FIELDS: &[&str] = &["access_token", "refresh_token", "device_code", "id_token"];
/// Pages `export_open_link` opens in the browser: the exported page, and Google's device sign-in page.
/// On `www.google.com` that page is the only one.
const LINK_HOSTS: &[&str] = &["www.notion.so", "notion.so", "docs.google.com", "drive.google.com", "www.google.com"];
/// The formats `export_save` writes, as ui/export.js sends them (PDF goes through the print dialog).
const SAVE_EXTENSIONS: &[&str] = &["docx", "pptx", "hwpx"];
/// Names of the secrets kept in Windows Credential Manager (as `Kissmark/<name>`).
const NOTION_TOKEN: &str = "notion.token";
const GOOGLE_REFRESH: &str = "google.refreshToken";
const SECRET_NAMES: &[&str] = &[NOTION_TOKEN, GOOGLE_REFRESH];
/// The code of the device sign-in under way: what `export_google_poll` exchanges for the refresh token.
static DEVICE_CODE: Mutex<String> = Mutex::new(String::new());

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

/// One HTTPS call. Host, method and header names are chosen here, never by the webview.
struct Request {
    method: &'static str,
    host: &'static str,
    path: String,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
}

/// The `Authorization` header for `token`. `None` when it is empty or could start another header.
fn bearer(token: &str) -> Option<(&'static str, String)> {
    (!token.is_empty() && !token.chars().any(char::is_control)).then(|| ("Authorization", format!("Bearer {token}")))
}

/// Creating a page, or appending blocks to the page `append_to`. `json` is the request body.
fn notion_request(token: &str, append_to: Option<&str>, json: Vec<u8>) -> Option<Request> {
    let (method, path) = match append_to {
        None => ("POST", "/v1/pages".to_string()),
        // A page id is a UUID: nothing that could turn the path into another endpoint.
        Some(id) if !id.is_empty() && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') => {
            ("PATCH", format!("/v1/blocks/{id}/children"))
        }
        Some(_) => return None,
    };
    let headers = vec![bearer(token)?, ("Notion-Version", NOTION_VERSION.into()), ("Content-Type", "application/json".into())];
    Some(Request { method, host: NOTION_HOST, path, headers, body: json })
}

/// A form POST to Google's OAuth server.
fn google_form(path: &str, fields: &[(&str, &str)]) -> Request {
    fn encode(out: &mut String, text: &str) {
        for byte in text.bytes() {
            if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                out.push(byte as char);
            } else {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    let mut body = String::new();
    for (name, value) in fields {
        if !body.is_empty() {
            body.push('&');
        }
        encode(&mut body, name);
        body.push('=');
        encode(&mut body, value);
    }
    let headers = vec![("Content-Type", "application/x-www-form-urlencoded".into())];
    Request { method: "POST", host: GOOGLE_AUTH_HOST, path: path.into(), headers, body: body.into_bytes() }
}

/// The multipart upload that stores `docx` as a new Google Doc called `name` in the user's Drive.
fn upload_request(access_token: &str, name: &str, docx: &[u8]) -> Option<Request> {
    let authorization = bearer(access_token)?;
    // JSON escapes quotes and line breaks, so the name stays inside its string.
    let metadata = serde_json::json!({ "name": name, "mimeType": "application/vnd.google-apps.document" }).to_string();
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let mut boundary = format!("kissmark-{nanos:x}");
    // The bytes come from the webview: the boundary must not occur in them.
    while docx.windows(boundary.len()).any(|w| w == boundary.as_bytes()) {
        boundary.push('-');
    }
    let mut body = format!(
        "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{metadata}\r\n\
         --{boundary}\r\nContent-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n"
    )
    .into_bytes();
    body.extend_from_slice(docx);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let headers = vec![authorization, ("Content-Type", format!("multipart/related; boundary={boundary}"))];
    let path = "/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink".into();
    Some(Request { method: "POST", host: GOOGLE_API_HOST, path, headers, body })
}

fn success(status: u32) -> bool {
    (200..300).contains(&status)
}

/// A non-empty string field of a JSON object reply.
fn field(body: &str, name: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    value.get(name)?.as_str().filter(|text| !text.is_empty()).map(str::to_owned)
}

/// The reply as the webview may see it: no credential fields at any depth, and nothing that is not JSON.
fn scrubbed(mut reply: HttpReply) -> HttpReply {
    fn strip(value: &mut Value) {
        match value {
            Value::Object(map) => {
                map.retain(|name, _| !SECRET_FIELDS.contains(&name.as_str()));
                map.values_mut().for_each(strip);
            }
            Value::Array(items) => items.iter_mut().for_each(strip),
            _ => {}
        }
    }
    reply.body = serde_json::from_str::<Value>(&reply.body)
        .map(|mut value| {
            strip(&mut value);
            value.to_string()
        })
        .unwrap_or_default();
    reply
}

/// What the webview learns from one poll: an approved sign-in is kept here and only reported as `signed_in`.
fn finish_poll(reply: HttpReply, keep: impl FnOnce(&str) -> Result<(), &'static str>) -> Result<HttpReply, &'static str> {
    match field(&reply.body, "refresh_token") {
        Some(refresh) if success(reply.status) => {
            keep(&refresh)?;
            Ok(HttpReply { status: reply.status, body: r#"{"signed_in":true}"#.into() })
        }
        _ => Ok(scrubbed(reply)),
    }
}

/// Runs the credential and network calls off the main thread.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|_| "exportHttpFailed")?
}

/// Creates the Notion page, or appends to it, with the typed token or the stored one.
#[tauri::command]
pub async fn export_notion(token: Option<String>, append_to: Option<String>, body: String) -> Result<HttpReply, &'static str> {
    blocking(move || {
        let typed = token.filter(|t| !t.is_empty());
        let stored;
        let key = match &typed {
            Some(typed) => typed,
            None => {
                stored = secrets::read(NOTION_TOKEN)?.ok_or("exportSecretFailed")?;
                &stored
            }
        };
        let request = notion_request(key, append_to.as_deref(), body.into_bytes()).ok_or("exportHttpRefused")?;
        let reply = http::send(&request)?;
        // A typed token is kept only once Notion accepted it; failing to keep it does not fail the export.
        if let (Some(typed), None) = (&typed, &append_to) {
            if success(reply.status) {
                let _ = secrets::write(NOTION_TOKEN, typed);
            }
        }
        Ok(scrubbed(reply))
    })
    .await
}

/// Starts Google's device sign-in. The reply carries the code the user types; the device code stays here.
#[tauri::command]
pub async fn export_google_device_code(client_id: String) -> Result<HttpReply, &'static str> {
    blocking(move || {
        let reply = http::send(&google_form("/device/code", &[("client_id", &client_id), ("scope", GOOGLE_SCOPE)]))?;
        if success(reply.status) {
            *DEVICE_CODE.lock().unwrap_or_else(PoisonError::into_inner) = field(&reply.body, "device_code").unwrap_or_default();
        }
        Ok(scrubbed(reply))
    })
    .await
}

/// Asks once whether the user has approved the sign-in; an approval stores the refresh token.
#[tauri::command]
pub async fn export_google_poll(client_id: String, client_secret: String) -> Result<HttpReply, &'static str> {
    blocking(move || {
        let device_code = DEVICE_CODE.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let reply = http::send(&google_form("/token", &[
            ("client_id", &client_id),
            ("client_secret", &client_secret),
            ("device_code", &device_code),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ]))?;
        finish_poll(reply, |refresh| secrets::write(GOOGLE_REFRESH, refresh))
    })
    .await
}

/// Uploads `docx` (base64) as a Google Doc. `Ok(None)` when there is no usable sign-in.
#[tauri::command]
pub async fn export_drive_upload(
    client_id: String,
    client_secret: String,
    name: String,
    docx: String,
) -> Result<Option<HttpReply>, &'static str> {
    let docx = decode_base64(&docx).ok_or("exportInvalidData")?;
    blocking(move || {
        let Some(refresh) = secrets::read(GOOGLE_REFRESH)? else { return Ok(None) };
        let reply = http::send(&google_form("/token", &[
            ("client_id", &client_id),
            ("client_secret", &client_secret),
            ("refresh_token", &refresh),
            ("grant_type", "refresh_token"),
        ]))?;
        // The grant was revoked or expired: sign in again.
        if matches!(reply.status, 400 | 401) {
            let _ = secrets::delete(GOOGLE_REFRESH);
            return Ok(None);
        }
        if !success(reply.status) {
            return Ok(Some(scrubbed(reply)));
        }
        let Some(access) = field(&reply.body, "access_token") else { return Ok(None) };
        let request = upload_request(&access, &name, &docx).ok_or("exportHttpRefused")?;
        Ok(Some(scrubbed(http::send(&request)?)))
    })
    .await
}

#[tauri::command]
pub fn export_secret_has(name: String) -> Result<bool, &'static str> {
    if !SECRET_NAMES.contains(&name.as_str()) {
        return Err("exportSecretRefused");
    }
    Ok(secrets::read(&name)?.is_some())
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
    use super::{wide, HttpReply, Request};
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

    pub fn send(sent: &Request) -> Result<HttpReply, &'static str> {
        let body = &sent.body;
        let agent = wide("Kissmark");
        let host_w = wide(sent.host);
        let verb = wide(sent.method);
        let object = wide(&sent.path);
        let header_text: String = sent.headers.iter().map(|(n, v)| format!("{n}: {v}\r\n")).collect();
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
            // The token belongs to this host only: a redirect comes back as its status and is not followed.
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
    use super::{HttpReply, Request};

    pub fn send(_: &Request) -> Result<HttpReply, &'static str> {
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

    fn header<'a>(request: &'a Request, name: &str) -> Option<&'a str> {
        request.headers.iter().find(|(n, _)| *n == name).map(|(_, v)| v.as_str())
    }

    fn reply(status: u32, body: &str) -> HttpReply {
        HttpReply { status, body: body.into() }
    }

    #[test]
    fn the_notion_token_goes_only_to_the_two_notion_calls() {
        let create = notion_request("ntn_x", None, b"{}".to_vec()).unwrap();
        assert_eq!((create.method, create.host, create.path.as_str()), ("POST", "api.notion.com", "/v1/pages"));
        assert_eq!(header(&create, "Authorization"), Some("Bearer ntn_x"));
        assert_eq!(header(&create, "Notion-Version"), Some("2022-06-28"));
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        let append = notion_request("ntn_x", Some(id), Vec::new()).unwrap();
        assert_eq!((append.method, append.host), ("PATCH", "api.notion.com"));
        assert_eq!(append.path, format!("/v1/blocks/{id}/children"));
        for id in ["", "../users/me", "ab/../../search", "ab?x=1", "ab#", "ab cd", "ab\r\n"] {
            assert!(notion_request("ntn_x", Some(id), Vec::new()).is_none(), "{id:?}");
        }
        for token in ["", "a\r\nHost: evil.test", "a\nb", "a\0"] {
            assert!(notion_request(token, None, Vec::new()).is_none(), "{token:?}");
        }
    }

    #[test]
    fn form_values_cannot_add_fields_to_the_oauth_request() {
        let request = google_form("/token", &[("client_id", "a&refresh_token=b\r\n\"c d"), ("grant_type", "urn:x/y~")]);
        assert_eq!((request.method, request.host, request.path.as_str()), ("POST", "oauth2.googleapis.com", "/token"));
        assert_eq!(header(&request, "Authorization"), None);
        assert_eq!(
            String::from_utf8(request.body).unwrap(),
            "client_id=a%26refresh_token%3Db%0D%0A%22c%20d&grant_type=urn%3Ax%2Fy~"
        );
    }

    #[test]
    fn the_drive_upload_has_one_metadata_part_and_one_file_part() {
        let name = "a\"}\r\n--x\r\n\r\n{\"parents\":[\"p\"]";
        let docx = b"PK\x03\x04 bytes";
        let request = upload_request("ya29.x", name, docx).unwrap();
        assert_eq!((request.method, request.host), ("POST", "www.googleapis.com"));
        assert_eq!(header(&request, "Authorization"), Some("Bearer ya29.x"));
        let boundary = header(&request, "Content-Type").unwrap().strip_prefix("multipart/related; boundary=").unwrap();
        let body = String::from_utf8(request.body.clone()).unwrap();
        let parts: Vec<&str> = body.split(&format!("--{boundary}")).collect();
        assert_eq!(parts.len(), 4, "preamble, metadata, file, end");
        let metadata: Value = serde_json::from_str(parts[1].split_once("\r\n\r\n").unwrap().1.trim_end()).unwrap();
        assert_eq!(metadata, serde_json::json!({ "name": name, "mimeType": "application/vnd.google-apps.document" }));
        assert!(parts[2].ends_with("\r\n\r\nPK\u{3}\u{4} bytes\r\n"));
        assert_eq!(parts[3], "--\r\n");
        assert!(upload_request("a\r\nb", "n", docx).is_none());
    }

    #[test]
    fn replies_reach_the_webview_without_credentials() {
        let body = r#"{"access_token":"A","refresh_token":"R","id_token":"I","device_code":"D","user_code":"U",
            "nested":[{"access_token":"A2","message":"m"}]}"#;
        for status in [200, 400] {
            let out = scrubbed(reply(status, body));
            assert_eq!(out.status, status);
            let value: Value = serde_json::from_str(&out.body).unwrap();
            assert_eq!(value, serde_json::json!({ "user_code": "U", "nested": [{ "message": "m" }] }));
        }
        // A body that cannot be filtered is dropped whole.
        assert_eq!(scrubbed(reply(500, "refresh_token=R")).body, "");
    }

    #[test]
    fn an_approved_sign_in_is_kept_and_only_reported() {
        let mut kept = None;
        let keep = |token: &str| {
            kept = Some(token.to_string());
            Ok(())
        };
        let out = finish_poll(reply(200, r#"{"access_token":"A","refresh_token":"R"}"#), keep).unwrap();
        assert_eq!((out.status, out.body.as_str()), (200, r#"{"signed_in":true}"#));
        assert_eq!(kept.as_deref(), Some("R"));
        let never = |_: &str| -> Result<(), &'static str> { panic!("nothing to keep") };
        let waiting = finish_poll(reply(428, r#"{"error":"authorization_pending"}"#), never).unwrap();
        assert_eq!(waiting.body, r#"{"error":"authorization_pending"}"#);
        assert_eq!(finish_poll(reply(400, r#"{"refresh_token":"R"}"#), never).unwrap().body, "{}");
        assert_eq!(finish_poll(reply(200, r#"{"access_token":"A"}"#), never).unwrap().body, "{}");
        let failed = finish_poll(reply(200, r#"{"refresh_token":"R"}"#), |_| Err("exportSecretFailed"));
        assert_eq!(failed.err(), Some("exportSecretFailed"));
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
    fn extensions_are_checked() {
        assert_eq!(clean_extension(".DOCX").as_deref(), Some("docx"));
        assert_eq!(clean_extension("hwpx").as_deref(), Some("hwpx"));
        assert!(clean_extension("../x").is_none());
        assert!(clean_extension("bat").is_none());
        assert!(clean_extension("exe").is_none());
        assert!(clean_extension("").is_none());
    }
}
