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
  for (const a of cm.attachments ?? []) {
    out.push({ name: a.file_name, kind: a.file_type, content: a.extracted_content });
  }
  for (const f of cm.files ?? []) {
    out.push({ name: f.file_name ?? f.file_uuid, kind: f.file_kind });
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
