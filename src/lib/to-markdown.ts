import type { Conversation, Role } from './schema.js';

const ROLE_LABEL: Record<Role, string> = {
  user: '🧑 User',
  assistant: '🤖 Assistant',
  system: '⚙️ System',
  tool: '🔧 Tool',
};

/** Make a site-relative attachment URL absolute so it still works offline. */
function absoluteUrl(url: string, conversationUrl: string): string {
  if (!url.startsWith('/')) return url;
  try {
    return new URL(url, conversationUrl).href;
  } catch {
    return url;
  }
}

/** Render a normalized Conversation as a human-readable Markdown document. */
export function conversationToMarkdown(c: Conversation): string {
  const out: string[] = [];
  out.push(`# ${c.title || 'Untitled conversation'}`, '');
  out.push(`- **Provider:** ${c.provider}`);
  if (c.model) out.push(`- **Model:** ${c.model}`);
  out.push(`- **URL:** ${c.url}`);
  if (c.createdAt) out.push(`- **Created:** ${c.createdAt}`);
  if (c.updatedAt) out.push(`- **Updated:** ${c.updatedAt}`);
  out.push(`- **Saved:** ${c.scrapedAt} _(source: ${c.source})_`);
  out.push('', '---', '');

  for (const m of c.messages) {
    out.push(`## ${ROLE_LABEL[m.role] ?? m.role}`);
    if (m.model && m.model !== c.model) out.push(`_${m.model}_`);
    out.push('');
    out.push((m.content || '').trim());
    out.push('');
    if (m.attachments?.length) {
      out.push('**Files:**');
      for (const a of m.attachments) {
        const name = a.name || a.kind || 'attachment';
        if (a.savedPath) {
          const isImage = (a.kind ?? '').startsWith('image') || /\.(png|jpe?g|gif|webp|svg)$/i.test(a.savedPath);
          // Saved next to this document, so a relative link resolves offline.
          out.push(`- ${isImage ? '!' : ''}[${name}](${a.savedPath})`);
        } else if (a.url) {
          // Not downloaded (disabled or failed) — keep a usable link to the original.
          out.push(`- [${name}](${absoluteUrl(a.url, c.url)})`);
        } else {
          out.push(`- ${name}`);
        }
      }
      out.push('');
    }
    out.push('---', '');
  }
  return out.join('\n');
}
