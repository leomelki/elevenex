use bytes::Bytes;
use rustc_hash::FxHashMap;
use std::ops::Range;

/// The file names of a checkout, packed: about 30 bytes for a typical file.
///
/// Files are grouped by folder, so a folder's path is stored and judged once.
#[derive(Default)]
pub struct Index {
    folders: Vec<Folder>,
    folder_text: String,
    names: String,
    /// Where each name ends in `names`.
    ends: Vec<u32>,
    letters: Vec<Letters>,
}

struct Folder {
    text: Range<u32>,
    first_file: u32,
}

/// Which kinds of characters a text contains. A text can only match a query if
/// it has all of the query's, which rules out most files with one instruction.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct Letters(u32);

impl Letters {
    pub fn of(text: &str) -> Self {
        Self(text.bytes().fold(0, |all, byte| all | Self::bit(byte)))
    }
    fn bit(byte: u8) -> u32 {
        1 << match byte {
            b'a'..=b'z' => byte - b'a',
            b'A'..=b'Z' => byte - b'A',
            b'0'..=b'9' => 26,
            b'.' => 27,
            b'-' | b'_' => 28,
            // Letters outside ASCII can change length with their case.
            0x80.. => 29,
            _ => 30,
        }
    }
    pub fn has(self, wanted: Self) -> bool {
        self.0 & wanted.0 == wanted.0
    }
    pub fn and(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
    pub fn is_ascii(self) -> bool {
        self.0 & (1 << 29) == 0
    }
}

/// Far beyond the largest repositories known. Keeps offsets within 32 bits.
const MOST: usize = 4_000_000;

impl Index {
    /// From lists of paths that each end with a NUL.
    pub fn build(lists: &[Bytes]) -> Self {
        let paths = lists.iter().flat_map(|list| list.split(|byte| *byte == 0));
        // A name that is not text cannot be asked for.
        Self::from_paths(paths.filter_map(|path| std::str::from_utf8(path).ok()))
    }

    pub fn from_paths<'a>(paths: impl Iterator<Item = &'a str>) -> Self {
        let mut ids: FxHashMap<&str, u32> = FxHashMap::default();
        let mut groups: Vec<(&str, Vec<&str>)> = Vec::new();
        let mut last = ("", u32::MAX);
        for path in paths.filter(|path| !path.is_empty()).take(MOST) {
            let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
            if last.1 == u32::MAX || last.0 != folder {
                let id = *ids.entry(folder).or_insert_with(|| {
                    groups.push((folder, Vec::new()));
                    (groups.len() - 1) as u32
                });
                last = (folder, id);
            }
            groups[last.1 as usize].1.push(name);
        }
        drop(ids);
        let mut index = Self::default();
        for (folder, mut names) in groups {
            names.sort_unstable();
            // Git lists a file with a merge conflict once for each side.
            names.dedup();
            let start = index.folder_text.len() as u32;
            index.folder_text.push_str(folder);
            index.folders.push(Folder {
                text: start..index.folder_text.len() as u32,
                first_file: index.ends.len() as u32,
            });
            for name in names {
                index.names.push_str(name);
                index.ends.push(index.names.len() as u32);
                index.letters.push(Letters::of(name));
            }
        }
        index.folders.shrink_to_fit();
        index.folder_text.shrink_to_fit();
        index.names.shrink_to_fit();
        index.ends.shrink_to_fit();
        index.letters.shrink_to_fit();
        index
    }

    pub fn len(&self) -> usize {
        self.ends.len()
    }
    /// Bytes held in memory.
    pub fn weight(&self) -> usize {
        self.folders.capacity() * size_of::<Folder>()
            + self.folder_text.capacity()
            + self.names.capacity()
            + self.ends.capacity() * size_of::<u32>()
            + self.letters.capacity() * size_of::<Letters>()
    }

    pub fn name(&self, file: usize) -> &str {
        let start = if file == 0 { 0 } else { self.ends[file - 1] as usize };
        &self.names[start..self.ends[file] as usize]
    }
    pub fn letters(&self, file: usize) -> Letters {
        self.letters[file]
    }

    /// The folders that hold `files`, each with its share of them.
    pub fn folders(&self, files: Range<usize>) -> impl Iterator<Item = (&str, Range<usize>)> {
        let first =
            self.folders.partition_point(|folder| folder.first_file as usize <= files.start);
        (first.saturating_sub(1)..self.folders.len()).map_while(move |at| {
            let folder = &self.folders[at];
            let next = self.folders.get(at + 1).map_or(self.len(), |next| next.first_file as usize);
            let share = files.start.max(folder.first_file as usize)..files.end.min(next);
            let text = &self.folder_text[folder.text.start as usize..folder.text.end as usize];
            (!share.is_empty()).then_some((text, share))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gives_back_every_path_once_in_any_split() {
        let tracked = Bytes::from_static(b"a.rs\0src/b.rs\0src/deep/c.rs\0src/d.rs\0src/b.rs\0");
        let others = Bytes::from_static(b"src/new.rs\0\xff\xfe\0");
        let index = Index::build(&[tracked, others]);
        assert_eq!(index.len(), 5);
        for step in 1..7 {
            let mut paths = Vec::new();
            for start in (0..index.len()).step_by(step) {
                for (folder, files) in index.folders(start..(start + step).min(index.len())) {
                    paths.extend(files.map(|file| format!("{folder}/{}", index.name(file))));
                }
            }
            paths.sort();
            assert_eq!(
                paths,
                ["/a.rs", "src/b.rs", "src/d.rs", "src/deep/c.rs", "src/new.rs"],
                "in steps of {step}"
            );
        }
        assert_eq!(Index::build(&[]).folders(0..0).count(), 0);
    }
}
