//! A Node.js for the host, on machines that have none or an old one.

use crate::delivery::Source;
use std::path::{Path, PathBuf};

/// One build of Node.js, kept beside the browser's data so that it is downloaded
/// once and not again for every engine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Runtime {
    /// `node-v` and its version: the folder it is kept in.
    pub name: String,
    pub source: Source,
    /// Where the program is in the archive. `None` if the download is the program.
    pub member: Option<String>,
}

/// What the workflows build and test with. The digests are those of
/// `https://nodejs.org/dist/v<version>/SHASUMS256.txt`.
const VERSION: &str = "24.22.3";

impl Runtime {
    /// The official build for this machine, if there is one that runs on it.
    pub fn published() -> Option<Self> {
        let (platform, digest) = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("linux", "x86_64") => {
                ("linux-x64", "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2")
            }
            ("linux", "aarch64") => {
                ("linux-arm64", "261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8")
            }
            ("macos", "x86_64") => {
                ("darwin-x64", "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7")
            }
            ("macos", "aarch64") => {
                ("darwin-arm64", "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd")
            }
            ("windows", "x86_64") => {
                ("win-x64", "86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6")
            }
            ("windows", "aarch64") => {
                ("win-arm64", "172e320db179ce416fc012b96b9917dacfb442beb081de57c4deaed7b5a24644")
            }
            _ => return None,
        };
        // It needs glibc, which Alpine and a few others do not have.
        let loader = match platform {
            "linux-x64" => "/lib64/ld-linux-x86-64.so.2",
            "linux-arm64" => "/lib/ld-linux-aarch64.so.1",
            _ => "",
        };
        if !loader.is_empty() && !Path::new(loader).exists() {
            return None;
        }
        let (name, folder) = (format!("node-v{VERSION}"), format!("node-v{VERSION}-{platform}"));
        let (file, member) = if cfg!(windows) {
            (format!("{platform}/node.exe"), None)
        } else {
            (format!("{folder}.tar.gz"), Some(format!("{folder}/bin/node")))
        };
        let url = format!("https://nodejs.org/dist/v{VERSION}/{file}");
        Some(Self { name, source: Source { url, digest: digest.to_owned() }, member })
    }

    pub(crate) fn folder(&self, data: &Path) -> PathBuf {
        data.join(&self.name)
    }
    pub(crate) fn program(&self, data: &Path) -> PathBuf {
        self.folder(data).join(self.member.as_deref().unwrap_or("node.exe"))
    }
}
