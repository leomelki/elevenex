export const TASK_ARTEFACT_INSTRUCTIONS = `## Task artefacts
- In a coding session, publish a report, comparison, diagram, image or interactive example when it helps the user inspect results or decide. Keep simple answers in chat and follow the user's requested format. Ask for decisions in chat or the harness question tool.
- Register a snapshot with publish_artefact. A short Markdown or HTML document takes one call with id, title, format and content. For a bar or line chart, pass chart instead of content. For an existing file, pass its relative path instead of copying its bytes into the conversation.
- Use source "managed" for drafts and generated files in the supplied task artefact directory. If your harness lacks native directory access, write_artefact_file can stage a file there. Use source "checkout" for project files. Saving a file alone does not publish it. For HTML bundles pass the entry path and list its resources in files. Consult artefact_format_guide when needed. Respect current permissions and plan mode.
- Give the takeaway in chat and put the returned chatLink on its own line. Read a user's reference directly with read_artefact(link). Use list_artefacts for discovery and list_artefact_versions for history. To revise a publication, reuse its ID and pass the current expectedRevision. If publishing is unavailable, share the result in chat.`;

export function nativeArtefactDirectoryInstructions(directory: string): string {
  return `Managed artefact directory for native file tools: ${JSON.stringify(directory)}. Use paths relative to it with source "managed" when publishing. The repository checkout is your working directory.`;
}
