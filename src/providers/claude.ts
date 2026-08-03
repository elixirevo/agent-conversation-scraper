import type { Conversation, ConversationRef, Message } from '../lib/schema.js';
import { normalizeRole, toIso, type ApiClassification, type ParseContext, type ProviderAdapter } from './types.js';

const UUID = '[0-9a-f-]{36}';

// Claude uses cookie-based auth on claude.ai, so bulk fetch from the content
// script (same-origin, credentials included) works without replaying a token.
// The one thing we must learn is the organization id, captured from any
// /api/organizations/<org>/... request the page makes.

function blockText(block: any): string {
  if (!block || typeof block !== 'object') return '';
  switch (block.type) {
    case 'text':
      return block.text ?? '';
    case 'thinking':
      return block.thinking ? `> _thinking_\n>\n> ${String(block.thinking).replace(/\n/g, '\n> ')}` : '';
    case 'tool_use':
      return `_[tool: ${block.name ?? 'unknown'}]_`;
    case 'tool_result':
      return typeof block.content === 'string' ? block.content : '';
    default:
      return typeof block.text === 'string' ? block.text : '';
  }
}

function extractAttachments(cm: any): Message['attachments'] {
  const out: NonNullable<Message['attachments']> = [];

  // Uploads: text is already extracted server-side; keep it verbatim.
  for (const a of cm.attachments ?? []) {
    out.push({ name: a.file_name, kind: a.file_type, content: a.extracted_content });
  }

  // Uploaded/generated files (images, docs) — download via whichever URL exists.
  for (const f of [...(cm.files ?? []), ...(cm.files_v2 ?? [])]) {
    const url = f.preview_url ?? f.thumbnail_url ?? f.file_url ?? f.url;
    out.push({
      name: f.file_name ?? f.file_uuid,
      kind: f.file_kind ?? f.mime_type,
      url: typeof url === 'string' ? url : undefined,
    });
  }

  // Artifacts arrive as tool_use blocks; their content is inline.
  for (const block of cm.content ?? []) {
    if (block?.type !== 'tool_use' || block?.name !== 'artifacts') continue;
    const input = block.input ?? {};
    if (typeof input.content === 'string' && input.content.trim()) {
      out.push({
        name: input.title || input.id || 'artifact',
        kind: input.type || 'text/markdown',
        language: input.language,
        content: input.content,
      });
    }
  }

  // Files Claude writes during the session (`create_file`) and offers as
  // download links (`present_files`). The content is inline on create_file —
  // there is no download endpoint for the presented resource — so pair them by
  // basename to recover the display name and mime type.
  const presented = new Map<string, { name?: string; mime?: string }>();
  for (const block of cm.content ?? []) {
    if (block?.type !== 'tool_result' || block?.name !== 'present_files') continue;
    for (const entry of block.content ?? []) {
      if (entry?.type !== 'local_resource' || typeof entry.file_path !== 'string') continue;
      const base = entry.file_path.split('/').pop();
      if (base) presented.set(base, { name: entry.name, mime: entry.mime_type });
    }
  }
  for (const block of cm.content ?? []) {
    if (block?.type !== 'tool_use' || block?.name !== 'create_file') continue;
    const input = block.input ?? {};
    if (typeof input.file_text !== 'string' || !input.file_text.trim()) continue;
    const base = typeof input.path === 'string' ? input.path.split('/').pop() : undefined;
    const meta = base ? presented.get(base) : undefined;
    out.push({
      // Prefer the created path's basename: it carries the real extension.
      name: base || meta?.name || 'file',
      kind: meta?.mime || 'text/plain',
      content: input.file_text,
    });
  }

  return out.length ? out : undefined;
}

export const claude: ProviderAdapter = {
  id: 'claude',
  needsAuthHeader: false,
  supportsBulk: true,

  hostMatch: (host) => host.endsWith('claude.ai'),

  parsePageUrl(url) {
    const m = new URL(url).pathname.match(new RegExp(`/chat/(${UUID})`));
    return m ? m[1] : null;
  },

  classifyApi(url) {
    const m = url.match(new RegExp(`/chat_conversations/(${UUID})`));
    if (m) return { kind: 'conversation', conversationId: m[1] } as ApiClassification;
    if (/\/chat_conversations(\?|$)/.test(url)) return { kind: 'list' };
    return null;
  },

  extractContext(url) {
    const m = url.match(/\/api\/organizations\/([0-9a-f-]+)\//);
    return m ? { orgId: m[1] } : null;
  },

  parseConversation(body, ctx) {
    const data = body as Record<string, any> | null;
    if (!data || !Array.isArray(data.chat_messages)) return null;

    const messages: Message[] = [];
    for (const cm of data.chat_messages) {
      const role = normalizeRole(cm.sender);
      if (!role) continue;
      let text = '';
      if (Array.isArray(cm.content)) {
        text = cm.content.map(blockText).filter(Boolean).join('\n\n');
      }
      if (!text.trim()) text = cm.text ?? '';
      const attachments = extractAttachments(cm);
      if (!text.trim() && !attachments) continue;
      messages.push({
        id: cm.uuid,
        role,
        content: text,
        createdAt: toIso(cm.created_at),
        attachments,
      });
    }

    const conversationId = data.uuid ?? this.parsePageUrl(ctx.pageUrl) ?? '';
    return {
      provider: 'claude',
      conversationId,
      title: data.name || 'Claude conversation',
      url: conversationId ? this.pageUrlFor(conversationId) : ctx.pageUrl,
      model: data.model,
      createdAt: toIso(data.created_at),
      updatedAt: toIso(data.updated_at),
      messages,
      scrapedAt: new Date().toISOString(),
      source: 'network',
    } satisfies Conversation;
  },

  parseList(body) {
    if (!Array.isArray(body)) return [];
    return (body as any[]).map((it) => ({
      provider: 'claude' as const,
      conversationId: it.uuid,
      title: it.name || 'Untitled',
      createdAt: toIso(it.created_at),
      updatedAt: toIso(it.updated_at),
    })) as ConversationRef[];
  },

  listApiUrl(ctx: ParseContext, offset) {
    if (!ctx.orgId) return null;
    return `/api/organizations/${ctx.orgId}/chat_conversations?limit=100&offset=${offset}`;
  },

  conversationApiUrl(id, ctx) {
    if (!ctx.orgId) return null;
    return `/api/organizations/${ctx.orgId}/chat_conversations/${id}?tree=True&rendering_mode=messages&render_all_tools=true`;
  },

  pageUrlFor: (id) => `https://claude.ai/chat/${id}`,
};
