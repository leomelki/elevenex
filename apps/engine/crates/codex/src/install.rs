//! Finding the Codex program itself.
//!
//! Package managers put a script on the PATH that starts Node, which starts
//! Codex. Skipping both saves about 100 ms per start, leaves one process to
//! stop instead of three, and keeps `cmd.exe` out of it on Windows.

use base::{Error, Result};
use proc::Environment;
use std::{
    path::{Path, PathBuf},
    time::SystemTime,
};
use tokio::fs;

/// One installed version. Changes when the user updates Codex.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Install {
    pub program: PathBuf,
    size: u64,
    modified: Option<SystemTime>,
}

pub async fn locate(environment: &Environment) -> Result<Install> {
    let found = environment.find("codex").await.ok_or_else(|| {
        Error::unavailable("Codex is not installed or not on the PATH of this machine.")
            .code("missing-program")
    })?;
    let program = native(&found).await.unwrap_or(found);
    let about = fs::metadata(&program).await?;
    Ok(Install { program, size: about.len(), modified: about.modified().ok() })
}

/// The executable behind a package manager's launcher, if this is one.
async fn native(launcher: &Path) -> Option<PathBuf> {
    let package = package_root(launcher).await?;
    let (system, machine, triple) = platform()?;
    let name = format!("codex-{system}-{machine}");
    let program = if cfg!(windows) { "codex.exe" } else { "codex" };
    // Nested by npm, hoisted beside it by pnpm and bun, bundled by old versions.
    let nested = package.join("node_modules").join("@openai").join(&name);
    let homes = [Some(nested), package.parent().map(|scope| scope.join(&name)), Some(package)];
    for home in homes.into_iter().flatten() {
        let candidate = home.join("vendor").join(triple).join("bin").join(program);
        if fs::try_exists(&candidate).await.unwrap_or(false) {
            return Some(candidate);
        }
    }
    None
}

/// The directory of the `@openai/codex` package a launcher belongs to.
async fn package_root(launcher: &Path) -> Option<PathBuf> {
    // On Unix the launcher is a link into the package.
    let real = fs::canonicalize(launcher).await.ok()?;
    if real.ends_with("@openai/codex/bin/codex.js") {
        return real.parent()?.parent().map(Path::to_owned);
    }
    // Elsewhere it is a short script that names the file in the package.
    if fs::metadata(&real).await.ok()?.len() > 64 * 1024 {
        return None;
    }
    let script = fs::read_to_string(&real).await.ok()?;
    let folder = launcher.parent()?;
    let mut roots = Vec::new();
    if let Some(entry) = script.split(['"', '\'']).find_map(|word| {
        let word = word.replace('\\', "/");
        word.strip_suffix("/bin/codex.js").filter(|root| root.ends_with("@openai/codex")).map(
            |root| {
                let relative = ["%dp0%/", "%~dp0/", "$basedir/"]
                    .iter()
                    .find_map(|prefix| root.strip_prefix(prefix));
                relative.map_or_else(|| PathBuf::from(root), |rest| folder.join(rest))
            },
        )
    }) {
        roots.push(entry);
    }
    // Volta's launcher names nothing. Its packages have a fixed place.
    if script.contains("volta run") {
        let image = folder.parent()?.join("tools/image/packages/@openai/codex");
        roots.push(image.join("node_modules/@openai/codex"));
        roots.push(image.join("lib/node_modules/@openai/codex"));
    }
    for root in roots {
        // pnpm links the package into place. Its neighbours are at the target.
        if let Ok(real) = fs::canonicalize(&root).await {
            return Some(without_verbatim_prefix(real));
        }
    }
    None
}

/// `canonicalize` answers `\\?\C:\…` on Windows, which not every program takes.
fn without_verbatim_prefix(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(plain) if !plain.starts_with("UNC\\") => plain.into(),
        _ => path,
    }
}

fn platform() -> Option<(&'static str, &'static str, &'static str)> {
    Some(match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => ("win32", "x64", "x86_64-pc-windows-msvc"),
        ("windows", "aarch64") => ("win32", "arm64", "aarch64-pc-windows-msvc"),
        ("macos", "x86_64") => ("darwin", "x64", "x86_64-apple-darwin"),
        ("macos", "aarch64") => ("darwin", "arm64", "aarch64-apple-darwin"),
        ("linux", "x86_64") => ("linux", "x64", "x86_64-unknown-linux-musl"),
        ("linux", "aarch64") => ("linux", "arm64", "aarch64-unknown-linux-musl"),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn file(path: PathBuf, text: &str) -> PathBuf {
        fs::create_dir_all(path.parent().unwrap()).await.unwrap();
        fs::write(&path, text).await.unwrap();
        path
    }

    fn vendored(home: &Path) -> PathBuf {
        let program = if cfg!(windows) { "codex.exe" } else { "codex" };
        home.join("vendor").join(platform().unwrap().2).join("bin").join(program)
    }

    #[tokio::test]
    async fn looks_behind_package_manager_launchers() {
        let (system, machine, _) = platform().unwrap();
        let native_name = format!("codex-{system}-{machine}");
        let dir = testkit::folder().unwrap();
        let root = without_verbatim_prefix(dir.path().canonicalize().unwrap());

        let npm = root.join("npm");
        let package = npm.join("node_modules/@openai/codex");
        let wanted =
            file(vendored(&package.join("node_modules/@openai").join(&native_name)), "").await;
        let line = r#""%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*"#;
        let launcher = file(npm.join("codex.cmd"), line).await;
        let same = |found: Option<PathBuf>, wanted: &Path| {
            assert_eq!(found.unwrap().canonicalize().unwrap(), wanted.canonicalize().unwrap());
        };
        same(native(&launcher).await, &wanted);

        let volta = root.join("volta");
        let image = volta.join("tools/image/packages/@openai/codex/node_modules/@openai");
        file(image.join("codex/package.json"), "{}").await;
        let wanted = file(vendored(&image.join(&native_name)), "").await;
        let launcher = file(volta.join("bin/codex.cmd"), "@echo off\r\nvolta run %~n0 %*").await;
        same(native(&launcher).await, &wanted);

        let other = file(root.join("other/codex.cmd"), "echo hello").await;
        assert_eq!(native(&other).await, None, "an unknown script runs as it is");
    }
}
