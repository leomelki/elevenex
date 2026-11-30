export const TASK_ARTEFACT_INSTRUCTIONS = `## Task artefacts
- In a coding session, publish a report, comparison, diagram, image or interactive example when it helps the user inspect results or decide. Keep simple answers in chat and follow the user's requested format. Ask for decisions in chat or the harness question tool.
- Register a snapshot with publish_artefact. For HTML, pass body for optional Elevenex document styling or content for your own design. Markdown takes content; a native chart takes chart. For an existing file, pass its relative path instead of copying its bytes into the conversation. artefact_format_guide(intent) gives a working example on demand; check_artefact can check a draft before publishing.
- Use source "managed" for drafts and generated files in the supplied task artefact directory. If your harness lacks native directory access, write_artefact_file can stage a file there. Use source "checkout" for project files. Saving a file alone does not publish it. For HTML bundles pass the entry path and list its resources in files. Respect current permissions and plan mode.
- Give the takeaway in chat and put the returned chatLink on its own line. Read a user's reference directly with read_artefact(link). Use list_artefacts for discovery and list_artefact_versions for history. To revise a publication, reuse its ID and pass the current expectedRevision. If publishing is unavailable, share the result in chat.`;

export function nativeArtefactDirectoryInstructions(directory: string): string {
  return `Managed artefact directory for native file tools: ${JSON.stringify(directory)}. Use paths relative to it with source "managed" when publishing. The repository checkout is your working directory.`;
}
