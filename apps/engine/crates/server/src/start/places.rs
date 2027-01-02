//! Where a person's repositories and the histories of their agents are.

use proc::Environment;
use std::path::PathBuf;
use work::{History, Places};

/// `None` if nobody says where the home folder is. Then only what is linked to
/// projects is known.
pub fn places(environment: &Environment) -> Option<Places> {
    let home = environment.home().filter(|home| home.is_absolute())?;
    let at = |name: &str, usual: &str| {
        let chosen = environment.get(name).map(PathBuf::from).filter(|path| path.is_absolute());
        chosen.unwrap_or_else(|| home.join(usual))
    };
    let histories = vec![
        History::Folders(at("CLAUDE_CONFIG_DIR", ".claude").join("projects")),
        History::Days(at("CODEX_HOME", ".codex").join("sessions")),
        History::Folders(at("PI_CODING_AGENT_DIR", ".pi/agent").join("sessions")),
        History::Database(at("XDG_DATA_HOME", ".local/share").join("opencode/opencode.db")),
        History::List(home.join(".gemini/projects.json")),
    ];
    Some(Places { home, histories, is_remote: files::is_remote })
}
