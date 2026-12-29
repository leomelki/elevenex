import type { MarkdownBlock, MarkdownInline } from './markdown-parser';

function inlineText(nodes: readonly MarkdownInline[]): string {
  return nodes.map(node => 'children' in node ? inlineText(node.children) : node.text).join('');
}

/** Compact plain text for a preview. Link targets, code blocks and media stay in the full message. */
export function markdownPreview(blocks: readonly MarkdownBlock[]): string {
  return blocks.map(block => {
    switch (block.kind) {
      case 'paragraph':
      case 'heading': return inlineText(block.content);
      case 'code': return '';
      case 'quote': return markdownPreview(block.blocks);
      case 'list': return block.items.map((item, index) =>
        (block.ordered ? (block.start + index) + '. ' : '') + markdownPreview(item.blocks)).join(' ');
      case 'table': return block.headers.map(inlineText).join(' ');
      case 'embed': return block.caption;
      case 'embeds': return block.items.map(item => item.caption).join(' ');
      case 'rule': return '';
    }
  }).join(' ').replace(/\s+/g, ' ').trim();
}
