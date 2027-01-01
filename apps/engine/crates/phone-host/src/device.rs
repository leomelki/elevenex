//! Native-only optimistic snapshots. Serialise across overlapping hosts too.
use super::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{Read, Write},
};
use tokio::sync::OnceCell;

pub const MAX: usize = 3 * MIB;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    revision: u64,
    values: BTreeMap<String, String>,
}
impl Snapshot {
    fn valid(&self) -> bool {
        self.revision <= validate::SAFE
            && self.values.len() <= 128
            && self.values.keys().all(|k| k.encode_utf16().count() <= 1024)
    }
}
type ReadCell = Arc<OnceCell<Result<bytes::Bytes>>>;
pub struct Device {
    path: PathBuf,
    reading: Mutex<ReadCell>,
}
impl Device {
    pub fn new(dir: PathBuf, key: String) -> Self {
        Self { path: dir.join(format!("phone-{key}.json")), reading: Mutex::default() }
    }
    pub async fn access(&self, jobs: &TaskTracker, input: Option<Value>) -> Result<bytes::Bytes> {
        let path = self.path.clone();
        let write = input.is_some();
        let run = || async move {
            jobs.spawn_blocking(move || update(path, input)).await.map_err(|_| Unavailable)?
        };
        if write {
            let result = run().await;
            *self.reading.lock() = Arc::default();
            return result;
        }
        let cell = self.reading.lock().clone();
        let result = cell.get_or_init(run).await.clone();
        let mut reading = self.reading.lock();
        if Arc::ptr_eq(&reading, &cell) {
            *reading = Arc::default();
        }
        result
    }
}
fn update(path: PathBuf, input: Option<Value>) -> Result<bytes::Bytes> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let guard = options
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(path.with_extension("lock"))
        .map_err(|_| Unavailable)?;
    // The lock file is never replaced, even when a sibling host publishes a snapshot.
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        match guard.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(std::fs::TryLockError::WouldBlock) => return Err(Busy),
            Err(_) => return Err(Unavailable),
        }
    }
    let current = match File::open(&path) {
        Ok(file) => {
            let mut data = Vec::new();
            file.take(MAX as u64 + 1).read_to_end(&mut data).map_err(|_| Unavailable)?;
            let snapshot: Snapshot = serde_json::from_slice(&data).map_err(|_| Unavailable)?;
            if data.len() > MAX || !snapshot.valid() {
                return Err(Unavailable);
            }
            snapshot
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Snapshot::default(),
        Err(_) => return Err(Unavailable),
    };
    let Some(value) = input else {
        return serde_json::to_vec(&current).map(Into::into).map_err(|_| Unavailable);
    };
    let mut next: Snapshot = serde_json::from_value(value).map_err(|_| Invalid)?;
    if !next.valid() || next.revision == validate::SAFE {
        return Err(Invalid);
    }
    if next.revision != current.revision {
        return Err(Conflict);
    }
    next.revision += 1;
    let data = serde_json::to_vec(&next).map_err(|_| Invalid)?;
    if data.len() > MAX {
        return Err(Large);
    }
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or(Unavailable)?)
        .map_err(|_| Unavailable)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|_| Unavailable)?;
    }
    tmp.write_all(&data).and_then(|_| tmp.as_file().sync_all()).map_err(|_| Unavailable)?;
    tmp.persist(path).map_err(|_| Unavailable)?;
    Ok(json!({"revision":next.revision}).to_string().into())
}
