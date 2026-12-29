//! What a conversation may do and which model does it.
//!
//! Every turn states all of it. A thread that Codex still has loaded ignores
//! overrides on resume, so anything left out could be a leftover from an
//! earlier mode, such as plan mode's read-only sandbox.

use base::{Error, Result};
use harness::{ManagedAccess, Selection};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;

pub const MODES: [&str; 4] = ["default", "auto", "acceptEdits", "bypassPermissions"];

/// | Mode | Sandbox | Asks |
/// | --- | --- | --- |
/// | `Default` | writes in the workspace | the person, to go beyond it |
/// | `Auto` | writes in the workspace | Codex's own reviewer |
/// | `AcceptEdits` | writes in the workspace | never; what is outside fails |
/// | `Bypass` | none | never |
/// | any, with plan mode | reads only | never |
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Default,
    Auto,
    AcceptEdits,
    Bypass,
}
impl Mode {
    pub fn parse(name: &str) -> Result<Self> {
        Ok(match name {
            "default" => Self::Default,
            "auto" => Self::Auto,
            "acceptEdits" => Self::AcceptEdits,
            "bypassPermissions" => Self::Bypass,
            _ => return Err(Error::invalid("Codex does not have this permission mode.")),
        })
    }
}

/// Codex freezes the sandbox and approval policy when the turn starts.
/// Only the reviewer can change between steps of a reviewable turn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    ReadOnly,
    WorkspaceOnly,
    Reviewable,
    Unrestricted,
}

/// The user's own settings that apply where they chose nothing here.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Defaults {
    pub model: Option<String>,
    #[serde(rename = "model_reasoning_effort")]
    pub effort: Option<String>,
    pub model_context_window: Option<u64>,
    sandbox_workspace_write: Option<Workspace>,
    pub mcp_servers: Option<serde_json::Map<String, Value>>,
}
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct Workspace {
    writable_roots: Vec<PathBuf>,
    network_access: bool,
    exclude_tmpdir_env_var: bool,
    exclude_slash_tmp: bool,
}
impl Defaults {
    /// Settings for a thread that only has to write or copy text: nothing is
    /// started for it. Tool servers alone can take seconds.
    pub fn quiet(&self) -> Value {
        let mut config = json!({
            "features.apps": false,
            "features.plugins": false,
            "thread_unload_delay_secs": 0,
            "web_search": "disabled",
        });
        for name in self.mcp_servers.iter().flat_map(serde_json::Map::keys) {
            config[format!("mcp_servers.{name}.enabled")] = false.into();
        }
        config
    }
}

#[derive(Clone, Debug)]
pub struct Wanted {
    pub cwd: PathBuf,
    pub managed: Option<ManagedAccess>,
    pub extra_dirs: Vec<PathBuf>,
    pub selection: Selection,
    pub mode: Mode,
    pub plan: bool,
    pub defaults: Defaults,
    /// What the thread itself uses. It wins over the defaults for a
    /// conversation that was started elsewhere with another model.
    pub own: Option<Own>,
}
#[derive(Clone, Debug)]
pub struct Own {
    pub model: String,
    pub effort: Option<String>,
}

impl Wanted {
    pub fn model(&self) -> Option<&str> {
        let own = self.own.as_ref().map(|own| &own.model);
        let chosen = self.selection.model.as_ref().or(own);
        chosen.or(self.defaults.model.as_ref()).map(String::as_str)
    }
    pub fn effort(&self) -> Option<&str> {
        let own = self.own.as_ref().filter(|_| self.selection.model.is_none());
        let chosen = self.selection.effort.as_ref().or(own.and_then(|own| own.effort.as_ref()));
        chosen.or(self.defaults.effort.as_ref()).map(String::as_str)
    }
    /// Codex files `fast` under the model's own name for it.
    fn tier(&self) -> &'static str {
        if self.selection.fast { "fast" } else { "default" }
    }
    pub fn access(&self) -> Access {
        match self.managed {
            Some(ManagedAccess::Workspace) => return Access::WorkspaceOnly,
            Some(ManagedAccess::Synthesis) => return Access::ReadOnly,
            None => {}
        }
        match self.mode {
            _ if self.plan => Access::ReadOnly,
            Mode::AcceptEdits => Access::WorkspaceOnly,
            Mode::Default | Mode::Auto => Access::Reviewable,
            Mode::Bypass => Access::Unrestricted,
        }
    }
    fn approvals(&self) -> &'static str {
        if self.access() == Access::Reviewable { "on-request" } else { "never" }
    }
    pub fn reviewer(&self) -> &'static str {
        if self.managed.is_none() && self.mode == Mode::Auto && !self.plan {
            "auto_review"
        } else {
            "user"
        }
    }
    pub fn sandbox(&self) -> Value {
        if self.access() == Access::ReadOnly {
            return json!({ "type": "readOnly", "networkAccess": false });
        }
        if self.access() == Access::Unrestricted {
            return json!({ "type": "dangerFullAccess" });
        }
        if self.managed.is_some() {
            return json!({
                "type": "workspaceWrite",
                "writableRoots": [],
                "networkAccess": false,
                "excludeTmpdirEnvVar": true,
                "excludeSlashTmp": true,
            });
        }
        let own = self.defaults.sandbox_workspace_write.clone().unwrap_or_default();
        // The working directory itself is always included by Codex.
        let roots: Vec<_> = self.extra_dirs.iter().chain(&own.writable_roots).collect();
        json!({
            "type": "workspaceWrite",
            "writableRoots": roots,
            "networkAccess": own.network_access,
            "excludeTmpdirEnvVar": own.exclude_tmpdir_env_var,
            "excludeSlashTmp": own.exclude_slash_tmp,
        })
    }

    /// The part `turn/start` and `thread/settings/update` have in common.
    pub fn turn(&self, thread: &str) -> Value {
        let mut params = json!({
            "threadId": thread,
            "cwd": self.cwd,
            "approvalPolicy": self.approvals(),
            "approvalsReviewer": self.reviewer(),
            "sandboxPolicy": self.sandbox(),
            "model": self.model(),
            "effort": self.effort(),
            "serviceTier": self.tier(),
            // Decides over `model` and `effort`, and is what ends plan mode.
            // Without instructions of our own Codex adds those for the mode.
            "collaborationMode": {
                "mode": if self.plan { "plan" } else { "default" },
                "settings": {
                    "model": self.model(),
                    "reasoning_effort": self.effort(),
                    "developer_instructions": null,
                },
            },
        });
        self.confine(&mut params);
        params
    }

    /// For `thread/start` and `thread/resume`.
    pub fn thread(&self) -> Value {
        let sandbox = match self.access() {
            Access::ReadOnly => "read-only",
            Access::Unrestricted => "danger-full-access",
            _ => "workspace-write",
        };
        let mut params = json!({
            "cwd": self.cwd,
            "approvalPolicy": self.approvals(),
            "approvalsReviewer": self.reviewer(),
            "sandbox": sandbox,
            "model": self.selection.model,
            "serviceTier": self.tier(),
        });
        self.confine(&mut params);
        params
    }
}
