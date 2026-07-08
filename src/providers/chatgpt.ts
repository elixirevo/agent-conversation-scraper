import type { Conversation, ConversationRef, Message } from '../lib/schema.js';
import { normalizeRole, toIso, type ApiClassification, type ProviderAdapter } from './types.js';

const UUID = '[0-9a-f-]{36}';

// NOTE: endpoint shapes verified against the ChatGPT web app's backend-api.
// These change over time — parsing below is defensive; DOM fallback covers gaps.

function extractText(content: unknown): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  const c = content as Record<string, any>;
  switch (c.content_type) {
    case 'text':
      return (c.parts ?? []).filter((p: unknown) => typeof p === 'string').join('\n');
    case 'code':
      return '```' + (c.language && c.language !== 'unknown' ? c.language : '') + '\n' + (c.text ?? '') + '\n```';
    case 'multimodal_text':
      return (c.parts ?? [])
        .map((p: any) => {
          if (typeof p === 'string') return p;
          if (p?.content_type === 'image_asset_pointer') return '_[image]_';
          if (p?.content_type === 'audio_transcription') return p.text ?? '';
          return p?.text ?? '';
        })
        .filter(Boolean)
        .join('\n');
    case 'thoughts':
      return (c.thoughts ?? []).map((t: any) => t?.content ?? '').filter(Boolean).join('\n\n');
    case 'execution_output':
      return c.text ? '```\n' + c.text + '\n```' : '';
    default:
      if (Array.isArray(c.parts)) return c.parts.filter((p: unknown) => typeof p === 'string').join('\n');
      return typeof c.text === 'string' ? c.text : '';
  }
}

export const chatgpt: ProviderAdapter = {
  id: 'chatgpt',
  needsAuthHeader: true,
  supportsBulk: true,

  hostMatch: (host) => host.endsWith('chatgpt.com') || host.endsWith('openai.com'),

  parsePageUrl(url) {
    const m = new URL(url).pathname.match(new RegExp(`/c/(${UUID})`));
    return m ? m[1] : null;
  },

  classifyApi(url) {
    let m = url.match(new RegExp(`/backend-api/conversation/(${UUID})`));
    if (m) return { kind: 'conversation', conversationId: m[1] } as ApiClassification;
    if (/\/backend-api\/conversations(\?|$)/.test(url)) return { kind: 'list' };
    return null;
  },

  parseConversation(body, ctx) {
    const data = body as Record<string, any> | null;
    if (!data || typeof data !== 'object' || !data.mapping) return null;
    const mapping = data.mapping as Record<string, any>;

    // Walk the active path: from current_node up its parent chain, then reverse.
    const chain: any[] = [];
    const seen = new Set<string>();
    let nodeId: string | undefined = data.current_node;
    while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
      seen.add(nodeId);
      chain.push(mapping[nodeId]);
      nodeId = mapping[nodeId].parent;
    }
    chain.reverse();

    const messages: Message[] = [];
    let model: string | undefined;
    for (const node of chain) {
      const msg = node.message;
      if (!msg) continue;
      if (msg.metadata?.is_visually_hidden_from_conversation) continue;
      const role = normalizeRole(msg.author?.role);
      if (!role) continue;
      const text = extractText(msg.content);
      if (!text.trim()) continue;
      const slug = msg.metadata?.model_slug;
      if (slug) model = slug;
      messages.push({
        id: msg.id,
        role,
        content: text,
        model: slug,
        createdAt: toIso(msg.create_time),
      });
    }

    const conversationId = data.conversation_id ?? this.parsePageUrl(ctx.pageUrl) ?? '';
    return {
      provider: 'chatgpt',
      conversationId,
      title: data.title || 'ChatGPT conversation',
      url: conversationId ? this.pageUrlFor(conversationId) : ctx.pageUrl,
      model,
      createdAt: toIso(data.create_time),
      updatedAt: toIso(data.update_time),
      messages,
      scrapedAt: new Date().toISOString(),
      source: 'network',
    } satisfies Conversation;
  },

  parseList(body) {
    const data = body as Record<string, any> | null;
    const items = data?.items;
    if (!Array.isArray(items)) return [];
    return items.map((it: any) => ({
      provider: 'chatgpt' as const,
      conversationId: it.id,
      title: it.title || 'Untitled',
      createdAt: toIso(it.create_time),
      updatedAt: toIso(it.update_time),
    })) as ConversationRef[];
  },

  listApiUrl: (_ctx, offset) => `/backend-api/conversations?offset=${offset}&limit=100&order=updated`,

  conversationApiUrl: (id) => `/backend-api/conversation/${id}`,

  pageUrlFor: (id) => `https://chatgpt.com/c/${id}`,
};
