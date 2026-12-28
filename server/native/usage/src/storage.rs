//! Immutable CSV partitions and bounded, reconstructible report snapshots.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use flate2::{read::DeflateDecoder, write::DeflateEncoder, Compression};
use napi_derive::napi;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};
fn error(e: impl std::fmt::Display) -> napi::Error {
    napi::Error::from_reason(e.to_string())
}
fn read_file(path: &Path) -> Result<File> {
    let f = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    ensure!(f.metadata()?.is_file(), "Invalid usage file");
    Ok(f)
}
fn replace(path: &Path, temp: &Path, data: &[u8], sync_dir: bool) -> Result<()> {
    let mut f = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(temp)?;
    let result = (|| {
        f.write_all(data)?;
        f.sync_all()?;
        fs::rename(temp, path)?;
        if sync_dir {
            File::open(path.parent().context("directory")?)?.sync_all()?
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}
#[napi]
pub fn write_atomic(path: String, temp: String, body: String) -> napi::Result<()> {
    replace(Path::new(&path), Path::new(&temp), body.as_bytes(), true).map_err(error)
}

#[napi]
pub fn read_csv(path: String) -> napi::Result<String> {
    let mut body = String::new();
    read_file(Path::new(&path))
        .map_err(error)?
        .read_to_string(&mut body)
        .map_err(error)?;
    if !path.ends_with(&format!("{:x}.csv", Sha256::digest(body.as_bytes()))) {
        return Err(error("Usage CSV checksum mismatch"));
    }
    super::decode_rows(body)
}

// A matching filename alone cannot establish that a new partition is
// append-only. Check both the prefix and the entire new file on the same fd.
#[napi]
pub fn read_csv_tail(path: String, base: String, offset: u32) -> napi::Result<Option<String>> {
    let mut body = Vec::new();
    read_file(Path::new(&path))
        .map_err(error)?
        .read_to_end(&mut body)
        .map_err(error)?;
    let n = offset as usize;
    if n == 0 || body.get(n - 1) != Some(&b'\n') {
        return Ok(None);
    }
    let mut hash = Sha256::new();
    hash.update(&body[..n]);
    if !base.ends_with(&format!("{:x}.csv", hash.clone().finalize())) {
        return Ok(None);
    }
    hash.update(&body[n..]);
    if !path.ends_with(&format!("{:x}.csv", hash.finalize())) {
        return Err(error("Usage CSV checksum mismatch"));
    }
    // Leave the line break in place as the decoder's empty header.
    let tail = String::from_utf8(body.split_off(n - 1)).map_err(error)?;
    super::decode_rows(tail).map(Some)
}

// Stage all changes before committing the manifest. A bounded set of concurrent
// syncs lets the filesystem combine data barriers on the same block device.
#[napi]
pub fn stage_csv(
    root: String,
    temp: String,
    prefix: String,
    base: Option<String>,
    body: String,
) -> napi::Result<String> {
    let dir = Path::new(&root);
    let temp = dir.join(temp);
    let mut f = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temp)
        .map_err(error)?;
    let result = (|| -> Result<String> {
        let mut sha = Sha256::new();
        if let Some(name) = base {
            let mut src = read_file(&dir.join(&name))?;
            let mut block = [0u8; 65536];
            loop {
                let n = src.read(&mut block)?;
                if n == 0 {
                    break;
                }
                sha.update(&block[..n]);
                f.write_all(&block[..n])?
            }
            ensure!(
                name.ends_with(&format!("{:x}.csv", sha.clone().finalize())),
                "Usage CSV checksum mismatch"
            );
        }
        sha.update(body.as_bytes());
        let name = format!("{}{:x}.csv", prefix, sha.finalize());
        let path = dir.join(&name);
        f.write_all(body.as_bytes())?;
        // Preserve inode and ctime when an immutable file is unchanged.
        if path.exists()
            && read_file(&path).is_ok_and(|mut old| {
                let mut h = Sha256::new();
                std::io::copy(&mut old, &mut h).is_ok()
                    && name.ends_with(&format!("{:x}.csv", h.finalize()))
            })
        {
            fs::remove_file(&temp)?
        } else {
            fs::rename(&temp, path)?
        }
        Ok(name)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result.map_err(error)
}
fn sync_batch(files: &[File]) -> Result<()> {
    std::thread::scope(|scope| -> Result<()> {
        let handles: Vec<_> = files.iter().map(|f| scope.spawn(|| f.sync_all())).collect();
        for job in handles {
            job.join()
                .map_err(|_| anyhow::anyhow!("Usage sync failed"))??;
        }
        Ok(())
    })
}

#[napi]
pub fn commit_csv(
    root: String,
    files: Vec<String>,
    temp: String,
    manifest: String,
) -> napi::Result<()> {
    let dir = Path::new(&root);
    (|| -> Result<()> {
        let directory = File::open(dir)?;
        let current = dir.join("manifest.json");
        let prior = dir.join("manifest.previous.json");
        let stage = dir.join(&temp);
        let mut next = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&stage)?;
        // The manifest is still private. Submit its data with the partitions,
        // so they share the same journal flush. The final rename remains last.
        let result = (|| -> Result<()> {
            next.write_all(manifest.as_bytes())?;
            let mut pending = vec![next];
            for file in &files {
                pending.push(read_file(&dir.join(file))?);
                if pending.len() == 4 {
                    sync_batch(&pending)?;
                    pending.clear();
                }
            }
            if !pending.is_empty() {
                sync_batch(&pending)?;
            }
            if current.exists() {
                ensure!(current.symlink_metadata()?.is_file(), "Invalid manifest");
                let link = dir.join(format!("{temp}.prior"));
                fs::hard_link(&current, &link)?;
                let moved = fs::rename(&link, &prior);
                // rename of links to the same inode is a no-op after a retry.
                let _ = fs::remove_file(&link);
                moved?;
            }
            directory.sync_all()?;
            fs::rename(&stage, &current)?;
            directory.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&stage);
        }
        result
    })()
    .map_err(error)
}

fn compress(data: &[u8]) -> Result<Vec<u8>> {
    let mut writer = DeflateEncoder::new(Vec::new(), Compression::fast());
    writer.write_all(data)?;
    Ok(writer.finish()?)
}
#[napi]
pub fn pack_block(text: String) -> napi::Result<String> {
    super::cache::reuse(0, 0, &text, || {
        Ok(B64.encode(compress(text.as_bytes()).map_err(error)?))
    })
}

// The trailing index references compressed blocks in this file only. It is a
// disposable cache: torn tails are discarded, never interpreted as a ledger.
const MAGIC: &[u8] = b"OCTO-R1\n";
const LIMIT: usize = 128 * 1024 * 1024;
fn index(data: &[u8]) -> Result<(usize, Vec<(usize, usize)>)> {
    ensure!(
        data.starts_with(MAGIC) && data.ends_with(MAGIC) && data.len() >= 20,
        "Report header"
    );
    let end = data.len() - 12;
    let n = u32::from_le_bytes(data[end..end + 4].try_into()?) as usize;
    ensure!(n <= 65536 && n * 8 + 8 <= end, "Report index");
    let start = end - n * 8;
    let mut blocks = vec![];
    for item in data[start..end].chunks_exact(8) {
        let offset = u32::from_le_bytes(item[..4].try_into()?) as usize;
        let len = u32::from_le_bytes(item[4..].try_into()?) as usize;
        ensure!(
            offset >= 8 && offset + len <= start && len > 32,
            "Report block"
        );
        blocks.push((offset, len))
    }
    Ok((start, blocks))
}
fn load(path: &Path) -> Result<Vec<u8>> {
    let mut file = read_file(path)?;
    ensure!(file.metadata()?.len() <= LIMIT as u64, "Report limit");
    let mut data = vec![];
    Read::by_ref(&mut file)
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut data)?;
    ensure!(data.len() <= LIMIT, "Report limit");
    Ok(data)
}
#[napi]
pub fn read_snapshot(path: String) -> napi::Result<String> {
    (|| -> Result<String> {
        let data = load(Path::new(&path))?;
        if !data.starts_with(MAGIC) {
            return Ok(String::from_utf8(data)?);
        }
        let (_, blocks) = index(&data)?;
        let mut text = vec![];
        for (pos, len) in blocks {
            let start = text.len();
            DeflateDecoder::new(&data[pos + 32..pos + len])
                .take((LIMIT + 1 - text.len()) as u64)
                .read_to_end(&mut text)?;
            ensure!(text.len() <= LIMIT, "Report limit");
            ensure!(
                Sha256::digest(&text[start..]).as_slice() == &data[pos..pos + 32],
                "Report block checksum"
            );
        }
        Ok(String::from_utf8(text)?)
    })()
    .map_err(error)
}
// Content-defined boundaries resynchronize after inserted rows. Bound the
// work per block and avoid retaining decoded historical snapshots in memory.
fn chunks(mut raw: &[u8]) -> Vec<&[u8]> {
    let mut result = vec![];
    while !raw.is_empty() {
        let mut n = raw.len().min(65536);
        let mut state = 0u32;
        for (i, b) in raw[..n].iter().enumerate().skip(4096) {
            state = state.wrapping_shl(1).wrapping_add(
                (*b as u32 + 1)
                    .wrapping_mul(0x9e3779b9)
                    .rotate_left(*b as u32),
            );
            if state & 8191 == 0 {
                n = i + 1;
                break;
            }
        }
        result.push(&raw[..n]);
        raw = &raw[n..];
    }
    result
}
#[napi]
pub fn write_snapshot(path: String, temp: String, text: String, budget: u32) -> napi::Result<u32> {
    (|| -> Result<u32> {
        let path = Path::new(&path);
        let budget = (budget as usize).min(LIMIT);
        ensure!(text.len() <= LIMIT, "Report limit");
        let old = load(path).unwrap_or_default();
        let mut existing = HashMap::new();
        if let Ok((_, blocks)) = index(&old) {
            for (start, size) in blocks {
                if size > 32 {
                    existing.insert(&old[start..start + 32], (start, size));
                }
            }
        }
        let parts = chunks(text.as_bytes());
        let mut next = vec![];
        let mut size = 20 + parts.len() * 8;
        let mut delta = 12 + parts.len() * 8;
        for part in parts {
            let hash = Sha256::digest(part);
            // Block payload includes the digest in the indexable frame, so unchanged
            // pages need neither recompression nor a second copy.
            let prior = existing.get(hash.as_slice()).copied();
            let frame = if prior.is_none() {
                let mut v = hash.to_vec();
                v.extend(compress(part)?);
                delta += v.len();
                v
            } else {
                vec![]
            };
            size += prior.map_or(frame.len(), |(_, n)| n);
            next.push((prior, frame));
        }
        ensure!(size <= budget, "Report budget");
        let append = !existing.is_empty() && old.len() + delta <= budget.min(size * 2);
        let base = if append { old.len() } else { 0 };
        let mut data = if append { vec![] } else { MAGIC.to_vec() };
        let mut table = vec![];
        for (prior, frame) in next {
            let (offset, len) = match prior {
                Some(pair) if append => pair,
                Some((i, n)) => {
                    let pos = data.len();
                    data.extend_from_slice(&old[i..i + n]);
                    (pos, n)
                }
                None => {
                    let pos = base + data.len();
                    data.extend(frame);
                    (pos, base + data.len() - pos)
                }
            };
            table.extend((offset as u32).to_le_bytes());
            table.extend((len as u32).to_le_bytes());
        }
        let count = (table.len() / 8) as u32;
        data.extend(table);
        data.extend(count.to_le_bytes());
        data.extend(MAGIC);
        if append {
            let mut f = OpenOptions::new()
                .append(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(path)?;
            ensure!(f.metadata()?.len() as usize == base, "Snapshot changed");
            f.write_all(&data)?;
            f.sync_data()?;
        } else {
            replace(path, Path::new(&temp), &data, true)?
        }
        Ok((base + data.len()) as u32)
    })()
    .map_err(error)
}
