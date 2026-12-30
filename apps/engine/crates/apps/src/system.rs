//! The helper as it is delivered for each system, and how to start it there.

use crate::{
    launch::{Launch, What, windows_line},
    problem::Problem,
    wire::Tongue,
};
use base::Result;
use proc::{Environment, Spec, run};
use serde_json::json;
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum System {
    Windows,
    Linux,
    Mac,
}

/// The helper of this installation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Program {
    pub system: System,
    pub helper: PathBuf,
    /// Arguments in front of ours.
    pub before: Vec<OsString>,
    /// Encodes the video on Linux. `None` looks for one on the PATH.
    pub ffmpeg: Option<PathBuf>,
}

impl Program {
    /// The helper for Linux is one script, so the engine brings it along.
    #[cfg(target_os = "linux")]
    pub fn unpack(folder: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(folder)?;
        let new = folder.join(format!("app-host.{}", std::process::id()));
        std::fs::write(&new, include_bytes!("../native/linux/app-host.py"))?;
        std::fs::rename(new, folder.join("app-host.py"))
    }

    /// What is delivered in `folder`, if anything is.
    pub fn installed(folder: &Path, ffmpeg: Option<PathBuf>) -> Option<Self> {
        let (system, file) = if cfg!(windows) {
            (System::Windows, "app-host.exe")
        } else if cfg!(target_os = "macos") {
            // Permissions are given to the bundle, so it has to stay one.
            (System::Mac, "Elevenex Agent.app/Contents/MacOS/Elevenex Agent")
        } else {
            (System::Linux, "app-host.py")
        };
        let file = folder.join(file);
        if !file.is_file() {
            return None;
        }
        let (helper, before) = match system {
            System::Linux => {
                // Of the system, whatever the task's own environment has.
                ("/usr/bin/python3".into(), vec!["-I".into(), "-u".into(), file.into()])
            }
            System::Windows | System::Mac => (file, vec![]),
        };
        Some(Self { system, helper, before, ffmpeg })
    }

    pub(crate) fn tongue(&self) -> Tongue {
        match self.system {
            System::Windows => Tongue::Words,
            System::Linux => Tongue::Json { still: true },
            System::Mac => Tongue::Json { still: false },
        }
    }

    fn spec(&self, cwd: &Path, environment: Arc<Environment>) -> Spec {
        Spec::new(&self.helper, cwd, environment).args(&self.before)
    }

    /// How to start it for this app, and the line it waits for before it does
    /// anything.
    pub(crate) fn start(
        &self,
        launch: &Launch,
        app: (&Path, &[String]),
        cwd: &Path,
        environment: Arc<Environment>,
    ) -> Result<(Spec, Option<String>)> {
        let (program, arguments) = app;
        let spec = self.spec(cwd, environment);
        Ok(match self.system {
            System::Windows => (spec.arg("run").arg(windows_line(program, arguments)?), None),
            System::Mac => {
                let spec = spec.arg("--serve").arg(program).args(arguments);
                (spec, Some("GO\n".into()))
            }
            System::Linux => {
                let display = launch.display();
                let order = json!({
                    "program": program,
                    "arguments": arguments,
                    "width": display.width,
                    "height": display.height,
                    // An emulator's window has the size of the device.
                    "fill": matches!(launch.what, What::Program(_)),
                    "ffmpeg": self.ffmpeg,
                });
                (spec, Some(format!("{order}\n")))
            }
        })
    }

    /// What stands in the way before anything is started. Other systems say so
    /// while they start.
    pub(crate) async fn check(&self, cwd: &Path, environment: Arc<Environment>) -> Option<Problem> {
        if self.system != System::Mac {
            return None;
        }
        let spec = self.spec(cwd, environment).arg("--check");
        let code = run(&spec, 1024, Duration::from_secs(10)).await.ok()?.exit.code;
        match code {
            Some(20) => Some(Problem::MacosSession),
            Some(21) => Some(Problem::MacosScreenRecording),
            Some(25) => Some(Problem::MacosDesktopConnection),
            _ => None,
        }
    }

    /// Open what helps with the problem on the machine's own screen. False if
    /// there is nothing to open.
    pub(crate) async fn help(
        &self,
        problem: Problem,
        cwd: &Path,
        environment: Arc<Environment>,
    ) -> Result<bool> {
        let spec = match (self.system, problem) {
            (System::Windows, Problem::WindowsCapture) => {
                self.spec(cwd, environment).arg("settings")
            }
            (
                System::Mac,
                Problem::MacosScreenRecording
                | Problem::MacosAccessibility
                | Problem::MacosDesktopConnection
                | Problem::MacosSession,
            ) => {
                // Opened by the system, it is in the desktop of whoever is signed
                // in, also when the engine was started over SSH.
                let Some(bundle) = self.helper.ancestors().nth(3) else { return Ok(false) };
                Spec::new("/usr/bin/open", cwd, environment)
                    .args(["-n", "-a"])
                    .arg(bundle)
                    .args(["--args", "--setup"])
            }
            _ => return Ok(false),
        };
        Ok(run(&spec, 1024, Duration::from_secs(10)).await?.exit.success())
    }
}
