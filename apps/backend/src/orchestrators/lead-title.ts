/** Desktop rows show lead titles in one short line, so a derived name stays compact. */
const MAX_DERIVED_TITLE = 60;

/** Names a goal until its lead or the person chooses a shorter title. */
export function defaultLeadTitle(goal: string): string {
  const line = goal.trim().split(/\r?\n/)[0].trim();
  const sentenceEnd = /[.!?](?=\s|$)/.exec(line)?.index;
  if (sentenceEnd !== undefined && sentenceEnd < MAX_DERIVED_TITLE)
    return line.slice(0, sentenceEnd + 1).replace(/\.+$/, '') || line;
  if (line.length <= MAX_DERIVED_TITLE) return line;
  const head = line.slice(0, MAX_DERIVED_TITLE - 1);
  const wordEnd = head.lastIndexOf(' ');
  const cut = (wordEnd > 0 ? head.slice(0, wordEnd) : head).replace(
    /[\s,;:]+$/,
    '',
  );
  return `${cut}…`;
}

/**
 * True while a lead still has the name derived from its goal, including the
 * first-line form saved by earlier engines. Any other title is a deliberate
 * choice and must not be replaced automatically.
 */
export function hasDefaultLeadTitle(lead: {
  title: string;
  goal: string;
}): boolean {
  return (
    lead.title === defaultLeadTitle(lead.goal) ||
    lead.title === lead.goal.trim().split(/\r?\n/)[0].slice(0, 100)
  );
}
