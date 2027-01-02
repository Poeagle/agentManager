//! Account-scoped JSONL reader. One request per line, no shared accounting state.
mod watch;
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::{DateTime, FixedOffset, NaiveDate, Utc};
use chrono_tz::Tz;
use flate2::read::ZlibDecoder;
use indexmap::IndexMap;
use regex::{bytes::Regex as BytesRegex, Regex};
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, Metadata, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::LazyLock,
};
const FIELDS: [&str; 5] = [
    "input_tokens",
    "cached_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
];
const EVENT_LIMIT: usize = 500_000;
const MIB: usize = 1024 * 1024;
static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([0-9a-fA-F-]{36})\.jsonl$").unwrap());
static KIND: LazyLock<BytesRegex> =
    LazyLock::new(|| BytesRegex::new(r#""type"\s*:\s*"([^"\\]+)""#).unwrap());
fn yes(x: &V) -> bool {
    x == true
}
fn string(x: &V) -> &str {
    x.as_str().unwrap_or("")
}
fn clip(x: &V, n: usize) -> V {
    x.as_str()
        .map(|v| V::String(v.chars().take(n).collect()))
        .unwrap_or_default()
}
fn stamp(x: &V) -> Result<DateTime<FixedOffset>> {
    Ok(DateTime::parse_from_rfc3339(string(x))?)
}
fn hash(x: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(x))
}
// Existing identities use sorted JSON keys and ASCII escapes, including surrogate pairs.
fn canonical(x: &V) -> String {
    let raw = x.to_string();
    if raw.bytes().all(|b| b < 127) {
        return raw;
    }
    let mut out = String::new();
    for c in raw.encode_utf16() {
        if c < 127 {
            out.push(c as u8 as char)
        } else {
            out.push_str(&format!("\\u{c:04x}"))
        }
    }
    out
}
fn key(x: V) -> String {
    hash(canonical(&x))
}
fn tokens(x: &V) -> V {
    let mut t = json!({});
    for k in FIELDS {
        t[k] = json!(x[k].as_u64().filter(|n| *n <= 1_000_000_000_000_000));
    }
    if let Some(n) = x["cache_write_input_tokens"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 1_000_000_000_000_000)
    {
        t["cache_write_input_tokens"] = n.into();
    }
    t
}
fn open(p: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(p)?)
}
fn times(m: &Metadata) -> [String; 2] {
    [
        (m.mtime() as i128 * 1_000_000_000 + m.mtime_nsec() as i128).to_string(),
        (m.ctime() as i128 * 1_000_000_000 + m.ctime_nsec() as i128).to_string(),
    ]
}
#[derive(Clone)]
struct Source {
    path: PathBuf,
    id: String,
    meta: Metadata,
    mtime: String,
    ctime: String,
}
impl Source {
    fn same(&self, f: &File) -> Result<bool> {
        let m = f.metadata()?;
        Ok(m.is_file()
            && m.len() == self.meta.len()
            && m.dev() == self.meta.dev()
            && m.ino() == self.meta.ino()
            && times(&m) == times(&self.meta))
    }
}
#[derive(Default, Clone)]
struct Inventory {
    files: Vec<Source>,
    index: HashMap<String, Vec<PathBuf>>,
    roots: usize,
    dirs: usize,
    total: usize,
    links: usize,
    bytes: u64,
    lineage: usize,
    baselines: HashMap<(String, u64), V>,
}
impl Inventory {
    fn visit(
        &mut self,
        path: &Path,
        s: &Scan,
        depth: usize,
        watch: &mut Option<watch::Watch>,
    ) -> Result<()> {
        if watch.as_mut().is_some_and(|w| !w.add(path)) {
            *watch = None
        }
        self.dirs += 1;
        ensure!(self.dirs <= 20000 && depth < 256, "directory limit");
        let mut entries = fs::read_dir(path)?
            .take(100001)
            .collect::<io::Result<Vec<_>>>()?;
        ensure!(entries.len() <= 100000, "directory entry limit");
        entries.sort_by_key(|e| e.file_name());
        let mut children = vec![];
        for e in entries {
            let typ = e.file_type()?;
            if typ.is_dir() {
                children.push(e.path());
                continue;
            }
            let name = e.file_name();
            let name = name.to_string_lossy();
            if !name.ends_with(".jsonl") {
                continue;
            }
            self.total += 1;
            ensure!(self.total <= 20000, "inventory limit");
            let m = e.metadata()?;
            if !m.is_file() {
                self.links += 1;
                continue;
            }
            self.bytes += m.len();
            let id = NAME.captures(&name).map(|c| c[1].to_owned());
            if let Some(i) = &id {
                self.index.entry(i.clone()).or_default().push(e.path())
            }
            if let Some(target) = s.o["native_id"].as_str() {
                if !id.is_some_and(|i| i.eq_ignore_ascii_case(target)) {
                    continue;
                }
            } else if !s.incremental && s.o["mode"] != "full" {
                let day = DateTime::<Utc>::from(m.modified()?)
                    .with_timezone(&s.zone)
                    .date_naive()
                    .to_string();
                if s.o["mode"] == "daily" && !s.days.contains(&day)
                    || s.o["mode"] == "catchup" && day.as_str() < string(&s.o["since_day"])
                {
                    continue;
                }
            }
            let [mtime, ctime] = times(&m);
            self.files.push(Source {
                path: e.path(),
                id: key(json!([m.dev(), m.ino()])),
                meta: m,
                mtime,
                ctime,
            });
        }
        for child in children {
            self.visit(&child, s, depth + 1, watch)?
        }
        Ok(())
    }
    fn baseline(&mut self, base: &V, parents: &mut Vec<String>) -> Result<V> {
        let id = string(&base["thread_id"]).to_owned();
        let end = base["end_byte_offset"].as_u64().context("offset")?;
        let cache = (id.clone(), end);
        if let Some(v) = self.baselines.get(&cache) {
            return Ok(v.clone());
        }
        ensure!(parents.len() < 64 && !parents.contains(&id), "lineage loop");
        parents.push(id.clone());
        let mut answer = None;
        for path in self.index.get(&id).context("missing parent")?.clone() {
            let mut f = open(&path)?;
            ensure!(end > 0 && end <= f.metadata()?.len(), "parent size");
            let mut pos = end;
            let mut tail = vec![];
            let mut found = V::Null;
            while pos > 0 && found.is_null() {
                let n = pos.min(262144);
                pos -= n;
                self.lineage += n as usize;
                ensure!(self.lineage <= 64 * MIB, "lineage budget");
                f.seek(SeekFrom::Start(pos))?;
                let mut buf = vec![0; n as usize];
                f.read_exact(&mut buf)?;
                buf.extend(tail);
                let mut lines = buf.split(|b| *b == 10);
                tail = vec![];
                if pos > 0 {
                    if let Some(first) = lines.next() {
                        if first.len() <= 262144 {
                            tail = first.to_vec()
                        }
                    }
                }
                for line in lines.rev() {
                    if let Ok(r) = serde_json::from_slice::<V>(line) {
                        let total = &r["payload"]["info"]["total_token_usage"];
                        if r["type"] == "event_msg"
                            && r["payload"]["type"] == "token_count"
                            && total.is_object()
                        {
                            found = canonical(total).into();
                            break;
                        }
                    }
                }
            }
            if found.is_null() {
                f.rewind()?;
                let mut buf = vec![];
                BufReader::new(f).take(4194305).read_until(10, &mut buf)?;
                self.lineage += buf.len();
                ensure!(self.lineage <= 64 * MIB, "lineage budget");
                let header: V = serde_json::from_slice(&buf)?;
                let next = &header["payload"]["history_base"];
                if next.is_object() {
                    found = self.baseline(next, parents)?
                }
            }
            ensure!(
                answer.as_ref().is_none_or(|v| v == &found),
                "conflicting parents"
            );
            answer = Some(found);
        }
        parents.pop();
        let value = answer.context("missing lineage")?;
        self.baselines.insert(cache, value.clone());
        Ok(value)
    }
}
type Counts = HashMap<String, u64>;
#[derive(Default)]
struct Output {
    rows: IndexMap<String, V>,
    matched: IndexMap<String, V>,
    events: Vec<V>,
    keys: HashMap<String, Vec<u8>>,
    seen: HashSet<String>,
    projected: HashSet<String>,
    candidates: Vec<V>,
    candidate_bytes: usize,
    truncated: bool,
    overflow: bool,
    errors: u64,
    carried: u64,
    issues: Counts,
    file_issues: Counts,
    read: usize,
    more: bool,
    incomplete: bool,
    complete: usize,
    checkpoints: HashMap<String, V>,
}
struct Scan<'a> {
    o: &'a V,
    zone: Tz,
    old_zone: Tz,
    days: Vec<String>,
    cut: Option<DateTime<FixedOffset>>,
    incremental: bool,
    paged: bool,
    target: bool,
    page_size: usize,
    known: HashSet<String>,
    out: Output,
}
fn aggregate(
    groups: &mut IndexMap<String, V>,
    day: &str,
    entry: &V,
    t: &V,
    legacy: Option<bool>,
) -> Result<()> {
    let mask = if legacy == Some(true) {
        None
    } else {
        Some(FIELDS.map(|k| !t[k].is_null()))
    };
    let id = json!([
        day,
        entry["cwd"],
        entry["model"],
        entry["tier"],
        legacy,
        mask
    ])
    .to_string();
    let row=groups.entry(id).or_insert_with(||{
 let mut v=json!({"day":day,"cwd":entry["cwd"],"model":entry["model"],"tier":entry["tier"],"requests":0,"tokens":{}});
 if let Some(l)=legacy{v["legacy"]=l.into()}
 for k in FIELDS{v["tokens"][k]=0.into()}v});
    row["requests"] = (row["requests"].as_u64().unwrap() + 1).into();
    for k in FIELDS {
        row["tokens"][k] = json!(row["tokens"][k]
            .as_u64()
            .zip(t[k].as_u64())
            .and_then(|(a, b)| a.checked_add(b)))
    }
    ensure!(groups.len() <= 50000, "groups limit");
    Ok(())
}
impl Scan<'_> {
    fn issue(&mut self, k: &str) {
        self.out.errors += 1;
        for map in [&mut self.out.issues, &mut self.out.file_issues] {
            *map.entry(k.into()).or_default() += 1
        }
    }
    fn carry(&mut self, c: &V) {
        let n = c["errors"].as_u64().unwrap_or(0);
        self.out.carried += n;
        self.out.errors += n;
        for map in [&mut self.out.issues, &mut self.out.file_issues] {
            if let Some(counts) = c["issues"].as_object() {
                for (k, v) in counts {
                    *map.entry(k.clone()).or_default() += v.as_u64().unwrap_or(0)
                }
            } else if n > 0 {
                *map.entry("legacy".into()).or_default() += n
            }
        }
    }
    fn full(&self) -> bool {
        self.paged
            && (self.out.candidates.len() >= self.page_size || self.out.candidate_bytes >= 8 * MIB)
    }
    fn emit(&mut self, p: &V, echo: Option<&V>) -> Result<()> {
        if p.is_null() {
            return Ok(());
        }
        let Ok(at) = stamp(&p[0]) else {
            self.issue("parse");
            return Ok(());
        };
        if stamp(&p[10]).is_ok_and(|a| at <= a)
            || p[3]
                .as_i64()
                .zip(p[11].as_i64())
                .is_some_and(|(a, b)| a < b)
        {
            return Ok(());
        }
        let t = tokens(&p[1]);
        let req = p[2].as_str();
        let [i, c, o, r, total] = FIELDS.map(|k| t[k].as_u64());
        let Some(total) = total else {
            self.issue("total_missing");
            return Ok(());
        };
        if i.zip(c).is_some_and(|(i, c)| i < c)
            || o.zip(r).is_some_and(|(o, r)| o < r)
            || i.zip(o).is_some_and(|(i, o)| i + o != total)
        {
            self.issue("invalid_counters");
            if req.is_none() && [i, c, o, r] == [Some(0); 4] && total > 0 {
                return Ok(());
            }
        }
        let alias = echo.map(|e| {
            key(json!([
                if string(&e[2]).is_empty() {
                    &e[0]
                } else {
                    &e[2]
                },
                e[1],
                e[3]
            ]))
        });
        let legacy = echo.map(|e| key(json!([e[0], e[1], e[3]])));
        let echo_tokens = echo.filter(|_| req.is_some()).map(|e| tokens(&e[4]));
        let Some(id) = alias
            .as_deref()
            .filter(|a| self.known.contains(*a) && !req.is_some_and(|k| self.known.contains(k)))
            .or(req)
            .or(alias.as_deref())
        else {
            return Ok(());
        };
        let local = at.with_timezone(&self.zone);
        let day = local.date_naive().to_string();
        let opt = self.o;
        if !self.incremental
            && opt["native_id"].is_null()
            && (opt["mode"] == "daily" && !self.days.contains(&day)
                || opt["mode"] == "catchup"
                    && (day.as_str() < string(&opt["since_day"])
                        || day.as_str() > string(&opt["day"])))
        {
            return Ok(());
        }
        let before = self.cut.is_some_and(|cut| at <= cut);
        let rebin = yes(&opt["rebin"]);
        let rebuild = yes(&opt["rebuildEvents"]);
        let utc = at.to_utc();
        let timestamp = utc.to_rfc3339_opts(
            if utc.timestamp_subsec_micros() == 0 {
                chrono::SecondsFormat::Secs
            } else {
                chrono::SecondsFormat::Micros
            },
            false,
        );
        let mut entry = json!({"key":id,"legacy_key":legacy,"echo_tokens":echo_tokens,"request_key":req,"day":day,"hour":local.format("%Y-%m-%dT%H:00:00%:z").to_string(),"at":timestamp,"session":p[9],"turn":p[8],"cwd":string(&p[4]),"model":p[5],"tier":p[6],"provider":p[7],"tokens":t,"timezone":self.zone.name()});
        let out = &mut self.out;
        if self.target || self.paged {
            if out.truncated || !rebin && !rebuild && before {
                return Ok(());
            }
            entry["alias_key"] = json!(alias);
            if rebin {
                entry["previous_day"] = at
                    .with_timezone(&self.old_zone)
                    .date_naive()
                    .to_string()
                    .into();
                entry["before_baseline"] = before.into()
            }
            out.candidate_bytes += canonical(&entry).len() + 64;
            if out.candidate_bytes > 16 * MIB || out.candidates.len() >= EVENT_LIMIT {
                out.truncated = true;
                out.candidates.clear()
            } else {
                out.candidates.push(entry)
            }
            return Ok(());
        }
        let fresh = (rebin || !before) && out.seen.insert(id.into());
        if yes(&opt["includeEvents"])
            && (if rebuild {
                out.projected.insert(id.into())
            } else {
                fresh
            })
        {
            if out.events.len() < EVENT_LIMIT {
                out.events.push(entry.clone())
            } else {
                out.overflow = true
            }
        }
        if !fresh {
            return Ok(());
        }
        ensure!(out.seen.len() <= 2_000_000, "event limit");
        if rebin && (self.known.contains(id) || before) {
            let old = at.with_timezone(&self.old_zone).date_naive().to_string();
            let matched = echo_tokens
                .as_ref()
                .filter(|_| alias.as_deref() == Some(id))
                .unwrap_or(&t);
            aggregate(
                &mut out.matched,
                &old,
                &entry,
                matched,
                Some(!self.known.contains(id)),
            )?;
        }
        out.keys
            .entry(day.clone())
            .or_default()
            .extend(hex::decode(id)?);
        aggregate(&mut out.rows, &day, &entry, &t, None)
    }
}

// Checkpoint settings are the stable v8 tuple. Never store source lines.
const CWD: usize = 0;
const MODEL: usize = 1;
const TIER: usize = 2;
const PROVIDER: usize = 3;
const PREV: usize = 4;
const TURN: usize = 5;
const AFTER: usize = 6;
const ORDINAL: usize = 7;
const SESSION: usize = 8;
const SENT: usize = 9;
const CLOSED: usize = 10;
fn boundary(p: &V) -> Option<u64> {
    let parent = &p["source"]["subagent"]["thread_spawn"]["parent_thread_id"];
    if string(parent).is_empty()
        || parent == &p["id"]
        || ["parent_thread_id", "forked_from_id"]
            .iter()
            .any(|k| !p[*k].is_null() && p[*k] != *parent)
    {
        return None;
    }
    p["subagent_history_start_ordinal"]
        .as_u64()
        .filter(|n| *n <= 9007199254740991)
}
fn scope(o: &V, file: &Source, session: &V, zone: Tz) -> V {
    let origin = &o["origins"][string(session)];
    json!([
        file.ctime,
        o["checkpoint_version"],
        o["baseline_at"],
        zone.name(),
        if origin.is_object() {
            origin.clone()
        } else {
            json!({})
        }
    ])
}
fn sample(f: &mut BufReader<File>, start: u64, n: u64) -> Result<String> {
    let mut buf = [0; 128];
    f.seek(SeekFrom::Start(start))?;
    f.read_exact(&mut buf[..n as usize])?;
    Ok(hash(&buf[..n as usize]))
}
fn samples(f: &mut BufReader<File>, offset: u64) -> Result<[String; 2]> {
    let n = offset.min(128);
    Ok([sample(f, 0, n)?, sample(f, offset - n, n)?])
}
fn candidate(a: &V, r: &V, t: &V, id: Option<&str>) -> V {
    let p = &r["payload"];
    let setting = |name: &str, i: usize| {
        if id.is_some() && p.get(name).is_some() {
            clip(&p[name], 120)
        } else {
            a[i].clone()
        }
    };
    json!([
        r["timestamp"],
        tokens(t),
        id,
        r["ordinal"].as_i64(),
        a[CWD],
        setting("model", MODEL),
        setting("service_tier", TIER),
        a[PROVIDER],
        if !string(&p["turn_id"]).trim().is_empty() { clip(&p["turn_id"], 200) } else { a[TURN].clone() },
        a[SESSION],
        a[AFTER],
        a[ORDINAL]
    ])
}
impl Scan<'_> {
    fn file(&mut self, file: &Source, inv: &mut Inventory, mut cp: &V) -> Result<()> {
        let size = file.meta.len();
        let o = self.o;
        let prior = &cp["settings"][SESSION];
        if !yes(&cp["child_checked"])
            && !string(prior).is_empty()
            && !file
                .path
                .to_string_lossy()
                .to_lowercase()
                .ends_with(&format!("{}.jsonl", string(prior).to_lowercase()))
        {
            cp = &V::Null
        }
        let mut a = json!([null, null, null, null, null, null, null, null, null, false, false]);
        let (mut child, mut pending, mut recent) = (None, V::Null, Vec::<V>::new());
        let mut verified = !o["checkpoint_version"].is_null()
            && !yes(&o["rebin"])
            && !yes(&o["reconcile"])
            && !yes(&o["rebuildEvents"])
            && (self.incremental || o["mode"] == "full");
        let mut resumed = false;
        let errors = self.out.errors;
        self.out.file_issues.clear();
        let stable =
            cp["length"] == size && cp["modified"] == file.mtime && cp["ctime"] == file.ctime;
        if self.incremental && stable && yes(&cp["eof"]) {
            self.carry(cp);
            self.out.complete += 1;
            return Ok(());
        }
        let mut f = BufReader::with_capacity(65536, open(&file.path)?);
        if !file.same(f.get_ref())? {
            self.out.incomplete = true;
            return Ok(());
        }
        let safe = cp["verification"] == scope(o, file, &cp["settings"][SESSION], self.zone);
        let mut offset = 0;
        if self.incremental || self.target && cp["errors"] == 0 && safe && stable {
            if let Some(pos) = cp["offset"].as_u64().filter(|n| *n <= size) {
                if stable && yes(&cp["eof"]) {
                    self.carry(cp);
                    self.out.complete += 1;
                    return Ok(());
                }
                if stable
                    || cp["length"].as_u64().is_some_and(|n| n < size)
                        && samples(&mut f, pos)? == [string(&cp["head"]), string(&cp["tail"])]
                {
                    ensure!(
                        cp["settings"].as_array().is_some_and(|r| r.len() == 11),
                        "bad cursor"
                    );
                    a = cp["settings"].clone();
                    child = cp["child_start"].as_u64();
                    recent = cp["recent"].as_array().cloned().unwrap_or_default();
                    pending = cp["pending"].clone();
                    self.carry(cp);
                    verified &= stable && safe;
                    offset = pos;
                    resumed = true;
                }
                f.seek(SeekFrom::Start(offset))?;
            }
        }
        let mut line = vec![];
        while offset < size && !yes(&a[CLOSED]) {
            if self.incremental && (self.out.read >= 256 * MIB || self.full()) {
                self.out.more = true;
                break;
            }
            let pos = offset;
            line.clear();
            let mut limit = if pos == 0 { 4 * MIB } else { 262144 };
            let n = f
                .by_ref()
                .take((limit as u64 + 1).min(size - pos))
                .read_until(10, &mut line)?;
            self.out.read += n;
            offset += n as u64;
            let kind = KIND
                .captures(&line[..line.len().min(1024)])
                .map(|c| String::from_utf8_lossy(&c[1]).into_owned())
                .unwrap_or_default();
            if line.len() > limit
                && matches!(kind.as_str(), "turn_context" | "session_meta")
                && !line.ends_with(b"\n")
            {
                limit = 4 * MIB;
                let n = f
                    .by_ref()
                    .take(((limit + 1 - line.len()) as u64).min(size - offset))
                    .read_until(10, &mut line)?;
                self.out.read += n;
                offset += n as u64;
            }
            if line.len() > limit {
                if matches!(
                    kind.as_str(),
                    "turn_context" | "session_meta" | "token_usage_record"
                ) || line[..512].windows(13).any(|w| w == b"\"token_count\"")
                {
                    self.issue("oversize")
                }
                while !line.ends_with(b"\n") && offset < size {
                    line.clear();
                    let n = f
                        .by_ref()
                        .take(262145.min(size - offset))
                        .read_until(10, &mut line)?;
                    if n == 0 {
                        break;
                    }
                    self.out.read += n;
                    offset += n as u64
                }
                if !line.ends_with(b"\n") {
                    offset = pos;
                    break;
                }
                continue;
            }
            if !line.ends_with(b"\n") {
                offset = pos;
                break;
            }
            if matches!(
                kind.as_str(),
                "response_item"
                    | "compacted"
                    | "function_call_output"
                    | "agent_message"
                    | "task_started"
                    | "task_complete"
            ) {
                continue;
            }
            let Some(r) = serde_json::from_slice::<V>(&line).ok().filter(V::is_object) else {
                self.issue("parse");
                if kind == "session_meta" {
                    a[CLOSED] = true.into()
                }
                continue;
            };
            let k = string(&r["type"]);
            let p = &r["payload"];
            let event = if k == "event_msg" {
                string(&p["type"])
            } else {
                ""
            };
            if !p.is_null() && !p.is_object() {
                self.issue("parse");
                if k == "session_meta" {
                    a[CLOSED] = true.into()
                }
                continue;
            }
            if k == "session_meta" {
                if child.is_some() {
                    continue;
                }
                if pos == 0 {
                    child = boundary(p)
                }
                a[SESSION] = json!(p["id"].as_str());
                let origin = &o["origins"][string(&p["id"])];
                if yes(&origin["exclude"]) || file.path.iter().any(|s| s == ".agentmanager-imports")
                {
                    a[CLOSED] = true.into();
                    break;
                }
                if !origin["after"].is_null() {
                    let Ok(at) = stamp(&origin["after"]) else {
                        self.issue("parse");
                        a[CLOSED] = true.into();
                        break;
                    };
                    a[AFTER] = at.to_rfc3339().into()
                }
                if !string(&p["forked_from_id"]).is_empty() {
                    verified = false;
                    let created = if p["timestamp"].is_null() {
                        &r["timestamp"]
                    } else {
                        &p["timestamp"]
                    };
                    if !created.is_null() {
                        let Ok(at) = stamp(created) else {
                            self.issue("parse");
                            a[CLOSED] = true.into();
                            break;
                        };
                        a[AFTER] = at.max(stamp(&a[AFTER]).unwrap_or(at)).to_rfc3339().into()
                    } else if p["forked_from_ordinal_exclusive"].is_i64() {
                        a[ORDINAL] = p["forked_from_ordinal_exclusive"].clone()
                    } else if p["history_base"].is_null() {
                        self.issue("unknown_fork");
                        a[CLOSED] = true.into();
                        break;
                    }
                }
                if !p["history_base"].is_null() {
                    verified = false;
                    match inv.baseline(&p["history_base"], &mut vec![]) {
                        Ok(v) => a[PREV] = v,
                        Err(_) => {
                            self.issue("lineage");
                            a[CLOSED] = true.into();
                            break;
                        }
                    }
                }
            }
            if let Some(min) = child.filter(|_| k == "token_usage_record" || event == "token_count")
            {
                let Some(n) = r["ordinal"].as_i64() else {
                    self.issue("unknown_fork");
                    continue;
                };
                if n < min as i64 {
                    continue;
                }
            }
            let settings = if matches!(k, "session_meta" | "turn_context") {
                p
            } else if event == "thread_settings_applied" {
                &p["thread_settings"]
            } else {
                &V::Null
            };
            for (name, i, n) in [
                ("cwd", CWD, 4096),
                ("model", MODEL, 120),
                ("model_provider", PROVIDER, 120),
                ("service_tier", TIER, 120),
            ] {
                if settings[name].is_string() || i == TIER && settings.get(name).is_some() {
                    a[i] = clip(&settings[name], n)
                }
            }
            if (k == "turn_context" || event == "task_started") && p["turn_id"].is_string() {
                a[TURN] = clip(&p["turn_id"], 200)
            }
            if k == "token_usage_record" {
                if string(&p["response_id"]).is_empty() || !p["usage"].is_object() {
                    self.issue("primary_fields");
                    continue;
                }
                if stamp(&r["timestamp"]).is_err() {
                    self.issue("parse");
                    continue;
                }
                let id = key(json!(["request", p["response_id"]]));
                if !self.paged && !self.target && recent.iter().any(|v| v == &id) {
                    continue;
                }
                self.emit(&pending, None)?;
                if self.full() {
                    pending = V::Null;
                    self.out.more = true;
                    offset = pos;
                    break;
                }
                if recent.len() >= 16 {
                    recent.remove(0);
                }
                recent.push(json!(id));
                pending = candidate(&a, &r, &p["usage"], Some(&id));
                a[SENT] = false.into();
                continue;
            }
            if event != "token_count" || p["info"].is_null() {
                continue;
            }
            let info = &p["info"];
            let empty = json!({});
            let total = info
                .get("total_token_usage")
                .filter(|x| !x.is_null())
                .unwrap_or(&empty);
            let last = &info["last_token_usage"];
            if !info.is_object() || !total.is_object() {
                self.issue("parse");
                continue;
            }
            let snapshot = canonical(total);
            let changed = a[PREV] != snapshot;
            let before = std::mem::replace(&mut a[PREV], V::String(snapshot));
            let echo = (changed && r["timestamp"].is_string() && total["total_tokens"].is_i64())
                .then(|| json!([r["timestamp"], a[CWD], a[TURN], total, last]));
            if !pending.is_null() {
                self.emit(&pending, echo.as_ref())?;
                pending = V::Null;
                a[SENT] = false.into()
            } else if yes(&a[SENT]) {
                a[SENT] = false.into()
            } else if echo.is_some() {
                if let Ok(prior) = serde_json::from_str::<V>(string(&before)) {
                    if FIELDS.iter().any(|k| {
                        total[*k]
                            .as_i64()
                            .zip(prior[*k].as_i64())
                            .zip(last[*k].as_i64())
                            .is_some_and(|((a, b), c)| a.checked_sub(b) != Some(c))
                    }) {
                        self.issue("delta_mismatch")
                    }
                }
                self.emit(&candidate(&a, &r, last, None), echo.as_ref())?
            } else if changed {
                self.issue("changed_no_usage")
            }
        }
        if !(pending.is_null() || self.paged && self.out.more) {
            self.emit(&pending, None)?;
            pending = V::Null;
            a[SENT] = true.into()
        }
        let eof = yes(&a[CLOSED]) || offset == size;
        if self.target && !file.same(f.get_ref())? {
            self.out.incomplete = true;
            verified = false
        }
        if eof {
            self.out.complete += 1
        } else {
            self.out.incomplete = true
        }
        if self.incremental || yes(&o["save_checkpoints"]) || self.target {
            let [head, tail] = samples(&mut f, offset)?;
            let mut row = json!({"offset":offset,"length":size,"modified":file.mtime,"ctime":file.ctime,"head":head,"tail":tail,"eof":eof,"errors":self.out.errors-errors,"recent":recent,"settings":a,"child_checked":true});
            if let Some(n) = child {
                row["child_start"] = n.into()
            }
            if yes(&o["replay"]) && resumed {
                row["resumed"] = true.into()
            }
            if !self.out.file_issues.is_empty() {
                row["issues"] = json!(self.out.file_issues)
            }
            if !pending.is_null() {
                row["pending"] = pending
            }
            if verified && !string(&a[SESSION]).is_empty() && !yes(&a[CLOSED]) {
                row["verification"] = scope(o, file, &a[SESSION], self.zone)
            }
            self.out.checkpoints.insert(file.id.clone(), row);
        }
        Ok(())
    }
}

fn scan(o: &V, cache: &mut watch::Cache) -> Result<V> {
    let mode = o["mode"].as_str().unwrap_or("full");
    let day = &o["day"];
    ensure!(matches!(mode, "full" | "daily" | "catchup"), "mode");
    let zone = |k: &str| o[k].as_str().unwrap_or("UTC").parse::<Tz>();
    let days: Vec<String> = o["days"]
        .as_array()
        .map(|d| d.iter().map(|v| string(v).to_string()).collect())
        .unwrap_or_else(|| vec![string(day).into()]);
    if mode != "full" {
        let date = string(day).parse::<NaiveDate>()?;
        if mode == "daily" {
            ensure!(
                days.len() <= 2
                    && days
                        .iter()
                        .all(|d| d == day
                            || date.pred_opt().is_some_and(|prev| d == &prev.to_string())),
                "daily window"
            )
        } else {
            ensure!(
                string(&o["since_day"]).parse::<NaiveDate>()? <= date,
                "catchup window"
            )
        }
    }
    let home = if let Some(path) = o["home"].as_str().filter(|p| !p.is_empty()) {
        PathBuf::from(path)
    } else {
        PathBuf::from(std::env::var("HOME")?).join(".codex")
    };
    let target = !o["native_id"].is_null() && yes(&o["target_candidates"]);
    let paged = o["native_id"].is_null() && yes(&o["candidate_page"]);
    let incremental = o["checkpoints"].is_object()
        && o["native_id"].is_null()
        && (paged || !yes(&o["rebin"]) && !yes(&o["reconcile"]));
    let raw = B64.decode(string(&o["known_events"]))?;
    ensure!(raw.len() % 32 == 0 && raw.len() <= 64000000, "known events");
    let known: HashSet<String> = raw.chunks_exact(32).map(hex::encode).collect();
    let mut s = Scan {
        o,
        zone: zone("timezone")?,
        old_zone: zone("previous_timezone")?,
        days,
        cut: if o["baseline_at"].is_null() {
            None
        } else {
            Some(stamp(&o["baseline_at"])?)
        },
        incremental,
        paged,
        target,
        page_size: o["page_size"].as_u64().unwrap_or(8192).clamp(1, 8192) as usize,
        known,
        out: Output::default(),
    };
    if !yes(&o["rebin"]) && !yes(&o["reconcile"]) {
        s.out.seen = s.known.clone()
    }
    let mut inv = cache.inventory(&home, &s)?;
    for _ in 0..inv.links {
        s.issue("symlink")
    }
    let paths = std::mem::take(&mut inv.files);
    let ids: Vec<_> = paths.iter().map(|f| &f.id).collect();
    let saved = if target {
        &o["target_checkpoints"]
    } else {
        &o["checkpoints"]
    };
    let cold = &o["cold"];
    let mut skip = HashSet::new();
    let verify = incremental && paged && !yes(&o["replay"]) && cold.is_object();
    if verify {
        let mut groups = HashMap::<&str, Vec<String>>::new();
        for f in &paths {
            let b = &f.id[..2];
            if !saved[&f.id].is_null()
                || cold["expanded"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == b))
            {
                continue;
            }
            skip.insert(&f.id);
            groups.entry(b).or_default().push(format!(
                "{}:{}:{}:{}",
                f.id,
                f.meta.len(),
                f.mtime,
                f.ctime
            ));
        }
        let mut changed = vec![];
        for (b, rows) in &mut groups {
            rows.sort();
            let digest = B64.encode(Sha256::digest(rows.join("\n")));
            if cold["hashes"][*b] != digest {
                changed.push(*b)
            }
        }
        for b in cold["hashes"].as_object().context("cold hashes")?.keys() {
            if !groups.contains_key(b.as_str()) {
                changed.push(b)
            }
        }
        if !changed.is_empty() {
            return Ok(json!({"changed_buckets":changed}));
        }
    }
    for f in &paths {
        if incremental && (s.out.read >= 256 * MIB || s.full()) {
            s.out.incomplete = true;
            s.out.more = true;
            break;
        }
        if skip.contains(&f.id) {
            s.out.complete += 1;
            s.carry(&cold["issues"][&f.id]);
            continue;
        }
        s.file(f, &mut inv, &saved[&f.id])?;
    }
    let out = s.out;
    let keys: HashMap<_, _> = out
        .keys
        .into_iter()
        .map(|(d, v)| (d, B64.encode(v)))
        .collect();
    let mut result = json!({"rows":out.rows.into_values().collect::<Vec<_>>(),"event_keys":keys,"mode":mode,"day":day,"errors":out.errors,"partial":out.errors>0||out.incomplete,"progress":{"mode":mode,"day":day,"roots_available":inv.roots,"history_files":inv.total-inv.links,"history_bytes":inv.bytes,"files_selected":paths.len(),"files_total":paths.len(),"files_complete":out.complete,"bytes_total":paths.iter().map(|f|f.meta.len()).sum::<u64>(),"bytes_read":out.read,"lineage_bytes_read":inv.lineage}});
    let complete = !out.incomplete && paths.len() == inv.total && inv.total == out.complete;
    if incremental && complete && (paged || out.errors == 0) && inv.total > 0 {
        let set: HashSet<_> = ids.iter().copied().collect();
        let stale = saved
            .as_object()
            .is_some_and(|m| m.keys().any(|k| !set.contains(k)));
        if !stale && !verify && o["cursor_generation"].is_string() {
            result["cursor_intact"] = true.into();
        } else if !verify || stale {
            result["inventory_ids"] = json!(ids)
        }
    }
    if paged {
        result["carried_errors"] = out.carried.into();
        result["progress"]["issues"] = json!(out.issues);
        result["more"] = out.more.into();
        result["inventory_complete"] = complete.into();
        if yes(&o["replay"]) {
            result["file_ids"] = json!(ids);
            result["invalidated"] = ids
                .iter()
                .any(|id| {
                    saved[*id]["offset"].as_u64().unwrap_or(0) > 0
                        && out
                            .checkpoints
                            .get(*id)
                            .is_some_and(|c| !yes(&c["resumed"]))
                })
                .into()
        }
    }
    if incremental || yes(&o["save_checkpoints"]) || target {
        result["checkpoints"] = serde_json::to_value(out.checkpoints)?
    }
    if paged || target {
        result["candidates"] = V::Array(out.candidates);
        result["candidates_truncated"] = out.truncated.into()
    }
    if yes(&o["includeEvents"]) {
        result["events"] = V::Array(out.events);
        result["events_truncated"] = out.overflow.into()
    }
    if yes(&o["rebin"]) {
        result["matched_rows"] = V::Array(out.matched.into_values().collect())
    }
    Ok(result)
}
fn run() -> Result<()> {
    let mut cache = watch::Cache::default();
    let mut cursors: Option<(String, V, usize)> = None;
    let mut input = io::stdin().lock();
    let mut output = io::BufWriter::with_capacity(65536, io::stdout().lock());
    loop {
        let mut line = vec![];
        if input
            .by_ref()
            .take(256 * 1024 * 1024 + 1)
            .read_until(10, &mut line)?
            == 0
        {
            break;
        }
        ensure!(line.len() <= 256 * MIB, "request size");
        let mut o: V = serde_json::from_slice(&line)?;
        if let Some(encoded) = o["compressed"].as_str() {
            let buf = B64.decode(encoded)?;
            o = serde_json::from_reader(ZlibDecoder::new(buf.as_slice()).take(256 * 1024 * 1024))?
        }
        // The collector names the previous bank only after its SQLite
        // transaction committed. A restarted scanner asks for a fresh seed.
        let generation = o["cursor_generation"].as_str().map(str::to_owned);
        let mut retained_bytes = None;
        if let Some(parent) = o["cursor_parent"].as_str() {
            let Some((_, saved, bytes)) = cursors.take().filter(|(id, _, _)| id == parent) else {
                output.write_all(b"{\"cursor_miss\":true}\n")?;
                output.flush()?;
                continue;
            };
            retained_bytes = Some(bytes);
            o["checkpoints"] = saved;
        }
        let mut result = scan(&o, &mut cache)?;
        if let Some(key) = generation {
            if key.len() <= 64
                && o["checkpoints"].is_object()
                && result["inventory_complete"] == true
                && !yes(&result["more"])
                && !yes(&result["events_truncated"])
                && o["cold"].is_null()
            {
                if result
                    .as_object_mut()
                    .unwrap()
                    .remove("cursor_intact")
                    .is_some()
                {
                    let mut saved = o["checkpoints"].take();
                    // Account for the serialized size of the edited entries
                    // only. Each new file id is 64 hex digits plus JSON syntax.
                    let mut bytes = match retained_bytes {
                        Some(n) => n,
                        None => serde_json::to_vec(&saved)?.len(),
                    };
                    let map = saved.as_object_mut().unwrap();
                    if let Some(changed) = result["checkpoints"].as_object() {
                        for (id, value) in changed {
                            bytes += serde_json::to_vec(value)?.len();
                            if let Some(old) = map.insert(id.clone(), value.clone()) {
                                bytes -= serde_json::to_vec(&old)?.len();
                            } else {
                                bytes += id.len() + 4;
                            }
                        }
                    }
                    if map.len() <= 20000 && bytes <= 4 * MIB {
                        cursors = Some((key.clone(), saved, bytes));
                        result["cursor_generation"] = key.into();
                    }
                }
            }
        }
        serde_json::to_writer(&mut output, &result)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
fn main() {
    if run().is_err() {
        eprintln!("Usage scan failed");
        std::process::exit(1)
    }
}
