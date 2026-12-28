//! Whether agents can use a browser on this machine, tried the way they do it.

use crate::browsers::{Browsers, Later, Limits, Options, World};
use crate::host::Program;
use base::{Bus, Error, Life, Result, SessionId, TaskId};
use std::{path::PathBuf, sync::Arc, time::Duration};

const TASK: TaskId = TaskId::from_row(1);

/// One task that is always open.
struct OneTask;

impl World for OneTask {
    fn task_of(&self, _: SessionId) -> Later<'_, Result<TaskId>> {
        Box::pin(async { Ok(TASK) })
    }
    fn is_open(&self, _: TaskId) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn ports(&self, _: TaskId) -> Later<'_, Vec<u16>> {
        Box::pin(async { vec![] })
    }
}

/// Bring everything to the empty folder `data`, open a page and draw it. Returns
/// what the page says about its browser.
///
/// # Errors
/// What an agent would be told.
pub async fn try_out(program: Option<Program>, data: PathBuf) -> Result<String> {
    let life = Life::new();
    let browsers = Browsers::new(Options {
        life: life.clone(),
        bus: Bus::new(),
        environments: proc::Environments::new(),
        world: Arc::new(OneTask),
        data: data.clone(),
        program,
        own_ports: vec![],
        limits: Limits::default(),
    });
    let code = "const page = await context.newPage();
        await page.setContent('<title>It works</title><p style=\"font: 40px sans-serif\">Hello 😀 漢字');
        if ((await page.screenshot()).length < 3000) throw new Error('The page is empty.');
        if (await page.title() !== 'It works') throw new Error('The page is another one.');
        return await page.evaluate('navigator.userAgent');";
    let outcome = browsers.run(SessionId::from_row(1), code, Duration::from_secs(60)).await;
    #[cfg(target_os = "linux")]
    let how = how_it_runs(&data);
    #[cfg(not(target_os = "linux"))]
    let how = "";
    browsers.close(Duration::from_secs(10)).await;
    life.close(Duration::from_secs(5)).await;
    let outcome = outcome?;
    match outcome.failure {
        Some(failure) => Err(Error::unavailable(format!("{failure:?}"))),
        None => Ok(format!("{}{how}", outcome.value.as_str().unwrap_or_default())),
    }
}

/// Whose sandbox and libraries the browser in `data` has, for whoever tries it.
#[cfg(target_os = "linux")]
fn how_it_runs(data: &std::path::Path) -> &'static str {
    let read = |entry: std::io::Result<std::fs::DirEntry>| {
        let folder = entry.ok()?.path();
        let command = std::fs::read(folder.join("cmdline")).ok()?;
        let command = String::from_utf8_lossy(&command).replace('\0', " ");
        let maps = std::fs::read_to_string(folder.join("maps")).unwrap_or_default();
        command.contains(&*data.to_string_lossy()).then_some((command, maps))
    };
    let all: Vec<_> = std::fs::read_dir("/proc").into_iter().flatten().filter_map(read).collect();
    let ours = data.join("runtime/lib/libnss3.so");
    let confined = all.iter().any(|(command, _)| command.contains("--zygote-cmd-prefix"));
    match (confined, all.iter().any(|(_, maps)| maps.contains(&*ours.to_string_lossy()))) {
        (false, false) => "\nSandbox: Chromium's. Libraries: this machine's.",
        (false, true) => "\nSandbox: Chromium's. Libraries: ours.",
        (true, false) => "\nSandbox: ours. Libraries: this machine's.",
        (true, true) => "\nSandbox: ours. Libraries: ours.",
    }
}
