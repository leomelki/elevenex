/** Markdown can use a URL-style drive path even without a file: scheme.
 * Strip its leading slash on the task host, where the path will be resolved. */
export function normalizeMarkdownFilePath(path: string): string {
  return process.platform === 'win32' && /^\/[a-z]:[\\/]/i.test(path)
    ? path.slice(1)
    : path;
}
