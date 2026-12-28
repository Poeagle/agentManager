mod cache;
mod ledger;
mod periods;
mod ranking;
#[cfg(unix)]
mod storage;
use napi::{Error, Result};
use napi_derive::napi;

// Input is JSON.stringify(rows). Preserve each cell's exact JSON spelling,
// including large integers, escape sequences and object key order.
#[napi]
pub fn encode_rows(json: String) -> Result<String> {
    let mut out = Vec::with_capacity(json.len());
    let mut depth = 0usize;
    let mut string = false;
    let mut escape = false;
    for byte in json.bytes() {
        if string {
            if escape {
                escape = false;
            } else if byte == b'\\' {
                escape = true;
            } else if byte == b'"' {
                string = false;
            }
        } else {
            match byte {
                b'"' => string = true,
                b'[' | b'{' => {
                    depth += 1;
                    if depth <= 2 {
                        if depth == 2 {
                            out.push(b'"');
                        }
                        continue;
                    }
                }
                b']' | b'}' => {
                    depth = depth
                        .checked_sub(1)
                        .ok_or_else(|| Error::from_reason("Bad JSON"))?;
                    if depth < 2 {
                        if depth == 1 {
                            out.extend_from_slice(b"\"\n");
                        }
                        continue;
                    }
                }
                b',' if depth == 2 => {
                    out.extend_from_slice(b"\",\"");
                    continue;
                }
                b',' if depth == 1 => continue,
                _ => {}
            }
        }
        if byte == b'"' {
            out.push(byte);
        }
        out.push(byte);
    }
    String::from_utf8(out).map_err(|_| Error::from_reason("Invalid UTF-8"))
}

// Strip only CSV framing. V8 parses the resulting JSON in one pass.
#[napi]
pub fn decode_rows(text: String) -> Result<String> {
    let invalid = || Error::from_reason("Invalid CSV");
    let bytes = text.as_bytes();
    let mut i = bytes.iter().position(|b| *b == b'\n').ok_or_else(invalid)? + 1;
    let mut out = Vec::with_capacity(bytes.len());
    out.push(b'[');
    while i < bytes.len() {
        if out.len() > 1 {
            out.push(b',');
        }
        out.push(b'[');
        loop {
            if bytes.get(i) != Some(&b'"') {
                return Err(invalid());
            }
            i += 1;
            loop {
                let b = *bytes.get(i).ok_or_else(invalid)?;
                i += 1;
                if b == b'\n' {
                    return Err(invalid());
                }
                if b == b'"' {
                    if bytes.get(i) != Some(&b'"') {
                        break;
                    }
                    i += 1;
                }
                out.push(b);
            }
            match bytes.get(i) {
                Some(b',') => {
                    out.push(b',');
                    i += 1;
                }
                Some(b'\n') => {
                    out.push(b']');
                    i += 1;
                    break;
                }
                _ => return Err(invalid()),
            }
        }
    }
    out.push(b']');
    String::from_utf8(out).map_err(|_| invalid())
}
