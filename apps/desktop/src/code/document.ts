import { randomBytes } from 'node:crypto';
import { codeWebviewEndpoint, HTML_PREVIEW_VIEW } from './webview';
import { keepWorkbenchFocusLocal } from './workbench-focus';
import type { WorkspaceDescriptor } from './validation';
// v2 escapes immutable extension responses emitted by the original iframe host.
// These app-owned assets are now no-store; pinned upstream assets stay cached.
export const CODE_EXTENSION_PATH = '/extension-v2';
const htmlResource = '(resourceScheme == elevenex-task || resourceScheme == elevenex-link) && resourceExtname =~ /\\.html?$/i';
const htmlPreviewActive = `activeWebviewPanelId == ${HTML_PREVIEW_VIEW}`;
const htmlPreviewIcon = 'elevenex-html-preview';
const previewZoomCommands = [
  { command: 'elevenex.code.preview-zoom-in', title: 'Zoom In', category: 'HTML Preview' },
  { command: 'elevenex.code.preview-zoom-out', title: 'Zoom Out', category: 'HTML Preview' },
  { command: 'elevenex.code.preview-zoom-reset', title: 'Reset Zoom', category: 'HTML Preview' },
];
// Markdown's preview shortcuts, for an HTML source in the editor or Explorer.
const htmlPreviewKeys = `${htmlResource} && (editorTextFocus || filesExplorerFocus && !inputFocus)`;
export const EXTENSION = {
  name: 'task-workspace', publisher: 'elevenex', version: '1.4.0', displayName: 'Elevenex task workspace',
  engines: { vscode: '^1.144.0' }, browser: './extension.js', activationEvents: ['onFileSystem:elevenex-task', '*'],
  enabledApiProposals: ['fileSearchProvider', 'textSearchProvider'],
  capabilities: { virtualWorkspaces: true, untrustedWorkspaces: { supported: true } },
  contributes: {
    icons: {
      [htmlPreviewIcon]: { description: 'Open an HTML page preview', default: 'browser' },
    },
    viewsContainers: { secondarySidebar: [{ id: 'elevenex-files', title: 'Files', icon: '$(files)' }] },
    views: { explorer: [{ id: 'elevenex.linkedFiles', name: 'Linked folders', when: 'elevenex.hasLinkedFolder' }] },
    menus: {
      'explorer/context': [
        { command: 'elevenex.code.preview-html', when: `${htmlResource} && !explorerResourceIsFolder`, group: 'navigation@20' },
        { command: 'elevenex.code.upload', when: 'resourceScheme == elevenex-task && !explorerResourceIsFolder', group: '5b_importexport@20' },
        { command: 'elevenex.code.download', when: 'resourceScheme == elevenex-task && (explorerResourceIsFolder || explorerResourceIsRoot) && !hasWebFileSystemAccess', group: '5b_importexport@10' },
        { command: 'elevenex.code.upload-folder', when: 'resourceScheme == elevenex-task', group: '5b_importexport@30' },
      ],
      'editor/title': [
        { command: 'elevenex.code.preview-html', alt: 'elevenex.code.preview-html-side', when: htmlResource, group: 'navigation@1' },
        { command: 'elevenex.code.preview-html-source', when: htmlPreviewActive, group: 'navigation@1' },
        { command: 'elevenex.code.refresh-html-preview', when: htmlPreviewActive, group: 'navigation@2' },
      ],
      commandPalette: [
        { command: 'elevenex.code.preview-html', when: htmlResource },
        { command: 'elevenex.code.preview-html-side', when: htmlResource },
        { command: 'elevenex.code.preview-html-source', when: htmlPreviewActive },
        { command: 'elevenex.code.refresh-html-preview', when: htmlPreviewActive },
        ...previewZoomCommands.map(({ command }) => ({ command, when: htmlPreviewActive })),
      ],
      'editor/title/context': [{ command: 'elevenex.code.download', when: 'resourceScheme == elevenex-task', group: '2_files@10' }],
      'view/title': [{ command: 'elevenex.code.find-file', when: 'view == workbench.explorer.fileView && elevenex.compact', group: 'navigation@0' }, { command: 'elevenex.code.upload', when: 'view == workbench.explorer.fileView', group: 'navigation@10' }, { command: 'elevenex.code.upload-folder', when: 'view == workbench.explorer.fileView', group: '1_transfer@2' }, { command: 'elevenex.code.download', when: 'view == workbench.explorer.fileView', group: '1_transfer@3' }] },
    commands: [
      { command: 'elevenex.code.preview-html', title: 'Open Preview', category: 'HTML', icon: `$(${htmlPreviewIcon})` },
      { command: 'elevenex.code.preview-html-side', title: 'Open Preview to the Side', category: 'HTML', icon: `$(${htmlPreviewIcon})` },
      { command: 'elevenex.code.preview-html-source', title: 'Show Source', category: 'HTML', icon: '$(go-to-file)' },
      { command: 'elevenex.code.refresh-html-preview', title: 'Refresh Preview', category: 'HTML', icon: '$(refresh)' },
      ...previewZoomCommands,
      { command: 'elevenex.code.upload', enablement: '!elevenex.transferRunning', title: 'Upload Files…', category: 'Task', icon: '$(cloud-upload)' },
      { command: 'elevenex.code.upload-folder', enablement: '!elevenex.transferRunning', title: 'Upload Folder…', category: 'Task', icon: '$(new-folder)' },
      { command: 'elevenex.code.download', enablement: '!elevenex.transferRunning', title: 'Download…', category: 'Task', icon: '$(cloud-download)' },
      { command: 'elevenex.code.find-file', title: 'Find file', icon: '$(search)' }, { command: 'elevenex.code.browse-files', title: 'Browse task files', icon: '$(files)' }, { command: 'elevenex.code.dismiss-files', title: 'Back to editor (Esc)', icon: '$(arrow-left)' }, { command: 'elevenex.code.reconnect', title: 'Reconnect task workspace' }, { command: 'elevenex.code.reconcile-save', title: 'Inspect unconfirmed task save' }, { command: 'elevenex.code.return-to-chat', title: 'Return to chat', enablement: 'elevenex.embedded' }],
    keybindings: [{ command: 'elevenex.code.preview-html', key: 'ctrl+shift+v', mac: 'cmd+shift+v', when: htmlPreviewKeys }, { command: 'elevenex.code.preview-html-side', key: 'ctrl+k v', mac: 'cmd+k v', when: htmlPreviewKeys }, { command: 'elevenex.code.preview-html-source', key: 'ctrl+shift+v', mac: 'cmd+shift+v', when: htmlPreviewActive }, { command: 'elevenex.code.find-file', key: 'ctrl+p', mac: 'cmd+p', when: 'elevenex.compactFiles && !inQuickOpen' }, { command: 'list.toggleExpand', key: 'enter', mac: 'enter', when: 'elevenex.compactFiles && filesExplorerFocus && listFocus && explorerResourceIsFolder && !inputFocus' }, { command: 'explorer.openAndPassFocus', key: 'enter', mac: 'enter', when: 'elevenex.compactFiles && filesExplorerFocus && listFocus && !explorerResourceIsFolder && !inputFocus' }, { command: 'elevenex.code.browse-files', key: 'ctrl+shift+e', mac: 'cmd+shift+e', when: 'elevenex.compact' }, { command: 'elevenex.code.browse-files', key: 'ctrl+b', mac: 'cmd+b', when: 'elevenex.compact' }, { command: 'elevenex.code.dismiss-files', key: 'ctrl+b', mac: 'cmd+b', when: 'elevenex.compactFiles && elevenex.hasEditors' }, { command: 'elevenex.code.dismiss-files', key: 'escape', when: 'elevenex.compactFiles && elevenex.hasEditors && !inputFocus && !contextMenuVisible && !listFindWidgetVisible' }, { command: 'workbench.action.quickTextSearch', key: 'ctrl+shift+f', mac: 'cmd+shift+f', when: 'elevenex.compact' }, { command: 'elevenex.code.return-to-chat', key: 'ctrl+shift+r', mac: 'cmd+shift+r', when: 'elevenex.embedded' }],
  },
};
export function codePolicy(authority: string, nonce: string, extensionWorker = false, hashes: readonly string[] = [], shellOrigin = 'app://elevenex'): string {
  // Upstream CommonJS web extensions are evaluated only in the separate worker
  // origin. The application shell and workbench main document never gain eval.
  return ["default-src 'none'", `script-src 'self' https://${authority} https://*.${authority} 'nonce-${nonce}' 'wasm-unsafe-eval'${extensionWorker ? " 'unsafe-eval'" : ''}${hashes.map(hash => ` 'sha256-${hash}'`).join('')}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self'", "worker-src 'self' blob:", `connect-src 'self' https://*.${authority} https://${authority}`, `frame-src https://*.${authority}`, "base-uri 'none'", "object-src 'none'", `frame-ancestors 'self' https://${authority} ${shellOrigin}`, "form-action 'none'"].join('; ');
}
function colors(css: string, dark: boolean): Record<string, string> {
  const block = dark ? css.match(/\[data-theme="dark"\]\s*\{([^}]+)/)?.[1] : css.match(/:root,\s*\[data-theme="light"\]\s*\{([^}]+)/)?.[1];
  return Object.fromEntries([...((block ?? '').matchAll(/--([a-z-]+):\s*(#[a-fA-F0-9]+);/g))].map(m => [m[1]!, m[2]!]));
}
export function workbenchDocument(workspace: WorkspaceDescriptor, authority: string, tokens: string, dark: boolean, shellOrigin = 'app://elevenex'): { html: string; policy: string } {
  const nonce = randomBytes(18).toString('base64');
  const lightPalette = colors(tokens, false), darkPalette = colors(tokens, true);
  const palette = dark ? darkPalette : lightPalette;
  const uiColors = (palette: Record<string, string>) => ({
    'editor.background': palette['surface'], 'editor.foreground': palette['ink'], 'sideBar.background': palette['surface-sunken'], 'sideBar.foreground': palette['ink'],
    'activityBar.background': palette['surface'], 'activityBar.foreground': palette['ink'], 'activityBarBadge.background': palette['accent'], 'activityBarBadge.foreground': palette['on-accent'],
    'statusBar.background': palette['surface-sunken'], 'statusBar.foreground': palette['ink-muted'], 'statusBar.noFolderBackground': palette['surface-sunken'], 'statusBarItem.remoteBackground': palette['surface-sunken'], 'statusBarItem.remoteForeground': palette['ink-muted'], 'titleBar.activeBackground': palette['surface'], 'titleBar.activeForeground': palette['ink-muted'], 'titleBar.inactiveBackground': palette['surface'], 'titleBar.inactiveForeground': palette['ink-muted'],
    'editorGroupHeader.tabsBackground': palette['surface-sunken'], 'tab.activeBackground': palette['surface'], 'tab.activeForeground': palette['ink'], 'tab.inactiveForeground': palette['ink-muted'],
    'focusBorder': palette['accent'], 'button.background': palette['accent'], 'button.foreground': palette['on-accent'],
    'input.background': palette['surface-raised'], 'input.foreground': palette['ink'], 'input.border': palette['line'], 'panel.background': palette['surface'], 'panel.border': palette['line'],
    'input.placeholderForeground': palette['ink-muted'], 'inputOption.activeBackground': palette['accent-soft'], 'inputOption.activeBorder': palette['accent'],
    'list.activeSelectionBackground': palette['accent-soft'], 'list.activeSelectionForeground': palette['ink'], 'list.inactiveSelectionBackground': palette['surface-sunken'], 'list.inactiveSelectionForeground': palette['ink'],
    'list.focusBackground': palette['accent-soft'], 'list.focusForeground': palette['ink'], 'list.highlightForeground': palette['accent'], 'list.focusOutline': palette['accent'],
    'quickInput.background': palette['surface-raised'], 'quickInput.foreground': palette['ink'], 'quickInputList.focusBackground': palette['accent-soft'], 'quickInputList.focusForeground': palette['ink'],
    'editor.selectionBackground': palette['accent-soft'], 'editor.selectionForeground': palette['ink'], 'editor.lineHighlightBackground': palette['surface-sunken'], 'editor.lineHighlightBorder': palette['surface-sunken'],
    'editorLineNumber.foreground': palette['ink-muted'], 'editorLineNumber.activeForeground': palette['ink'], 'editorGroup.border': palette['line'], 'tab.inactiveBackground': palette['surface-sunken'],
    'badge.background': palette['accent-soft'], 'badge.foreground': palette['accent'], 'progressBar.background': palette['accent'], 'sash.hoverBorder': palette['accent'],
  });
  const syntaxColors = (palette: Record<string, string>) => ({ comments: palette['ink-muted'], strings: palette['code-string'], keywords: palette['code-keyword'], numbers: palette['code-number'], functions: palette['code-function'], types: palette['code-function'], variables: palette['ink'] });
  // In web, layout controls force the custom title bar to remain visible even
  // with the command center off. Disabling them lets upstream reclaim its row;
  // window.customTitleBarVisibility is a desktop-only setting.
  const options = {
    workspace: { folderUri: { scheme: 'elevenex-task', authority: workspace.storageIdentity, path: '/' } },
    webviewEndpoint: codeWebviewEndpoint(authority),
    additionalBuiltinExtensions: [{ scheme: 'https', authority, path: CODE_EXTENSION_PATH }],
    enabledExtensionProposedApi: ['elevenex.task-workspace'],
    productConfiguration: { nameShort: 'Code OSS', nameLong: 'Code OSS', applicationName: 'elevenex-code', quality: 'stable', commit: 'elevenex-code-oss-1.144.0', enableTelemetry: false, webEndpointUrlTemplate: `https://{{uuid}}.${authority}`, extensionEnabledApiProposals: { 'elevenex.task-workspace': ['fileSearchProvider', 'textSearchProvider'] } },
    configurationDefaults: { 'telemetry.telemetryLevel': 'off', 'chat.disableAIFeatures': true, 'chat.agentFilesLocations': {}, 'chat.agentSkillsLocations': {}, 'chat.instructionsFilesLocations': {}, 'chat.hookFilesLocations': {}, 'chat.useAgentSkills': false, 'chat.useHooks': false, 'chat.useClaudeHooks': false, 'workbench.startupEditor': 'none', 'workbench.tips.enabled': false, 'workbench.colorTheme': dark ? 'Dark Modern' : 'Light Modern', 'workbench.colorCustomizations': { '[Dark Modern]': uiColors(darkPalette), '[Light Modern]': uiColors(lightPalette) }, 'editor.tokenColorCustomizations': { '[Dark Modern]': syntaxColors(darkPalette), '[Light Modern]': syntaxColors(lightPalette) }, 'window.autoDetectColorScheme': false, 'workbench.preferredDarkColorTheme': 'Dark Modern', 'workbench.preferredLightColorTheme': 'Light Modern', 'editor.fontFamily': '"Geist Mono", monospace', 'editor.fontSize': 12.5, 'editor.editContext': false, 'editor.experimentalGpuAcceleration': 'off', 'editor.minimap.enabled': false, 'files.autoSave': 'afterDelay', 'files.autoSaveDelay': 1000, 'files.hotExit': 'onExitAndWindowClose', 'window.menuBarVisibility': 'compact', 'window.titleBarStyle': 'custom', 'window.commandCenter': false, 'workbench.layoutControl.enabled': false, 'window.title': 'Code', 'chat.microsoftAuthentication.enabled': false, 'security.workspace.trust.enabled': false, 'search.followSymlinks': false, 'extensions.ignoreRecommendations': true },
    windowIndicator: { label: '$(code)', tooltip: 'Task workspace' },
    defaultLayout: { views: [{ id: 'workbench.explorer.fileView' }] },
    enableWorkspaceTrust: false,
  };
  // The pinned workbench has no extension slot in place of its folder title.
  // Keep the native action and its keyboard/tooltip ownership; only its compact
  // header presentation changes. Expanded Explorer retains its upstream title.
  const header = '.elevenex-compact-files .part.auxiliarybar > .title:has(.action-label[aria-label^="Find file"])';
  const find = '.action-label[aria-label^="Find file"]';
  const uiTokens = Object.fromEntries([...tokens.matchAll(/--(space-[126]|control-height|radius-sm|text-caption-size|text-ui-size|text-ui-weight):\s*([^;]+);/g)].map(match => [match[1], match[2]]));
  // Style the contributed icon only in the native editor toolbar. Code OSS
  // keeps ownership of the action, accessible name, tooltip and Alt behavior.
  const previewToolbar = '.monaco-workbench:is(.vs, .vs-dark) .part.editor .editor-group-container > .title';
  const previewAction = `${previewToolbar} .editor-actions .action-item .action-label.codicon-${htmlPreviewIcon}`;
  const previewActionCss = `
    .monaco-workbench.vs { --preview-accent: ${lightPalette['accent']}; --preview-surface: ${lightPalette['accent-soft']}; }
    .monaco-workbench.vs-dark { --preview-accent: ${darkPalette['accent']}; --preview-surface: ${darkPalette['accent-soft']}; }
    ${previewToolbar}:has(.editor-actions .codicon-${htmlPreviewIcon}) { container-type: inline-size; }
    ${previewAction} {
      box-sizing: border-box;
      width: auto;
      height: ${uiTokens['space-6']};
      padding: 0 ${uiTokens['space-2']};
      gap: ${uiTokens['space-1']};
      border-radius: ${uiTokens['radius-sm']};
      background-color: var(--preview-surface);
      color: var(--preview-accent);
    }
    ${previewAction}::after {
      content: 'Preview' / '';
      font: ${uiTokens['text-ui-weight']} ${uiTokens['text-caption-size']} 'Instrument Sans', sans-serif;
    }
    ${previewAction}:hover { background-color: color-mix(in srgb, var(--preview-accent) 5%, var(--preview-surface)); }
    ${previewAction}:active { background-color: color-mix(in srgb, var(--preview-accent) 8%, var(--preview-surface)); }
    ${previewAction}:focus-visible { outline: 1px solid var(--preview-accent); outline-offset: 1px; }
    @container (width < 260px) {
      ${previewAction} { padding-inline: ${uiTokens['space-1']}; }
      ${previewAction}::after { content: none; }
    }
  `;
  // The pinned web embedder has no API for removing built-in view containers.
  // Hide only these navigation items (including their keyboard targets), in
  // both expanded and standalone workbenches. Source Control stays available.
  const navigationCss = `
    .monaco-workbench .composite-bar .action-item:has(> .action-label.codicon-run-view-icon),
    .monaco-workbench .composite-bar .action-item:has(> .action-label.codicon-extensions-view-icon) { display: none !important; }
  `;
  const compactHeaderCss = `
    ${header} > .title-label { display: none; }
    ${header} > .title-actions { padding-left: 0; }
    ${header} .monaco-action-bar { width: 100%; }
    ${header} .actions-container > .action-item:has(${find}) { display: flex; flex: 1; min-width: 0; margin: 0 ${uiTokens['space-2'] ?? '0'} 0 0; }
    ${header} ${find} { display: inline-flex; align-items: center; box-sizing: border-box; width: 100%; height: ${uiTokens['control-height'] ?? 'auto'}; margin: 0; padding: 0 ${uiTokens['space-2'] ?? '0'}; gap: ${uiTokens['space-2'] ?? 'normal'}; border-radius: ${uiTokens['radius-sm'] ?? '0'}; background: color-mix(in srgb, var(--vscode-toolbar-hoverBackground) 45%, transparent); }
    ${header} ${find}:hover, ${header} ${find}:focus-visible { background: var(--vscode-toolbar-hoverBackground); }
    ${header} ${find}:active { background: var(--vscode-toolbar-activeBackground, var(--vscode-toolbar-hoverBackground)); }
    ${header} ${find}::before { flex: none; }
    ${header} ${find}::after { content: 'Find file…'; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: 'Instrument Sans', sans-serif; font-size: ${uiTokens['text-ui-size'] ?? 'inherit'}; font-weight: ${uiTokens['text-ui-weight'] ?? 'inherit'}; }
  `;
  const json = JSON.stringify(options).replaceAll('<', '\\u003c');
  return { policy: codePolicy(authority, nonce, false, [], shellOrigin), html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Code OSS</title><link rel="icon" href="/assets/favicon.ico"><link rel="stylesheet" href="/assets/out/vs/workbench/workbench.web.main.internal.css"><style nonce="${nonce}">html,body{height:100%;margin:0;background:${palette['surface']}}@font-face{font-family:'Geist Mono';src:url('/fonts/geist-mono.woff2');font-weight:100 900;font-display:swap}@font-face{font-family:'Instrument Sans';src:url('/fonts/instrument-sans.woff2');font-weight:100 900;font-display:swap}body,.monaco-workbench{font-family:'Instrument Sans',sans-serif}${navigationCss}${compactHeaderCss}${previewActionCss}</style></head><body></body><script nonce="${nonce}" type="module">${"(" + keepWorkbenchFocusLocal.toString() + ")()"};void navigator.storage.persist().catch(()=>false);globalThis._VSCODE_FILE_ROOT=location.origin+'/assets/out/';await import('/assets/out/nls.messages.js');const [{create,URI,commands},{FilesFocus}]=await Promise.all([import('/assets/out/vs/workbench/workbench.web.main.internal.js'),import('${CODE_EXTENSION_PATH}/files-focus.browser.js')]);const filesFocus=new FilesFocus(document,()=>commands.executeCommand('elevenex.code.dismiss-files'));addEventListener('pagehide',()=>filesFocus.dispose(),{once:true});const config=${json};const initial=config.workspace;initial.folderUri=URI.from(initial.folderUri);delete config.workspace;create(document.body,{...config,commands:[{id:'explorer.download',handler:(...args)=>commands.executeCommand('elevenex.code.download',...args)},{id:'explorer.upload',handler:(...args)=>commands.executeCommand('elevenex.code.upload',...args)},{id:'elevenex.code.files-layout',handler:(browsing)=>{if(typeof browsing==='boolean')filesFocus.setBrowsing(browsing);}}],workspaceProvider:{workspace:initial,trusted:true,open:async()=>false}});</script></html>` };
}
