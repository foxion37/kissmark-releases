// Folder search: literal, case-insensitive, canonically equivalent
// match of title or body over every Document under the Rust-held root, off the main thread, cancellable by id.
// `run` is a plain function so `cargo test` needs no Tauri runtime; the commands at the bottom are thin wrappers.
use crate::files::{DirEntry, Kind, State};
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

/// `DocumentSearchResult.snippet`: about 160 characters, starting 48 before the first hit.
const LEAD: usize = 48;
const LENGTH: usize = 160;
/// A `search-result` batch goes out at this many results or this much time, whichever comes first.
const BATCH: usize = 20;
const BATCH_AGE: Duration = Duration::from_millis(150);
/// Bodies above this size are matched by title only: reading and folding one costs about 17 times
/// its size in memory, on every search.
const MAX_BODY_BYTES: u64 = 8 << 20;

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct SearchResult {
    pub path: String,
    pub title: String,
    pub snippet: String,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Done {
    /// Paths (a file, or a Folder whose listing failed) that could not be read. Never mixed into results.
    pub failures: Vec<String>,
    /// Online-only files (OneDrive placeholders): never read, so a search never downloads them.
    pub skipped_online: u64,
}

/// Canonical composition of Hangul jamo (L+V, LV+T) into syllables, so an NFD name from a Mac matches its NFC
/// spelling. ponytail: Hangul only (algorithmic, no table crate); other canonical equivalents (e + U+0301)
/// are not composed. Add `unicode-normalization` when Latin accents matter.
fn nfc(s: &str) -> Vec<char> {
    const S: u32 = 0xAC00;
    let mut out: Vec<char> = Vec::with_capacity(s.len());
    for c in s.chars() {
        let u = c as u32;
        if let Some(&p) = out.last() {
            let pu = p as u32;
            let composed = if (0x1161..=0x1175).contains(&u) && (0x1100..=0x1112).contains(&pu) {
                Some(S + ((pu - 0x1100) * 21 + (u - 0x1161)) * 28)
            } else if (0x11A8..=0x11C2).contains(&u) && (S..S + 11172).contains(&pu) && (pu - S) % 28 == 0 {
                Some(pu + (u - 0x11A7))
            } else {
                None
            };
            if let Some(x) = composed.and_then(char::from_u32) {
                *out.last_mut().unwrap() = x;
                continue;
            }
        }
        out.push(c);
    }
    out
}

/// Lowercased copy plus, for each folded char, the index of the `chars` entry it came from (lowercasing can
/// change the length, so a hit position maps back to the NFC text through this).
fn fold(chars: &[char]) -> (Vec<char>, Vec<usize>) {
    let mut f = Vec::with_capacity(chars.len());
    let mut at = Vec::with_capacity(chars.len());
    for (i, c) in chars.iter().enumerate() {
        for l in c.to_lowercase() {
            f.push(l);
            at.push(i);
        }
    }
    (f, at)
}

fn find(hay: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// About 160 characters around `hit` (the start of the text without one), whitespace collapsed.
fn snippet(chars: &[char], hit: Option<usize>) -> String {
    let start = hit.map_or(0, |h| h.saturating_sub(LEAD));
    let end = (start + LENGTH).min(chars.len());
    let window: String = chars[start..end].iter().collect();
    let body = window.split_whitespace().collect::<Vec<_>>().join(" ");
    format!("{}{}{}", if start > 0 { "…" } else { "" }, body, if end < chars.len() { "…" } else { "" })
}

/// Digit runs compare by value, the rest case-insensitively (same order as the tree; `files::natural_cmp` is
/// private to files.rs).
fn natural_cmp(a: &str, b: &str) -> Ordering {
    fn digits(it: &mut std::iter::Peekable<std::str::Chars>) -> String {
        let mut s = String::new();
        while let Some(c) = it.next_if(char::is_ascii_digit) {
            s.push(c);
        }
        s.trim_start_matches('0').to_string()
    }
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (x.peek().copied(), y.peek().copied()) {
            (None, None) => return a.cmp(b),
            (None, _) => return Ordering::Less,
            (_, None) => return Ordering::Greater,
            (Some(p), Some(q)) if p.is_ascii_digit() && q.is_ascii_digit() => {
                let (n, m) = (digits(&mut x), digits(&mut y));
                let o = n.len().cmp(&m.len()).then_with(|| n.cmp(&m));
                if o != Ordering::Equal {
                    return o;
                }
            }
            (Some(p), Some(q)) => {
                x.next();
                y.next();
                let (p, q) = (p.to_lowercase().next().unwrap_or(p), q.to_lowercase().next().unwrap_or(q));
                if p != q {
                    return p.cmp(&q);
                }
            }
        }
    }
}

/// Reading the file would make OneDrive download it. The listing says so without opening the file; the second look
/// (`RECALL_ON_DATA_ACCESS`, no recall by asking) catches a file freed up since the listing.
#[cfg(windows)]
fn online_only(e: &DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    e.online || fs::metadata(&e.path).is_ok_and(|m| m.file_attributes() & 0x0040_0000 != 0)
}
#[cfg(not(windows))]
fn online_only(e: &DirEntry) -> bool {
    e.online
}

/// Searches the root of `state`. `cancelled` is asked before each directory and each file; `skip` says a file
/// is online-only; `emit` receives result batches in natural path order. Blank query: nothing, no work.
pub fn run(
    state: &State,
    query: &str,
    cancelled: &dyn Fn() -> bool,
    skip: &dyn Fn(&DirEntry) -> bool,
    emit: &mut dyn FnMut(Vec<SearchResult>),
) -> Done {
    let mut done = Done::default();
    let (needle, _) = fold(&nfc(query.trim()));
    let Some(root) = state.root.as_deref().filter(|_| !needle.is_empty()) else { return done };

    let mut docs: Vec<DirEntry> = Vec::new();
    let mut pending = vec![root.to_string_lossy().into_owned()];
    while let Some(dir) = pending.pop() {
        if cancelled() {
            return done;
        }
        match state.list_dir(&dir) {
            Ok(entries) => {
                for e in entries {
                    match e.kind {
                        Kind::Folder => pending.push(e.path),
                        Kind::Document => docs.push(e),
                    }
                }
            }
            Err(_) => done.failures.push(dir),
        }
    }
    docs.sort_by(|a, b| natural_cmp(&a.path, &b.path));

    let mut batch: Vec<SearchResult> = Vec::new();
    let mut last = Instant::now();
    for doc in docs {
        if cancelled() {
            break;
        }
        if skip(&doc) {
            done.skipped_online += 1;
            continue;
        }
        let path = doc.path;
        let stem = Path::new(&path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        if fs::metadata(&path).is_ok_and(|m| m.len() > MAX_BODY_BYTES) {
            let title = nfc(&stem);
            if find(&fold(&title).0, &needle).is_some() {
                batch.push(SearchResult { path, title: title.iter().collect(), snippet: String::new() });
            }
            continue;
        }
        let Ok(mut bytes) = fs::read(&path) else {
            done.failures.push(path);
            continue;
        };
        if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
            bytes.drain(..3);
        }
        let Ok(text) = String::from_utf8(bytes) else {
            done.failures.push(path);
            continue;
        };
        let title = nfc(&stem);
        let body = nfc(&text);
        let (title_fold, _) = fold(&title);
        let (body_fold, body_at) = fold(&body);
        let body_hit = find(&body_fold, &needle).map(|i| body_at[i]);
        if body_hit.is_some() || find(&title_fold, &needle).is_some() {
            batch.push(SearchResult { path, title: title.iter().collect(), snippet: snippet(&body, body_hit) });
        }
        if batch.len() >= BATCH || (!batch.is_empty() && last.elapsed() >= BATCH_AGE) {
            emit(std::mem::take(&mut batch));
            last = Instant::now();
        }
    }
    if !batch.is_empty() {
        emit(batch);
    }
    done
}

// ---------- commands ----------

/// Cancel flags of the searches in flight, by id.
#[derive(Default)]
pub struct Searches(Mutex<HashMap<u64, Arc<AtomicBool>>>);

impl Searches {
    fn map(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<AtomicBool>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ResultEvent {
    search_id: u64,
    results: Vec<SearchResult>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DoneEvent {
    search_id: u64,
    failures: Vec<String>,
    skipped_online: u64,
}

/// Returns at once; the work runs on the blocking pool and answers with `search-result` batches and exactly one
/// `search-done` (also after a cancel), all carrying `searchId`.
#[tauri::command]
pub fn search_folder(
    query: String,
    search_id: u64,
    app: tauri::AppHandle,
    files: tauri::State<'_, Mutex<State>>,
    searches: tauri::State<'_, Searches>,
) {
    let flag = Arc::new(AtomicBool::new(false));
    searches.map().insert(search_id, flag.clone());
    let state = crate::files::snap(&files);
    tauri::async_runtime::spawn_blocking(move || {
        let done = run(&state, &query, &|| flag.load(Relaxed), &online_only, &mut |results| {
            let _ = app.emit("search-result", ResultEvent { search_id, results });
        });
        app.state::<Searches>().map().remove(&search_id);
        let _ = app.emit(
            "search-done",
            DoneEvent { search_id, failures: done.failures, skipped_online: done.skipped_online },
        );
    });
}

#[tauri::command]
pub fn cancel_search(search_id: u64, searches: tauri::State<'_, Searches>) {
    if let Some(f) = searches.map().get(&search_id) {
        f.store(true, Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::path::PathBuf;

    // A non-ASCII profile path breaks some tools, so on Windows temp dirs live under the ASCII path below.
    fn tmp() -> tempfile::TempDir {
        let base = if cfg!(windows) { PathBuf::from(r"C:\km\tmp") } else { std::env::temp_dir() };
        fs::create_dir_all(&base).unwrap();
        tempfile::Builder::new().prefix("t8-").tempdir_in(base).unwrap()
    }

    fn state(root: &Path) -> State {
        let mut s = State::default();
        s.set_root(root).unwrap();
        s
    }

    fn put(dir: &Path, rel: &str, bytes: &[u8]) -> String {
        let p = dir.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, bytes).unwrap();
        dunce::canonicalize(&p).unwrap().to_string_lossy().into_owned()
    }

    fn search(s: &State, q: &str) -> (Vec<SearchResult>, Done) {
        search_with(s, q, &|| false, &|_| false)
    }

    fn search_with(s: &State, q: &str, cancelled: &dyn Fn() -> bool, skip: &dyn Fn(&DirEntry) -> bool) -> (Vec<SearchResult>, Done) {
        let mut out = Vec::new();
        let done = run(s, q, cancelled, skip, &mut |b| out.extend(b));
        (out, done)
    }

    fn titles(r: &[SearchResult]) -> Vec<&str> {
        r.iter().map(|x| x.title.as_str()).collect()
    }

    #[test]
    fn literal_case_insensitive_match_in_title_or_body() {
        let t = tmp();
        put(t.path(), "alpha.md", b"The Quick brown fox");
        put(t.path(), "Quick note.md", b"nothing here");
        put(t.path(), "other.md", b"unrelated");
        put(t.path(), "regex.md", b"a.c and a+c");
        let s = state(t.path());
        let (r, done) = search(&s, "  qUiCk ");
        assert_eq!(titles(&r), ["alpha", "Quick note"]);
        assert_eq!(done, Done::default());
        // The query is literal: `.` and `+` are not operators.
        assert_eq!(titles(&search(&s, "a.c").0), ["regex"]);
        assert_eq!(titles(&search(&s, "a+c").0), ["regex"]);
        assert!(search(&s, "abc").0.is_empty());
    }

    #[test]
    fn nfd_query_finds_nfc_title_and_body_and_the_reverse() {
        let t = tmp();
        let nfc_name = "한글 문서";
        let nfd_name: String = {
            // 한글 문서 spelled as conjoining jamo
            "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF} \u{1106}\u{116E}\u{11AB}\u{1109}\u{1165}"
                .to_string()
        };
        assert_ne!(nfc_name, nfd_name);
        put(t.path(), &format!("{nfc_name}.md"), "본문에 한글이 있다".as_bytes());
        put(t.path(), &format!("{nfd_name} 표제.md"), b"no body hit");
        put(t.path(), "nfd body.md", "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF} in decomposed form".as_bytes());
        put(t.path(), "none.md", b"no match");
        let s = state(t.path());
        // Both queries also hit the NFD-named file by title. Rows sort by the raw path: ASCII first,
        // then jamo bytes (the NFD name), then Hangul syllables.
        let (r, _) = search(&s, "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}"); // NFD query
        assert_eq!(titles(&r), ["nfd body", "한글 문서 표제", "한글 문서"]);
        let (r, _) = search(&s, "한글"); // NFC query finds the NFD body too
        assert_eq!(titles(&r), ["nfd body", "한글 문서 표제", "한글 문서"]);
        assert!(r[2].snippet.contains("한글이 있다"), "snippet is NFC: {}", r[2].snippet);
        assert!(r[0].snippet.starts_with("한글 in"), "NFD body shown as NFC: {}", r[0].snippet);
        // A title hit alone also matches (title only), and an NFC query finds a file whose name is NFD on disk:
        // the title in the result is NFC.
        assert_eq!(titles(&search(&s, "문서").0), ["한글 문서 표제", "한글 문서"]);
        let titled = search(&s, "표제").0;
        assert_eq!(titles(&titled), ["한글 문서 표제"], "NFD title composed to NFC");
        assert!(titled[0].path.contains(&nfd_name) || titled[0].path.contains("한글 문서 표제"));
    }

    #[test]
    fn blank_query_returns_nothing_and_does_no_work() {
        let t = tmp();
        put(t.path(), "a.md", b"x");
        let s = state(t.path());
        let probes = Cell::new(0);
        for q in ["", "   \t\n"] {
            let (r, done) = search_with(&s, q, &|| false, &|_| {
                probes.set(probes.get() + 1);
                false
            });
            assert!(r.is_empty());
            assert_eq!(done, Done::default());
        }
        assert_eq!(probes.get(), 0, "no file was looked at");
        assert!(search(&State::default(), "x").0.is_empty(), "no Folder open");
    }

    #[test]
    fn an_unreadable_file_goes_to_failures_and_other_hits_stay() {
        let t = tmp();
        put(t.path(), "a good.md", b"needle");
        let bad = put(t.path(), "b bad.md", &[0xff, 0xfe, 0x00, 0x9f]); // not UTF-8
        put(t.path(), "c good.md", b"a needle too");
        let s = state(t.path());
        let (r, done) = search(&s, "needle");
        assert_eq!(titles(&r), ["a good", "c good"]);
        assert_eq!(done.failures, [bad]);
        assert_eq!(done.skipped_online, 0);
    }

    #[cfg(windows)]
    #[test]
    fn a_file_held_open_without_sharing_is_a_failure() {
        use std::os::windows::fs::OpenOptionsExt;
        let t = tmp();
        let locked = put(t.path(), "locked.md", b"needle");
        put(t.path(), "free.md", b"needle");
        let _hold = fs::OpenOptions::new().read(true).share_mode(0).open(&locked).unwrap();
        let (r, done) = search(&state(t.path()), "needle");
        assert_eq!(titles(&r), ["free"]);
        assert_eq!(done.failures, [locked]);
    }

    #[test]
    fn an_oversized_body_is_matched_by_title_only() {
        let t = tmp();
        let big = put(t.path(), "big.md", b"needle");
        fs::OpenOptions::new().write(true).open(&big).unwrap().set_len(MAX_BODY_BYTES + 1).unwrap();
        let titled = put(t.path(), "needle big.md", b"needle");
        fs::OpenOptions::new().write(true).open(&titled).unwrap().set_len(MAX_BODY_BYTES + 1).unwrap();
        put(t.path(), "small.md", b"needle");
        let (r, done) = search(&state(t.path()), "needle");
        assert_eq!(titles(&r), ["needle big", "small"]);
        assert_eq!(r[0].snippet, "");
        assert!(done.failures.is_empty());
    }

    #[test]
    fn a_bom_is_not_part_of_the_text() {
        let t = tmp();
        put(t.path(), "bom.md", b"\xEF\xBB\xBFhello needle");
        let (r, done) = search(&state(t.path()), "needle");
        assert_eq!(r[0].snippet, "hello needle");
        assert!(done.failures.is_empty());
    }

    #[test]
    fn an_online_only_file_is_skipped_counted_and_not_read() {
        let t = tmp();
        put(t.path(), "a.md", b"needle");
        let online = put(t.path(), "b online.md", &[0xff, 0xfe]);
        put(t.path(), "c.md", b"needle");
        let reads = RefCell::new(Vec::new());
        let (r, done) = search_with(&state(t.path()), "needle", &|| false, &|e| {
            let online_file = e.path == online;
            if !online_file {
                reads.borrow_mut().push(e.path.clone());
            }
            online_file
        });
        assert_eq!(titles(&r), ["a", "c"]);
        assert_eq!(done.skipped_online, 1);
        assert!(done.failures.is_empty());
        assert_eq!(reads.borrow().len(), 2);
    }

    // `attrib` can set OFFLINE, one of the three attributes; only a cloud provider can set the other two.
    #[cfg(windows)]
    #[test]
    fn a_file_listed_as_offline_is_skipped() {
        let t = tmp();
        put(t.path(), "a.md", b"needle");
        let offline = put(t.path(), "b.md", b"needle");
        assert!(std::process::Command::new("attrib").args(["+O", &offline]).status().unwrap().success());
        let (r, done) = search_with(&state(t.path()), "needle", &|| false, &online_only);
        assert_eq!(titles(&r), ["a"]);
        assert_eq!(done.skipped_online, 1);
        assert!(done.failures.is_empty());
    }

    #[test]
    fn cancel_stops_before_the_next_file() {
        let t = tmp();
        for n in 1..=4 {
            put(t.path(), &format!("{n}.md"), b"needle");
        }
        let stop = Cell::new(false);
        let probed = Cell::new(0);
        let (r, _) = search_with(&state(t.path()), "needle", &|| stop.get(), &|_| {
            probed.set(probed.get() + 1);
            if probed.get() == 2 {
                stop.set(true); // asked to stop while file 2 is being handled
            }
            false
        });
        assert_eq!(titles(&r), ["1", "2"], "file 2 finishes, file 3 never starts");
        assert_eq!(probed.get(), 2);
    }

    #[test]
    fn results_come_in_natural_path_order_across_folders() {
        let t = tmp();
        for f in ["10.md", "2.md", "sub/b.md", "sub/a.md", "Zeta.md", "alpha.md", "sub/deep/c.md"] {
            put(t.path(), f, b"needle");
        }
        let s = state(t.path());
        let (r, _) = search(&s, "needle");
        let rel: Vec<String> = r
            .iter()
            .map(|x| Path::new(&x.path).strip_prefix(s.root.as_ref().unwrap()).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(rel, ["2.md", "10.md", "alpha.md", "sub/a.md", "sub/b.md", "sub/deep/c.md", "Zeta.md"]);
    }

    #[test]
    fn batches_are_bounded_and_hold_every_result_once() {
        let t = tmp();
        for n in 0..(BATCH * 2 + 5) {
            put(t.path(), &format!("d{n:03}.md"), b"needle");
        }
        let mut sizes = Vec::new();
        let done = run(&state(t.path()), "needle", &|| false, &|_| false, &mut |b| sizes.push(b.len()));
        assert_eq!(sizes.iter().sum::<usize>(), BATCH * 2 + 5);
        assert!(sizes.iter().all(|n| *n <= BATCH));
        assert!(sizes.len() >= 3);
        assert_eq!(done, Done::default());
    }

    #[test]
    fn snippet_is_about_160_chars_around_the_first_hit_with_whitespace_collapsed() {
        let body: Vec<char> = format!("{}\n\n  needle   here{}", "x ".repeat(100), " y".repeat(200)).chars().collect();
        let hit = body.windows(6).position(|w| w.iter().collect::<String>() == "needle");
        let s = snippet(&body, hit);
        assert!(s.starts_with('…') && s.ends_with('…'));
        assert!(s.contains("needle here y"), "{s}");
        assert!(!s.contains("  ") && !s.contains('\n'));
        let n = s.chars().count();
        assert!((140..=170).contains(&n), "{n}");
        // No hit (title-only match): the start of the text, no leading ellipsis.
        let head = snippet(&"abc def".chars().collect::<Vec<_>>(), None);
        assert_eq!(head, "abc def");
    }

    #[test]
    fn lowercasing_that_changes_length_still_maps_back_to_the_right_place() {
        // U+0130 lowercases to two chars ("i" + U+0307), so folded positions drift from the text's.
        let t = tmp();
        let pad = "İ".repeat(80);
        put(t.path(), "drift.md", format!("{pad} needle tail").as_bytes());
        let (r, _) = search(&state(t.path()), "needle");
        assert_eq!(r.len(), 1);
        assert!(r[0].snippet.contains("needle tail"), "{}", r[0].snippet);
    }

    #[test]
    fn a_failing_listing_is_a_failure_and_the_rest_is_searched() {
        let t = tmp();
        put(t.path(), "ok.md", b"needle");
        let s = state(t.path());
        // `list_dir` of a path outside the Folder is refused; the walk reports it instead of aborting.
        let mut s2 = s.clone();
        s2.root = Some(t.path().join("gone"));
        let (r, done) = search(&s2, "needle");
        assert!(r.is_empty());
        assert_eq!(done.failures.len(), 1);
        assert_eq!(titles(&search(&s, "needle").0), ["ok"]);
    }
}
