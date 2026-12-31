# Workspace panel navigation

The connected workspace owns the current conversation, panel destination, available tools, and recent places. These standalone components from `workbench/panel-navigation` accept readonly view models and emit navigation requests. Looking at another task's tools does not select its chat.

- `PanelToolRailComponent` stays in the shell when the panel closes. Supply the available `PanelToolItem[]` in shortcut order. A badge needs words explaining its count or dot. The active button emits the same tool ID so the owner can collapse the panel. Separate search and toggle buttons emit `paletteRequested` and `toggleRequested`. Set `mac` for macOS shortcut labels.
- `PanelTargetPickerComponent` names the task whose data is on screen. Pass the current workspace's bounded `PanelTarget[]`. An unmatched ID offers **Choose a task**. `targetRequested` emits the chosen ID, `pinRequested` emits the new pin state. `chatTarget` identifies the current chat's own task. Set `active=false` when the panel closes so its CDK menu dismisses immediately.
- `PanelTargetStripComponent` displays the same targets beside the tool. A tile shows the harness mark or task initials, with the supplied state in its accessible name. The strip takes one tab stop. Up, Down, Home and End move focus; Enter or Space requests a switch. It hides when fewer than two targets are available.
- `PanelCommandPaletteComponent` searches tool names, task names and common terms such as *diff*, *shell*, *preview* and *artifacts*. Each target can restrict its supported tools. The palette resolves `recent` against current targets and capabilities. An optional `actions` list supplies named workspace commands. `placeRequested` carries a task ID and tool, and `actionRequested` carries the command ID. Close the palette when either intent is accepted. Keep it mounted and bind `open` through exit for focus restoration.

The palette renders up to 24 choices at a time. Arrow keys move across page boundaries, Page Up and Page Down jump a page, and the footer buttons provide the same paging by pointer. Enter opens the focused destination. Escape closes the palette. With `recentOnly`, it opens on recent task/tool pairs, preferring the previous destination when `tool` is supplied. Repeating Ctrl/Cmd+Tab cycles through places, Shift reverses direction, and typing searches all destinations.

When the engine supports workspace task search, supply `searchTasks(text, signal)` and change its identity with the workspace scope or project. Local hits remain available immediately. After a short typing pause, task-name queries of two or more characters add up to 24 matches beyond the sidebar's loaded window. For example, *brow checkout API* searches the workspace for *checkout API* and then narrows to Browser. A tool-only or recent-places query stays local. Closing the palette, changing the task words, or replacing the provider cancels the previous search. A failed search keeps local hits and offers a retry.

**Customize tools** on the rail opens its device-local preferences. Drag the handle or use the named move buttons to reorder tools. The switches control visibility. Changes apply immediately in other windows and survive restart through local storage. Newly supported tools join the end of a saved order. **Restore defaults** restores the original arrangement. The workspace passes the full available tools to the palette and rail. Its digit shortcut handler reads `PanelToolPreferences.arrange(available)` so the shortcut and its displayed number always agree. A hidden tool can still be opened from search, a task, or a decision.

Progress is available for lead and worker tasks. It opens through the same
tool rail, palette, pin, history and saved workspace view as Changes. Opening
Progress automatically on a first visit does not insert a second history
entry. A compact view waits for an explicit open. A pinned goal uses its own
plan and ignores previews of a different goal's decisions.

Run `scripts/desktop-capture/scenarios/task-panel-navigation.mjs` against the connected workspace preview to check search, keyboard focus, pinning and switching conversations in both themes. The capture guide describes preview setup.
