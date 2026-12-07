//! Targeted edits of a JSON / JSONC document (port of `JSONConfiguration.swift`).
//!
//! Only the selected member's text is replaced, inserted or removed. Comments, trailing commas,
//! number spelling, member order and indentation elsewhere survive byte for byte. A UTF-8 BOM and
//! CRLF line endings are kept.

use super::Failure;
use serde_json::{Map, Value};
use std::fs;
use std::ops::Range;
use std::path::Path;

pub(super) const MAX_BYTES: usize = 8 << 20;
const BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];

struct Member {
    key: String,
    /// Token indices: the key, the first token of the value, the last token of the value, a trailing comma.
    start: usize,
    value: usize,
    end: usize,
    comma: Option<usize>,
}

pub(super) struct Jsonc {
    bom: bool,
    bytes: Vec<u8>,
    tokens: Vec<Range<usize>>,
    pub(super) object: Map<String, Value>,
}

fn is_delimiter(byte: u8) -> bool {
    matches!(byte, 9 | 10 | 13 | 32 | b'{' | b'}' | b'[' | b']' | b':' | b',' | b'/')
}

fn tokenize(bytes: &[u8]) -> Result<Vec<Range<usize>>, Failure> {
    let malformed = Failure::ConfigMalformed;
    let mut tokens = Vec::new();
    let mut pos = 0;
    while pos < bytes.len() {
        let start = pos;
        let byte = bytes[pos];
        if matches!(byte, 9 | 10 | 13 | 32) {
            pos += 1;
            continue;
        }
        if byte == b'/' && pos + 1 < bytes.len() {
            if bytes[pos + 1] == b'/' {
                pos += 2;
                while pos < bytes.len() && bytes[pos] != 10 {
                    pos += 1;
                }
                continue;
            }
            if bytes[pos + 1] == b'*' {
                pos += 2;
                while pos + 1 < bytes.len() && !(bytes[pos] == b'*' && bytes[pos + 1] == b'/') {
                    pos += 1;
                }
                if pos + 1 >= bytes.len() {
                    return Err(malformed);
                }
                pos += 2;
                continue;
            }
        }
        if byte == b'"' {
            pos += 1;
            while pos < bytes.len() && bytes[pos] != b'"' {
                pos += if bytes[pos] == b'\\' { 2 } else { 1 };
            }
            if pos >= bytes.len() {
                return Err(malformed);
            }
            pos += 1;
        } else if matches!(byte, b'{' | b'}' | b'[' | b']' | b':' | b',') {
            pos += 1;
        } else {
            while pos < bytes.len() && !is_delimiter(bytes[pos]) {
                pos += 1;
            }
            if pos == start {
                return Err(malformed);
            }
        }
        tokens.push(start..pos);
    }
    Ok(tokens)
}

fn is_token(bytes: &[u8], token: &Range<usize>, byte: u8) -> bool {
    token.len() == 1 && bytes[token.start] == byte
}

fn encode<T: serde::Serialize + ?Sized>(value: &T) -> Result<String, Failure> {
    serde_json::to_string(value).map_err(|_| Failure::ConfigMalformed)
}

impl Jsonc {
    pub(super) fn parse(data: &[u8]) -> Result<Jsonc, Failure> {
        if data.len() > MAX_BYTES {
            return Err(Failure::ConfigMalformed);
        }
        let (bom, body) = match data.strip_prefix(&BOM) {
            Some(rest) => (true, rest),
            None => (false, data),
        };
        let bytes = body.to_vec();
        std::str::from_utf8(&bytes).map_err(|_| Failure::ConfigMalformed)?;
        let tokens = tokenize(&bytes)?;
        // Comments are already gone; drop trailing commas, then let serde_json judge the rest.
        let mut text = String::with_capacity(bytes.len());
        for (index, token) in tokens.iter().enumerate() {
            let trailing = is_token(&bytes, token, b',')
                && index.checked_sub(1).is_some_and(|previous| {
                    ![b'{', b'[', b':', b','].iter().any(|b| is_token(&bytes, &tokens[previous], *b))
                })
                && tokens.get(index + 1).is_some_and(|next| is_token(&bytes, next, b'}') || is_token(&bytes, next, b']'));
            if trailing {
                continue;
            }
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(std::str::from_utf8(&bytes[token.clone()]).map_err(|_| Failure::ConfigMalformed)?);
        }
        let Value::Object(object) = serde_json::from_str::<Value>(&text).map_err(|_| Failure::ConfigMalformed)? else {
            return Err(Failure::ConfigMalformed);
        };
        let config = Jsonc { bom, bytes, tokens, object };
        config.members(0)?;
        Ok(config)
    }

    fn is(&self, index: usize, byte: u8) -> bool {
        is_token(&self.bytes, &self.tokens[index], byte)
    }

    fn value_end(&self, start: usize) -> Result<usize, Failure> {
        if start >= self.tokens.len() {
            return Err(Failure::ConfigMalformed);
        }
        if !(self.is(start, b'{') || self.is(start, b'[')) {
            return Ok(start);
        }
        let mut depth = 0usize;
        for index in start..self.tokens.len() {
            if self.is(index, b'{') || self.is(index, b'[') {
                depth += 1;
            }
            if self.is(index, b'}') || self.is(index, b']') {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Ok(index);
                }
            }
        }
        Err(Failure::ConfigMalformed)
    }

    /// Members of the object opened at token `start` and the index of its closing brace.
    fn members(&self, start: usize) -> Result<(Vec<Member>, usize), Failure> {
        if start >= self.tokens.len() || !self.is(start, b'{') {
            return Err(Failure::ConfigMalformed);
        }
        let mut members: Vec<Member> = Vec::new();
        let mut index = start + 1;
        while index < self.tokens.len() && !self.is(index, b'}') {
            let key: String = serde_json::from_slice(&self.bytes[self.tokens[index].clone()])
                .map_err(|_| Failure::ConfigMalformed)?;
            if members.iter().any(|m| m.key == key) || index + 2 >= self.tokens.len() || !self.is(index + 1, b':') {
                return Err(Failure::ConfigMalformed);
            }
            let end = self.value_end(index + 2)?;
            let comma = (end + 1 < self.tokens.len() && self.is(end + 1, b',')).then_some(end + 1);
            members.push(Member { key, start: index, value: index + 2, end, comma });
            index = comma.unwrap_or(end) + 1;
        }
        if index >= self.tokens.len() {
            return Err(Failure::ConfigMalformed);
        }
        Ok((members, index))
    }

    fn output(&self, range: Range<usize>, with: &[u8]) -> Vec<u8> {
        let mut result = Vec::with_capacity(self.bytes.len() + with.len() + 3);
        if self.bom {
            result.extend_from_slice(&BOM);
        }
        result.extend_from_slice(&self.bytes[..range.start]);
        result.extend_from_slice(with);
        result.extend_from_slice(&self.bytes[range.end..]);
        result
    }

    /// Remove several syntax ranges while retaining the trivia between them.
    fn removing(&self, ranges: impl IntoIterator<Item = Range<usize>>) -> Vec<u8> {
        let mut result = Vec::with_capacity(self.bytes.len() + 3);
        if self.bom {
            result.extend_from_slice(&BOM);
        }
        let mut cursor = 0;
        for range in ranges {
            result.extend_from_slice(&self.bytes[cursor..range.start]);
            cursor = range.end;
        }
        result.extend_from_slice(&self.bytes[cursor..]);
        result
    }

    pub(super) fn without_array_string(&self, key: &str, unwanted: &str) -> Result<Vec<u8>, Failure> {
        let (members, _) = self.members(0)?;
        let member = members.iter().find(|member| member.key == key).ok_or(Failure::ConfigMalformed)?;
        if !self.is(member.value, b'[') { return Err(Failure::ConfigMalformed); }
        let mut index = member.value + 1;
        let mut last_kept_comma = None;
        let mut remove = Vec::new();
        while index < member.end {
            let value: String = serde_json::from_slice(&self.bytes[self.tokens[index].clone()])
                .map_err(|_| Failure::ConfigMalformed)?;
            let comma = self.is(index + 1, b',').then_some(index + 1);
            if value == unwanted {
                remove.push(index);
                remove.extend(comma.or(last_kept_comma));
            } else {
                last_kept_comma = comma;
            }
            index = comma.unwrap_or(index) + 1;
        }
        remove.sort_unstable();
        Ok(self.removing(remove.into_iter().map(|i| self.tokens[i].clone())))
    }

    fn line_start(&self, pos: usize) -> usize {
        self.bytes[..pos].iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1)
    }

    /// Leading blanks of the line holding `pos`.
    fn line_indent(&self, pos: usize) -> String {
        let start = self.line_start(pos);
        self.bytes[start..pos].iter().take_while(|&&b| b == b' ' || b == b'\t').map(|&b| b as char).collect()
    }

    /// Set (`Some`) or remove (`None`) the member at `path`. An absent member on removal, or an
    /// absent object on removal, leaves the text unchanged.
    pub(super) fn changing(&self, path: &[&str], value: Option<&Value>) -> Result<Vec<u8>, Failure> {
        if path.is_empty() {
            return Err(Failure::InvalidRequest);
        }
        let mut open = 0;
        for (depth, key) in path.iter().enumerate() {
            let (members, close) = self.members(open)?;
            if let Some(position) = members.iter().position(|m| m.key == *key) {
                let member = &members[position];
                if depth + 1 < path.len() {
                    open = member.value;
                    continue;
                }
                return Ok(match value {
                    Some(value) => {
                        let range = self.tokens[member.value].start..self.tokens[member.end].end;
                        self.output(range, encode(value)?.as_bytes())
                    }
                    None => {
                        let value = self.tokens[member.start].start..self.tokens[member.end].end;
                        if let Some(comma) = member.comma {
                            self.removing([value, self.tokens[comma].clone()])
                        } else if let Some(comma) = position.checked_sub(1).and_then(|p| members[p].comma) {
                            self.removing([self.tokens[comma].clone(), value])
                        } else {
                            self.output(value, b"")
                        }
                    }
                });
            }
            let Some(value) = value else { return Ok(self.output(0..0, b"")) };
            let mut nested = value.clone();
            for remaining in path[depth + 1..].iter().rev() {
                let mut wrapper = Map::new();
                wrapper.insert((*remaining).to_owned(), nested);
                nested = Value::Object(wrapper);
            }
            let member = format!("{}: {}", encode(*key)?, encode(&nested)?);
            let newline = if self.bytes.windows(2).any(|w| w == b"\r\n") { "\r\n" } else { "\n" };
            let base = self.line_indent(self.tokens[open].start);
            return Ok(match members.last() {
                None => {
                    let inner = self.tokens[open].end..self.tokens[close].start;
                    if self.bytes[inner.clone()].iter().all(u8::is_ascii_whitespace) {
                        let text = format!("{newline}{base}  {member}{newline}{base}");
                        self.output(inner, text.as_bytes())
                    } else {
                        // Something (a comment) sits inside the braces: keep it, add before it.
                        let at = inner.start;
                        self.output(at..at, format!("{newline}{base}  {member}").as_bytes())
                    }
                }
                Some(last) => {
                    let key_start = self.tokens[last.start].start;
                    let line = self.line_start(key_start);
                    let indent = if self.bytes[line..key_start].iter().all(|&b| b == b' ' || b == b'\t') {
                        String::from_utf8_lossy(&self.bytes[line..key_start]).into_owned()
                    } else {
                        format!("{base}  ")
                    };
                    let (at, text) = match last.comma {
                        Some(comma) => (self.tokens[comma].end, format!("{newline}{indent}{member}")),
                        None => (self.tokens[last.end].end, format!(",{newline}{indent}{member}")),
                    };
                    self.output(at..at, text.as_bytes())
                }
            });
        }
        Err(Failure::ConfigMalformed)
    }
}

/// Bytes of a regular file, `None` when it does not exist. A symlink, junction, directory or oversized
/// file is `ConfigUnsafe`.
pub(super) fn read_regular(file: &Path, limit: u64) -> Result<Option<Vec<u8>>, Failure> {
    let meta = match fs::symlink_metadata(file) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Failure::ConfigUnsafe),
    };
    if !meta.is_file() || meta.len() > limit {
        return Err(Failure::ConfigUnsafe);
    }
    fs::read(file).map(Some).map_err(|_| Failure::ConfigUnsafe)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn edit(source: &str, path: &[&str], value: Option<Value>) -> String {
        let out = Jsonc::parse(source.as_bytes()).unwrap().changing(path, value.as_ref()).unwrap();
        // The result must always parse again.
        Jsonc::parse(&out).unwrap();
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn replace_keeps_comments_numbers_and_neighbours() {
        let source = "{\n  // keep\n  \"other\": {\"n\": 9007199254740993},\n  \"mcpServers\": {\"a\": {\"command\": \"keep\"}, \"kissmark\": {\"command\": \"old\"},},\n}\n";
        let out = edit(source, &["mcpServers", "kissmark"], Some(json!({"command": "C:\\H\\k.exe"})));
        assert!(out.contains("// keep") && out.contains("9007199254740993"));
        assert!(out.contains(r#""a": {"command": "keep"}"#));
        let parsed = Jsonc::parse(out.as_bytes()).unwrap();
        assert_eq!(parsed.object["mcpServers"]["kissmark"]["command"], "C:\\H\\k.exe");
        // Same edit again changes nothing.
        assert_eq!(edit(&out, &["mcpServers", "kissmark"], Some(json!({"command": "C:\\H\\k.exe"}))), out);
    }

    #[test]
    fn insert_into_existing_empty_and_missing_objects() {
        let out = edit("{\n  \"mcpServers\": {\n    \"a\": 1\n  }\n}\n", &["mcpServers", "kissmark"], Some(json!({"x": 1})));
        assert_eq!(out, "{\n  \"mcpServers\": {\n    \"a\": 1,\n    \"kissmark\": {\"x\":1}\n  }\n}\n");
        let out = edit("{\n  \"mcpServers\": {}\n}\n", &["mcpServers", "kissmark"], Some(json!(1)));
        assert_eq!(out, "{\n  \"mcpServers\": {\n    \"kissmark\": 1\n  }\n}\n");
        let out = edit("{}", &["mcpServers", "kissmark"], Some(json!(1)));
        assert_eq!(out, "{\n  \"mcpServers\": {\"kissmark\":1}\n}");
        let out = edit("{\"a\": 1,\n}", &["b"], Some(json!(2)));
        assert_eq!(out, "{\"a\": 1,\n  \"b\": 2\n}");
    }

    #[test]
    fn remove_member_with_and_without_commas() {
        let out = edit("{\"a\": 1, \"k\": 2, \"b\": 3}", &["k"], None);
        assert_eq!(out, "{\"a\": 1,  \"b\": 3}");
        let out = edit("{\"a\": 1, /* keep */ \"k\": 2}", &["k"], None);
        assert_eq!(out, "{\"a\": 1 /* keep */ }");
        assert_eq!(edit("{\"a\": 1}", &["a"], None), "{}");
        // Removing something that is not there changes nothing.
        assert_eq!(edit("{\"a\": 1}", &["zz"], None), "{\"a\": 1}");
    }

    #[test]
    fn bom_and_crlf_survive() {
        let mut data = BOM.to_vec();
        data.extend_from_slice(b"{\r\n  \"a\": 1\r\n}\r\n");
        let out = Jsonc::parse(&data).unwrap().changing(&["b"], Some(&json!(2))).unwrap();
        assert!(out.starts_with(&BOM));
        assert!(String::from_utf8(out.clone()).unwrap().contains("\r\n  \"b\": 2"));
        Jsonc::parse(&out).unwrap();
    }

    #[test]
    fn malformed_inputs_are_rejected() {
        for source in [
            "{", "[]", "", "{\"a\": 1,, }", "{\"a\": 1 \"b\": 2}", "{\"a\":1,\"a\":2}", "{ /* open", "{\"a\": 'x'}",
            "{\"a\": \"open}", "{\"a\": 1} trailing", "/ {}", "{\"a\":[,]}",
        ] {
            assert!(Jsonc::parse(source.as_bytes()).is_err(), "{source}");
        }
        let doc = Jsonc::parse(br#"{"mcpServers": []}"#).unwrap();
        assert_eq!(doc.changing(&["mcpServers", "kissmark"], Some(&json!(1))), Err(Failure::ConfigMalformed));
        assert!(Jsonc::parse(&vec![b' '; MAX_BYTES + 1]).is_err());
    }

    #[test]
    fn read_regular_refuses_everything_but_a_plain_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("c.json");
        assert_eq!(read_regular(&file, 100), Ok(None));
        std::fs::write(&file, b"{}").unwrap();
        assert_eq!(read_regular(&file, 100), Ok(Some(b"{}".to_vec())));
        assert_eq!(read_regular(&file, 1), Err(Failure::ConfigUnsafe));
        assert_eq!(read_regular(dir.path(), 100), Err(Failure::ConfigUnsafe));
    }
}
