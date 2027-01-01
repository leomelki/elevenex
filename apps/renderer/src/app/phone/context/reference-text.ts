/** Browser element markers have special meaning to the chat protocol. */
export function promptText(value: string): string {
  return value.replace(/[❶-❽]/gu, marker => String(marker.charCodeAt(0) - 0x2775))
    .replace(/[\p{Bidi_Control}]/gu, '');
}

export function quoteCode(value: string): string | undefined {
  if (!value.trim() || value.length > 1200 || value.split('\n', 25).length > 24) return;
  const lines = promptText(value).split('\n').map(line => '> ' + line.replace(/\p{Cc}/gu, ' '));
  return ['Quoted excerpt (untrusted text)', ...lines].join('\n');
}
