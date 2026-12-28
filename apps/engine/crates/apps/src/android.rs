//! Android virtual devices, opened with the emulator of the installed SDK.
//!
//! The device's own data is only read. What the app writes goes to a folder of
//! the run, so several can use the same device, and nothing is left behind.

use base::{Error, Result};
use proc::{Environment, Spec, run};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

const PATIENCE: Duration = Duration::from_secs(15);

pub(crate) struct Emulator {
    pub program: PathBuf,
    pub arguments: Vec<String>,
    pub sdk: PathBuf,
}

pub(crate) fn check_name(device: &str) -> Result<()> {
    let plain = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
    let fine = (1..=128).contains(&device.len())
        && device.chars().all(plain)
        && device.starts_with(|c: char| c.is_ascii_alphanumeric());
    fine.then_some(()).ok_or_else(|| Error::invalid("This is no name of an Android device."))
}

fn sdk(environment: &Environment) -> Option<PathBuf> {
    let named = ["ANDROID_HOME", "ANDROID_SDK_ROOT"].iter().find_map(|key| environment.get(key));
    if let Some(named) = named.filter(|path| !path.is_empty()) {
        return Some(named.into());
    }
    let home = environment.home()?;
    Some(if cfg!(windows) {
        let local = environment.get("LOCALAPPDATA").map(PathBuf::from);
        local.unwrap_or_else(|| home.join("AppData/Local")).join("Android/Sdk")
    } else if cfg!(target_os = "macos") {
        home.join("Library/Android/sdk")
    } else {
        home.join("Android/Sdk")
    })
}

/// Find out whether it can run before starting it: the emulator itself only
/// opens an empty window or none.
pub(crate) async fn prepare(
    environment: &Arc<Environment>,
    device: &str,
    scratch: &Path,
) -> Result<Emulator> {
    let missing = || {
        Error::unavailable("The Android Emulator is not installed on this machine, or ANDROID_HOME does not name its SDK.")
            .code("no-emulator")
    };
    let sdk = sdk(environment).filter(|sdk| sdk.is_absolute()).ok_or_else(missing)?;
    let program =
        sdk.join("emulator").join(if cfg!(windows) { "emulator.exe" } else { "emulator" });
    if !tokio::fs::metadata(&program).await.is_ok_and(|file| file.is_file()) {
        return Err(missing());
    }
    let ask = |flag: &'static str| {
        let spec = Spec::new(&program, &sdk, environment.clone()).arg(flag);
        async move { run(&spec, 64 * 1024, PATIENCE).await }
    };
    let (devices, speed) = tokio::join!(ask("-list-avds"), ask("-accel-check"));
    let devices = String::from_utf8_lossy(&devices?.stdout).into_owned();
    if !devices.lines().any(|line| line.trim() == device) {
        let known: Vec<_> =
            devices.lines().map(str::trim).filter(|name| check_name(name).is_ok()).collect();
        let known = if known.is_empty() { "none".into() } else { known.join(", ") };
        return Err(Error::not_found(format!(
            "There is no Android device {device} on this machine. There are: {known}."
        ))
        .code("no-device"));
    }
    if !speed.is_ok_and(|speed| can_run(&String::from_utf8_lossy(&speed.stdout))) {
        return Err(Error::unavailable("The Android Emulator needs hardware virtualization, which this machine does not offer. `emulator -accel-check` says why.")
            .code("no-virtualization"));
    }
    let data = scratch.join("android");
    tokio::fs::create_dir_all(&data).await?;
    let arguments = [
        "-avd",
        device,
        "-datadir",
        &data.to_string_lossy(),
        "-read-only",
        "-no-snapshot",
        "-no-audio",
        "-camera-front",
        "none",
        "-camera-back",
        "none",
    ];
    Ok(Emulator { program, arguments: arguments.map(str::to_owned).to_vec(), sdk })
}

/// It prints a block of `accel:`, a number and an explanation. 0 is good.
fn can_run(answer: &str) -> bool {
    let mut words = answer.split_whitespace();
    words.find(|word| *word == "accel:").and_then(|_| words.next()) == Some("0")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn understands_the_emulator() {
        assert!(can_run("accel:\r\n0\r\nWHPX(10.0.26100) is installed and usable.\r\naccel\r\n"));
        assert!(!can_run("accel:\n8\nAndroid Emulator hypervisor driver is not installed\naccel"));
        assert!(!can_run(""));
        for bad in ["", "-wipe-data", "a b", "ü"] {
            assert!(check_name(bad).is_err(), "{bad}");
        }
        assert!(check_name("Pixel_9.API-36").is_ok());
    }
}
