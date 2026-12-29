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

/// The first `mark` in `c` at or after `from`, or `c.len()`. `found` is the previous answer (0 before the
/// first search), which still holds until `from` passes it. `from` is at least 1 and must never move back.
fn next_mark(c: &[char], from: usize, mark: char, found: &mut usize) -> usize {
    if *found < from {
        *found = c[from..].iter().position(|&x| x == mark).map_or(c.len(), |at| from + at);
    }
    *found
}

/// `!?[text](target)` at `i`: the end of the match and the range of `text`. Call it with growing `i` over one
/// text, sharing `bracket` and `paren` (the last `]` and `)` found): many open `[` then cost one scan, not one each.
fn link_at(c: &[char], i: usize, bracket: &mut usize, paren: &mut usize) -> Option<(usize, (usize, usize))> {
    let j = i + usize::from(c[i] == '!');
    if c.get(j) != Some(&'[') {
        return None;
    }
    let close = next_mark(c, j + 1, ']', bracket);
    if c.get(close + 1) != Some(&'(') {
        return None;
    }
    let end = next_mark(c, close + 2, ')', paren);
    (end < c.len()).then_some((end + 1, (j + 1, close)))
}

/// Quote text as the card shows it: list/quote markers, task boxes, links, code and emphasis marks dropped,
/// whitespace collapsed. ponytail: underscore emphasis stays; only the overlap check uses this. A miss shows
/// both points; a false hit hides the changed paragraph, hence `MIN_OVERLAP`.
fn plain(text: &str) -> String {
    let joined = text.split('\n').map(|l| drop_checkbox(strip_markers(l))).collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = joined.chars().collect();
    let mut unlinked = String::new();
    let (mut i, mut bracket, mut paren) = (0, 0, 0);
    while i < chars.len() {
        match link_at(&chars, i, &mut bracket, &mut paren) {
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
#[path = "review/tests.rs"]
mod tests;
