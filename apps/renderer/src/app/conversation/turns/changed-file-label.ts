export interface ChangedFileLabel {
  readonly name: string;
  /** Short folder context: up to the last three folders, elided with `…/`. */
  readonly folder: string;
}

const visibleFolders = 3;

/**
 * Display parts for a changed path. Captured changes are workspace-relative,
 * but provider tool fallbacks can report absolute POSIX or Windows paths; the
 * leaf folders identify the file, while the full path stays in the tooltip.
 */
export function changedFileLabel(path: string): ChangedFileLabel {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  const name = parts.pop() ?? path;
  const absolute = /^([/\\]|[A-Za-z]:)/.test(path);
  if (absolute && /^[A-Za-z]:$/.test(parts[0] ?? "")) parts.shift();
  const shown = parts.slice(-visibleFolders);
  const elided = absolute || shown.length < parts.length;
  return { name, folder: shown.length ? (elided ? "…/" : "") + shown.join("/") : "" };
}
