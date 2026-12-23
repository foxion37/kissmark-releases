// Review records (검토): the Mac's ReviewRules + the review part of MemoryStore, over one JSON file per Document.
// Rust owns the records; the original Markdown is never written. The logic lives in plain functions and
// `ReviewState` methods so `cargo test` runs without a Tauri runtime; the commands at the bottom are thin wrappers.
//
// Storage: `<app data>/reviews/<fnv1a64(lower-cased canonical path), 16 hex>.json`, written with `files::replace_file`. The
// record stores its path; a file whose path differs (hash collision) is rejected, never overwritten. A file this
// build cannot read as a lossless version 1 record (corrupt, another version, unknown fields at any nesting) is
// copied to `<name>.bak-<ms>` before the first overwrite, like `settings.json`.
use crate::files::{self, FileError};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::cell::Cell;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

const VERSION: u32 = 1;
/// Open (unchecked) points per Document, as the Mac.
const CAP: usize = 20;
const MAX_QUOTE: usize = 200;
/// The person's own points (내 코멘트) per Document; they never count toward `CAP`.
const USER_CAP: usize = 50;
/// Characters of a selected quote and of the remark on it.
const MAX_USER_QUOTE: usize = 500;
const MAX_USER_COMMENT: usize = 2000;
/// Shortest normalized text (characters) that counts as overlapping an agent quote.
const MIN_OVERLAP: usize = 8;
const ORDER: [&str; 6] = ["changed", "failure", "warning", "decision", "next", "task"];

// ---------- rules (ReviewRules.swift) ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RulePoint {
    pub kind: String,
    pub heading: Option<String>,
    pub quote: String,
    /// The whole paragraph of a `changed` point: the quote is only its first line, so a later edit further down
    /// would otherwise look like the paragraph already checked. None for other kinds and for older records.
    pub body: Option<String>,
}

/// No BOM, LF only. The Mac splits on "\n" only; a Windows file is often CRLF.
fn norm(s: &str) -> Cow<'_, str> {
    let text = s.strip_prefix('\u{feff}').unwrap_or(s);
    if text.contains('\r') {
        Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// ASCII words match whole (`\b`), case-insensitively; Korean words match as substrings.
fn kind_of(heading: &str) -> Option<&'static str> {
    static KINDS: [(&str, &[&str], &[&str]); 4] = [
        ("decision", &["decision", "decisions"], &["결정"]),
        ("warning", &["warning", "warnings", "caution", "risk", "risks"], &["경고", "주의", "위험", "리스크"]),
        ("failure", &["fail", "failed", "failure", "failures", "error", "errors"], &["실패", "오류"]),
        ("next", &["next", "next steps", "next actions", "todo", "to-do", "to do"], &["다음", "할 일", "후속"]),
    ];
    let lower: Vec<char> = heading.to_lowercase().chars().collect();
    let whole_word = |w: &str| {
        let w: Vec<char> = w.chars().collect();
        lower.len() >= w.len()
            && (0..=lower.len() - w.len()).any(|i| {
                lower[i..i + w.len()] == w[..]
                    && (i == 0 || !is_word(lower[i - 1]))
                    && lower.get(i + w.len()).is_none_or(|&c| !is_word(c))
            })
    };
    KINDS
        .iter()
        .find(|(_, ascii, korean)| ascii.iter().any(|w| whole_word(w)) || korean.iter().any(|k| heading.contains(k)))
        .map(|(kind, ..)| *kind)
}

/// Heading text of an ATX heading line, else None. Like the Mac, the text starts at the first character that
/// is not a space, tab or `#`.
fn atx_heading(line: &str) -> Option<String> {
    let hashes = line.len() - line.trim_start_matches('#').len();
    if !(1..=6).contains(&hashes) || !matches!(line[hashes..].chars().next(), Some(' ' | '\t')) {
        return None;
    }
    let start = line.find(|c: char| !matches!(c, ' ' | '#' | '\t'))?;
    Some(line[start..].trim().to_string())
}

/// The rest of a `-`/`*`/`+` list item after its marker and whitespace.
fn list_item(line: &str) -> Option<&str> {
    let after_marker = line.trim_start().strip_prefix(['-', '*', '+'])?;
    let rest = after_marker.trim_start();
    (rest.len() < after_marker.len()).then_some(rest)
}

/// Unchecked task item text (`- [ ] …`), else None.
fn task_quote(line: &str) -> Option<String> {
    let after_box = list_item(line)?.strip_prefix("[ ]")?;
    let rest = after_box.trim_start();
    let quote = rest.trim();
    (rest.len() < after_box.len() && !quote.is_empty()).then(|| quote.to_string())
}

/// One leading list (`-` `*` `+`), quote (`>`) or number (`1.` `1)`) marker with its whitespace.
fn strip_marker(s: &str) -> Option<&str> {
    let t = s.trim_start();
    let rest = match t.strip_prefix(['-', '*', '+', '>']) {
        Some(r) => r,
        None => {
            let digits = t.len() - t.trim_start_matches(|c: char| c.is_ascii_digit()).len();
            if digits == 0 {
                return None;
            }
            t[digits..].strip_prefix(['.', ')'])?
        }
    };
    let after = rest.trim_start_matches([' ', '\t']);
    (after.len() < rest.len()).then_some(after)
}

fn strip_markers(line: &str) -> &str {
    let mut s = line;
    while let Some(rest) = strip_marker(s) {
        s = rest;
    }
    s.trim()
}

/// `^\[[ xX]\]\s+` dropped.
fn drop_checkbox(s: &str) -> &str {
    let mut it = s.chars();
    if it.next() == Some('[') && matches!(it.next(), Some(' ' | 'x' | 'X')) && it.next() == Some(']') {
        let rest = it.as_str();
        let trimmed = rest.trim_start();
        if trimmed.len() < rest.len() {
            return trimmed;
        }
    }
    s
}

/// `!?[text](target)` at `i`: the end of the match and the range of `text`.
fn link_at(c: &[char], i: usize) -> Option<(usize, (usize, usize))> {
    let j = i + usize::from(c[i] == '!');
    if c.get(j) != Some(&'[') {
        return None;
    }
    let close = j + 1 + c[j + 1..].iter().position(|&x| x == ']')?;
    if c.get(close + 1) != Some(&'(') {
        return None;
    }
    let end = close + 2 + c[close + 2..].iter().position(|&x| x == ')')?;
    Some((end + 1, (j + 1, close)))
}

/// Quote text as the card shows it: list/quote markers, task boxes, links, code and emphasis marks dropped,
/// whitespace collapsed. ponytail: underscore emphasis stays; only the overlap check uses this. A miss shows
/// both points; a false hit hides the changed paragraph, hence `MIN_OVERLAP`.
fn plain(text: &str) -> String {
    let joined = text.split('\n').map(|l| drop_checkbox(strip_markers(l))).collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = joined.chars().collect();
    let mut unlinked = String::new();
    let mut i = 0;
    while i < chars.len() {
        match link_at(&chars, i) {
            Some((end, (from, to))) => {
                unlinked.extend(&chars[from..to]);
                i = end;
            }
            None => {
                unlinked.push(chars[i]);
                i += 1;
            }
        }
    }
    unlinked.replace(['`', '*'], "").split_whitespace().collect::<Vec<_>>().join(" ")
}

struct Scan<'a> {
    snapshot: Option<&'a str>,
    /// Every non-blank line and blank-line-separated block of `snapshot`, trimmed. A paragraph found
    /// here is a substring of `snapshot`, so most unchanged paragraphs skip the full `contains` scan,
    /// which made a long unchanged document quadratic.
    snapshot_keys: HashSet<&'a str>,
    checked: &'a [RulePoint],
    covering: Vec<String>,
    buckets: [Vec<RulePoint>; 6],
    heading: Option<String>,
    section: Option<(String, Option<&'static str>, Vec<&'a str>)>,
    paragraph: Vec<&'a str>,
}

impl<'a> Scan<'a> {
    fn add(&mut self, kind: &str, heading: Option<String>, quote: &str, body: Option<&str>) {
        let bucket = &mut self.buckets[ORDER.iter().position(|k| *k == kind).expect("known kind")];
        if bucket.len() == CAP {
            return;
        }
        let quote: String = quote.trim().chars().take(MAX_QUOTE).collect();
        let seen = |c: &RulePoint| {
            c.kind == kind && c.heading == heading && c.quote == quote && (c.body.is_none() || c.body.as_deref() == body)
        };
        if quote.is_empty() || self.checked.iter().any(seen) {
            return;
        }
        bucket.push(RulePoint { kind: kind.to_string(), heading, quote, body: body.map(str::to_string) });
    }

    /// An agent quote inside this paragraph, or the paragraph inside a longer agent quote. The shorter side
    /// must reach `MIN_OVERLAP`: a one-word quote must not erase every changed paragraph that holds it, nor a
    /// short paragraph vanish inside a long quote.
    fn covered(&self, body: &str) -> bool {
        if self.covering.is_empty() {
            return false;
        }
        let paragraph = plain(body);
        let n = paragraph.chars().count();
        self.covering.iter().any(|q| {
            n.min(q.chars().count()) >= MIN_OVERLAP && (paragraph.contains(q.as_str()) || q.contains(paragraph.as_str()))
        })
    }

    fn flush_section(&mut self) {
        let Some((heading, Some(kind), lines)) = self.section.take() else { return };
        for line in lines {
            if task_quote(line).is_none() && !list_item(line).is_some_and(|r| r.starts_with('[')) {
                let quote = strip_markers(line);
                if !quote.is_empty() {
                    self.add(kind, Some(heading), quote, None);
                    break;
                }
            }
        }
    }

    fn flush_paragraph(&mut self) {
        let Some(snapshot) = self.snapshot else { return };
        if self.buckets[0].len() == CAP {
            self.paragraph.clear();
            return;
        }
        let joined = self.paragraph.join("\n");
        self.paragraph.clear();
        let body = joined.trim();
        if body.is_empty()
            || (body.starts_with('#') && !body.contains('\n'))
            || self.snapshot_keys.contains(body)
            || snapshot.contains(body)
            || self.covered(body)
        {
            return;
        }
        let heading = self.heading.clone();
        self.add("changed", heading, body.split('\n').next().unwrap_or(body), Some(body));
    }
}

/// Trimmed non-blank lines and blank-line-separated blocks of `text`; each is a substring of `text`.
fn paragraph_keys(text: &str) -> HashSet<&str> {
    let mut keys = HashSet::new();
    let (mut block, mut end, mut offset) = (None, 0, 0);
    for line in text.split('\n') {
        let line_end = offset + line.len();
        if line.trim().is_empty() {
            if let Some(start) = block.take() {
                keys.insert(text[start..end].trim());
            }
        } else {
            keys.insert(line.trim());
            block.get_or_insert(offset);
            end = line_end;
        }
        offset = line_end + 1;
    }
    if let Some(start) = block {
        keys.insert(text[start..end].trim());
    }
    keys
}

/// Rule points of `text`: paragraphs missing from `snapshot` (the text at the last 검토 완료), then failure,
/// warning, decision, next sections and open tasks, at most `CAP`. The Mac's checked (kind, heading, quote)
/// triples are skipped; `covering` agent quotes hide the changed paragraphs they overlap. As on the Mac, the
/// same heading and quote stays open under several kinds, and repeats within a kind keep their own points.
pub fn rule_points(text: &str, snapshot: Option<&str>, checked: &[RulePoint], covering: &[String]) -> Vec<RulePoint> {
    let text = norm(text);
    let snapshot = snapshot.map(norm);
    let mut scan = Scan {
        snapshot: snapshot.as_deref(),
        snapshot_keys: snapshot.as_deref().map(paragraph_keys).unwrap_or_default(),
        checked,
        covering: covering.iter().map(|q| plain(q)).filter(|q| !q.is_empty()).collect(),
        buckets: Default::default(),
        heading: None,
        section: None,
        paragraph: Vec::new(),
    };
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.first().is_some_and(|l| l.trim() == "---") {
        if let Some(end) = (1..lines.len()).find(|&i| lines[i].trim() == "---") {
            lines.drain(..=end);
        }
    }
    let mut in_fence = false;
    for line in lines {
        if line.trim().starts_with("```") {
            scan.flush_paragraph();
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(h) = atx_heading(line) {
            scan.flush_paragraph();
            scan.flush_section();
            scan.heading = Some(h.clone());
            scan.section = Some((h.clone(), kind_of(&h), Vec::new()));
            continue;
        }
        if line.trim().is_empty() {
            scan.flush_paragraph();
        } else if scan.snapshot.is_some() {
            scan.paragraph.push(line);
        }
        if let Some(task) = task_quote(line) {
            let heading = scan.heading.clone();
            scan.add("task", heading, &task, None);
        }
        if let Some((_, Some(_), lines)) = &mut scan.section {
            lines.push(line);
        }
    }
    scan.flush_paragraph();
    scan.flush_section();
    scan.buckets.into_iter().flatten().take(CAP).collect()
}

// ---------- record ----------

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Agent,
    Rule,
    /// Added by the person from a selection in the Document. Never regenerated, never capped with the others.
    User,
}

/// `user`: the person's own check (or comment). `completion`: checked in bulk by 검토 완료.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CheckedBy {
    User,
    Completion,
}

/// Every struct of the file collects fields this build does not know in `extra`; saving drops them (after a
/// backup), so a record with any is not lossless.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Stored {
    id: u32,
    source: Source,
    kind: String,
    heading: Option<String>,
    quote: String,
    note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    created_at: i64,
    checked_at: Option<i64>,
    checked_by: Option<CheckedBy>,
    comment: Option<String>,
    /// `RulePoint::body`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    body: Option<String>,
    #[serde(flatten, skip_serializing)]
    extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Completion {
    completed_at: i64,
    /// The text as the shell sent it; the next comparison normalizes line endings itself.
    snapshot: String,
    #[serde(flatten, skip_serializing)]
    extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Record {
    version: u32,
    path: String,
    #[serde(default)]
    next_id: u32,
    #[serde(default)]
    points: Vec<Stored>,
    #[serde(default)]
    completion: Option<Completion>,
    /// The text the reader last acknowledged (raw, like the snapshot). Absent in a record that never stored one,
    /// so such a file stays byte-identical.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seen: Option<String>,
    #[serde(flatten, skip_serializing)]
    extra: Map<String, Value>,
}

/// What the shell shows. The completion snapshot stays in the file.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    pub id: u32,
    pub source: Source,
    pub kind: String,
    pub heading: Option<String>,
    pub quote: String,
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub checked_at: Option<i64>,
    pub checked_by: Option<CheckedBy>,
    pub comment: Option<String>,
    #[serde(skip)]
    pub created_at: i64,
    /// Oldest first. `attach_replies` fills it and `resolved`; the record holds neither.
    pub replies: Vec<Reply>,
    /// The newest entry that sets it decides, while the comment still reads as it did then.
    pub resolved: bool,
}

impl Point {
    /// A comment of the person's: a remark on a point, or a point they added.
    pub fn answerable(&self) -> bool {
        self.comment.is_some() || self.source == Source::User
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Author {
    Agent,
    User,
}

/// One entry of the conversation under a comment. `body` may be null in a `user` entry (a reopen).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub author: Author,
    pub agent: Option<String>,
    pub body: Option<String>,
    pub resolved: Option<bool>,
    /// The comment this answered. `resolved` holds only while the person has not changed it.
    pub comment: Option<String>,
    pub created_at: i64,
}

/// A reply file: snake_case, as on the Mac.
#[derive(Serialize, Deserialize)]
struct ReplyEntry {
    version: u32,
    path: String,
    point: u32,
    point_created_at: i64,
    #[serde(flatten)]
    reply: Reply,
}

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub points: Vec<Point>,
    pub completed_at: Option<i64>,
    /// An agent waits for this review now. Only `ReviewState::show` sets it; the record does not hold it.
    pub waiting: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedReview {
    pub document_id: u32,
    pub status: Status,
    /// The text the reader last acknowledged, `null` when none is stored. Only the shell gets it.
    pub seen: Option<String>,
}

#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    Check { id: u32 },
    Uncheck { id: u32 },
    Comment { id: u32, comment: String },
    Complete { text: String },
    /// 내 코멘트: a point of the person's own, stored already checked.
    AddUser {
        quote: String,
        comment: String,
        #[serde(default)]
        heading: Option<String>,
    },
    /// Deletes a point of source `user`; any other point is refused.
    Remove { id: u32 },
    /// The person resolves or reopens a comment: a reply entry, never a change of the record.
    Resolve { id: u32, resolved: bool },
    /// The reader acknowledged `text` (지난번 본 뒤 바뀐 곳).
    Seen { text: String },
}

/// An action the record refuses. Nothing changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

/// The first `max` characters, without trailing white space.
fn clamp_chars(s: &str, max: usize) -> &str {
    match s.char_indices().nth(max) {
        Some((end, _)) => s[..end].trim_end(),
        None => s,
    }
}

/// A point an agent sends; `kind` is always `agent`.
#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AgentPoint {
    pub heading: Option<String>,
    pub quote: String,
    pub note: Option<String>,
    pub agent: Option<String>,
    pub session: Option<String>,
}

impl Record {
    fn new(path: String) -> Self {
        Record { version: VERSION, path, next_id: 1, points: Vec::new(), completion: None, seen: None, extra: Map::new() }
    }

    fn lossless(&self) -> bool {
        self.extra.is_empty()
            && self.completion.as_ref().is_none_or(|c| c.extra.is_empty())
            && self.points.iter().all(|p| p.extra.is_empty())
    }

    fn alloc(&mut self) -> u32 {
        let id = self.next_id.max(self.points.iter().map(|p| p.id).max().unwrap_or(0).saturating_add(1));
        self.next_id = id.saturating_add(1);
        id
    }

    fn status(&self) -> Status {
        Status {
            points: self
                .points
                .iter()
                .map(|p| Point {
                    id: p.id,
                    source: p.source,
                    kind: p.kind.clone(),
                    heading: p.heading.clone(),
                    quote: p.quote.clone(),
                    note: p.note.clone(),
                    agent: p.agent.clone(),
                    checked_at: p.checked_at,
                    checked_by: p.checked_by,
                    comment: p.comment.clone(),
                    created_at: p.created_at,
                    replies: Vec::new(),
                    resolved: false,
                })
                .collect(),
            completed_at: self.completion.as_ref().map(|c| c.completed_at),
            waiting: false,
        }
    }

    fn unchecked_agents(&self) -> impl Iterator<Item = &Stored> {
        self.points.iter().filter(|p| p.source == Source::Agent && p.checked_at.is_none())
    }

    /// Replaces the unchecked rule points with those `text` gives now. While unchecked agent points exist only
    /// `changed` points are regenerated: those whose paragraph no agent quote covers, in the slots the agent
    /// points leave under the cap. Checked points are never regenerated, except a `changed` one whose paragraph
    /// differs from the one checked, or that was checked by the last 검토 완료 or before: the snapshot is newer
    /// than it. A rule point that is still found keeps its id and time, so reopening an unchanged Document
    /// changes nothing.
    fn refresh_rules(&mut self, text: &str, at: i64) {
        let agents: Vec<String> = self.unchecked_agents().map(|p| p.quote.clone()).collect();
        let completed = self.completion.as_ref().map(|c| c.completed_at);
        let checked: Vec<RulePoint> = self
            .points
            .iter()
            .filter(|p| p.checked_at.is_some() && (p.kind != "changed" || p.checked_at > completed))
            .map(|p| RulePoint { kind: p.kind.clone(), heading: p.heading.clone(), quote: p.quote.clone(), body: p.body.clone() })
            .collect();
        let snapshot = self.completion.as_ref().map(|c| c.snapshot.as_str());
        let mut fresh = rule_points(text, snapshot, &checked, &agents);
        if !agents.is_empty() {
            fresh.retain(|p| p.kind == "changed");
            fresh.truncate(CAP.saturating_sub(agents.len()));
        }
        let (mut old, mut points): (Vec<Stored>, Vec<Stored>) =
            std::mem::take(&mut self.points).into_iter().partition(|p| p.source == Source::Rule && p.checked_at.is_none());
        let mut next = self.next_id.max(points.iter().chain(&old).map(|p| p.id).max().unwrap_or(0).saturating_add(1));
        for rule in fresh {
            let kept = old.iter().position(|p| p.kind == rule.kind && p.heading == rule.heading && p.quote == rule.quote);
            points.push(match kept {
                Some(i) => Stored { body: rule.body, ..old.remove(i) },
                None => {
                    next = next.saturating_add(1);
                    Stored {
                        id: next - 1,
                        source: Source::Rule,
                        kind: rule.kind,
                        heading: rule.heading,
                        quote: rule.quote,
                        note: None,
                        agent: None,
                        session: None,
                        created_at: at,
                        checked_at: None,
                        checked_by: None,
                        comment: None,
                        body: rule.body,
                        extra: Map::new(),
                    }
                }
            });
        }
        if next > self.next_id {
            self.next_id = next;
        }
        self.points = points;
    }

    /// New agent points, agent first: skipped when empty or when an unchecked agent point with the same heading
    /// and quote exists (a checked one does not block it), and only while fewer than `CAP` agent points are open.
    fn add_agents(&mut self, points: Vec<AgentPoint>, at: i64) -> usize {
        let clean = |s: Option<String>| s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let mut room = CAP.saturating_sub(self.unchecked_agents().count());
        let available = room;
        for p in points {
            let (heading, quote, note) = (clean(p.heading), p.quote.trim().to_string(), clean(p.note));
            let dup = self.unchecked_agents().any(|q| q.heading == heading && q.quote == quote);
            if room == 0 {
                break;
            }
            if quote.is_empty() || dup {
                continue;
            }
            room -= 1;
            let id = self.alloc();
            self.points.push(Stored {
                id,
                source: Source::Agent,
                kind: "agent".into(),
                heading,
                quote,
                note,
                agent: p.agent,
                session: p.session,
                created_at: at,
                checked_at: None,
                checked_by: None,
                comment: None,
                body: None,
                extra: Map::new(),
            });
        }
        available - room
    }

    /// An unknown point id changes nothing. A refused action changes nothing either.
    fn act(&mut self, action: Action, at: i64) -> Result<(), Refused> {
        let point = |rec: &Record, id: u32| rec.points.iter().position(|p| p.id == id);
        match action {
            // A check keeps the first check time and becomes the person's own, comment cleared.
            Action::Check { id } => {
                if let Some(i) = point(self, id) {
                    self.points[i].mark(at, None);
                }
            }
            // Commenting keeps a (bulk) check's time and makes it the person's own.
            Action::Comment { id, comment } => {
                if let Some(i) = point(self, id) {
                    let comment = comment.trim();
                    self.points[i].mark(at, (!comment.is_empty()).then(|| comment.to_string()));
                }
            }
            Action::Uncheck { id } => {
                if let Some(i) = point(self, id) {
                    let p = &mut self.points[i];
                    (p.checked_at, p.checked_by, p.comment) = (None, None, None);
                }
            }
            // 검토 완료 is also an acknowledgement of the text.
            Action::Complete { text } => {
                self.seen = Some(text.clone());
                self.completion = Some(Completion { completed_at: at, snapshot: text, extra: Map::new() });
                for p in self.points.iter_mut().filter(|p| p.checked_at.is_none()) {
                    p.checked_at = Some(at);
                    p.checked_by = Some(CheckedBy::Completion);
                }
            }
            Action::AddUser { quote, comment, heading } => {
                let quote = clamp_chars(quote.trim(), MAX_USER_QUOTE);
                let comment = clamp_chars(comment.trim(), MAX_USER_COMMENT);
                let users = self.points.iter().filter(|p| p.source == Source::User).count();
                if quote.is_empty() || users >= USER_CAP {
                    return Err(Refused);
                }
                let (quote, comment) = (quote.to_string(), (!comment.is_empty()).then(|| comment.to_string()));
                let id = self.alloc();
                self.points.push(Stored {
                    id,
                    source: Source::User,
                    kind: "user".into(),
                    heading: heading.map(|h| h.trim().to_string()).filter(|h| !h.is_empty()),
                    quote,
                    note: None,
                    agent: None,
                    session: None,
                    created_at: at,
                    checked_at: Some(at),
                    checked_by: Some(CheckedBy::User),
                    comment,
                    body: None,
                    extra: Map::new(),
                });
            }
            Action::Remove { id } => {
                if let Some(i) = point(self, id) {
                    if self.points[i].source != Source::User {
                        return Err(Refused);
                    }
                    self.points.remove(i);
                }
            }
            Action::Resolve { .. } => {} // `record_action` writes a reply entry instead
            Action::Seen { text } => self.seen = Some(text),
        }
        Ok(())
    }
}

impl Stored {
    fn mark(&mut self, at: i64, comment: Option<String>) {
        self.checked_at.get_or_insert(at);
        self.checked_by = Some(CheckedBy::User);
        self.comment = comment;
    }
}

// ---------- disk ----------

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// FNV-1a, 64 bit: stable across builds and platforms, unlike `DefaultHasher`.
fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, &b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3))
}

/// Windows paths compare without case, so the hash and the stored-path equality use the lower-cased path.
fn path_key(path: &Path) -> String {
    format!("{:016x}", fnv1a(path.to_string_lossy().to_lowercase().as_bytes()))
}

fn record_file(app_data: &Path, path: &Path) -> PathBuf {
    app_data.join("reviews").join(format!("{}.json", path_key(path)))
}

/// Earlier builds hashed the path as spelled.
fn legacy_file(app_data: &Path, path: &Path) -> PathBuf {
    app_data.join("reviews").join(format!("{:016x}.json", fnv1a(path.to_string_lossy().as_bytes())))
}

struct Loaded {
    rec: Record,
    file: PathBuf,
    /// The file exists and a save would drop something: back it up first.
    lossy: bool,
    /// The record came from an earlier build's file (named by the exact spelling): a save writes `file` and removes this.
    legacy: Option<PathBuf>,
}

/// A version 1 record; anything else (corrupt, wrong types, another version) is not ours.
fn parse(bytes: &[u8]) -> Option<Record> {
    let v: Value = serde_json::from_slice(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes)).ok()?;
    if v.get("version").and_then(Value::as_u64) != Some(u64::from(VERSION)) {
        return None;
    }
    serde_json::from_value(v).ok()
}

/// `Ok(None)`: no such file.
fn read_record(file: &Path) -> Result<Option<Vec<u8>>, FileError> {
    match fs::read(file) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(FileError::WriteFailed),
    }
}

/// A stored spelling that differs only by case names `path`'s Document when the file system resolves it to
/// `path` (a case-insensitive volume) or no longer has it. Where both names exist (a case-sensitive volume)
/// they are two Documents, and the record must not be shared.
fn same_document(stored: &str, path: &Path, resolve: impl Fn(&Path) -> io::Result<PathBuf>) -> bool {
    match resolve(Path::new(stored)) {
        Ok(c) => c == path,
        Err(e) => e.kind() == io::ErrorKind::NotFound,
    }
}

fn load(app_data: &Path, path: &Path) -> Result<Loaded, FileError> {
    load_with(app_data, path, |p| dunce::canonicalize(p))
}

/// Reads only. A missing, corrupt or other-version file is an empty record (the file is left alone); one that
/// exists but cannot be read, or that belongs to another path, is an error so nothing writes over it. The
/// record file is found by the lower-cased path; when it was stored under another spelling of the same
/// Document it is shared (`same_document`), else refused. A file named by the exact spelling (an earlier
/// build) is read when the new one is missing; the next save moves it.
fn load_with(app_data: &Path, path: &Path, resolve: impl Fn(&Path) -> io::Result<PathBuf>) -> Result<Loaded, FileError> {
    let file = record_file(app_data, path);
    let key = path.to_string_lossy().into_owned();
    let old = legacy_file(app_data, path);
    let located = match read_record(&file)? {
        Some(bytes) => Some((bytes, None)),
        None if old != file => match read_record(&old)? {
            Some(bytes) => Some((bytes, Some(old))),
            // A writer may have removed the old key after our first lookup of the new one.
            None => read_record(&file)?.map(|bytes| (bytes, None)),
        },
        None => None,
    };
    let Some((bytes, legacy)) = located else {
        return Ok(Loaded { rec: Record::new(key), file, lossy: false, legacy: None });
    };
    let migrating = legacy.is_some();
    match parse(&bytes) {
        Some(rec) if rec.path == key => {
            let lossy = !rec.lossless();
            Ok(Loaded { rec, file, lossy, legacy })
        }
        Some(rec) if !migrating && rec.path.to_lowercase() == key.to_lowercase() && same_document(&rec.path, path, &resolve) => {
            let lossy = !rec.lossless();
            Ok(Loaded { rec, file, lossy, legacy: None })
        }
        // An earlier build's file that is unreadable, or another Document's (a hash collision), is not ours to move.
        Some(_) | None if migrating => Ok(Loaded { rec: Record::new(key), file, lossy: false, legacy: None }),
        Some(_) => Err(FileError::WriteFailed),
        None => Ok(Loaded { rec: Record::new(key), file, lossy: true, legacy: None }),
    }
}

/// Copies `file` to `<file>.bak-<ms>`, unless the newest backup already holds the same bytes (a lossy file
/// whose saves keep failing is backed up once).
fn backup(file: &Path) -> Result<(), FileError> {
    let bytes = fs::read(file).map_err(|_| FileError::WriteFailed)?;
    let dir = file.parent().ok_or(FileError::WriteFailed)?;
    let prefix = format!("{}.bak-", file.file_name().and_then(|n| n.to_str()).ok_or(FileError::WriteFailed)?);
    let newest = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let ms = e.file_name().to_str()?.strip_prefix(prefix.as_str())?.parse::<u128>().ok()?;
            Some((ms, e.path()))
        })
        .max();
    if newest.is_some_and(|(_, p)| fs::read(p).is_ok_and(|b| b == bytes)) {
        return Ok(());
    }
    let t = now_ms() as u128;
    // create_new so an earlier backup of the same millisecond is never replaced.
    for n in 0..1000 {
        let to = dir.join(format!("{prefix}{}", t + n));
        let Ok(mut dst) = fs::OpenOptions::new().write(true).create_new(true).open(&to) else { continue };
        return match dst.write_all(&bytes).and_then(|_| dst.sync_all()) {
            Ok(()) => Ok(()),
            Err(_) => {
                drop(dst);
                let _ = fs::remove_file(&to);
                Err(FileError::WriteFailed)
            }
        };
    }
    Err(FileError::WriteFailed)
}

/// Load, change, and write only when the change altered the record (an unchanged reopen touches no file). The
/// record's path becomes the current spelling, so a case alias is rewritten with the first change.
fn transact(app_data: &Path, path: &Path, change: impl FnOnce(&mut Record)) -> Result<Status, FileError> {
    let loaded = load(app_data, path)?;
    let mut rec = loaded.rec.clone();
    rec.path = path.to_string_lossy().into_owned();
    change(&mut rec);
    if rec != loaded.rec {
        fs::create_dir_all(loaded.file.parent().ok_or(FileError::WriteFailed)?).map_err(|_| FileError::WriteFailed)?;
        if loaded.lossy {
            backup(loaded.legacy.as_ref().unwrap_or(&loaded.file))?;
        }
        let bytes = serde_json::to_vec_pretty(&rec).map_err(|_| FileError::WriteFailed)?;
        files::replace_file(&loaded.file, &bytes)?;
        if let Some(old) = &loaded.legacy {
            let _ = fs::remove_file(old); // moved; the backup (if any) was taken above
        }
    }
    Ok(rec.status())
}

/// The stored status of a Document (canonical path), reading only.
fn status_of(app_data: &Path, canonical_path: &Path) -> Result<Status, FileError> {
    Ok(load(app_data, canonical_path)?.rec.status())
}

/// Reads one already validated canonical Document path without needing a running app.
#[allow(dead_code)] // Used by the stdio helper.
pub fn read_canonical_status(app_data: &Path, path: &Path) -> Result<Status, FileError> {
    let mut status = status_of(app_data, path)?;
    status.points.sort_unstable_by_key(|point| point.id);
    attach_replies(&mut status, read_replies(app_data, path)?);
    Ok(status)
}

fn attach_replies(status: &mut Status, entries: Vec<(PathBuf, ReplyEntry)>) {
    for (_, ReplyEntry { point, point_created_at, reply, .. }) in entries {
        if let Some(p) = status.points.iter_mut().find(|p| (p.id, p.created_at) == (point, point_created_at)) {
            if let Some(resolved) = reply.resolved {
                p.resolved = resolved && reply.comment == p.comment;
            }
            p.replies.push(reply);
        }
    }
}

fn replies_dir(app_data: &Path, path: &Path) -> PathBuf {
    app_data.join("replies").join(path_key(path))
}

/// What tells that the replies folder changed: its modified time and how many entries it holds. The count catches an
/// entry renamed into place within the same clock tick as its temporary file. `None`: no folder.
type RepliesMark = Option<(SystemTime, usize)>;

fn replies_mark(app_data: &Path, path: &Path) -> RepliesMark {
    let dir = replies_dir(app_data, path);
    let modified = fs::metadata(&dir).ok()?.modified().ok()?;
    let entries = fs::read_dir(&dir).ok()?.flatten().filter(|e| Path::new(&e.file_name()).extension() == Some(OsStr::new("json")));
    Some((modified, entries.count()))
}

/// How long a wait marker counts after its modified time, how far ahead a wait that timed out dates it (the agent
/// usually calls again), the furthest ahead that counts, and the age at which the next wait deletes it.
const WAIT_LIVE: Duration = Duration::from_secs(5);
const WAIT_HELD: Duration = Duration::from_secs(25);
const WAIT_AHEAD: Duration = Duration::from_secs(60);
const WAIT_STALE: Duration = Duration::from_secs(60);

fn waits_dir(app_data: &Path, path: &Path) -> PathBuf {
    app_data.join("waits").join(path_key(path))
}

fn wait_markers(app_data: &Path, path: &Path) -> impl Iterator<Item = (PathBuf, SystemTime)> {
    fs::read_dir(waits_dir(app_data, path)).into_iter().flatten().flatten().filter_map(|e| {
        let file = e.path();
        // Not the entry's own metadata: on Windows that is the directory's copy, which may lag.
        let modified = fs::metadata(&file).ok()?.modified().ok()?;
        Some((file, modified))
    })
}

fn is_waiting(app_data: &Path, path: &Path) -> bool {
    let now = SystemTime::now();
    wait_markers(app_data, path).any(|(_, modified)| match now.duration_since(modified) {
        Ok(age) => age <= WAIT_LIVE,
        Err(ahead) => ahead.duration() <= WAIT_AHEAD,
    })
}

/// The file that tells the app this process waits for the Document's review. Dropping it deletes the file. Every
/// failure is ignored: the marker never affects the wait.
#[allow(dead_code)] // Used by the stdio helper.
pub struct WaitMarker {
    file: PathBuf,
    held: bool,
}

#[allow(dead_code)]
impl WaitMarker {
    pub fn start(app_data: &Path, path: &Path) -> Self {
        for (file, modified) in wait_markers(app_data, path) {
            if modified.elapsed().is_ok_and(|age| age > WAIT_STALE) {
                let _ = fs::remove_file(file);
            }
        }
        let dir = waits_dir(app_data, path);
        let _ = fs::create_dir_all(&dir);
        let marker = WaitMarker { file: dir.join(std::process::id().to_string()), held: false };
        marker.touch();
        marker
    }

    pub fn touch(&self) {
        let _ = fs::write(&self.file, b"1");
    }

    /// The wait timed out: the file stays, dated ahead, until the next wait of this process takes it over.
    pub fn hold(mut self) {
        self.touch();
        let file = fs::OpenOptions::new().write(true).open(&self.file);
        let _ = file.and_then(|f| f.set_modified(SystemTime::now() + WAIT_HELD));
        self.held = true;
    }
}

impl Drop for WaitMarker {
    fn drop(&mut self) {
        if !self.held {
            let _ = fs::remove_file(&self.file);
        }
    }
}

/// The Document's reply files by creation time, then file name. A file that is not a version 1 entry of this
/// Document is skipped, and so is a temporary one (`replace_file` names it `.tmp`).
fn read_replies(app_data: &Path, path: &Path) -> Result<Vec<(PathBuf, ReplyEntry)>, FileError> {
    let dir = match fs::read_dir(replies_dir(app_data, path)) {
        Ok(dir) => dir,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(FileError::WriteFailed),
    };
    let key = path.to_string_lossy();
    let ours = |stored: &str| {
        stored == key
            || stored.to_lowercase() == key.to_lowercase() && same_document(stored, path, |p| dunce::canonicalize(p))
    };
    let mut entries: Vec<_> = dir
        .flatten()
        .map(|e| e.path())
        .filter(|file| file.extension() == Some(OsStr::new("json")))
        .filter_map(|file| {
            let entry: ReplyEntry = serde_json::from_slice(&fs::read(&file).ok()?).ok()?;
            (entry.version == VERSION && ours(&entry.path)).then_some((file, entry))
        })
        .collect();
    entries.sort_unstable_by(|(a, x), (b, y)| (x.reply.created_at, a).cmp(&(y.reply.created_at, b)));
    Ok(entries)
}

/// Writes one entry as `<ms>-<suffix>.json`. The review record is not touched.
pub fn save_reply(app_data: &Path, path: &Path, point: &Point, mut reply: Reply, suffix: &str) -> Result<(), FileError> {
    // The newest entry decides `resolved`, so it must sort last even within one millisecond.
    if let Some(last) = point.replies.last() {
        reply.created_at = reply.created_at.max(last.created_at.saturating_add(1));
    }
    let dir = replies_dir(app_data, path);
    fs::create_dir_all(&dir).map_err(|_| FileError::WriteFailed)?;
    let file = dir.join(format!("{}-{suffix}.json", reply.created_at));
    let entry = ReplyEntry {
        version: VERSION,
        path: path.to_string_lossy().into_owned(),
        point: point.id,
        point_created_at: point.created_at,
        reply,
    };
    files::replace_file(&file, &serde_json::to_vec_pretty(&entry).map_err(|_| FileError::WriteFailed)?)
}

/// The stored status of the Document `path`, for the agent side. `path` must pass `State::reveal_target` (the
/// Folder, a pin or the open Document) on a short-lived snapshot of the state before any record is read. Writes
/// nothing, makes no backup and never returns the completion snapshot; a missing, corrupt or other-version file
/// reads as empty.
#[allow(dead_code)] // T19R2 (review_status through the helper)
pub fn read_status(app_data: &Path, files: &Mutex<files::State>, path: &str) -> Result<Status, FileError> {
    let snapshot = files.lock().unwrap_or_else(|e| e.into_inner()).clone();
    status_of(app_data, &snapshot.reveal_target(path)?)
}

// ---------- session ----------

/// The Document the shell last attached. Every successful attach issues a fresh id, so an action or agent call
/// from an earlier attach (an older Document, or the same one before a reopen) is stale and does nothing.
#[derive(Default)]
pub struct ReviewState {
    last: u32,
    active: Option<(u32, PathBuf)>,
    /// The replies folder and `waiting` as of the last status the shell got.
    shown: Cell<(RepliesMark, bool)>,
}

/// A refused action (a 51st point of the person's own, an empty quote, removing a point that is not theirs)
/// writes nothing and is reported like a storage failure. Removing a point also deletes its replies.
fn record_action(app_data: &Path, path: &Path, action: Action, at: i64) -> Result<Status, FileError> {
    if let Action::Resolve { id, resolved } = action {
        return resolve(app_data, path, id, resolved, at);
    }
    let mut refused = false;
    let mut removed = None;
    let status = transact(app_data, path, |rec| {
        if let Action::Remove { id } = action {
            removed = rec.points.iter().find(|p| p.id == id).map(|p| (p.id, p.created_at));
        }
        refused = rec.act(action, at).is_err();
    })?;
    if refused {
        return Err(FileError::WriteFailed);
    }
    if let Some(point) = removed {
        // A file that stays is harmless: its creation time matches no later point.
        for (file, entry) in read_replies(app_data, path).unwrap_or_default() {
            if (entry.point, entry.point_created_at) == point {
                let _ = fs::remove_file(file);
            }
        }
    }
    Ok(status)
}

/// Writes the person's entry unless the point is unknown, not a comment or already in that state.
fn resolve(app_data: &Path, path: &Path, id: u32, resolved: bool, at: i64) -> Result<Status, FileError> {
    let status = status_of(app_data, path)?;
    let mut current = status.clone();
    attach_replies(&mut current, read_replies(app_data, path)?);
    if let Some(point) = current.points.iter().find(|p| p.id == id && p.answerable() && p.resolved != resolved) {
        let comment = point.comment.clone();
        let reply = Reply { author: Author::User, agent: None, body: None, resolved: Some(resolved), comment, created_at: at };
        save_reply(app_data, path, point, reply, &format!("user-{id}"))?;
    }
    Ok(status)
}

/// Adds agent points to the record, then refreshes its rule points from `text` (the agent's quotes hide the
/// changed paragraphs they cover and take the first of the 20 open places).
fn record_points(app_data: &Path, path: &Path, text: &str, points: Vec<AgentPoint>, at: i64) -> Result<(Status, usize), FileError> {
    let mut added = 0;
    let status = transact(app_data, path, |rec| {
        added = rec.add_agents(points, at);
        rec.refresh_rules(text, at);
    })?;
    Ok((status, added))
}

impl ReviewState {
    pub fn open(&mut self, app_data: &Path, canonical_path: &Path, text: &str) -> Result<OpenedReview, FileError> {
        self.open_at(app_data, canonical_path, text, now_ms())
    }

    fn open_at(&mut self, app_data: &Path, path: &Path, text: &str, at: i64) -> Result<OpenedReview, FileError> {
        let mut seen = None;
        let mut status = transact(app_data, path, |rec| {
            rec.refresh_rules(text, at);
            seen = rec.seen.clone();
        })?;
        let (_, waited) = self.shown.get();
        let _ = self.show(app_data, path, &mut status);
        // A reattach (an agent rewrote the file, then waits) must not hide the start of the wait from `refresh`.
        if !waited && self.active.as_ref().is_some_and(|(_, p)| p == path) {
            self.shown.set((self.shown.get().0, false));
        }
        self.last = self.last.wrapping_add(1).max(1);
        self.active = Some((self.last, path.to_path_buf()));
        Ok(OpenedReview { document_id: self.last, status, seen })
    }

    /// Completes a status for the shell with `waiting` and the replies. The folder's mark is read before its files, so an entry
    /// written in between is found by the next `refresh`. A failure leaves the replies out and the mark empty: the
    /// record itself was read or saved, and `refresh` tries again.
    fn show(&self, app_data: &Path, path: &Path, status: &mut Status) -> Result<(), FileError> {
        status.waiting = is_waiting(app_data, path);
        self.shown.set((None, status.waiting));
        let mark = replies_mark(app_data, path);
        attach_replies(status, read_replies(app_data, path)?);
        self.shown.set((mark, status.waiting));
        Ok(())
    }

    fn act(&self, app_data: &Path, path: &Path, action: Action, at: i64) -> Result<Status, FileError> {
        // The shell drops the status of `seen`, so what is new in it still has to reach the card.
        let unshown = matches!(action, Action::Seen { .. }).then(|| self.shown.get());
        let mut status = record_action(app_data, path, action, at)?;
        let _ = self.show(app_data, path, &mut status);
        if let Some(mark) = unshown {
            self.shown.set(mark);
        }
        Ok(status)
    }

    /// The status when the replies folder or `waiting` changed since the shell last got one, else `None`; also
    /// `None` when stale, like `apply`. Writes nothing.
    pub fn refresh(&self, app_data: &Path, files: &Mutex<files::State>, document_id: u32) -> Result<Option<Status>, FileError> {
        self.guarded(files, document_id, |path| {
            let before = self.shown.get();
            if (replies_mark(app_data, path), is_waiting(app_data, path)) == before {
                return Ok(None);
            }
            let mut status = status_of(app_data, path)?;
            // On a failure the shell gets nothing, so `waiting` is still what it was.
            self.show(app_data, path, &mut status).inspect_err(|_| self.shown.set((None, before.1)))?;
            Ok(Some(status))
        })
        .unwrap_or(Ok(None))
    }

    /// The canonical path attached as `document_id`, if that is still the current attach.
    pub fn path_of(&self, document_id: u32) -> Option<&Path> {
        self.active.as_ref().filter(|(id, _)| *id == document_id).map(|(_, p)| p.as_path())
    }

    /// Runs `run` on the attached path while `document_id` is the current attach and that path is exactly the
    /// open grant; `None` when stale, switched or closed. The files lock covers the comparison only and is
    /// released before `run` does any record I/O.
    fn guarded<T>(&self, files: &Mutex<files::State>, document_id: u32, run: impl FnOnce(&Path) -> T) -> Option<T> {
        let path = self.path_of(document_id)?;
        let granted = files.lock().unwrap_or_else(|e| e.into_inner()).open_document_path() == Some(path);
        granted.then(|| run(path))
    }

    /// The id of the current attach while its path is still the open grant, else `None`.
    pub fn current_document_id(&self, files: &Mutex<files::State>) -> Option<u32> {
        let (id, path) = self.active.as_ref()?;
        let granted = files.lock().unwrap_or_else(|e| e.into_inner()).open_document_path() == Some(path.as_path());
        granted.then_some(*id)
    }

    /// `None`: stale `document_id`, or the attached path is no longer the open grant; nothing written. A
    /// storage failure is an `Err`.
    pub fn apply(
        &self,
        app_data: &Path,
        files: &Mutex<files::State>,
        document_id: u32,
        action: Action,
    ) -> Result<Option<Status>, FileError> {
        self.guarded(files, document_id, |path| self.act(app_data, path, action, now_ms())).transpose()
    }

    #[cfg(test)]
    fn apply_at(&self, app_data: &Path, document_id: u32, action: Action, at: i64) -> Result<Option<Status>, FileError> {
        self.path_of(document_id).map(|p| self.act(app_data, p, action, at)).transpose()
    }

    /// Adds agent points to the attached Document's record and refreshes its rule points from `text`, which the
    /// caller supplies (the Markdown is not read here). `None`: stale `document_id`, or the attached path is no
    /// longer the open grant (nothing written). A storage failure is an `Err`.
    pub fn add_agent_points(
        &self,
        app_data: &Path,
        files: &Mutex<files::State>,
        document_id: u32,
        text: &str,
        points: Vec<AgentPoint>,
    ) -> Result<Option<(Status, usize)>, FileError> {
        let Some(path) = self.path_of(document_id) else { return Ok(None); };
        // A Document switch cannot pass between this last check and the agent commit.
        let files = files.lock().unwrap_or_else(|e| e.into_inner());
        if files.open_document_path() != Some(path) { return Ok(None); }
        let (mut status, added) = record_points(app_data, path, text, points, now_ms())?;
        drop(files);
        let _ = self.show(app_data, path, &mut status);
        Ok(Some((status, added)))
    }

    #[cfg(test)]
    fn add_agent_points_at(
        &self,
        app_data: &Path,
        document_id: u32,
        text: &str,
        points: Vec<AgentPoint>,
        at: i64,
    ) -> Result<Option<Status>, FileError> {
        self.path_of(document_id).map(|p| record_points(app_data, p, text, points, at).map(|(status, _)| status)).transpose()
    }
}

// ---------- commands ----------

/// The path `review_open` may attach: exactly the open grant, the `path` of the DocFile `files::open_document`
/// returned. Any other spelling or Document is refused. The files lock is released on return, before any record I/O.
fn open_grant(files: &Mutex<files::State>, path: &str) -> Result<PathBuf, FileError> {
    let files = files.lock().unwrap_or_else(|e| e.into_inner());
    files.open_document_path().filter(|p| p.as_os_str() == OsStr::new(path)).map(Path::to_path_buf).ok_or(FileError::OutsideFolder)
}

pub(crate) fn test_data_dir() -> Option<PathBuf> {
    cfg!(debug_assertions).then(|| std::env::var_os("KISSMARK_TEST_REVIEW_DIR"))
        .flatten().filter(|dir| !dir.is_empty()).map(PathBuf::from)
}

pub(crate) fn app_data(app: &tauri::AppHandle) -> Result<PathBuf, FileError> {
    if let Some(dir) = test_data_dir() { return Ok(dir); }
    app.path().app_data_dir().map_err(|_| FileError::WriteFailed)
}

/// Take the review lock before the files lock. Shell actions release the files lock before record I/O.
#[tauri::command]
pub async fn review_open(
    app: tauri::AppHandle,
    files: tauri::State<'_, Mutex<files::State>>,
    review: tauri::State<'_, Mutex<ReviewState>>,
    path: String,
    text: String,
) -> Result<OpenedReview, FileError> {
    let dir = app_data(&app)?;
    let mut review = review.lock().unwrap_or_else(|e| e.into_inner());
    let path = open_grant(&files, &path)?;
    review.open(&dir, &path, &text)
}

#[tauri::command]
pub async fn review_action(
    app: tauri::AppHandle,
    files: tauri::State<'_, Mutex<files::State>>,
    review: tauri::State<'_, Mutex<ReviewState>>,
    document_id: u32,
    action: Action,
) -> Result<Option<Status>, FileError> {
    let dir = app_data(&app)?;
    let review = review.lock().unwrap_or_else(|e| e.into_inner());
    review.apply(&dir, &files, document_id, action)
}

/// Polled by the shell: the status when an agent replied, or began or ended a wait, since the last one, else `null`.
/// The taskbar button flashes when a wait begins while the window is in the background.
#[tauri::command]
pub async fn review_refresh(
    app: tauri::AppHandle,
    files: tauri::State<'_, Mutex<files::State>>,
    review: tauri::State<'_, Mutex<ReviewState>>,
    document_id: u32,
) -> Result<Option<Status>, FileError> {
    let dir = app_data(&app)?;
    let review = review.lock().unwrap_or_else(|e| e.into_inner());
    let (_, waited) = review.shown.get();
    let status = review.refresh(&dir, &files, document_id)?;
    drop(review);
    if !waited && status.as_ref().is_some_and(|s| s.waiting) {
        // As on the Mac, any focused window (Settings too) means the person is in the app.
        let active = app.webview_windows().values().any(|w| w.is_focused().unwrap_or(true));
        if let Some(window) = app.get_webview_window("main").filter(|_| !active) {
            let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
    }
    Ok(status)
}

// ---------- tests ----------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashSet;

    // A non-ASCII profile path breaks some tools, so on Windows temp dirs live under the ASCII path below.
    fn tmp() -> tempfile::TempDir {
        let base = if cfg!(windows) { PathBuf::from(r"C:\km\tmp") } else { std::env::temp_dir() };
        fs::create_dir_all(&base).unwrap();
        tempfile::Builder::new().prefix("r1-").tempdir_in(base).unwrap()
    }

    fn pts(text: &str) -> Vec<RulePoint> {
        rule_points(text, None, &[], &[])
    }
    fn kinds(text: &str) -> Vec<String> {
        pts(text).into_iter().map(|p| p.kind).collect()
    }
    fn triples(points: &[RulePoint]) -> Vec<(String, String, String)> {
        points.iter().map(|p| (p.kind.clone(), p.heading.clone().unwrap_or_default(), p.quote.clone())).collect()
    }
    fn tr(kind: &str, heading: &str, quote: &str) -> (String, String, String) {
        (kind.into(), heading.into(), quote.into())
    }
    fn doc(name: &str) -> PathBuf {
        PathBuf::from(if cfg!(windows) { r"C:\docs" } else { "/docs" }).join(name)
    }
    fn agent(quote: &str) -> AgentPoint {
        AgentPoint { heading: None, quote: quote.into(), note: None, agent: None, session: None }
    }
    fn open(s: &mut ReviewState, dir: &Path, p: &Path, text: &str) -> OpenedReview {
        s.open_at(dir, p, text, 1).unwrap()
    }
    fn unchecked(s: &Status) -> Vec<(Source, &str, &str)> {
        s.points.iter().filter(|p| p.checked_at.is_none()).map(|p| (p.source, p.kind.as_str(), p.quote.as_str())).collect()
    }

    // ----- rules: the Mac's ReviewRulesTests -----

    #[test]
    fn heading_kinds_match_whole_ascii_words_and_korean_substrings() {
        assert!(pts("## Context\n본문").is_empty());
        assert!(pts("## CONTEXTS\n본문").is_empty());
        for (h, k) in [
            ("결정", "decision"),
            ("Risks", "warning"),
            ("주의 사항", "warning"),
            ("Error", "failure"),
            ("Next steps", "next"),
            ("TODO", "next"),
            ("할 일", "next"),
            ("후속", "next"),
        ] {
            assert_eq!(kinds(&format!("## {h}\n항목")), [k], "{h}");
        }
    }

    #[test]
    fn sections_yield_first_content_line_with_markers_stripped() {
        let p = pts("## 경고\n- \n- 실제 내용");
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].quote, "실제 내용");
        assert_eq!(pts("## 다음\n1. 첫 단계")[0].quote, "첫 단계");
        // An empty section yields no point.
        assert_eq!(kinds("## 경고\n## 결정\n내용"), ["decision"]);
    }

    #[test]
    fn frontmatter_and_fenced_code_are_skipped() {
        assert!(pts("---\ntitle: 결정\n경고: 내용\n---\n\n```\n## 경고\n코드 안 문장\n```").is_empty());
    }

    #[test]
    fn tasks_collected_with_nearest_heading() {
        let p = pts("## 준비\n소개\n- [ ] 준비 작업\n- [x] 끝난 작업\n* [ ] 별표 작업");
        assert_eq!(triples(&p), [tr("task", "준비", "준비 작업"), tr("task", "준비", "별표 작업")]);
    }

    #[test]
    fn changed_paragraphs_come_from_snapshot_diff() {
        let snapshot = "첫 문단\n\n둘째 문단";
        let text = "첫 문단\n\n둘째 문단\n\n## 새 제목\n\n셋째 문단";
        let p = rule_points(text, Some(snapshot), &[], &[]);
        assert_eq!(triples(&p), [tr("changed", "새 제목", "셋째 문단")]);
        assert!(rule_points(text, Some(text), &[], &[]).is_empty());
    }

    #[test]
    fn a_long_unchanged_document_flags_only_the_changed_paragraph() {
        let snapshot: String = (0..4000).map(|i| format!("문단 {i}의 내용입니다.\n둘째 줄 {i}\n\n")).collect();
        let text = snapshot.replace("문단 1234의 내용입니다.", "문단 1234를 고쳤습니다.");
        let changed: Vec<_> = rule_points(&text, Some(&snapshot), &[], &[]).into_iter().filter(|p| p.kind == "changed").collect();
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].quote, "문단 1234를 고쳤습니다.");
        assert!(paragraph_keys("a\n  b  \n\n\nc").into_iter().all(|k| "a\n  b  \n\n\nc".contains(k)));
    }

    #[test]
    fn changed_paragraphs_overlapping_an_agent_quote_are_skipped() {
        let text = "첫 문단\n\n겹치는 **문단**입니다. 뒤 문장.\n\n- [ ] 긴 인용에 든 작업\n\n겹치지 않는 문단";
        // An agent quote inside a changed paragraph, markers aside, or one that spans a whole paragraph.
        let covering = vec!["겹치는 문단입니다.".to_string(), "앞 문장. 긴 인용에 든 작업 뒷 문장.".to_string()];
        let changed = |c: &[String]| -> Vec<String> {
            rule_points(text, Some("첫 문단"), &[], c).into_iter().filter(|p| p.kind == "changed").map(|p| p.quote).collect()
        };
        assert_eq!(changed(&covering), ["겹치지 않는 문단"]);
        assert_eq!(changed(&[]).len(), 3);
    }

    #[test]
    fn short_overlaps_do_not_hide_changed_paragraphs() {
        let text = "첫 문단\n\n새로 쓴 문단에도 없음이 들어 있습니다.\n\n없음";
        let covering = vec!["없음".to_string(), "아주 길게 쓰인 에이전트 인용 문장 없음 그리고 더 이어지는 말".to_string()];
        let quotes: Vec<_> = rule_points(text, Some("첫 문단"), &[], &covering).into_iter().map(|p| p.quote).collect();
        assert_eq!(quotes, ["새로 쓴 문단에도 없음이 들어 있습니다.", "없음"]);
    }

    #[test]
    fn order_cap_and_quote_trim() {
        let long = "가".repeat(300);
        let text = format!("## 할 일\n- [ ] 작업\n## 경고\n{long}\n## 결정\n내용\n## 오류\n내용\n## 다음\n내용");
        let p = pts(&text);
        assert_eq!(p.iter().map(|p| p.kind.as_str()).collect::<Vec<_>>(), ["failure", "warning", "decision", "next", "task"]);
        assert_eq!(p[1].quote.chars().count(), 200);
        let many = (1..=25).map(|i| format!("- [ ] 항목 {i}")).collect::<Vec<_>>().join("\n");
        assert_eq!(pts(&many).len(), 20);
    }

    #[test]
    fn checked_points_are_skipped() {
        let checked = [RulePoint { kind: "warning".into(), heading: Some("경고".into()), quote: "조심".into(), body: None }];
        assert!(rule_points("## 경고\n조심", None, &checked, &[]).is_empty());
        assert_eq!(pts("## 경고\n조심").len(), 1);
    }

    #[test]
    fn duplicate_open_points_stay_across_and_within_kinds_and_only_a_checked_triple_hides_its_kind() {
        // A new section's first paragraph is both a changed paragraph and the section's rule point: both stay open.
        let p = rule_points("## 경고\n조심", Some(""), &[], &[]);
        assert_eq!(triples(&p), [tr("changed", "경고", "조심"), tr("warning", "경고", "조심")]);
        // The same quote twice in one kind keeps both points.
        let p = pts("## 준비\n- [ ] 같은 작업\n- [ ] 같은 작업");
        assert_eq!(triples(&p), [tr("task", "준비", "같은 작업"), tr("task", "준비", "같은 작업")]);
        // The same short quote under another heading is another finding.
        let p = pts("## 경고\n조심\n## 결정\n조심");
        assert_eq!(triples(&p), [tr("warning", "경고", "조심"), tr("decision", "결정", "조심")]);
        // A checked warning hides only the warning, not the changed paragraph with the same quote.
        let checked = [RulePoint { kind: "warning".into(), heading: Some("경고".into()), quote: "조심".into(), body: None }];
        let p = rule_points("## 경고\n조심", Some(""), &checked, &[]);
        assert_eq!(triples(&p), [tr("changed", "경고", "조심")]);
        let p = rule_points("## 경고\n조심\n새 문장", Some("## 경고\n조심\n이전 문장"), &checked, &[]);
        assert_eq!(triples(&p), [tr("changed", "경고", "조심")]);
    }

    #[test]
    fn duplicate_points_persist_with_their_own_ids_and_completion_closes_them_for_good() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        s.apply_at(t.path(), id, Action::Complete { text: "기존 문단".into() }, 5).unwrap();
        let text = "기존 문단\n\n## 결정\n선택\n\n## 준비\n- [ ] 같은 작업\n- [ ] 같은 작업";
        let st = open(&mut s, t.path(), &p, text).status;
        assert_eq!(
            unchecked(&st),
            [
                (Source::Rule, "changed", "선택"),
                (Source::Rule, "changed", "- [ ] 같은 작업"),
                (Source::Rule, "decision", "선택"),
                (Source::Rule, "task", "같은 작업"),
                (Source::Rule, "task", "같은 작업"),
            ]
        );
        let ids: HashSet<u32> = st.points.iter().map(|p| p.id).collect();
        assert_eq!(ids.len(), 5, "same-kind duplicates are separate points");
        assert_eq!(status_of(t.path(), &p).unwrap(), st, "all of them persist");

        // A reopen of unchanged text keeps every id and writes nothing.
        let file = record_file(t.path(), &p);
        let bytes = fs::read(&file).unwrap();
        assert_eq!(ReviewState::default().open_at(t.path(), &p, text, 9).unwrap().status, st);
        assert_eq!(fs::read(&file).unwrap(), bytes);

        // 검토 완료 checks them all; reopening the same text opens nothing new.
        let id = s.active.as_ref().unwrap().0;
        s.apply_at(t.path(), id, Action::Complete { text: text.into() }, 6).unwrap();
        let bytes = fs::read(&file).unwrap();
        let again = ReviewState::default().open_at(t.path(), &p, text, 9).unwrap().status;
        assert!(unchecked(&again).is_empty());
        assert_eq!(again.points.len(), 5);
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }

    #[test]
    fn crlf_and_bom_read_like_lf() {
        let lf = "## 경고\n조심\n\n- [ ] 작업\n\n새 문단";
        let crlf = format!("\u{feff}{}", lf.replace('\n', "\r\n"));
        assert_eq!(pts(&crlf), pts(lf));
        assert_eq!(rule_points(&crlf, Some(lf), &[], &[]), rule_points(lf, Some(lf), &[], &[]));
        assert_eq!(rule_points(lf, Some(&crlf), &[], &[]), rule_points(lf, Some(lf), &[], &[]));
        assert_eq!(pts("---\r\ntitle: x\r\n---\r\n## 경고\r\n조심")[0].quote, "조심");
    }

    // ----- store -----

    #[test]
    fn hash_is_fnv1a_64() {
        assert_eq!(fnv1a(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a(b"a"), 0xaf63_dc4c_8601_ec8c);
        assert_eq!(fnv1a(b"foobar"), 0x8594_4171_f739_67e8);
    }

    #[test]
    fn json_shapes_are_camel_case_and_actions_are_tagged() {
        let t = tmp();
        let mut s = ReviewState::default();
        let opened = open(&mut s, t.path(), &doc("a.md"), "## 경고\n조심");
        let v = serde_json::to_value(&opened).unwrap();
        assert_eq!(v["documentId"], 1);
        assert_eq!(v["status"]["completedAt"], Value::Null);
        let p = &v["status"]["points"][0];
        assert_eq!((p["source"].clone(), p["kind"].clone(), p["heading"].clone(), p["quote"].clone()), (json!("rule"), json!("warning"), json!("경고"), json!("조심")));
        for k in ["id", "note", "checkedAt", "checkedBy", "comment"] {
            assert!(p.get(k).is_some(), "{k}");
        }
        for (j, a) in [
            (json!({"type": "check", "id": 3}), Action::Check { id: 3 }),
            (json!({"type": "uncheck", "id": 3}), Action::Uncheck { id: 3 }),
            (json!({"type": "comment", "id": 3, "comment": "x"}), Action::Comment { id: 3, comment: "x".into() }),
            (json!({"type": "complete", "text": "t"}), Action::Complete { text: "t".into() }),
        ] {
            assert_eq!(serde_json::from_value::<Action>(j).unwrap(), a);
        }
    }

    #[test]
    fn round_trip_survives_a_new_session_and_an_unchanged_reopen_writes_nothing() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심\n## 결정\n선택";
        let first = open(&mut ReviewState::default(), t.path(), &p, text);
        assert_eq!(first.status.points.len(), 2);
        let file = record_file(t.path(), &p);
        let bytes = fs::read(&file).unwrap();
        assert_eq!(status_of(t.path(), &p).unwrap(), first.status);

        let mut later = ReviewState::default();
        let again = later.open_at(t.path(), &p, text, 99).unwrap();
        assert_eq!(again.status, first.status, "same ids and times");
        assert_eq!(fs::read(&file).unwrap(), bytes);
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!((v["version"].clone(), v["path"].clone()), (json!(1), json!(p.to_string_lossy())));
        assert!(!fs::read_dir(t.path().join("reviews")).unwrap().flatten().any(|e| e.file_name().to_string_lossy().contains("bak")));
    }

    #[test]
    fn nothing_to_review_creates_no_file_and_read_status_writes_nothing() {
        let t = tmp();
        let p = doc("a.md");
        assert_eq!(status_of(t.path(), &p).unwrap(), Status::default());
        open(&mut ReviewState::default(), t.path(), &p, "그냥 본문");
        assert!(!t.path().join("reviews").exists());
    }

    #[test]
    fn corrupt_and_future_files_read_empty_and_are_backed_up_once_before_the_first_write() {
        let p = doc("a.md");
        let future = json!({"version": 2, "path": p.to_string_lossy(), "points": "new shape", "keep": [1, 2]}).to_string();
        for orig in [b"{ not json".to_vec(), future.into_bytes(), br#"{"version":1,"path":"x","points":[{"id":"no"}]}"#.to_vec()] {
            let t = tmp();
            let file = record_file(t.path(), &p);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, &orig).unwrap();
            assert_eq!(status_of(t.path(), &p).unwrap(), Status::default());
            let mut s = ReviewState::default();
            // Nothing to change: the file stays as it is.
            open(&mut s, t.path(), &p, "본문");
            assert_eq!(fs::read(&file).unwrap(), orig);

            let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
            let baks: Vec<_> = fs::read_dir(file.parent().unwrap()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".bak-")).collect();
            assert_eq!(baks.len(), 1);
            assert_eq!(fs::read(baks[0].path()).unwrap(), orig);
            assert_eq!(parse(&fs::read(&file).unwrap()).unwrap().points.len(), 1);
            // Ours now: no second backup.
            s.apply_at(t.path(), id, Action::Check { id: 1 }, 5).unwrap();
            assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".bak-")).count(), 1);
        }
    }

    #[test]
    fn unknown_fields_at_any_nesting_are_backed_up_before_they_are_dropped() {
        let p = doc("a.md");
        for (field, patch) in [("top", 0), ("point", 1), ("completion", 2)] {
            let t = tmp();
            let mut s = ReviewState::default();
            let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
            s.apply_at(t.path(), id, Action::Complete { text: "snap".into() }, 7).unwrap();
            let file = record_file(t.path(), &p);
            let mut v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
            match patch {
                0 => v["future"] = json!(1),
                1 => v["points"][0]["future"] = json!({"a": 1}),
                _ => v["completion"]["future"] = json!(true),
            }
            let orig = serde_json::to_vec(&v).unwrap();
            fs::write(&file, &orig).unwrap();
            assert_eq!(status_of(t.path(), &p).unwrap().points.len(), 1, "{field}");

            s.apply_at(t.path(), id, Action::Uncheck { id: 1 }, 8).unwrap();
            let baks: Vec<_> = fs::read_dir(file.parent().unwrap()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".bak-")).collect();
            assert_eq!(baks.len(), 1, "{field}");
            assert_eq!(fs::read(baks[0].path()).unwrap(), orig, "{field}");
            assert!(!String::from_utf8(fs::read(&file).unwrap()).unwrap().contains("future"), "{field}");
        }
    }

    #[test]
    fn a_file_of_another_path_is_rejected_and_never_overwritten() {
        let t = tmp();
        let (a, b) = (doc("a.md"), doc("b.md"));
        let file = record_file(t.path(), &a);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let orig = json!({"version": 1, "path": b.to_string_lossy(), "points": []}).to_string();
        fs::write(&file, &orig).unwrap();
        assert_eq!(status_of(t.path(), &a), Err(FileError::WriteFailed));
        let mut s = ReviewState::default();
        assert_eq!(s.open_at(t.path(), &a, "## 경고\n조심", 1).unwrap_err(), FileError::WriteFailed);
        assert_eq!(fs::read_to_string(&file).unwrap(), orig);
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn checks_split_user_from_completion_and_comments_keep_the_check_time() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심\n## 결정\n선택";
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, text).document_id;
        let st = s.apply_at(t.path(), id, Action::Comment { id: 1, comment: "  봤음 \n".into() }, 100).unwrap().unwrap();
        assert_eq!((st.points[0].checked_at, st.points[0].checked_by, st.points[0].comment.as_deref()), (Some(100), Some(CheckedBy::User), Some("봤음")));
        // A plain re-check keeps the time and clears the comment, as the Mac's checkPoint(comment: nil).
        let st = s.apply_at(t.path(), id, Action::Check { id: 1 }, 150).unwrap().unwrap();
        assert_eq!((st.points[0].checked_at, st.points[0].comment.clone()), (Some(100), None));

        let st = s.apply_at(t.path(), id, Action::Complete { text: text.into() }, 1000).unwrap().unwrap();
        assert_eq!(st.completed_at, Some(1000));
        let by: Vec<_> = st.points.iter().map(|p| (p.kind.as_str(), p.checked_at, p.checked_by)).collect();
        assert_eq!(by, [("warning", Some(100), Some(CheckedBy::User)), ("decision", Some(1000), Some(CheckedBy::Completion))]);

        let st = s.apply_at(t.path(), id, Action::Comment { id: 2, comment: "나중에".into() }, 2000).unwrap().unwrap();
        assert_eq!((st.points[1].checked_at, st.points[1].checked_by, st.points[1].comment.as_deref()), (Some(1000), Some(CheckedBy::User), Some("나중에")));
        // An empty comment is a plain check.
        let st = s.apply_at(t.path(), id, Action::Comment { id: 2, comment: " \n".into() }, 2100).unwrap().unwrap();
        assert_eq!(st.points[1].comment, None);

        let st = s.apply_at(t.path(), id, Action::Uncheck { id: 2 }, 3000).unwrap().unwrap();
        assert_eq!((st.points[1].checked_at, st.points[1].checked_by, st.points[1].comment.clone()), (None, None, None));
        assert_eq!(st.completed_at, Some(1000), "uncheck does not undo 검토 완료");
        assert_eq!(status_of(t.path(), &p).unwrap(), st);
    }

    #[test]
    fn checked_points_survive_a_reopen_and_are_not_regenerated() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n첫 경고\n## 결정\n첫 결정";
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, text).document_id;
        s.apply_at(t.path(), id, Action::Check { id: 1 }, 5).unwrap();
        let st = open(&mut s, t.path(), &p, text).status;
        let view: Vec<_> = st.points.iter().map(|p| (p.kind.as_str(), p.checked_at.is_some())).collect();
        assert_eq!(view, [("warning", true), ("decision", false)]);
    }

    #[test]
    fn changed_paragraphs_since_completion_and_the_snapshot_stays_raw() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        let raw = "\u{feff}기존 문단\r\n";
        s.apply_at(t.path(), id, Action::Complete { text: raw.into() }, 5).unwrap();
        assert_eq!(parse(&fs::read(record_file(t.path(), &p)).unwrap()).unwrap().completion.unwrap().snapshot, raw);

        let edited = "기존 문단\n\n새로 추가된 문단";
        let st = open(&mut s, t.path(), &p, edited).status;
        assert_eq!(unchecked(&st), [(Source::Rule, "changed", "새로 추가된 문단")]);
        let id = s.active.as_ref().unwrap().0;
        s.apply_at(t.path(), id, Action::Check { id: st.points.last().unwrap().id }, 6).unwrap();
        assert!(unchecked(&open(&mut s, t.path(), &p, edited).status).is_empty());
        // The snapshot only comes from 검토 완료: a read never exposes it.
        assert!(!serde_json::to_string(&status_of(t.path(), &p).unwrap()).unwrap().contains("기존"));
    }

    #[test]
    fn a_paragraph_edited_again_below_its_first_line_comes_back() {
        let (one, two) = ("첫 줄\n1차 수정", "첫 줄\n2차 수정");
        let changed = [(Source::Rule, "changed", "첫 줄")];
        let mut rec = Record::new("a.md".into());
        rec.act(Action::Complete { text: "기존 문단".into() }, 10).unwrap();
        rec.refresh_rules(one, 11);
        let id = rec.points[0].id;
        rec.act(Action::Check { id }, 20).unwrap();
        rec.refresh_rules(one, 21);
        assert!(unchecked(&rec.status()).is_empty());
        // Checked one by one, no 검토 완료 since.
        rec.refresh_rules(two, 22);
        assert_eq!(unchecked(&rec.status()), changed);
        // Checked by 검토 완료: the next edit, even back to a paragraph checked earlier, is a change again.
        rec.act(Action::Complete { text: two.into() }, 30).unwrap();
        rec.refresh_rules(two, 31);
        assert!(unchecked(&rec.status()).is_empty());
        rec.refresh_rules(one, 32);
        assert_eq!(unchecked(&rec.status()), changed);
    }

    #[test]
    fn a_checked_change_stored_without_its_paragraph_hides_it_until_the_next_completion() {
        let (one, two) = ("첫 줄\n1차 수정", "첫 줄\n2차 수정");
        let mut rec = Record::new("a.md".into());
        rec.act(Action::Complete { text: "기존 문단".into() }, 10).unwrap();
        rec.refresh_rules(one, 11);
        let id = rec.points[0].id;
        rec.act(Action::Check { id }, 20).unwrap();
        rec.points[0].body = None;
        rec.refresh_rules(one, 21);
        assert!(unchecked(&rec.status()).is_empty());
        rec.act(Action::Complete { text: one.into() }, 30).unwrap();
        rec.refresh_rules(two, 31);
        assert_eq!(unchecked(&rec.status()), [(Source::Rule, "changed", "첫 줄")]);
    }

    #[test]
    fn agent_points_come_first_suppress_other_rules_and_keep_changed_paragraphs() {
        let t = tmp();
        let p = doc("a.md");
        let base = "기존 문단\n\n## 경고\n조심";
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        s.apply_at(t.path(), id, Action::Complete { text: base.into() }, 5).unwrap();
        let id = open(&mut s, t.path(), &p, base).document_id;
        let text = format!("{base}\n\n새로 추가된 문단");
        let st = s.add_agent_points_at(t.path(), id, &text, vec![agent("에이전트가 찾은 문장")], 6).unwrap().unwrap();
        // The warning rule point stays replaced; the paragraph changed since 검토 완료 is added.
        assert_eq!(unchecked(&st), [(Source::Agent, "agent", "에이전트가 찾은 문장"), (Source::Rule, "changed", "새로 추가된 문단")]);
        // Reopening regenerates nothing twice, and the agent point survives.
        let st = open(&mut s, t.path(), &p, &text).status;
        assert_eq!(unchecked(&st).len(), 2);
    }

    #[test]
    fn a_changed_paragraph_covered_by_an_agent_quote_is_not_added_twice() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        s.apply_at(t.path(), id, Action::Complete { text: "기존 문단".into() }, 5).unwrap();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        let text = "기존 문단\n\n겹치는 **문단**입니다. 뒤 문장.\n\n겹치지 않는 문단";
        let st = s.add_agent_points_at(t.path(), id, text, vec![agent("겹치는 문단입니다.")], 6).unwrap().unwrap();
        assert_eq!(unchecked(&st), [(Source::Agent, "agent", "겹치는 문단입니다."), (Source::Rule, "changed", "겹치지 않는 문단")]);
    }

    #[test]
    fn changed_points_fill_only_the_slots_agent_points_leave_under_the_cap() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        s.apply_at(t.path(), id, Action::Complete { text: "기존 문단".into() }, 5).unwrap();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        let text = format!("기존 문단\n\n{}", (1..=5).map(|i| format!("바뀐 문단 {i}")).collect::<Vec<_>>().join("\n\n"));
        let st = s.add_agent_points_at(t.path(), id, &text, (1..=18).map(|i| agent(&format!("에이전트 문장 {i}"))).collect(), 6).unwrap().unwrap();
        let open_points = unchecked(&st);
        assert_eq!(open_points.len(), 20);
        assert_eq!(open_points.iter().filter(|p| p.0 == Source::Agent).count(), 18);
        assert_eq!(open_points.iter().filter(|p| p.1 == "changed").map(|p| p.2).collect::<Vec<_>>(), ["바뀐 문단 1", "바뀐 문단 2"]);
        assert!(open_points[..18].iter().all(|p| p.0 == Source::Agent), "agent first");
    }

    #[test]
    fn agent_points_are_deduplicated_capped_and_checked_ones_stay() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
        let new = |q: &str| AgentPoint { heading: Some(" 제목 ".into()), quote: format!(" {q} "), note: Some("메모".into()), agent: None, session: None };
        let st = s.add_agent_points_at(t.path(), id, "## 경고\n조심", vec![new("같은 문장"), new("같은 문장"), agent("  "), agent("다른 문장")], 6).unwrap().unwrap();
        assert_eq!(unchecked(&st), [(Source::Agent, "agent", "같은 문장"), (Source::Agent, "agent", "다른 문장")]);
        assert_eq!((st.points[0].heading.as_deref(), st.points[0].note.as_deref()), (Some("제목"), Some("메모")));

        // A checked agent point stays; the same point sent again opens a new one, and a repeat of that is dropped.
        s.apply_at(t.path(), id, Action::Comment { id: st.points[0].id, comment: "ok".into() }, 7).unwrap();
        for at in [8, 9] {
            let st = s.add_agent_points_at(t.path(), id, "본문", vec![new("같은 문장")], at).unwrap().unwrap();
            assert_eq!(st.points.iter().filter(|p| p.quote == "같은 문장").count(), 2);
            assert_eq!(st.points[0].comment.as_deref(), Some("ok"));
        }

        // Never more than 20 open points, however many the agent sends.
        let st = s.add_agent_points_at(t.path(), id, "본문", (1..=30).map(|i| agent(&format!("문장 {i}"))).collect(), 9).unwrap().unwrap();
        assert_eq!(unchecked(&st).len(), 20);
        assert_eq!(st.points.iter().filter(|p| p.checked_at.is_some()).count(), 1);
        // A full set leaves no room, and sending again writes nothing.
        let file = record_file(t.path(), &p);
        let bytes = fs::read(&file).unwrap();
        s.add_agent_points_at(t.path(), id, "본문", vec![agent("한 개 더")], 10).unwrap();
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }

    #[test]
    fn distinct_documents_keep_distinct_records_and_ids_by_document() {
        let t = tmp();
        let (a, b) = (doc("a.md"), doc("b.md"));
        let mut s = ReviewState::default();
        let ida = open(&mut s, t.path(), &a, "## 경고\n조심 A").document_id;
        let idb = open(&mut s, t.path(), &b, "## 경고\n조심 B").document_id;
        assert_ne!(record_file(t.path(), &a), record_file(t.path(), &b));
        assert_ne!(ida, idb);
        assert_eq!(unchecked(&status_of(t.path(), &a).unwrap()), [(Source::Rule, "warning", "조심 A")]);
        assert_eq!(unchecked(&status_of(t.path(), &b).unwrap()), [(Source::Rule, "warning", "조심 B")]);
        // Attaching B made A's session stale: no write, no answer.
        let before = fs::read(record_file(t.path(), &a)).unwrap();
        assert_eq!(s.apply_at(t.path(), ida, Action::Check { id: 1 }, 5).unwrap(), None);
        assert_eq!(s.add_agent_points_at(t.path(), ida, "x", vec![agent("y")], 5).unwrap(), None);
        assert_eq!(fs::read(record_file(t.path(), &a)).unwrap(), before);
        assert!(s.apply_at(t.path(), idb, Action::Check { id: 1 }, 5).unwrap().is_some());
    }

    #[test]
    fn every_attach_issues_a_fresh_id_and_old_ones_do_nothing() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심";
        let mut s = ReviewState::default();
        let first = open(&mut s, t.path(), &p, text).document_id;
        let second = open(&mut s, t.path(), &p, text).document_id;
        assert_ne!(first, second);
        let file = record_file(t.path(), &p);
        let before = fs::read(&file).unwrap();
        assert_eq!(s.apply_at(t.path(), first, Action::Check { id: 1 }, 5).unwrap(), None);
        assert_eq!(s.apply_at(t.path(), 0, Action::Complete { text: "x".into() }, 5).unwrap(), None);
        assert_eq!(fs::read(&file).unwrap(), before);
        // An unknown point id changes nothing either.
        let st = s.apply_at(t.path(), second, Action::Check { id: 99 }, 5).unwrap().unwrap();
        assert_eq!(unchecked(&st).len(), 1);
        assert_eq!(fs::read(&file).unwrap(), before);
        assert_eq!(s.apply_at(t.path(), second, Action::Check { id: 1 }, 5).unwrap().unwrap().points[0].checked_at, Some(5));
    }

    #[test]
    fn a_failed_attach_keeps_the_current_session() {
        let t = tmp();
        let (a, b) = (doc("a.md"), doc("b.md"));
        let mut s = ReviewState::default();
        let ida = open(&mut s, t.path(), &a, "## 경고\n조심").document_id;
        let file = record_file(t.path(), &b);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, json!({"version": 1, "path": "elsewhere"}).to_string()).unwrap();
        assert!(s.open_at(t.path(), &b, "x", 1).is_err());
        assert!(s.apply_at(t.path(), ida, Action::Check { id: 1 }, 5).unwrap().is_some());
    }

    #[test]
    fn only_unchecked_agent_points_deduplicate_after_a_user_or_bulk_check() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "본문").document_id;
        let send = |s: &ReviewState, at| s.add_agent_points_at(t.path(), id, "본문", vec![agent("같은 문장")], at).unwrap().unwrap();
        let counts = |st: &Status| (st.points.len(), unchecked(st).len());
        let st = send(&s, 1);
        assert_eq!(counts(&st), (1, 1));
        // Checked by the person: the same point opens a new one; the next repeat is suppressed.
        s.apply_at(t.path(), id, Action::Check { id: st.points[0].id }, 2).unwrap();
        assert_eq!(counts(&send(&s, 3)), (2, 1));
        assert_eq!(counts(&send(&s, 4)), (2, 1));
        // Checked in bulk by 검토 완료: same again.
        let st = s.apply_at(t.path(), id, Action::Complete { text: "본문".into() }, 5).unwrap().unwrap();
        assert_eq!(unchecked(&st).len(), 0);
        assert_eq!(counts(&send(&s, 6)), (3, 1));
        assert_eq!(counts(&send(&s, 7)), (3, 1));
    }

    // ----- case-insensitive keys and earlier builds' records -----

    #[test]
    fn the_record_key_ignores_case() {
        let d = Path::new("data");
        assert_eq!(record_file(d, &doc("Report.md")), record_file(d, &doc("REPORT.MD")));
        assert_ne!(record_file(d, &doc("a.md")), record_file(d, &doc("b.md")));
    }

    #[test]
    fn case_aliases_share_one_record_and_the_stored_spelling_follows_the_latest() {
        let t = tmp();
        let (upper, lower) = (doc("Report.md"), doc("report.md"));
        let mut s = ReviewState::default();
        let first = open(&mut s, t.path(), &upper, "## 경고\n조심").status;
        let file = record_file(t.path(), &upper);
        assert_eq!(status_of(t.path(), &lower).unwrap(), first);
        // Opening under the other spelling keeps ids and times, and rewrites the stored path once.
        let again = s.open_at(t.path(), &lower, "## 경고\n조심", 99).unwrap().status;
        assert_eq!(again, first);
        assert_eq!(parse(&fs::read(&file).unwrap()).unwrap().path, lower.to_string_lossy());
        assert_eq!(fs::read_dir(t.path().join("reviews")).unwrap().count(), 1);
        let bytes = fs::read(&file).unwrap();
        s.open_at(t.path(), &lower, "## 경고\n조심", 100).unwrap();
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }

    #[test]
    fn a_case_alias_is_shared_only_when_it_is_not_another_live_document() {
        let t = tmp();
        let (stored, key) = (doc("Report.md"), doc("report.md"));
        open(&mut ReviewState::default(), t.path(), &stored, "## 경고\n조심");
        let file = record_file(t.path(), &key);
        let bytes = fs::read(&file).unwrap();

        // A case-sensitive volume where the stored spelling exists as its own file: two Documents, refused.
        let both_exist = |p: &Path| Ok(p.to_path_buf());
        assert_eq!(load_with(t.path(), &key, both_exist).err(), Some(FileError::WriteFailed));
        let denied = |_: &Path| Err(io::ErrorKind::PermissionDenied.into());
        assert_eq!(load_with(t.path(), &key, denied).err(), Some(FileError::WriteFailed));
        // A case-insensitive volume resolves both spellings to one file; a stored spelling that is gone is free.
        let one_file = |_: &Path| Ok(key.clone());
        assert_eq!(load_with(t.path(), &key, one_file).unwrap().rec.points.len(), 1);
        let gone = |_: &Path| Err(io::ErrorKind::NotFound.into());
        assert_eq!(load_with(t.path(), &key, gone).unwrap().rec.points.len(), 1);
        assert_eq!(fs::read(&file).unwrap(), bytes, "loading writes nothing");
    }

    #[test]
    fn an_exact_spelling_record_of_an_earlier_build_is_read_and_moved_by_the_next_save() {
        let t = tmp();
        let p = doc("Report.md");
        let mut s = ReviewState::default();
        let first = open(&mut s, t.path(), &p, "## 경고\n조심");
        let (file, old) = (record_file(t.path(), &p), legacy_file(t.path(), &p));
        assert_ne!(file, old);
        fs::rename(&file, &old).unwrap();

        assert_eq!(status_of(t.path(), &p).unwrap(), first.status);
        let again = ReviewState::default().open_at(t.path(), &p, "## 경고\n조심", 99).unwrap();
        assert_eq!(again.status, first.status);
        assert!(old.exists() && !file.exists(), "reading and an unchanged reopen move nothing");

        s = ReviewState::default();
        let id = s.open_at(t.path(), &p, "## 경고\n조심", 99).unwrap().document_id;
        s.apply_at(t.path(), id, Action::Check { id: 1 }, 5).unwrap();
        assert!(file.exists() && !old.exists());
        assert_eq!(status_of(t.path(), &p).unwrap().points[0].checked_at, Some(5));
    }

    #[test]
    fn an_earlier_builds_file_of_another_path_is_left_alone() {
        let t = tmp();
        let p = doc("Report.md");
        let old = legacy_file(t.path(), &p);
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        let foreign = json!({"version": 1, "path": "elsewhere", "points": []}).to_string();
        fs::write(&old, &foreign).unwrap();
        assert_eq!(status_of(t.path(), &p).unwrap(), Status::default());
        open(&mut ReviewState::default(), t.path(), &p, "## 경고\n조심");
        assert_eq!(fs::read_to_string(&old).unwrap(), foreign);
        assert_eq!(status_of(t.path(), &p).unwrap().points.len(), 1);
    }

    // ----- the open grant -----

    // A real Folder with Documents, the shared files state, and a separate app data dir.
    struct Rig {
        _folder: tempfile::TempDir,
        data: tempfile::TempDir,
        root: PathBuf,
        files: Mutex<files::State>,
    }

    impl Rig {
        fn new(names: &[&str]) -> Self {
            let folder = tmp();
            let root = dunce::canonicalize(folder.path()).unwrap();
            for n in names {
                fs::write(root.join(n), "본문").unwrap();
            }
            let mut st = files::State::default();
            st.set_root(&root).unwrap();
            Rig { _folder: folder, data: tmp(), root, files: Mutex::new(st) }
        }
        /// Opens `name` as the shell does and returns the canonical path of the open grant.
        fn open(&self, name: &str) -> PathBuf {
            let p = self.root.join(name);
            self.files.lock().unwrap().open_document(&p.to_string_lossy()).unwrap();
            p
        }
        fn close(&self) {
            self.files.lock().unwrap().close_document();
        }
    }

    #[test]
    fn only_the_exact_open_document_attaches() {
        let r = Rig::new(&["open.md", "other.md"]);
        assert_eq!(open_grant(&r.files, &r.root.join("open.md").to_string_lossy()), Err(FileError::OutsideFolder), "nothing open yet");
        let open = r.open("open.md");
        let spelled = open.to_string_lossy().into_owned();
        assert_eq!(open_grant(&r.files, &spelled).unwrap(), open);
        // The Folder alone does not vouch for another Document, nor does another spelling of the open one.
        assert_eq!(open_grant(&r.files, &r.root.join("other.md").to_string_lossy()), Err(FileError::OutsideFolder));
        assert_eq!(open_grant(&r.files, &spelled.to_uppercase()), Err(FileError::OutsideFolder));
        r.close();
        assert_eq!(open_grant(&r.files, &spelled), Err(FileError::OutsideFolder));
    }

    #[test]
    fn review_calls_follow_the_open_grant_and_stale_ones_write_nothing() {
        let r = Rig::new(&["a.md", "b.md"]);
        let dir = r.data.path();
        let text = "## 경고\n조심";
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let id = s.open(dir, &open_grant(&r.files, &a.to_string_lossy()).unwrap(), text).unwrap().document_id;
        assert_eq!(s.current_document_id(&r.files), Some(id));

        // The open Document: both calls work and write.
        let (st, added) = s.add_agent_points(dir, &r.files, id, text, vec![agent("에이전트")]).unwrap().unwrap();
        assert_eq!(added, 1);
        let (_, added) = s.add_agent_points(dir, &r.files, id, text, vec![agent("에이전트")]).unwrap().unwrap();
        assert_eq!(added, 0);
        assert_eq!(unchecked(&st)[0], (Source::Agent, "agent", "에이전트"));
        let checked = s.apply(dir, &r.files, id, Action::Check { id: st.points[0].id }).unwrap().unwrap();
        assert!(checked.points[0].checked_at.is_some());
        let file = record_file(dir, &a);
        let before = fs::read(&file).unwrap();

        // Another Document, then none open: the attach is no longer the grant.
        let stale = || {
            assert_eq!(s.current_document_id(&r.files), None);
            assert_eq!(s.apply(dir, &r.files, id, Action::Uncheck { id: 1 }).unwrap(), None);
            assert_eq!(s.add_agent_points(dir, &r.files, id, text, vec![agent("또")]).unwrap(), None);
            assert_eq!(fs::read(&file).unwrap(), before);
        };
        r.open("b.md");
        stale();
        r.close();
        stale();
        // An older id is stale even while its Document is open.
        r.open("a.md");
        let newer = s.open(dir, &a, text).unwrap().document_id;
        assert_eq!(s.apply(dir, &r.files, id, Action::Uncheck { id: 1 }).unwrap(), None);
        assert!(s.apply(dir, &r.files, newer, Action::Uncheck { id: 1 }).unwrap().is_some());
    }

    #[test]
    fn a_storage_failure_is_an_error_and_never_reads_as_stale() {
        let r = Rig::new(&["a.md"]);
        let dir = r.data.path();
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let id = s.open(dir, &a, "## 경고\n조심").unwrap().document_id;
        let file = record_file(dir, &a);
        let foreign = json!({"version": 1, "path": "elsewhere"}).to_string();
        fs::write(&file, &foreign).unwrap();
        assert_eq!(s.apply(dir, &r.files, id, Action::Check { id: 1 }).unwrap_err(), FileError::WriteFailed);
        assert_eq!(s.add_agent_points(dir, &r.files, id, "x", vec![agent("y")]).unwrap_err(), FileError::WriteFailed);
        assert_eq!(fs::read_to_string(&file).unwrap(), foreign);
    }

    #[test]
    fn the_files_lock_is_free_while_a_record_is_written() {
        let r = Rig::new(&["a.md", "b.md"]);
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let id = s.open(r.data.path(), &a, "본문").unwrap().document_id;
        let seen = s.guarded(&r.files, id, |p| (r.files.try_lock().is_ok(), p.to_path_buf()));
        assert_eq!(seen, Some((true, a)));
        r.open("b.md");
        let mut ran = false;
        assert!(s.guarded(&r.files, id, |_| ran = true).is_none());
        assert!(!ran, "a stale call never reaches the record");
    }

    #[test]
    fn read_status_checks_the_document_boundary_before_any_record() {
        let r = Rig::new(&["a.md", "b.md"]);
        let dir = r.data.path();
        let (a, b) = (r.root.join("a.md"), r.root.join("b.md"));
        open(&mut ReviewState::default(), dir, &a, "## 경고\n조심");
        // A Document of the Folder reads whether or not it is the open one; an empty record is empty.
        assert_eq!(read_status(dir, &r.files, &a.to_string_lossy()).unwrap().points.len(), 1);
        assert_eq!(read_status(dir, &r.files, &b.to_string_lossy()).unwrap(), Status::default());
        assert_eq!(read_status(dir, &r.files, &r.root.join("gone.md").to_string_lossy()), Err(FileError::NotFound));

        // Outside the Folder: refused even though a record exists for it.
        let elsewhere = tmp();
        let out = dunce::canonicalize(elsewhere.path()).unwrap().join("x.md");
        fs::write(&out, "본문").unwrap();
        open(&mut ReviewState::default(), dir, &out, "## 경고\n조심");
        assert_eq!(read_status(dir, &r.files, &out.to_string_lossy()), Err(FileError::OutsideFolder));
    }

    // ----- 내 코멘트 (source user) and seen -----

    fn add_user(quote: &str, comment: &str, heading: Option<&str>) -> Action {
        Action::AddUser { quote: quote.into(), comment: comment.into(), heading: heading.map(str::to_owned) }
    }

    #[test]
    fn the_new_actions_and_the_user_source_have_their_json_shapes() {
        for (j, a) in [
            (json!({"type": "addUser", "quote": "q", "comment": "c", "heading": "h"}), add_user("q", "c", Some("h"))),
            (json!({"type": "addUser", "quote": "q", "comment": "", "heading": null}), add_user("q", "", None)),
            (json!({"type": "addUser", "quote": "q", "comment": "c"}), add_user("q", "c", None)),
            (json!({"type": "remove", "id": 4}), Action::Remove { id: 4 }),
            (json!({"type": "seen", "text": "t"}), Action::Seen { text: "t".into() }),
        ] {
            assert_eq!(serde_json::from_value::<Action>(j).unwrap(), a);
        }
        assert_eq!(serde_json::to_value(Source::User).unwrap(), json!("user"));
        assert_eq!(serde_json::from_value::<Source>(json!("user")).unwrap(), Source::User);
    }

    #[test]
    fn a_user_point_is_stored_checked_trimmed_and_clamped() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "본문").document_id;
        let st = s.apply_at(t.path(), id, add_user("  고른 문장 \n", "  내 생각 ", Some(" 제목 ")), 100).unwrap().unwrap();
        let v = serde_json::to_value(&st.points[0]).unwrap();
        assert_eq!(
            v,
            json!({"id": 1, "source": "user", "kind": "user", "heading": "제목", "quote": "고른 문장", "note": null,
                "checkedAt": 100, "checkedBy": "user", "comment": "내 생각", "replies": [], "resolved": false})
        );
        // An empty comment and an empty heading are stored as null.
        let st = s.apply_at(t.path(), id, add_user("둘째", " \n", Some("  ")), 200).unwrap().unwrap();
        assert_eq!((st.points[1].id, st.points[1].comment.clone(), st.points[1].heading.clone(), st.points[1].checked_at), (2, None, None, Some(200)));
        // Clamped by characters, not bytes.
        let st = s.apply_at(t.path(), id, add_user(&"가".repeat(600), &"나".repeat(2500), None), 300).unwrap().unwrap();
        assert_eq!(st.points[2].quote.chars().count(), 500);
        assert_eq!(st.points[2].comment.as_ref().unwrap().chars().count(), 2000);
        // White space the cut leaves at the end goes too.
        let st = s.apply_at(t.path(), id, add_user(&format!("{} 끝", "a".repeat(499)), "", None), 400).unwrap().unwrap();
        assert_eq!(st.points[3].quote, "a".repeat(499));
        // It is on disk: a new session reads the same.
        assert_eq!(status_of(t.path(), &p).unwrap(), st);
    }

    #[test]
    fn an_empty_quote_and_a_51st_user_point_are_refused_and_write_nothing() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "본문").document_id;
        assert_eq!(s.apply_at(t.path(), id, add_user(" \n\t", "말", None), 10), Err(FileError::WriteFailed));
        assert!(!record_file(t.path(), &p).exists(), "a refused action writes no record");
        for n in 0..USER_CAP {
            s.apply_at(t.path(), id, add_user(&format!("문장 {n}"), "", None), 10).unwrap().unwrap();
        }
        let bytes = fs::read(record_file(t.path(), &p)).unwrap();
        assert_eq!(s.apply_at(t.path(), id, add_user("하나 더", "", None), 20), Err(FileError::WriteFailed));
        assert_eq!(fs::read(record_file(t.path(), &p)).unwrap(), bytes);
        assert_eq!(status_of(t.path(), &p).unwrap().points.len(), USER_CAP);
        // Removing one makes room again.
        s.apply_at(t.path(), id, Action::Remove { id: 1 }, 30).unwrap().unwrap();
        let st = s.apply_at(t.path(), id, add_user("하나 더", "", None), 40).unwrap().unwrap();
        assert_eq!(st.points.len(), USER_CAP);
        assert_eq!(st.points.last().unwrap().id, USER_CAP as u32 + 1, "ids are never reused");
    }

    #[test]
    fn remove_deletes_only_user_points() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
        s.add_agent_points_at(t.path(), id, "## 경고\n조심", vec![agent("조심")], 5).unwrap().unwrap();
        let st = s.apply_at(t.path(), id, add_user("조심", "봄", None), 10).unwrap().unwrap();
        let mine = st.points.iter().find(|p| p.source == Source::User).unwrap().id;
        let others: Vec<u32> = st.points.iter().filter(|p| p.source != Source::User).map(|p| p.id).collect();
        assert!(!others.is_empty());
        for other in others {
            assert_eq!(s.apply_at(t.path(), id, Action::Remove { id: other }, 20), Err(FileError::WriteFailed));
        }
        assert_eq!(status_of(t.path(), &p).unwrap(), st, "nothing removed");
        // An unknown id changes nothing, like the other actions.
        assert_eq!(s.apply_at(t.path(), id, Action::Remove { id: 999 }, 20).unwrap().unwrap(), st);
        let after = s.apply_at(t.path(), id, Action::Remove { id: mine }, 30).unwrap().unwrap();
        assert_eq!(after.points.len(), st.points.len() - 1);
        assert!(after.points.iter().all(|p| p.source != Source::User));
    }

    #[test]
    fn replies_read_back_in_order_skip_foreign_files_and_go_with_their_comment() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "본문").document_id;
        s.apply_at(t.path(), id, add_user("하나", "말", None), 10).unwrap().unwrap();
        let st = s.apply_at(t.path(), id, add_user("둘", "말", None), 20).unwrap().unwrap();
        let record = fs::read(record_file(t.path(), &p)).unwrap();
        let reply = |body: Option<&str>, resolved, created_at| Reply {
            author: if body.is_some() { Author::Agent } else { Author::User },
            agent: None, body: body.map(str::to_string), resolved, comment: Some("말".into()), created_at,
        };
        let (one, two) = (&st.points[0], &st.points[1]);
        // 1000 sorts before 999 by name, after it by time; b sorts after a within one time.
        save_reply(t.path(), &p, one, reply(None, Some(false), 1000), "b").unwrap();
        save_reply(t.path(), &p, one, reply(Some("둘째"), Some(true), 1000), "a").unwrap();
        save_reply(t.path(), &p, one, reply(Some("첫째"), None, 999), "c").unwrap();
        save_reply(t.path(), &p, two, reply(Some("다른 점"), Some(true), 5), "d").unwrap();
        // The same id with another creation time is an older point's.
        save_reply(t.path(), &p, &Point { created_at: 9, ..one.clone() }, reply(Some("옛 점"), None, 2000), "e").unwrap();

        let dir = replies_dir(t.path(), &p);
        let good: Value = serde_json::from_slice(&fs::read(dir.join("999-c.json")).unwrap()).unwrap();
        assert_eq!(good, json!({"version": 1, "path": p.to_string_lossy(), "point": 1, "point_created_at": 10,
            "author": "agent", "agent": null, "body": "첫째", "resolved": null, "comment": "말", "created_at": 999}));
        let with = |key: &str, value: Value| {
            let mut v = good.clone();
            v[key] = value;
            v.to_string()
        };
        fs::write(dir.join("3000-x.json"), "{ not json").unwrap();
        fs::write(dir.join("3001-x.json"), with("version", json!(2))).unwrap();
        fs::write(dir.join("3002-x.json"), with("path", json!(doc("b.md").to_string_lossy()))).unwrap();
        fs::write(dir.join(".km-x.tmp"), good.to_string()).unwrap();

        let read = read_canonical_status(t.path(), &p).unwrap();
        assert_eq!(read.points[0].replies,
            [reply(Some("첫째"), None, 999), reply(Some("둘째"), Some(true), 1000), reply(None, Some(false), 1000)]);
        assert!(!read.points[0].resolved, "the person reopened it");
        assert!(read.points[1].resolved);
        s.apply_at(t.path(), id, Action::Comment { id: 2, comment: "아직 아니다".into() }, 25).unwrap().unwrap();
        assert!(!read_canonical_status(t.path(), &p).unwrap().points[1].resolved, "a changed comment is open again");
        s.apply_at(t.path(), id, Action::Comment { id: 2, comment: "말".into() }, 26).unwrap().unwrap();
        assert_eq!(fs::read(record_file(t.path(), &p)).unwrap(), record, "the record is never written");

        s.apply_at(t.path(), id, Action::Remove { id: 1 }, 30).unwrap().unwrap();
        let mut left: Vec<_> = fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, [".km-x.tmp", "2000-e.json", "3000-x.json", "3001-x.json", "3002-x.json", "5-d.json"]);
        assert_eq!(read_canonical_status(t.path(), &p).unwrap().points[0].replies.len(), 1);
    }

    #[test]
    fn the_person_resolves_and_reopens_with_entries_and_the_record_stays() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
        let st = s.apply_at(t.path(), id, add_user("하나", "말", None), 10).unwrap().unwrap();
        let mine = st.points.last().unwrap().clone();
        let record = fs::read(record_file(t.path(), &p)).unwrap();
        let agent = Reply { author: Author::Agent, agent: Some("a".into()), body: Some("고침".into()), resolved: None, comment: mine.comment.clone(), created_at: 500 };
        save_reply(t.path(), &p, &mine, agent, "x").unwrap();
        let names = || {
            let mut names: Vec<_> = fs::read_dir(replies_dir(t.path(), &p)).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
            names.sort();
            names
        };
        let resolve = |id: u32, resolved, at| {
            let action = serde_json::from_value(json!({"type": "resolve", "id": id, "resolved": resolved})).unwrap();
            let st = s.apply_at(t.path(), 1, action, at).unwrap().unwrap();
            st.points.into_iter().find(|p| p.id == mine.id).unwrap()
        };
        assert_eq!(id, 1);

        // Not a comment, unknown, or already open: nothing is written.
        for (id, resolved) in [(st.points[0].id, true), (99, true), (mine.id, false)] {
            assert!(!resolve(id, resolved, 20).resolved);
        }
        assert_eq!(names(), ["500-x.json"]);

        // The clock is behind the newest entry, so the new one goes right after it.
        assert!(resolve(mine.id, true, 20).resolved);
        assert!(resolve(mine.id, true, 30).resolved, "a repeat writes nothing");
        let suffix = format!("user-{}.json", mine.id);
        assert_eq!(names(), ["500-x.json".to_string(), format!("501-{suffix}")]);
        let point = resolve(mine.id, false, 600);
        assert_eq!(names(), ["500-x.json".to_string(), format!("501-{suffix}"), format!("600-{suffix}")]);
        assert_eq!(fs::read(record_file(t.path(), &p)).unwrap(), record, "the record is never written");

        // What the card gets.
        let v = serde_json::to_value(&point).unwrap();
        assert_eq!(v["resolved"], json!(false));
        let shown: Vec<_> = v["replies"].as_array().unwrap().iter().map(|r| (r["author"].clone(), r["agent"].clone(), r["body"].clone())).collect();
        let user = (json!("user"), Value::Null, Value::Null);
        assert_eq!(shown, [(json!("agent"), json!("a"), json!("고침")), user.clone(), user]);

        // A comment changed after it was resolved is open again, also after a reopen of the Document.
        assert!(resolve(mine.id, true, 700).resolved);
        let st = s.apply_at(t.path(), id, Action::Comment { id: mine.id, comment: "다른 말".into() }, 800).unwrap().unwrap();
        assert!(!st.points.iter().find(|p| p.id == mine.id).unwrap().resolved);
        assert!(resolve(mine.id, true, 900).resolved);
        let again = open(&mut ReviewState::default(), t.path(), &p, "## 경고\n조심").status;
        let point = again.points.iter().find(|p| p.id == mine.id).unwrap();
        assert_eq!((point.resolved, point.replies.len()), (true, 5));
    }

    #[test]
    fn refresh_returns_a_status_once_after_an_agent_reply_and_nothing_for_a_stale_attach() {
        let r = Rig::new(&["a.md", "b.md"]);
        let dir = r.data.path();
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let id = s.open(dir, &a, "본문").unwrap().document_id;
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None, "no folder yet");
        let st = s.apply(dir, &r.files, id, add_user("하나", "말", None)).unwrap().unwrap();
        let point = st.points[0].clone();
        let reply = |body: &str| {
            let reply = Reply { author: Author::Agent, agent: None, body: Some(body.into()), resolved: Some(true), comment: Some("말".into()), created_at: 5 };
            save_reply(dir, &a, &point, reply, body).unwrap();
        };
        reply("one");
        assert_eq!(s.refresh(dir, &r.files, id + 1).unwrap(), None, "a stale id");
        let st = s.refresh(dir, &r.files, id).unwrap().unwrap();
        assert_eq!((st.points[0].replies.len(), st.points[0].resolved), (1, true));
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);

        // The shell drops the status of `seen`, so a reply that arrived before it is still news.
        reply("two");
        s.apply(dir, &r.files, id, Action::Seen { text: "본문".into() }).unwrap().unwrap();
        assert_eq!(s.refresh(dir, &r.files, id).unwrap().unwrap().points[0].replies.len(), 2);
        // The person's own action already returned what it wrote.
        s.apply(dir, &r.files, id, Action::Resolve { id: point.id, resolved: false }).unwrap().unwrap();
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);

        // Another Document is open: the old attach learns nothing.
        reply("three");
        r.open("b.md");
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);
    }

    /// A marker of another process, `age` seconds old (negative: dated ahead).
    fn put_marker(dir: &Path, p: &Path, name: &str, age: i64) -> PathBuf {
        let file = waits_dir(dir, p).join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"1").unwrap();
        let (now, by) = (SystemTime::now(), Duration::from_secs(age.unsigned_abs()));
        let modified = if age < 0 { now + by } else { now - by };
        fs::OpenOptions::new().write(true).open(&file).unwrap().set_modified(modified).unwrap();
        file
    }

    #[test]
    fn a_wait_marker_is_live_for_a_while_and_only_so_far_ahead() {
        let t = tmp();
        let p = doc("a.md");
        assert!(!is_waiting(t.path(), &p), "no folder");
        for (age, live) in [(1, true), (10, false), (-25, true), (-55, true), (-90, false)] {
            let file = put_marker(t.path(), &p, "other", age);
            assert_eq!(is_waiting(t.path(), &p), live, "{age}");
            assert!(!is_waiting(t.path(), &doc("b.md")));
            fs::remove_file(file).unwrap();
        }
    }

    #[test]
    fn a_wait_marker_renews_ends_or_is_held_and_its_start_removes_old_ones() {
        let t = tmp();
        let p = doc("a.md");
        let (old, recent) = (put_marker(t.path(), &p, "old", 70), put_marker(t.path(), &p, "recent", 30));
        let marker = WaitMarker::start(t.path(), &p);
        assert!(!old.exists() && recent.exists());
        let file = marker.file.clone();
        assert!(is_waiting(t.path(), &p));
        let name = file.file_name().unwrap().to_str().unwrap();
        put_marker(t.path(), &p, name, 10);
        assert!(!is_waiting(t.path(), &p));
        marker.touch();
        assert!(is_waiting(t.path(), &p), "a poll renews it");
        drop(marker);
        assert!(!file.exists());

        WaitMarker::start(t.path(), &p).hold();
        let ahead = fs::metadata(&file).unwrap().modified().unwrap().duration_since(SystemTime::now()).unwrap();
        assert!(ahead > Duration::from_secs(20) && ahead <= WAIT_HELD, "{ahead:?}");
        // The next wait of the process takes the held file over and deletes it when it ends.
        drop(WaitMarker::start(t.path(), &p));
        assert!(!file.exists());

        // A folder that cannot be made is ignored.
        let blocked = t.path().join("file");
        fs::write(&blocked, "x").unwrap();
        WaitMarker::start(&blocked, &p).hold();
    }

    #[test]
    fn refresh_returns_a_status_once_when_a_wait_begins_and_once_when_it_ends() {
        let r = Rig::new(&["a.md"]);
        let dir = r.data.path();
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let running = WaitMarker::start(dir, &a);
        let opened = s.open(dir, &a, "본문").unwrap();
        let id = opened.document_id;
        assert!(opened.status.waiting);
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None, "already running at the open: no transition");
        drop(running);
        assert!(!s.refresh(dir, &r.files, id).unwrap().unwrap().waiting);
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);

        let marker = WaitMarker::start(dir, &a);
        // The shell drops the status of `seen`, and a reattach after an outside write is not a first open.
        s.apply(dir, &r.files, id, Action::Seen { text: "본문".into() }).unwrap().unwrap();
        let id = s.open(dir, &a, "본문").unwrap().document_id;
        assert!(s.refresh(dir, &r.files, id).unwrap().unwrap().waiting);
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);
        marker.hold();
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None, "a timeout keeps the label");
        drop(WaitMarker::start(dir, &a));
        assert!(!s.refresh(dir, &r.files, id).unwrap().unwrap().waiting);
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);
    }

    #[test]
    fn user_points_survive_regeneration_and_do_not_count_toward_the_cap() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let text = "## 경고\n조심";
        let id = open(&mut s, t.path(), &p, text).document_id;
        for n in 0..30 {
            s.apply_at(t.path(), id, add_user(&format!("내 문장 {n}"), "", None), 10).unwrap().unwrap();
        }
        // One of them unchecked: still the person's, still kept.
        let st = s.apply_at(t.path(), id, Action::Uncheck { id: 2 }, 11).unwrap().unwrap();
        let unchecked_user = st.points.iter().find(|p| p.id == 2).unwrap();
        assert_eq!((unchecked_user.source, unchecked_user.checked_at, unchecked_user.comment.clone()), (Source::User, None, None));

        // A full set of agent points still fits beside 30 user points.
        let agents: Vec<AgentPoint> = (0..25).map(|n| agent(&format!("에이전트 문장 {n}"))).collect();
        let st = s.add_agent_points_at(t.path(), id, text, agents, 20).unwrap().unwrap();
        assert_eq!(st.points.iter().filter(|p| p.source == Source::Agent).count(), CAP);
        assert_eq!(st.points.iter().filter(|p| p.source == Source::User).count(), 30);

        // Rule regeneration on a changed text (reopen, a new session) keeps every user point as it was.
        let users = |st: &Status| -> Vec<Point> { st.points.iter().filter(|p| p.source == Source::User).cloned().collect() };
        let before = users(&st);
        let reopened = ReviewState::default().open_at(t.path(), &p, "## 결정\n아주 다른 내용\n\n- [ ] 할 일", 50).unwrap();
        assert_eq!(users(&reopened.status), before);

        // 검토 완료 leaves a checked user point's comment and time alone and bulk-checks the unchecked one.
        let id = s.open_at(t.path(), &p, text, 60).unwrap().document_id;
        s.apply_at(t.path(), id, Action::Comment { id: 3, comment: "남긴 말".into() }, 70).unwrap().unwrap();
        let done = s.apply_at(t.path(), id, Action::Complete { text: text.into() }, 80).unwrap().unwrap();
        let by_id = |n: u32| done.points.iter().find(|p| p.id == n).unwrap().clone();
        assert_eq!((by_id(3).checked_at, by_id(3).checked_by, by_id(3).comment), (Some(10), Some(CheckedBy::User), Some("남긴 말".into())));
        assert_eq!((by_id(2).checked_at, by_id(2).checked_by), (Some(80), Some(CheckedBy::Completion)));
        // And a later reopen of a changed text still has all 30.
        let later = ReviewState::default().open_at(t.path(), &p, "완전히 새 문단입니다.", 90).unwrap();
        assert_eq!(users(&later.status).len(), 30);
    }

    #[test]
    fn seen_is_stored_raw_returned_on_open_and_absent_until_then() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심";
        let mut s = ReviewState::default();
        let opened = open(&mut s, t.path(), &p, text);
        assert_eq!(opened.seen, None);
        assert_eq!(serde_json::to_value(&opened).unwrap()["seen"], Value::Null);
        let file = record_file(t.path(), &p);
        let old: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert!(old.get("seen").is_none(), "a record that never stored one has no key");

        let raw = "\u{feff}본 글\r\n끝\r\n";
        let st = s.apply_at(t.path(), opened.document_id, Action::Seen { text: raw.into() }, 10).unwrap().unwrap();
        assert_eq!(st, opened.status, "seen changes no point");
        assert!(serde_json::to_value(&st).unwrap().get("seen").is_none(), "the status never carries it");
        let v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(v["seen"], json!(raw));

        // The same text again writes nothing.
        let bytes = fs::read(&file).unwrap();
        s.apply_at(t.path(), opened.document_id, Action::Seen { text: raw.into() }, 20).unwrap().unwrap();
        assert_eq!(fs::read(&file).unwrap(), bytes);

        // A new session gets it back, also for a text that changed since; opening does not move it.
        let again = ReviewState::default().open_at(t.path(), &p, "## 경고\n달라짐", 30).unwrap();
        assert_eq!(again.seen.as_deref(), Some(raw));
        assert_eq!(ReviewState::default().open_at(t.path(), &p, "## 경고\n달라짐", 31).unwrap().seen.as_deref(), Some(raw));
        assert_eq!(serde_json::to_value(&again).unwrap()["seen"], json!(raw));
    }

    #[test]
    fn seen_alone_creates_the_record_of_a_document_with_nothing_to_review() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let opened = open(&mut s, t.path(), &p, "그냥 글");
        assert!(!record_file(t.path(), &p).exists());
        s.apply_at(t.path(), opened.document_id, Action::Seen { text: "그냥 글".into() }, 10).unwrap().unwrap();
        let reopened = ReviewState::default().open_at(t.path(), &p, "그냥 글", 20).unwrap();
        assert_eq!((reopened.seen.as_deref(), reopened.status.points.len()), (Some("그냥 글"), 0));
    }

    #[test]
    fn completion_also_stores_seen() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
        s.apply_at(t.path(), id, Action::Seen { text: "옛 글".into() }, 5).unwrap().unwrap();
        s.apply_at(t.path(), id, Action::Complete { text: "## 경고\r\n조심".into() }, 10).unwrap().unwrap();
        let v: Value = serde_json::from_slice(&fs::read(record_file(t.path(), &p)).unwrap()).unwrap();
        assert_eq!((v["seen"].clone(), v["completion"]["snapshot"].clone()), (json!("## 경고\r\n조심"), json!("## 경고\r\n조심")));
        assert_eq!(ReviewState::default().open_at(t.path(), &p, "## 경고\n조심", 20).unwrap().seen.as_deref(), Some("## 경고\r\n조심"));
    }

    #[test]
    fn a_version_1_file_of_an_earlier_build_stays_byte_identical_and_lossless_on_reopen() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심";
        let file = record_file(t.path(), &p);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        // What the build before `seen` and source `user` wrote for this text.
        let old = serde_json::to_vec_pretty(&json!({
            "version": 1, "path": p.to_string_lossy(), "nextId": 2,
            "points": [{"id": 1, "source": "rule", "kind": "warning", "heading": "경고", "quote": "조심", "note": null,
                "createdAt": 1, "checkedAt": null, "checkedBy": null, "comment": null}],
            "completion": null
        }))
        .unwrap();
        fs::write(&file, &old).unwrap();
        let opened = ReviewState::default().open_at(t.path(), &p, text, 99).unwrap();
        assert_eq!((opened.seen, opened.status.points.len()), (None, 1));
        assert_eq!(fs::read(&file).unwrap(), old);
        assert!(!fs::read_dir(t.path().join("reviews")).unwrap().flatten().any(|e| e.file_name().to_string_lossy().contains("bak")));
    }
}
