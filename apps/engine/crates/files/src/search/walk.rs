use crate::path::{is_private, join, on_disk};
use parking_lot::{Condvar, Mutex};
use std::path::{Path, PathBuf};

/// A walk through folders, shared by the threads that take part in it.
///
/// Used only when ignored files are wanted too. Links are not followed, so it
/// ends and stays inside.
pub struct Walk {
    root: PathBuf,
    state: Mutex<State>,
    news: Condvar,
}

struct State {
    folders: Vec<String>,
    /// Threads that are reading a folder, and may still find more.
    reading: usize,
    stopped: bool,
}

impl Walk {
    pub fn new(root: &Path, from: &str) -> Self {
        let state = State { folders: vec![from.to_owned()], reading: 0, stopped: false };
        Self { root: root.to_owned(), state: Mutex::new(state), news: Condvar::new() }
    }

    /// Take part until every folder was visited or someone returned false.
    pub fn join(&self, mut visit: impl FnMut(&str, Vec<String>) -> bool) {
        while let Some(folder) = self.next() {
            let (mut files, mut folders) = (Vec::new(), Vec::new());
            let path = on_disk(&self.root, &folder);
            // One that disappeared or is closed to us has nothing to show.
            for entry in std::fs::read_dir(path).into_iter().flatten().filter_map(Result::ok) {
                let (Ok(name), Ok(kind)) = (entry.file_name().into_string(), entry.file_type())
                else {
                    continue;
                };
                if is_private(&name) {
                    continue;
                }
                if kind.is_dir() {
                    folders.push(join(&folder, &name));
                } else if kind.is_file() {
                    files.push(name);
                }
            }
            self.found(folders);
            let go_on = visit(&folder, files);
            self.finished(go_on);
        }
    }

    fn next(&self) -> Option<String> {
        let mut state = self.state.lock();
        loop {
            if state.stopped {
                return None;
            }
            if let Some(folder) = state.folders.pop() {
                state.reading += 1;
                return Some(folder);
            }
            if state.reading == 0 {
                return None;
            }
            self.news.wait(&mut state);
        }
    }
    fn found(&self, folders: Vec<String>) {
        if !folders.is_empty() {
            self.state.lock().folders.extend(folders);
            self.news.notify_all();
        }
    }
    fn finished(&self, go_on: bool) {
        let mut state = self.state.lock();
        state.reading -= 1;
        state.stopped |= !go_on;
        if state.stopped || state.reading == 0 {
            drop(state);
            self.news.notify_all();
        }
    }
}
