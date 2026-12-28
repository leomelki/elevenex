//! What somebody has to do on the machine before apps can run or be shown.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Problem {
    /// This installation came without the helper.
    MissingHelper,
    /// Nobody is signed in, or the screen is locked.
    WindowsSession,
    /// No graphics or no video encoder.
    WindowsCapture,
    MacosSession,
    MacosScreenRecording,
    /// Can be seen but not used.
    MacosAccessibility,
    MacosDesktopConnection,
    /// Programs that provide a private display.
    LinuxDisplayTools,
}

impl Problem {
    pub(crate) fn named(name: &str) -> Option<Self> {
        serde_json::from_value(name.into()).ok()
    }
    pub(crate) fn name(self) -> String {
        serde_json::to_value(self)
            .ok()
            .and_then(|name| name.as_str().map(str::to_owned))
            .unwrap_or_default()
    }
    /// Whether an app cannot even start.
    pub fn stops_launch(self) -> bool {
        matches!(
            self,
            Self::MissingHelper
                | Self::WindowsSession
                | Self::MacosSession
                | Self::LinuxDisplayTools
        )
    }
    /// Whether an app that runs cannot be seen.
    pub(crate) fn hides_app(self) -> bool {
        matches!(
            self,
            Self::WindowsCapture | Self::MacosScreenRecording | Self::MacosDesktopConnection
        )
    }
    /// For whoever reads it without a guide at hand, such as an agent.
    pub fn explained(self) -> &'static str {
        match self {
            Self::MissingHelper => "This installation of Elevenex cannot run apps. Update it.",
            Self::WindowsSession => {
                "Apps need a desktop. Sign in to Windows on this machine and unlock it."
            }
            Self::WindowsCapture => {
                "The app runs, but this Windows cannot show it elsewhere: it has no usable graphics or no H.264 encoder."
            }
            Self::MacosSession => "Apps need a desktop. Sign in to the Mac and unlock it.",
            Self::MacosScreenRecording => {
                "The app runs. To show it here, allow Screen & System Audio Recording for Elevenex Agent in the Mac's System Settings."
            }
            Self::MacosAccessibility => {
                "To use the app from here, allow Accessibility for Elevenex Agent in the Mac's System Settings."
            }
            Self::MacosDesktopConnection => {
                "Elevenex Agent could not reach the Mac's desktop. Sign in with the account the engine runs as."
            }
            Self::LinuxDisplayTools => {
                "Apps need a private display. Install python3, xvfb, dbus and ffmpeg on this machine."
            }
        }
    }
}
