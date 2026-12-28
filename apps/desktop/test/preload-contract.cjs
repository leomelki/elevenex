const appMethods = ['taskAppList', 'taskAppOutput', 'taskAppAct', 'taskAppView', 'taskAppPopOut', 'taskAppWindowContext'];
const terminalMethods = ['taskTerminalView', 'taskTerminalContext', 'taskTerminalPreferences', 'taskTerminalSavePreferences', 'taskTerminalList', 'taskTerminalCreate', 'taskTerminalAction', 'taskTerminalClose', 'taskTerminalOpenPort'];
terminalMethods.push('taskTerminalCopyPort');
const reviewMethods = ['taskReviewOpenWindow', 'taskReviewWindow'];
const remote = require('./remote-contract.cjs');
const machines = require('./machine-contract.cjs');
const artefacts = require('./artefact-contract.cjs');
const chatMethods = ['taskBrowserConfigure', 'taskBrowserDetach', 'taskBrowserReturn', 'taskBrowserWindow', 'taskBrowserWindowAction', 'onTaskBrowserWindowChanged', 'onTaskBrowserRevealTask', 'taskBrowserAttach', 'taskBrowserSurfaces', 'taskBrowserPresentation', 'taskBrowserFrameAck', 'taskBrowserInput', 'onTaskBrowserSurfacesChanged', 'onTaskBrowserFrame', 'taskBrowserRead', 'taskBrowserPreview', 'taskBrowserCommand', 'taskBrowserLayout', 'taskBrowserHide', 'taskBrowserDeactivate', 'onTaskBrowserChanged'];
chatMethods.push(...reviewMethods);

module.exports = ['appVersion', 'desktopUpdate', 'desktopUpdateAction', 'setAutomaticUpdateChecks', 'onDesktopUpdate', 'writeClipboardText', 'backendStatus', 'gitStatus', 'onBackendChanged', 'onThemeChanged', 'onTitleBarPressed', 'windowHidden', 'onWindowHiddenChanged', 'platform', 'restartBackend', 'retryBackend', 'backendClientState', 'onBackendClientChanged', ...remote.methods, ...machines.methods, ...artefacts.methods, ...terminalMethods, ...appMethods, ...chatMethods, 'codeWindowContext', 'codeOpen', 'codeRecover', 'codePresent', 'codeFocus', 'codeAction', 'codeDetach', 'codeOpenFile', 'codeRelease', 'onCodeChanged', 'onCodeExitRequested'].sort();
