//! Directory events are hints, never checkpoints. Drop the whole inventory on
//! namespace changes, overflow, missing watches or periodic reconciliation.
use super::*;
#[cfg(target_os = "linux")]
use inotify::{EventMask, Inotify, WatchDescriptor, WatchMask};
#[cfg(target_os = "linux")]
pub struct Watch {
    fd: Inotify,
    dirs: HashMap<WatchDescriptor, PathBuf>,
    root: PathBuf,
    since: std::time::Instant,
}
#[cfg(target_os = "linux")]
impl Watch {
    pub fn new(home: &Path) -> Option<Self> {
        Some(Self {
            fd: Inotify::init().ok()?,
            dirs: HashMap::new(),
            root: home.to_owned(),
            since: std::time::Instant::now(),
        })
    }
    pub fn add(&mut self, path: &Path) -> bool {
        let mask = WatchMask::ATTRIB
            | WatchMask::CLOSE_WRITE
            | WatchMask::MODIFY
            | WatchMask::CREATE
            | WatchMask::DELETE
            | WatchMask::MOVE
            | WatchMask::DELETE_SELF
            | WatchMask::MOVE_SELF
            | WatchMask::DONT_FOLLOW
            | WatchMask::ONLYDIR;
        self.fd
            .watches()
            .add(path, mask)
            .is_ok_and(|wd| self.dirs.insert(wd, path.to_owned()).is_none())
    }
    pub fn refresh(&mut self, home: &Path, inventory: &mut Inventory) -> Option<()> {
        if home != self.root || self.since.elapsed().as_secs() >= 300 {
            return None;
        }
        for name in ["sessions", "archived_sessions"] {
            let path = home.join(name);
            let watched = self.dirs.values().any(|p| p == &path);
            match path.symlink_metadata() {
                Ok(m) if m.is_dir() && watched => (),
                Err(e) if e.kind() == io::ErrorKind::NotFound && !watched => (),
                _ => return None,
            }
        }
        let mut changed = HashSet::new();
        let mut buf = [0; 65536];
        for pass in 0..=64 {
            if pass == 64 {
                return None;
            }
            let events = match self.fd.read_events(&mut buf) {
                Ok(events) => events,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                _ => return None,
            };
            for event in events {
                if !(EventMask::MODIFY | EventMask::CLOSE_WRITE | EventMask::ATTRIB)
                    .contains(event.mask)
                {
                    return None;
                }
                let path = self.dirs.get(&event.wd)?.join(event.name?);
                if path.extension().is_some_and(|e| e == "jsonl") {
                    changed.insert(path);
                }
            }
        }
        for src in &mut inventory.files {
            if !changed.remove(&src.path) {
                continue;
            }
            let m = src.path.symlink_metadata().ok()?;
            if !m.is_file() || m.dev() != src.meta.dev() || m.ino() != src.meta.ino() {
                return None;
            }
            inventory.bytes = inventory.bytes - src.meta.len() + m.len();
            [src.mtime, src.ctime] = times(&m);
            src.meta = m;
        }
        changed.is_empty().then_some(())
    }
}
#[cfg(not(target_os = "linux"))]
pub struct Watch;
#[cfg(not(target_os = "linux"))]
impl Watch {
    pub fn new(_: &Path) -> Option<Self> {
        None
    }
    pub fn add(&mut self, _: &Path) -> bool {
        false
    }
    pub fn refresh(&mut self, _: &Path, _: &mut Inventory) -> Option<()> {
        None
    }
}
#[derive(Default)]
pub struct Cache {
    pub watch: Option<Watch>,
    pub inventory: Option<Inventory>,
}
impl Cache {
    pub fn inventory(&mut self, home: &Path, s: &Scan) -> Result<Inventory> {
        let enabled = s.incremental && std::env::args().nth(1).as_deref() == Some("--resident");
        if enabled {
            if let (Some(w), Some(prev)) = (&mut self.watch, &mut self.inventory) {
                if w.refresh(home, prev).is_some() {
                    return Ok(prev.clone());
                }
            }
        }
        self.inventory = None;
        self.watch = None;
        if enabled {
            self.watch = Watch::new(home)
        }
        let mut inv = Inventory::default();
        for name in ["sessions", "archived_sessions"] {
            let root = home.join(name);
            match root.symlink_metadata() {
                Ok(m) => {
                    ensure!(m.is_dir(), "invalid history directory");
                    inv.roots += 1;
                    inv.visit(&root, s, 0, &mut self.watch)?
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
        }
        // Hard linked logs can be modified through a name outside the watched tree.
        if self.watch.is_some() && inv.files.iter().all(|f| f.meta.nlink() == 1) {
            self.inventory = Some(inv.clone())
        } else {
            self.watch = None
        }
        Ok(inv)
    }
}
