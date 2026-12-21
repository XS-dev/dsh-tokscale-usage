use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

const STREAM_CHUNK_BYTES: usize = 262_144;
const SEEK_THRESHOLD_BYTES: u64 = 512 * 1024;
const SEEK_BACKOFF_BYTES: u64 = 262_144;
const MAX_LINE_BYTES: usize = 65_536;
const NEEDLE_TOKEN_COUNT: &[u8] = b"\"token_count\"";
const NEEDLE_TURN_CONTEXT: &[u8] = b"\"turn_context\"";
const NEEDLE_TOKEN_USAGE_REC: &[u8] = b"\"token_usage_record\"";

// ---------------------------------------------------------------------------
// Minimal RFC 8259 JSON parser & serializer (zero external dependencies)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(HashMap<String, Json>),
}

impl Json {
    fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    fn as_bool(&self) -> Option<bool> {
        match self {
            Json::Bool(b) => Some(*b),
            _ => None,
        }
    }
    fn as_f64(&self) -> Option<f64> {
        match self {
            Json::Num(n) => Some(*n),
            Json::Str(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        }
    }
    fn as_u64(&self) -> Option<u64> {
        self.as_f64().and_then(|v| {
            if v.is_finite() && v >= 0.0 {
                Some(v.round() as u64)
            } else {
                None
            }
        })
    }
    fn as_i64(&self) -> Option<i64> {
        self.as_f64().and_then(|v| {
            if v.is_finite() {
                Some(v.round() as i64)
            } else {
                None
            }
        })
    }
    fn as_arr(&self) -> Option<&[Json]> {
        match self {
            Json::Arr(a) => Some(a.as_slice()),
            _ => None,
        }
    }
    fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(m) => m.get(key),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn parse_value(&mut self) -> Result<Json, ()> {
        self.skip_ws();
        let b = *self.bytes.get(self.pos).ok_or(())?;
        match b {
            b'"' => self.parse_string().map(Json::Str),
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b't' => {
                if self.bytes[self.pos..].starts_with(b"true") {
                    self.pos += 4;
                    Ok(Json::Bool(true))
                } else {
                    Err(())
                }
            }
            b'f' => {
                if self.bytes[self.pos..].starts_with(b"false") {
                    self.pos += 5;
                    Ok(Json::Bool(false))
                } else {
                    Err(())
                }
            }
            b'n' => {
                if self.bytes[self.pos..].starts_with(b"null") {
                    self.pos += 4;
                    Ok(Json::Null)
                } else {
                    Err(())
                }
            }
            b'-' | b'0'..=b'9' => self.parse_number().map(Json::Num),
            _ => Err(()),
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, ()> {
        if self.pos + 4 > self.bytes.len() {
            return Err(());
        }
        let mut val = 0u16;
        for _ in 0..4 {
            let b = self.bytes[self.pos];
            self.pos += 1;
            let d = match b {
                b'0'..=b'9' => (b - b'0') as u16,
                b'a'..=b'f' => (b - b'a' + 10) as u16,
                b'A'..=b'F' => (b - b'A' + 10) as u16,
                _ => return Err(()),
            };
            val = (val << 4) | d;
        }
        Ok(val)
    }

    fn parse_string(&mut self) -> Result<String, ()> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err(());
        }
        self.pos += 1;
        let mut out = Vec::new();
        let mut run_start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                if self.pos > run_start {
                    out.extend_from_slice(&self.bytes[run_start..self.pos]);
                }
                self.pos += 1;
                return String::from_utf8(out).map_err(|_| ());
            }
            if b == b'\\' {
                if self.pos > run_start {
                    out.extend_from_slice(&self.bytes[run_start..self.pos]);
                }
                self.pos += 1;
                let esc = *self.bytes.get(self.pos).ok_or(())?;
                self.pos += 1;
                match esc {
                    b'"' => out.push(b'"'),
                    b'\\' => out.push(b'\\'),
                    b'/' => out.push(b'/'),
                    b'b' => out.push(0x08),
                    b'f' => out.push(0x0c),
                    b'n' => out.push(b'\n'),
                    b'r' => out.push(b'\r'),
                    b't' => out.push(b'\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        let ch = if (0xD800..=0xDBFF).contains(&code) {
                            if self.bytes.get(self.pos..self.pos + 2) == Some(b"\\u") {
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&low) {
                                    let cp = 0x10000
                                        + (((code as u32 - 0xD800) << 10)
                                            | (low as u32 - 0xDC00));
                                    char::from_u32(cp).unwrap_or('\u{FFFD}')
                                } else {
                                    '\u{FFFD}'
                                }
                            } else {
                                '\u{FFFD}'
                            }
                        } else {
                            char::from_u32(code as u32).unwrap_or('\u{FFFD}')
                        };
                        let mut tmp = [0u8; 4];
                        out.extend_from_slice(ch.encode_utf8(&mut tmp).as_bytes());
                    }
                    _ => return Err(()),
                }
                run_start = self.pos;
            } else {
                self.pos += 1;
            }
        }
        Err(())
    }

    fn parse_number(&mut self) -> Result<f64, ()> {
        let start = self.pos;
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
            self.pos += 1;
        }
        if self.bytes.get(self.pos) == Some(&b'.') {
            self.pos += 1;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        if matches!(self.bytes.get(self.pos), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.bytes.get(self.pos), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| ())?;
        s.parse::<f64>().map_err(|_| ())
    }

    fn parse_array(&mut self) -> Result<Json, ()> {
        self.pos += 1; // '['
        let mut items = Vec::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b']') {
            self.pos += 1;
            return Ok(Json::Arr(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.bytes.get(self.pos) {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(Json::Arr(items));
                }
                _ => return Err(()),
            }
        }
    }

    fn parse_object(&mut self) -> Result<Json, ()> {
        self.pos += 1; // '{'
        let mut map = HashMap::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            return Ok(Json::Obj(map));
        }
        loop {
            self.skip_ws();
            let k = self.parse_string()?;
            self.skip_ws();
            if self.bytes.get(self.pos) != Some(&b':') {
                return Err(());
            }
            self.pos += 1;
            let v = self.parse_value()?;
            map.insert(k, v);
            self.skip_ws();
            match self.bytes.get(self.pos) {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(Json::Obj(map));
                }
                _ => return Err(()),
            }
        }
    }
}

fn parse_json(s: &str) -> Result<Json, ()> {
    let mut p = JsonParser::new(s);
    p.parse_value()
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

// ---------------------------------------------------------------------------
// Timestamp & fast byte helpers
// ---------------------------------------------------------------------------

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    let nlen = needle.len();
    if nlen == 0 || nlen > haystack.len() {
        return None;
    }
    if nlen == 1 {
        return haystack.iter().position(|&b| b == needle[0]);
    }
    // Anchor on a rarer non-quote interior byte (e.g. 'k' in "token_count", 'x' in "turn_context")
    // so JSON quotes (every ~12 bytes) don't trigger constant false-positive slice checks.
    let anchor_off = if needle == NEEDLE_TOKEN_COUNT {
        3 // 'k'
    } else if needle == NEEDLE_TURN_CONTEXT {
        11 // 'x'
    } else if needle[0] == b'"' && nlen > 2 {
        nlen - 2
    } else {
        0
    };
    let anchor = needle[anchor_off];
    let last_start = haystack.len() - nlen;
    let mut start = 0usize;
    while start <= last_start {
        let slice = &haystack[start + anchor_off..=last_start + anchor_off];
        if let Some(rel) = slice.iter().position(|&b| b == anchor) {
            let pos = start + rel;
            if &haystack[pos..pos + nlen] == needle {
                return Some(pos);
            }
            start = pos + 1;
        } else {
            return None;
        }
    }
    None
}

// Howard Hinnant civil-to-days algorithm (UTC epoch days since 1970-01-01)
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = m as i64 + if m > 2 { -3 } else { 9 };
    let doy = (153 * mp as u64 + 2) / 5 + d as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn parse_digits(b: &[u8]) -> Option<u32> {
    let mut v = 0u32;
    for &ch in b {
        if !ch.is_ascii_digit() {
            return None;
        }
        v = v.checked_mul(10)?.checked_add((ch - b'0') as u32)?;
    }
    Some(v)
}

fn parse_iso_timestamp_ms(s: &str) -> Option<i64> {
    let t = s.trim();
    if let Ok(num) = t.parse::<f64>() {
        if num.is_finite() && num > 0.0 {
            return Some(if num > 1e12 {
                num.round() as i64
            } else {
                (num * 1000.0).round() as i64
            });
        }
    }
    let b = t.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let year = parse_digits(&b[0..4])? as i64;
    let month = parse_digits(&b[5..7])?;
    let day = parse_digits(&b[8..10])?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (mut hour, mut min, mut sec, mut ms) = (0i64, 0i64, 0i64, 0i64);
    let mut idx = 10usize;
    if idx < b.len() && (b[idx] == b'T' || b[idx] == b't' || b[idx] == b' ') {
        idx += 1;
        if idx + 5 > b.len() || b[idx + 2] != b':' {
            return None;
        }
        hour = parse_digits(&b[idx..idx + 2])? as i64;
        min = parse_digits(&b[idx + 3..idx + 5])? as i64;
        idx += 5;
        if idx < b.len() && b[idx] == b':' {
            if idx + 3 > b.len() {
                return None;
            }
            sec = parse_digits(&b[idx + 1..idx + 3])? as i64;
            idx += 3;
            if idx < b.len() && b[idx] == b'.' {
                idx += 1;
                let mut scale = 100i64;
                while idx < b.len() && b[idx].is_ascii_digit() {
                    if scale > 0 {
                        ms += (b[idx] - b'0') as i64 * scale;
                        scale /= 10;
                    }
                    idx += 1;
                }
            }
        }
    }
    let mut offset_ms = 0i64;
    if idx < b.len() {
        match b[idx] {
            b'Z' | b'z' => {}
            b'+' | b'-' => {
                let sign = if b[idx] == b'+' { 1i64 } else { -1i64 };
                idx += 1;
                if idx + 2 <= b.len() {
                    let oh = parse_digits(&b[idx..idx + 2])? as i64;
                    idx += 2;
                    let om = if idx < b.len() && b[idx] == b':' {
                        idx += 1;
                        if idx + 2 <= b.len() {
                            parse_digits(&b[idx..idx + 2])? as i64
                        } else {
                            0
                        }
                    } else if idx + 2 <= b.len() {
                        parse_digits(&b[idx..idx + 2])? as i64
                    } else {
                        0
                    };
                    offset_ms = sign * (oh * 3600 + om * 60) * 1000;
                }
            }
            _ => {}
        }
    }
    let days = days_from_civil(year, month, day);
    let utc_ms = (days * 86_400 + hour * 3600 + min * 60 + sec) * 1000 + ms - offset_ms;
    Some(utc_ms)
}

fn find_timestamp_in_bytes(buf: &[u8]) -> Option<i64> {
    let needle = b"\"timestamp\"";
    let mut pos = 0usize;
    while let Some(rel) = find_bytes(&buf[pos..], needle) {
        let mut i = pos + rel + needle.len();
        while i < buf.len() && matches!(buf[i], b' ' | b'\t' | b'\r' | b'\n') {
            i += 1;
        }
        if i < buf.len() && buf[i] == b':' {
            i += 1;
            while i < buf.len() && matches!(buf[i], b' ' | b'\t' | b'\r' | b'\n') {
                i += 1;
            }
            if i < buf.len() && buf[i] == b'"' {
                i += 1;
                let start = i;
                while i < buf.len() && buf[i] != b'"' {
                    i += 1;
                }
                if i < buf.len() {
                    if let Ok(s) = std::str::from_utf8(&buf[start..i]) {
                        if let Some(ms) = parse_iso_timestamp_ms(s) {
                            return Some(ms);
                        }
                    }
                }
            }
        }
        pos += rel + needle.len();
    }
    None
}

fn pick_str_loose(line: &str, key: &str) -> Option<String> {
    let pat = format!("\"{}\"", key);
    let bytes = line.as_bytes();
    let idx = find_bytes(bytes, pat.as_bytes())?;
    let mut i = idx + pat.len();
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if bytes.get(i) != Some(&b':') {
        return None;
    }
    i += 1;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if bytes.get(i) != Some(&b'"') {
        return None;
    }
    let mut p = JsonParser { bytes, pos: i };
    p.parse_string().ok()
}

fn norm_workspace(raw: &str) -> String {
    let mut s = raw.replace('\\', "/");
    while s.ends_with('/') {
        s.pop();
    }
    let b = s.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_lowercase() && b[1] == b':' && (b.len() == 2 || b[2] == b'/') {
        let up = (b[0] as char).to_ascii_uppercase();
        s = format!("{}{}", up, &s[1..]);
    }
    s
}

// ---------------------------------------------------------------------------
// Codex domain structs & scanner
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Usage {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    reasoning: u64,
    total_tokens: u64,
}

impl Usage {
    fn from_json(v: &Json) -> Self {
        let raw_in = v.get("input_tokens").and_then(Json::as_u64).unwrap_or(0);
        let cache_read = v
            .get("cached_input_tokens")
            .and_then(Json::as_u64)
            .unwrap_or(0);
        let cache_write = v
            .get("cache_write_input_tokens")
            .and_then(Json::as_u64)
            .unwrap_or(0);
        let raw_out = v.get("output_tokens").and_then(Json::as_u64).unwrap_or(0);
        let reasoning = v
            .get("reasoning_output_tokens")
            .and_then(Json::as_u64)
            .unwrap_or(0);
        let raw_total = v
            .get("total_tokens")
            .and_then(Json::as_u64)
            .filter(|&t| t > 0)
            .unwrap_or(raw_in + cache_read + cache_write + raw_out + reasoning);
        let lhs = (raw_in + raw_out + cache_write) as i128;
        let inclusive = (lhs - raw_total as i128).abs() <= 4;
        let input = if inclusive && raw_in >= cache_read {
            raw_in - cache_read
        } else {
            raw_in
        };
        let output = if inclusive && raw_out >= reasoning {
            raw_out - reasoning
        } else {
            raw_out
        };
        Self {
            input,
            output,
            cache_read,
            cache_write,
            reasoning,
            total_tokens: input + output + cache_read + cache_write + reasoning,
        }
    }

    fn from_state_json(v: &Json) -> Option<Self> {
        if !matches!(v, Json::Obj(_)) {
            return None;
        }
        let input = v.get("input").and_then(Json::as_u64).unwrap_or(0);
        let output = v.get("output").and_then(Json::as_u64).unwrap_or(0);
        let cache_read = v.get("cacheRead").and_then(Json::as_u64).unwrap_or(0);
        let cache_write = v.get("cacheWrite").and_then(Json::as_u64).unwrap_or(0);
        let reasoning = v.get("reasoning").and_then(Json::as_u64).unwrap_or(0);
        let total_tokens = v
            .get("totalTokens")
            .and_then(Json::as_u64)
            .unwrap_or(input + output + cache_read + cache_write + reasoning);
        Some(Self {
            input,
            output,
            cache_read,
            cache_write,
            reasoning,
            total_tokens,
        })
    }

    fn same(&self, other: &Self) -> bool {
        self.total_tokens == other.total_tokens
            && self.input == other.input
            && self.output == other.output
            && self.cache_read == other.cache_read
            && self.cache_write == other.cache_write
            && self.reasoning == other.reasoning
    }
}

fn find_last_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    let last_start = haystack.len() - needle.len();
    let mut i = last_start + 1;
    while i > 0 {
        i -= 1;
        if haystack[i] == needle[0] && &haystack[i..i + needle.len()] == needle {
            return Some(i);
        }
    }
    None
}

fn find_last_turn_context_model_before(file: &mut File, start_offset: u64) -> Option<String> {
    if start_offset == 0 {
        return None;
    }
    let block_bytes = 262_144u64;
    let mut end = start_offset;
    let mut buf = vec![0u8; std::cmp::min(block_bytes, start_offset) as usize];
    for _ in 0..4 {
        if end == 0 {
            break;
        }
        let begin = end.saturating_sub(block_bytes);
        let len = (end - begin) as usize;
        if file.seek(SeekFrom::Start(begin)).is_err() {
            break;
        }
        let Ok(n) = file.read(&mut buf[..len]) else {
            break;
        };
        if n == 0 {
            break;
        }
        let chunk = &buf[..n];
        if let Some(idx) = find_last_bytes(chunk, NEEDLE_TURN_CONTEXT) {
            let line_start = chunk[..idx]
                .iter()
                .rposition(|&b| b == b'\n')
                .map(|p| p + 1)
                .unwrap_or(0);
            let line_end = chunk[idx..]
                .iter()
                .position(|&b| b == b'\n')
                .map(|p| idx + p)
                .unwrap_or(n);
            let line = String::from_utf8_lossy(&chunk[line_start..line_end]);
            let trimmed = line.trim();
            if let Ok(obj) = parse_json(trimmed) {
                if obj.get("type").and_then(Json::as_str) == Some("turn_context") {
                    if let Some(payload) = obj.get("payload") {
                        let m = payload
                            .get("model")
                            .and_then(Json::as_str)
                            .or_else(|| payload.get("model_name").and_then(Json::as_str));
                        if let Some(ms) = m {
                            let ms = ms.trim();
                            if !ms.is_empty() {
                                return Some(ms.to_string());
                            }
                        }
                    }
                }
            } else if let Some(m) =
                pick_str_loose(trimmed, "model").or_else(|| pick_str_loose(trimmed, "model_name"))
            {
                let ms = m.trim();
                if !ms.is_empty() {
                    return Some(ms.to_string());
                }
            }
        }
        end = if begin > 0 {
            std::cmp::min(end.saturating_sub(1), begin + 64)
        } else {
            0
        };
    }
    None
}

#[derive(Debug, Clone)]
struct CodexState {
    session_id: String,
    cwd: String,
    model: String,
    prev_total: Option<Usage>,
    forked: bool,
    full_scanned: bool,
    scanned_since_ms: i64,
    last_event_ms: i64,
    pending_api_done_ms: i64,
}

#[derive(Debug, Clone)]
struct Job {
    file_path: String,
    size: u64,
    mtime_ms: i64,
    byte_offset: u64,
    can_resume: bool,
    since_ms: i64,
    full_history: bool,
    state: CodexState,
}

#[derive(Debug, Clone)]
struct Bucket {
    ts_ms: i64,
    model: String,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    reasoning: u64,
    messages: u64,
    gen_ms: u64,
    timed_tokens: u64,
    timed_calls: u64,
}

struct JobResult {
    file_path: String,
    next_offset: u64,
    state: CodexState,
    buckets: Vec<Bucket>,
}

fn seek_jsonl_timestamp_offset(file: &mut File, file_size: u64, target_ms: i64) -> u64 {
    if target_ms <= 0 || file_size <= SEEK_THRESHOLD_BYTES {
        return 0;
    }
    let mut probe = vec![0u8; 16_384];
    let mut read_probe_ts = |offset: u64| -> Option<i64> {
        let mut pos = offset;
        for _ in 0..5 {
            if pos >= file_size {
                break;
            }
            let len = std::cmp::min(probe.len() as u64, file_size - pos) as usize;
            if file.seek(SeekFrom::Start(pos)).is_err() {
                return None;
            }
            let n = file.read(&mut probe[..len]).ok()?;
            if n == 0 {
                return None;
            }
            let mut start = 0usize;
            if pos > 0 {
                if let Some(nl) = probe[..n].iter().position(|&b| b == b'\n') {
                    start = nl + 1;
                } else {
                    pos += 65_536;
                    continue;
                }
            }
            if let Some(ms) = find_timestamp_in_bytes(&probe[start..n]) {
                return Some(ms);
            }
            pos += 65_536;
        }
        None
    };

    let mut lo = 0u64;
    let mut hi = file_size;
    let mut iters = 0u32;
    while hi.saturating_sub(lo) > STREAM_CHUNK_BYTES as u64 && iters < 18 {
        iters += 1;
        let mid = (lo + hi) / 2;
        let Some(ts) = read_probe_ts(mid) else {
            break;
        };
        if ts < target_ms {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    lo.saturating_sub(SEEK_BACKOFF_BYTES)
}

fn process_line(
    raw_bytes: &[u8],
    mtime_ms: i64,
    start_offset: u64,
    since_ms: i64,
    filter_before_since: bool,
    state: &mut CodexState,
    buckets: &mut HashMap<(i64, String), Bucket>,
) {
    let has_tc = find_bytes(raw_bytes, NEEDLE_TOKEN_COUNT).is_some();
    let has_rec = if has_tc {
        false
    } else {
        find_bytes(raw_bytes, NEEDLE_TOKEN_USAGE_REC).is_some()
    };
    let has_turn = if has_tc || has_rec {
        false
    } else {
        find_bytes(raw_bytes, NEEDLE_TURN_CONTEXT).is_some()
    };
    if !has_tc && !has_rec && !has_turn {
        return;
    }
    let Ok(text) = std::str::from_utf8(raw_bytes) else {
        return;
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    // Fast scalar path for token_usage_record: marks exact API completion before local tool execution
    if has_rec {
        if let Some(ty) = pick_str_loose(trimmed, "type") {
            if ty == "token_usage_record" {
                if let Some(ts_str) = pick_str_loose(trimmed, "timestamp") {
                    if let Some(ts_ms) = parse_iso_timestamp_ms(&ts_str) {
                        state.pending_api_done_ms = ts_ms;
                    }
                }
                if let Some(m) = pick_str_loose(trimmed, "model") {
                    let ms = m.trim();
                    if !ms.is_empty() {
                        state.model = ms.to_string();
                    }
                }
                return;
            }
        }
    }
    // Fast scalar path for turn_context: avoid allocating full HashMap DOM for 5-40KB context lines
    if has_turn {
        if let Some(ty) = pick_str_loose(trimmed, "type") {
            if ty == "turn_context" {
                if let Some(ts_str) = pick_str_loose(trimmed, "timestamp") {
                    if let Some(ts_ms) = parse_iso_timestamp_ms(&ts_str) {
                        state.last_event_ms = ts_ms;
                        state.pending_api_done_ms = 0;
                    }
                }
                if let Some(m) =
                    pick_str_loose(trimmed, "model").or_else(|| pick_str_loose(trimmed, "model_name"))
                {
                    let ms = m.trim();
                    if !ms.is_empty() {
                        state.model = ms.to_string();
                        return;
                    }
                }
            }
        }
    }
    let Ok(obj) = parse_json(trimmed) else {
        return;
    };
    if obj.get("type").and_then(Json::as_str) == Some("token_usage_record") {
        if let Some(ts_ms) = obj
            .get("timestamp")
            .and_then(|v| v.as_str().and_then(parse_iso_timestamp_ms).or_else(|| v.as_i64()))
        {
            state.pending_api_done_ms = ts_ms;
        }
        if let Some(ms) = obj
            .get("payload")
            .and_then(|p| p.get("model"))
            .and_then(Json::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            state.model = ms.to_string();
        }
        return;
    }
    if obj.get("type").and_then(Json::as_str) == Some("turn_context") {
        if let Some(ts_ms) = obj
            .get("timestamp")
            .and_then(|v| v.as_str().and_then(parse_iso_timestamp_ms).or_else(|| v.as_i64()))
        {
            state.last_event_ms = ts_ms;
            state.pending_api_done_ms = 0;
        }
        if let Some(payload) = obj.get("payload") {
            let m = payload
                .get("model")
                .and_then(Json::as_str)
                .or_else(|| payload.get("model_name").and_then(Json::as_str));
            if let Some(ms) = m {
                if !ms.is_empty() {
                    state.model = ms.to_string();
                }
            }
        }
        return;
    }
    let Some(payload) = obj.get("payload") else {
        return;
    };
    if payload.get("type").and_then(Json::as_str) != Some("token_count") {
        return;
    }
    let Some(info) = payload.get("info") else {
        return;
    };

    let delta = if let Some(total_json) = info.get("total_token_usage").filter(|v| matches!(v, Json::Obj(_))) {
        let cur_total = Usage::from_json(total_json);
        let d = if let Some(prev) = state.prev_total {
            if cur_total.same(&prev) {
                return;
            }
            if cur_total.total_tokens > prev.total_tokens {
                let input = cur_total.input.saturating_sub(prev.input);
                let output = cur_total.output.saturating_sub(prev.output);
                let cache_read = cur_total.cache_read.saturating_sub(prev.cache_read);
                let cache_write = cur_total.cache_write.saturating_sub(prev.cache_write);
                let reasoning = cur_total.reasoning.saturating_sub(prev.reasoning);
                Usage {
                    input,
                    output,
                    cache_read,
                    cache_write,
                    reasoning,
                    total_tokens: input + output + cache_read + cache_write + reasoning,
                }
            } else if let Some(last_json) = info.get("last_token_usage").filter(|v| matches!(v, Json::Obj(_))) {
                Usage::from_json(last_json)
            } else if cur_total.total_tokens < prev.total_tokens && !state.forked {
                cur_total
            } else {
                state.prev_total = Some(cur_total);
                return;
            }
        } else if let Some(last_json) = info.get("last_token_usage").filter(|v| matches!(v, Json::Obj(_))) {
            let ln = Usage::from_json(last_json);
            state.prev_total = Some(cur_total);
            if ln.total_tokens == 0 {
                return;
            }
            ln
        } else if start_offset == 0 && !state.forked {
            cur_total
        } else {
            state.prev_total = Some(cur_total);
            return;
        };
        state.prev_total = Some(cur_total);
        d
    } else if let Some(last_json) = info.get("last_token_usage").filter(|v| matches!(v, Json::Obj(_))) {
        Usage::from_json(last_json)
    } else {
        return;
    };

    if delta.total_tokens == 0 {
        return;
    }

    let ev_ms = obj
        .get("timestamp")
        .and_then(|v| v.as_str().and_then(parse_iso_timestamp_ms).or_else(|| v.as_i64()))
        .unwrap_or(mtime_ms);
    let prev_ev_ms = state.last_event_ms;
    let pending_api_done = state.pending_api_done_ms;
    if ev_ms > 0 {
        state.last_event_ms = ev_ms;
    }
    state.pending_api_done_ms = 0;
    if ev_ms <= 0 {
        return;
    }
    if filter_before_since && since_ms > 0 && ev_ms < since_ms {
        return;
    }
    let active_model = if state.model.is_empty() {
        "codex"
    } else {
        state.model.as_str()
    };
    let half_hour_key = ev_ms.div_euclid(1_800_000);
    let entry = buckets
        .entry((half_hour_key, active_model.to_string()))
        .or_insert_with(|| Bucket {
            ts_ms: ev_ms,
            model: active_model.to_string(),
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            messages: 0,
            gen_ms: 0,
            timed_tokens: 0,
            timed_calls: 0,
        });
    entry.input += delta.input;
    entry.output += delta.output;
    entry.cache_read += delta.cache_read;
    entry.cache_write += delta.cache_write;
    entry.reasoning += delta.reasoning;
    entry.messages += 1;
    let gen_tok = delta.output + delta.reasoning;
    let api_end_ms = if pending_api_done > prev_ev_ms && pending_api_done <= ev_ms {
        pending_api_done
    } else {
        ev_ms
    };
    if prev_ev_ms > 0 && api_end_ms > prev_ev_ms && gen_tok >= 10 {
        let dur_ms = (api_end_ms - prev_ev_ms) as u64;
        if (200..=180_000).contains(&dur_ms) && gen_tok.saturating_mul(1000) <= dur_ms.saturating_mul(2500) {
            entry.gen_ms += dur_ms;
            entry.timed_tokens += gen_tok;
            entry.timed_calls += 1;
        }
    }
}

fn process_job(job: &Job) -> JobResult {
    let mut state = job.state.clone();
    let mut buckets: HashMap<(i64, String), Bucket> = HashMap::new();
    let Ok(mut file) = File::open(&job.file_path) else {
        return JobResult {
            file_path: job.file_path.clone(),
            next_offset: job.byte_offset,
            state,
            buckets: Vec::new(),
        };
    };
    let file_size = file.metadata().map(|m| m.len()).unwrap_or(job.size);

    if !job.can_resume && state.cwd.is_empty() && file_size > 0 {
        let h_len = std::cmp::min(131_072u64, file_size) as usize;
        let mut h_buf = vec![0u8; h_len];
        if let Ok(n) = file.read(&mut h_buf) {
            if n > 0 {
                let head_text = String::from_utf8_lossy(&h_buf[..n]);
                let mut lines = head_text.split('\n');
                let first_line = lines.next().unwrap_or("").trim_end_matches('\r');
                if let Ok(obj) = parse_json(first_line) {
                    if let Some(payload) = obj.get("payload") {
                        if let Some(id) = payload.get("id").and_then(Json::as_str) {
                            if !id.is_empty() {
                                state.session_id = id.to_string();
                            }
                        }
                        if let Some(cwd) = payload.get("cwd").and_then(Json::as_str) {
                            if !cwd.is_empty() {
                                state.cwd = norm_workspace(cwd);
                            }
                        }
                        if let Some(m) = payload.get("model").and_then(Json::as_str) {
                            if !m.is_empty() {
                                state.model = m.to_string();
                            }
                        }
                        if let Some(fid) = payload.get("forked_from_id").and_then(Json::as_str) {
                            if !fid.is_empty() {
                                state.forked = true;
                            }
                        }
                    }
                } else {
                    if let Some(id) = pick_str_loose(first_line, "id") {
                        if !id.is_empty() {
                            state.session_id = id;
                        }
                    }
                    if let Some(cwd) = pick_str_loose(first_line, "cwd") {
                        if !cwd.is_empty() {
                            state.cwd = norm_workspace(&cwd);
                        }
                    }
                    if first_line.contains("\"forked_from_id\"") {
                        state.forked = true;
                    }
                }
                if state.model == "codex" || state.model.is_empty() {
                    for hl in lines {
                        let hl = hl.trim_end_matches('\r');
                        if !hl.contains("\"turn_context\"") {
                            continue;
                        }
                        if let Ok(tc) = parse_json(hl) {
                            if let Some(payload) = tc.get("payload") {
                                let m = payload
                                    .get("model")
                                    .and_then(Json::as_str)
                                    .or_else(|| payload.get("model_name").and_then(Json::as_str));
                                if let Some(ms) = m {
                                    let ms = ms.trim();
                                    if !ms.is_empty() {
                                        state.model = ms.to_string();
                                        break;
                                    }
                                }
                            }
                        } else if let Some(m) =
                            pick_str_loose(hl, "model").or_else(|| pick_str_loose(hl, "model_name"))
                        {
                            let ms = m.trim();
                            if !ms.is_empty() {
                                state.model = ms.to_string();
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    let start_offset = if job.can_resume {
        job.byte_offset
    } else if job.since_ms > 0 && !job.full_history {
        seek_jsonl_timestamp_offset(&mut file, file_size, job.since_ms)
    } else {
        0
    };
    if start_offset == 0 {
        state.full_scanned = true;
        state.scanned_since_ms = 0;
    } else if !job.can_resume {
        state.full_scanned = false;
        state.scanned_since_ms = job.since_ms;
        if let Some(prev_model) = find_last_turn_context_model_before(&mut file, start_offset) {
            state.model = prev_model;
        }
    }

    let filter_before_since = !job.can_resume && start_offset > 0 && job.since_ms > 0;
    let mut pos = start_offset;
    let mut last_complete_end = pos;
    let mut skip_first = !job.can_resume && start_offset > 0;
    let mut chunk = vec![0u8; STREAM_CHUNK_BYTES];
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut oversized = false;

    if file.seek(SeekFrom::Start(pos)).is_ok() {
        while pos < file_size {
            let read_start = pos;
            let to_read = std::cmp::min(chunk.len() as u64, file_size - pos) as usize;
            let Ok(bytes_read) = file.read(&mut chunk[..to_read]) else {
                break;
            };
            if bytes_read == 0 {
                break;
            }
            pos += bytes_read as u64;

            let mut cursor = 0usize;
            if skip_first {
                if let Some(nl) = chunk[..bytes_read].iter().position(|&b| b == b'\n') {
                    cursor = nl + 1;
                    last_complete_end = read_start + nl as u64 + 1;
                    skip_first = false;
                } else {
                    continue;
                }
            }

            while cursor < bytes_read {
                if let Some(nl) = chunk[cursor..bytes_read].iter().position(|&b| b == b'\n') {
                    let line_end = cursor + nl;
                    let seg = &chunk[cursor..line_end];
                    if !oversized && line_buf.is_empty() {
                        if seg.len() <= MAX_LINE_BYTES {
                            process_line(seg, job.mtime_ms, start_offset, job.since_ms, filter_before_since, &mut state, &mut buckets);
                        }
                    } else if !oversized && line_buf.len() + seg.len() <= MAX_LINE_BYTES {
                        line_buf.extend_from_slice(seg);
                        process_line(
                            &line_buf,
                            job.mtime_ms,
                            start_offset,
                            job.since_ms,
                            filter_before_since,
                            &mut state,
                            &mut buckets,
                        );
                    }
                    line_buf.clear();
                    oversized = false;
                    last_complete_end = read_start + line_end as u64 + 1;
                    cursor = line_end + 1;
                } else {
                    let seg = &chunk[cursor..bytes_read];
                    if !oversized {
                        if line_buf.len() + seg.len() <= MAX_LINE_BYTES {
                            line_buf.extend_from_slice(seg);
                        } else {
                            oversized = true;
                            line_buf.clear();
                        }
                    }
                    break;
                }
            }
        }
    }

    // Handle trailing EOF line without newline only if it is complete valid JSON
    if !skip_first && !oversized && !line_buf.is_empty() {
        if let Ok(s) = std::str::from_utf8(&line_buf) {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                last_complete_end = pos;
            } else if parse_json(trimmed).is_ok() {
                process_line(&line_buf, job.mtime_ms, start_offset, job.since_ms, filter_before_since, &mut state, &mut buckets);
                last_complete_end = pos;
            }
        }
    }

    JobResult {
        file_path: job.file_path.clone(),
        next_offset: last_complete_end,
        state,
        buckets: buckets.into_values().collect(),
    }
}

fn parse_jobs(input: &str) -> Result<Vec<Job>, String> {
    let root = parse_json(input).map_err(|_| "invalid input JSON".to_string())?;
    let arr = root.as_arr().ok_or_else(|| "expected JSON array".to_string())?;
    let mut jobs = Vec::with_capacity(arr.len());
    for item in arr {
        let file_path = item
            .get("filePath")
            .and_then(Json::as_str)
            .ok_or_else(|| "missing filePath".to_string())?
            .to_string();
        let size = item.get("size").and_then(Json::as_u64).unwrap_or(0);
        let mtime_ms = item.get("mtimeMs").and_then(Json::as_i64).unwrap_or(0);
        let byte_offset = item.get("byteOffset").and_then(Json::as_u64).unwrap_or(0);
        let can_resume = item.get("canResume").and_then(Json::as_bool).unwrap_or(false);
        let since_ms = item.get("sinceMs").and_then(Json::as_i64).unwrap_or(0);
        let full_history = item
            .get("fullHistory")
            .and_then(Json::as_bool)
            .unwrap_or(false);
        let st_obj = item.get("state");
        let state = CodexState {
            session_id: st_obj
                .and_then(|s| s.get("sessionId"))
                .and_then(Json::as_str)
                .unwrap_or("")
                .to_string(),
            cwd: st_obj
                .and_then(|s| s.get("cwd"))
                .and_then(Json::as_str)
                .unwrap_or("")
                .to_string(),
            model: st_obj
                .and_then(|s| s.get("model"))
                .and_then(Json::as_str)
                .unwrap_or("codex")
                .to_string(),
            prev_total: st_obj
                .and_then(|s| s.get("prevTotal"))
                .and_then(Usage::from_state_json),
            forked: st_obj
                .and_then(|s| s.get("forked"))
                .and_then(Json::as_bool)
                .unwrap_or(false),
            full_scanned: st_obj
                .and_then(|s| s.get("fullScanned"))
                .and_then(Json::as_bool)
                .unwrap_or(false),
            scanned_since_ms: st_obj
                .and_then(|s| s.get("scannedSinceMs"))
                .and_then(Json::as_i64)
                .unwrap_or(0),
            last_event_ms: st_obj
                .and_then(|s| s.get("lastEventMs"))
                .and_then(Json::as_i64)
                .unwrap_or(0),
            pending_api_done_ms: st_obj
                .and_then(|s| s.get("pendingApiDoneMs"))
                .and_then(Json::as_i64)
                .unwrap_or(0),
        };
        jobs.push(Job {
            file_path,
            size,
            mtime_ms,
            byte_offset,
            can_resume,
            since_ms,
            full_history,
            state,
        });
    }
    Ok(jobs)
}

fn serialize_results(results: &[JobResult]) -> String {
    let mut out = String::with_capacity(results.len() * 256 + 2);
    out.push('[');
    for (i, r) in results.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"filePath\":");
        push_json_str(&mut out, &r.file_path);
        out.push_str(&format!(",\"nextOffset\":{},\"state\":{{\"sessionId\":", r.next_offset));
        push_json_str(&mut out, &r.state.session_id);
        out.push_str(",\"cwd\":");
        push_json_str(&mut out, &r.state.cwd);
        out.push_str(",\"model\":");
        push_json_str(&mut out, &r.state.model);
        out.push_str(&format!(
            ",\"forked\":{},\"fullScanned\":{},\"scannedSinceMs\":{},\"lastEventMs\":{},\"pendingApiDoneMs\":{},\"prevTotal\":",
            if r.state.forked { "true" } else { "false" },
            if r.state.full_scanned { "true" } else { "false" },
            r.state.scanned_since_ms,
            r.state.last_event_ms,
            r.state.pending_api_done_ms
        ));
        if let Some(pt) = r.state.prev_total {
            out.push_str(&format!(
                "{{\"input\":{},\"output\":{},\"cacheRead\":{},\"cacheWrite\":{},\"reasoning\":{},\"totalTokens\":{}}}",
                pt.input, pt.output, pt.cache_read, pt.cache_write, pt.reasoning, pt.total_tokens
            ));
        } else {
            out.push_str("null");
        }
        out.push_str("},\"buckets\":[");
        for (bi, b) in r.buckets.iter().enumerate() {
            if bi > 0 {
                out.push(',');
            }
            out.push_str(&format!("{{\"tsMs\":{},\"model\":", b.ts_ms));
            push_json_str(&mut out, &b.model);
            out.push_str(&format!(
                ",\"input\":{},\"output\":{},\"cacheRead\":{},\"cacheWrite\":{},\"reasoning\":{},\"messages\":{},\"genMs\":{},\"timedTokens\":{},\"timedCalls\":{}}}",
                b.input, b.output, b.cache_read, b.cache_write, b.reasoning, b.messages, b.gen_ms, b.timed_tokens, b.timed_calls
            ));
        }
        out.push_str("]}");
    }
    out.push(']');
    out
}

fn main() {
    let mut input = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut input) {
        eprintln!("stdin read error: {}", e);
        std::process::exit(1);
    }
    let jobs = match parse_jobs(&input) {
        Ok(j) => j,
        Err(e) => {
            eprintln!("parse error: {}", e);
            std::process::exit(1);
        }
    };
    if jobs.is_empty() {
        let _ = io::stdout().write_all(b"[]");
        return;
    }

    let n_threads = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(jobs.len())
        .max(1);
    let next_idx = AtomicUsize::new(0);
    let slots: Vec<std::sync::Mutex<Option<JobResult>>> =
        (0..jobs.len()).map(|_| std::sync::Mutex::new(None)).collect();

    thread::scope(|s| {
        for _ in 0..n_threads {
            s.spawn(|| loop {
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                if idx >= jobs.len() {
                    break;
                }
                let res = process_job(&jobs[idx]);
                *slots[idx].lock().unwrap() = Some(res);
            });
        }
    });

    let results: Vec<JobResult> = slots
        .into_iter()
        .filter_map(|m| m.into_inner().ok().flatten())
        .collect();
    let json = serialize_results(&results);
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    let _ = handle.write_all(json.as_bytes());
    let _ = handle.flush();
}
