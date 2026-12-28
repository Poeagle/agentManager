//! Immutable projections only. A worker owns its budget and drops it on exit.
use indexmap::IndexMap;
use napi::Result;
use sha2::{Digest, Sha256};
use std::cell::RefCell;

#[derive(Default)]
struct Cache {
    entries: IndexMap<[u8; 32], String>,
    bytes: usize,
}
thread_local! {static CACHE:RefCell<Cache>=RefCell::new(Cache::default());}
pub fn reuse(
    kind: u8,
    limit: u32,
    text: &str,
    compute: impl FnOnce() -> Result<String>,
) -> Result<String> {
    let key: [u8; 32] = Sha256::new()
        .chain_update([kind])
        .chain_update(limit.to_le_bytes())
        .chain_update(text)
        .finalize()
        .into();
    CACHE.with(|cell| {
        let mut cache = cell.borrow_mut();
        if let Some(value) = cache.entries.swap_remove(&key) {
            let out = value.clone();
            cache.entries.insert(key, value);
            return Ok(out);
        }
        let out = compute()?;
        if out.len() <= 1024 * 1024 {
            while cache.bytes + out.len() > 16 * 1024 * 1024 || cache.entries.len() >= 4096 {
                if let Some((_, v)) = cache.entries.shift_remove_index(0) {
                    cache.bytes -= v.len()
                } else {
                    break;
                }
            }
            cache.bytes += out.len();
            cache.entries.insert(key, out.clone());
        }
        Ok(out)
    })
}
