//! Permission rules. The last one that matches decides.
//!
//! They do two jobs: they carry the permission mode the person chose, and they
//! give each conversation its own tools on a server that many share.
//!
//! A tool server is known to every session in a directory, but each
//! conversation has its own token for Elevenex's tools. So every conversation
//! connects them under a name of its own, `elevenex-<session>`, and is allowed
//! that name only. A tool that is denied is not even shown to the model.
//!
//! V1 passes nothing but denials on to subagents. One blanket denial would
//! therefore take the tools away from them. Instead the rules spell out every
//! name except our own, which children inherit as it is.

use base::SessionId;
use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rule {
    /// V1's word for the action. A pattern.
    pub permission: String,
    /// What it applies to. A pattern.
    pub pattern: String,
    pub effect: Effect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Effect {
    Allow,
    Deny,
    Ask,
}

fn rule(permission: impl Into<String>, pattern: impl Into<String>, effect: Effect) -> Rule {
    Rule { permission: permission.into(), pattern: pattern.into(), effect }
}

/// In menu order. `default` is whatever the person configured in OpenCode.
pub const MODES: [&str; 3] = ["default", "acceptEdits", "bypassPermissions"];

const SERVER: &str = "elevenex-";

/// The name of one conversation's connection to Elevenex's tools.
pub fn server_name(session: SessionId) -> String {
    format!("{SERVER}{session}")
}

/// The tool behind `elevenex-12_list_tasks`.
pub fn own_tool(name: &str) -> Option<&str> {
    let (session, tool) = name.strip_prefix(SERVER)?.split_once('_')?;
    (!session.is_empty() && session.bytes().all(|b| b.is_ascii_digit())).then_some(tool)
}

pub fn nothing() -> Vec<Rule> {
    vec![rule("*", "*", Effect::Deny)]
}

pub fn conversation(
    session: SessionId,
    mode: Option<&str>,
    plan: bool,
    extra_dirs: &[PathBuf],
) -> Vec<Rule> {
    let mut rules = match mode {
        // The plan agent's own rules keep it from editing. Ours would win.
        _ if plan => vec![],
        Some("bypassPermissions") => vec![rule("*", "*", Effect::Allow)],
        Some("acceptEdits") => {
            let mut rules = vec![rule("*", "*", Effect::Ask)];
            // Starting an agent is asked for: V1 lets it run commands freely.
            let quiet = ["read", "glob", "grep", "list", "edit", "todowrite", "skill"];
            rules.extend(quiet.map(|name| rule(name, "*", Effect::Allow)));
            // These only talk to the person anyway.
            rules.extend(["question", "plan_exit"].map(|name| rule(name, "*", Effect::Allow)));
            // OpenCode asks for these by default, and `read` above undid it.
            rules.extend(["*.env", "*.env.*"].map(|file| rule("read", file, Effect::Ask)));
            rules
        }
        _ => vec![],
    };
    for directory in extra_dirs {
        let inside = directory.join("*").to_string_lossy().into_owned();
        rules.push(rule("external_directory", inside, Effect::Allow));
    }
    let own = format!("{session}_");
    rules.push(rule(format!("{SERVER}{own}*"), "*", Effect::Allow));
    for (at, digit) in own.char_indices() {
        for other in "0123456789_".chars().filter(|other| *other != digit) {
            rules.push(rule(format!("{SERVER}{}{other}*", &own[..at]), "*", Effect::Deny));
        }
    }
    rules
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As both servers do it: `*` spans anything, the last match wins.
    fn effect(rules: &[Rule], tool: &str) -> Option<Effect> {
        let matches = |pattern: &str| match pattern.strip_suffix('*') {
            Some(prefix) => tool.starts_with(prefix),
            None => tool == pattern,
        };
        rules.iter().rfind(|rule| matches(&rule.permission)).map(|rule| rule.effect)
    }

    #[test]
    fn each_conversation_reaches_only_its_own_tools() {
        let ids = [1, 2, 7, 10, 12, 71, 120, 121, 1210, 999_999].map(SessionId::from_row);
        for mode in [None, Some("acceptEdits"), Some("bypassPermissions")] {
            for own in ids {
                let rules = conversation(own, mode, false, &[]);
                // What a V1 subagent is left with.
                let inherited: Vec<Rule> =
                    rules.iter().filter(|rule| rule.effect == Effect::Deny).cloned().collect();
                for other in ids {
                    let tool = format!("{}_list_tasks", server_name(other));
                    let expected = if own == other { Effect::Allow } else { Effect::Deny };
                    assert_eq!(effect(&rules, &tool), Some(expected), "{own} using {tool}");
                    let expected = (own != other).then_some(Effect::Deny);
                    assert_eq!(effect(&inherited, &tool), expected, "agent of {own}: {tool}");
                }
            }
        }
    }

    #[test]
    fn planning_leaves_the_plan_agents_rules_alone() {
        let id = SessionId::from_row(3);
        let edits = |plan| effect(&conversation(id, Some("bypassPermissions"), plan, &[]), "edit");
        assert_eq!((edits(false), edits(true)), (Some(Effect::Allow), None));
    }

    #[test]
    fn recognizes_its_own_tools() {
        assert_eq!(own_tool("elevenex-12_list_tasks"), Some("list_tasks"));
        assert_eq!(own_tool("elevenex-x_y"), None);
        assert_eq!(own_tool("elevenex_list"), None);
    }
}
