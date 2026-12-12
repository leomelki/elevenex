import { PANEL_TOOLS, type PanelCommandAction, type PanelPlace, type PanelTarget, type PanelTool, type PanelToolItem } from './panel-navigation.models';

const aliases: Readonly<Record<PanelTool, string>> = {
  tasks: 'plan progress',
  changes: 'diff review files',
  browser: 'web preview page',
  terminal: 'shell console',
  code: 'editor source files',
  artefacts: 'artifacts documents',
  apps: 'applications ports servers',
};

const toolWords = PANEL_TOOLS.flatMap(tool => [tool.label.toLowerCase(), ...aliases[tool.id].split(' ')]);

/** Search other task pages by task words only. The tool qualifier is applied locally to each destination. */
export function panelTaskSearchText(query: string): string {
  const words = query.trim().split(/\s+/u).filter(Boolean);
  const task = words.filter(word => word.length < 2 || !toolWords.some(name => name.startsWith(word.toLowerCase()))).join(' ');
  return task.length < 2 || /^(all|all tasks|recent|recent places)$/iu.test(task) ? '' : task;
}

interface PanelCommand {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly icon: string;
  readonly shortcut?: string;
  readonly destination: PanelPlace | string;
  readonly group: string;
  readonly keywords: string;
}

function placeKey(place: PanelPlace): string {
  return `place/${place.taskId ?? 'all'}/${place.tool}`;
}

/** Build the searchable index from the owner's bounded task window, excluding unavailable destinations. */
export function panelCommands(
  targets: readonly PanelTarget[],
  tools: readonly PanelToolItem[],
  current: number | null,
  recent: readonly PanelPlace[],
  actions: readonly PanelCommandAction[],
): readonly PanelCommand[] {
  const places = new Map<string, PanelCommand>();
  const combined = targets.some(target => target.id === null);
  for (const target of targets) {
    for (const tool of tools) {
      if (target.tools && !target.tools.includes(tool.id)) continue;
      // The lead plan is one destination even when all of its children offer the Tasks tool.
      if (tool.id === 'tasks' && combined && target.id !== null) continue;
      const place = { taskId: target.id, tool: tool.id };
      const id = placeKey(place);
      places.set(id, {
        id, destination: place, label: tool.label, detail: target.label, icon: tool.icon,
        group: current === target.id ? 'Current target' : 'Other tasks',
        keywords: `${tool.label} ${aliases[tool.id]} ${target.label} ${target.detail ?? ''}`.toLowerCase(),
      });
    }
  }
  const result: PanelCommand[] = [];
  for (const place of recent) {
    const key = placeKey(place);
    const command = places.get(key);
    if (command) {
      result.push({ ...command, group: 'Recent places' });
      places.delete(key);
    }
  }
  const remaining = Array.from(places.values());
  result.push(...remaining.filter(item => item.group === 'Current target'));
  for (const action of actions) {
    result.push({
      ...action, id: `action/${action.id}`, detail: action.detail ?? '', destination: action.id, group: 'Actions',
      keywords: `${action.label} ${action.detail ?? ''}`.toLowerCase(),
    });
  }
  return result.concat(remaining.filter(item => item.group !== 'Current target'));
}

export function searchPanelCommands(commands: readonly PanelCommand[], query: string): readonly PanelCommand[] {
  const text = query.trim().toLowerCase();
  if (!text) return commands;
  if (text === 'recent' || text === 'recent places') return commands.filter(command => command.group === 'Recent places');
  const words = text.split(/\s+/u);
  const matches = [];
  for (const command of commands) {
    if (!words.every(word => command.keywords.includes(word))) continue;
    const label = command.label.toLowerCase(), detail = command.detail.toLowerCase();
    // Visible exact names win over an alias or a match in the task's state.
    const score = (label === text || detail === text ? 2 : 0)
      + words.filter(word => label.includes(word) || detail.includes(word)).length;
    matches.push({ command, score });
  }
  return matches.sort((a, b) => b.score - a.score).map(match => match.command);
}
