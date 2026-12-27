// Only return byte ranges. Agent-specific decoding and authorization stay in Node.
use memchr::{memchr, memmem, memrchr};
use napi::bindgen_prelude::{BufferSlice, Uint32Array};
use napi_derive::napi;

const KEY: &[u8] = b"\"type\"";
const MAX_PAIRS: usize = 131_072;

fn skip_spaces(mut input: &[u8]) -> &[u8] {
    while matches!(input.first(), Some(b' ' | b'\t' | b'\r' | 11 | 12)) {
        input = &input[1..];
    }
    input
}

// A non-ASCII space may match the JavaScript whitespace class. Keep ambiguous
// lines for the adapter instead of trying to implement Unicode decoding here.
fn candidate(input: &[u8], types: &[String]) -> bool {
    let after_key = skip_spaces(input);
    let Some(rest) = after_key.strip_prefix(b":") else {
        return after_key.first().is_some_and(|b| !b.is_ascii());
    };
    let value = skip_spaces(rest);
    let Some(name) = value.strip_prefix(b"\"") else {
        return value.first().is_some_and(|b| !b.is_ascii());
    };
    types
        .iter()
        .any(|t| name.starts_with(t.as_bytes()) && name.get(t.len()) == Some(&b'"'))
}

fn scan(data: &[u8], partial: bool, types: &[String], limit: usize) -> Option<Vec<u32>> {
    if data.len() > 128 * 1024 * 1024 || types.len() > 32 || types.iter().any(|s| s.len() > 64) {
        return None;
    }
    let finder = memmem::Finder::new(KEY);
    let mut ranges = Vec::new();
    let mut start = if partial {
        memchr(b'\n', data).map_or(data.len(), |i| i + 1)
    } else {
        0
    };
    let mut pos = start;
    while let Some(idx) = finder.find(&data[pos..]) {
        let key = pos + idx;
        // Advance only one byte past a rejected start, including in malformed JSON.
        pos = key + 1;
        if !candidate(&data[key + KEY.len()..], types) {
            continue;
        }
        if ranges.len() / 2 >= limit.min(MAX_PAIRS) {
            return None;
        }
        let left = memrchr(b'\n', &data[start..key]).map_or(start, |i| start + i + 1);
        let right = memchr(b'\n', &data[key..]).map_or(data.len(), |i| key + i);
        ranges.extend([left as u32, right as u32]);
        start = (right + 1).min(data.len());
        pos = start;
    }
    Some(ranges)
}

#[napi]
pub fn scan_v1(
    data: BufferSlice<'_>,
    partial: bool,
    types: Vec<String>,
    limit: u32,
) -> Option<Uint32Array> {
    scan(&data, partial, &types, limit as usize).map(Uint32Array::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_only_complete_ranges_or_a_limit_signal() {
        let types = vec!["text".to_owned()];
        let data = b"\"type\":\"text\"\nnoise\n{\"type\":\"other\",\"nested\":{\"type\" : \"text\"}}\r\n\"type\":\"text\"";
        let pairs = scan(data, true, &types, 2).unwrap();
        assert_eq!(pairs.len(), 4);
        assert_eq!(pairs[0], 20);
        assert_eq!(pairs[3] as usize, data.len());
        assert_eq!(scan(data, false, &types, 2), None);
        assert_eq!(scan(b"\xff", true, &types, 0), Some(vec![]));
    }
}
