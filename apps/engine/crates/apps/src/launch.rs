//! What to start, and how it is said to the system.

use base::{Context, Error, Kind, Result, digest_hex};
use proc::Environment;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Exactly what an agent asked for and the person is shown.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    pub name: String,
    pub what: What,
    /// Relative to the checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// Of the private display an app gets on Linux.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<Display>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum What {
    /// A program and its arguments, passed on literally.
    Program(Vec<String>),
    /// An Android virtual device of this machine, by name.
    Android(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Display {
    pub width: u16,
    pub height: u16,
}
impl Display {
    const DESKTOP: Self = Self { width: 1280, height: 800 };
    const PHONE: Self = Self { width: 720, height: 1280 };

    fn check(self) -> Result<()> {
        let side = |side: u16| (240..=2560).contains(&side) && side.is_multiple_of(2);
        let fine = side(self.width)
            && side(self.height)
            && u32::from(self.width) * u32::from(self.height) <= 4_096_000;
        fine.then_some(()).ok_or_else(|| {
            Error::invalid("A display has even sides from 240 to 2560 and at most 4096000 pixels.")
        })
    }
}

impl Launch {
    pub(crate) fn check(&self) -> Result<()> {
        let name = self.name.chars().count();
        if !(1..=100).contains(&name) || self.name.chars().any(char::is_control) {
            return Err(Error::invalid("Give the app a name of 1 to 100 characters."));
        }
        match &self.what {
            What::Program(words) => {
                let size: usize = words.iter().map(String::len).sum();
                if words.first().is_none_or(String::is_empty)
                    || words.len() > 256
                    || size > 30 * 1024
                    || words.iter().any(|word| word.contains('\0'))
                {
                    return Err(Error::invalid(
                        "The program is missing or its arguments are too long.",
                    ));
                }
            }
            What::Android(device) => crate::android::check_name(device)?,
        }
        self.display.map_or(Ok(()), Display::check)
    }
    pub(crate) fn digest(&self) -> Result<String> {
        Ok(digest_hex([&serde_json::to_vec(self)?[..]]))
    }
    pub(crate) fn display(&self) -> Display {
        self.display.unwrap_or(match self.what {
            What::Program(_) => Display::DESKTOP,
            What::Android(_) => Display::PHONE,
        })
    }
    /// For people to read.
    pub fn command(&self) -> Vec<String> {
        match &self.what {
            What::Program(words) => words.clone(),
            What::Android(device) => vec!["emulator".into(), "-avd".into(), device.clone()],
        }
    }
}

/// The folder to work in. It must be inside the checkout.
pub(crate) async fn folder(checkout: &Path, relative: Option<&str>) -> Result<PathBuf> {
    let relative = relative.unwrap_or(".");
    let path = Path::new(relative);
    let outside =
        || Error::invalid("Choose a folder inside the task's checkout.").code("outside-checkout");
    if path.is_absolute() || path.has_root() || relative.len() > 4096 {
        return Err(outside());
    }
    let gone = "The app's folder does not exist.";
    let root = tokio::fs::canonicalize(checkout).await.context(Kind::NotFound, gone)?;
    let target = tokio::fs::canonicalize(root.join(path)).await.context(Kind::NotFound, gone)?;
    if !target.starts_with(&root) {
        return Err(outside());
    }
    // Windows spells resolved paths `\\?\C:\...`, which many programs reject.
    Ok(match target.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.into(),
        _ => target,
    })
}

/// Where the program is. One with a path is meant relative to `cwd`, any other
/// is looked for like in a shell.
pub(crate) async fn find(environment: &Environment, program: &str, cwd: &Path) -> Result<PathBuf> {
    let missing = || {
        Error::unavailable(format!("{program} is not installed or not on the PATH."))
            .code("missing-program")
    };
    let has_path = program.contains(['/', '\\']) || Path::new(program).is_absolute();
    if !has_path {
        let lower = program.to_ascii_lowercase();
        let suffix = [".exe", ".cmd", ".bat"].iter().find(|suffix| lower.ends_with(**suffix));
        let name = match suffix {
            Some(suffix) if cfg!(windows) => &program[..program.len() - suffix.len()],
            _ => program,
        };
        return environment.find(name).await.ok_or_else(missing);
    }
    let path = cwd.join(program);
    let endings: &[&str] = if cfg!(windows) { &["", ".exe", ".cmd", ".bat"] } else { &[""] };
    for ending in endings {
        let mut candidate = path.clone().into_os_string();
        candidate.push(ending);
        if tokio::fs::metadata(&candidate).await.is_ok_and(|file| file.is_file()) {
            return Ok(candidate.into());
        }
    }
    Err(missing())
}

/// One line for `CreateProcess`, which programs take apart again. Batch files
/// are read by `cmd.exe`, whose rules are different.
pub(crate) fn windows_line(program: &Path, arguments: &[String]) -> Result<String> {
    let unusual = || Error::invalid("The program's path has unusual characters.");
    let program = program.to_str().filter(|path| !path.contains('"')).ok_or_else(unusual)?;
    let kind = Path::new(program).extension().and_then(|kind| kind.to_str());
    let is_script =
        kind.is_some_and(|k| k.eq_ignore_ascii_case("cmd") || k.eq_ignore_ascii_case("bat"));
    if !is_script {
        let mut line = format!("\"{program}\"");
        for argument in arguments {
            line.push(' ');
            quote(&mut line, argument);
        }
        return Ok(line);
    }
    // As in Rust's own library: nothing in an argument is a variable, an
    // operator or the end of a quotation for `cmd.exe`.
    let mut line = format!("cmd.exe /e:ON /v:OFF /d /c \"\"{}\"", escape(program));
    for argument in arguments {
        if argument.contains(['\r', '\n']) {
            return Err(Error::invalid(
                "This program is a batch file, which cannot receive line breaks.",
            ));
        }
        line.push_str(" \"");
        line.push_str(&escape(argument).replace('"', "\"\""));
        // A backslash in front of the quotation mark would take its meaning.
        let slashes = argument.len() - argument.trim_end_matches('\\').len();
        line.extend(std::iter::repeat_n('\\', slashes));
        line.push('"');
    }
    line.push('"');
    Ok(line)
}
/// `%cd:~,%` is always empty, and breaks up the name of any variable.
fn escape(text: &str) -> String {
    text.replace('%', "%%cd:~,%")
}
fn quote(line: &mut String, argument: &str) {
    if !argument.is_empty() && !argument.contains([' ', '\t', '"', '\n', '\u{b}']) {
        return line.push_str(argument);
    }
    line.push('"');
    let mut slashes = 0;
    for c in argument.chars() {
        // They only mean something in front of a quotation mark.
        if c == '"' {
            line.extend(std::iter::repeat_n('\\', slashes + 1));
        }
        slashes = if c == '\\' { slashes + 1 } else { 0 };
        line.push(c);
    }
    line.extend(std::iter::repeat_n('\\', slashes));
    line.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(program: &str, arguments: &[&str]) -> String {
        let arguments: Vec<_> = arguments.iter().map(|word| (*word).to_owned()).collect();
        windows_line(Path::new(program), &arguments).unwrap()
    }

    #[test]
    fn programs_get_their_arguments_back() {
        assert_eq!(
            line(r"C:\a b\x.exe", &["plain", "", "two words", r#"say "hi""#, r"end\ x\", r"c:\"]),
            r#""C:\a b\x.exe" plain "" "two words" "say \"hi\"" "end\ x\\" c:\"#
        );
        assert_eq!(
            line(r"C:\n\pnpm.cmd", &["dev", "%PATH%", "a&b", r"x\"]),
            r#"cmd.exe /e:ON /v:OFF /d /c ""C:\n\pnpm.cmd" "dev" "%%cd:~,%PATH%%cd:~,%" "a&b" "x\\"""#
        );
        assert!(windows_line(Path::new("a.cmd"), &["a\nb".into()]).is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_batch_file_gets_its_arguments_unread() {
        let folder = testkit::named("a b").unwrap();
        let script = folder.path().join("echo.cmd");
        std::fs::write(&script, "@echo %1 %2 %3\r\n").unwrap();
        let line =
            windows_line(&script, &["%PATH%".into(), "a & echo oops".into(), "last one".into()])
                .unwrap();
        use std::os::windows::process::CommandExt;
        let out = std::process::Command::new("cmd.exe")
            .raw_arg(line.strip_prefix("cmd.exe ").unwrap())
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert_eq!(text.trim(), r#""%PATH%" "a & echo oops" "last one""#);
    }

    #[tokio::test]
    async fn stays_inside_the_checkout() {
        let root = testkit::folder().unwrap();
        std::fs::create_dir(root.path().join("app")).unwrap();
        assert!(folder(root.path(), Some("app")).await.unwrap().ends_with("app"));
        for bad in ["..", "app/../..", "/", "missing"] {
            assert!(folder(root.path(), Some(bad)).await.is_err(), "{bad}");
        }
    }
}
