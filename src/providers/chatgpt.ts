import type { Attachment, Conversation, ConversationRef, Message } from '../lib/schema.js';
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

/** "file-service://file_ABC" / "sediment://file-ABC" -> "file_ABC". */
function assetIdOf(pointer: unknown): string | undefined {
  if (typeof pointer !== 'string') return undefined;
  const m = pointer.match(/(?:file-service|sediment):\/\/(.+)$/);
  // Ids appear as both file_… and file-… depending on vintage.
  return (m ? m[1] : /^file[-_]/.test(pointer) ? pointer : undefined) || undefined;
}

/** Images, uploads and canvas documents attached to one message. */
function extractAttachments(msg: Record<string, any>): Attachment[] | undefined {
  const out: Attachment[] = [];

  // Generated / pasted images inside multimodal content.
  for (const part of msg.content?.parts ?? []) {
    if (part && typeof part === 'object' && part.content_type === 'image_asset_pointer') {
      const id = assetIdOf(part.asset_pointer);
      if (id) out.push({ name: `image-${id}`, kind: 'image/png', assetId: id });
    }
  }

  // Code-interpreter / tool results that produced images.
  for (const m of msg.metadata?.aggregate_result?.messages ?? []) {
    const id = assetIdOf(m?.image_url ?? m?.asset_pointer);
    if (m?.message_type === 'image' && id) out.push({ name: `output-${id}`, kind: 'image/png', assetId: id });
  }

  // User uploads (the bytes live in file-service; text may also be inlined).
  for (const a of msg.metadata?.attachments ?? []) {
    if (!a?.id) continue;
    out.push({ name: a.name || a.id, kind: a.mimeType || a.mime_type, assetId: a.id });
  }

  // Files written by the code interpreter are offered as `sandbox:` links in
  // the reply text; the bytes are fetched later via the interpreter endpoint.
  const text = (msg.content?.parts ?? []).filter((p: unknown) => typeof p === 'string').join('\n');
  const seenPaths = new Set<string>();
  for (const m of text.matchAll(/\[([^\]]*)\]\(sandbox:([^)\s]+)\)/g)) {
    const path = m[2];
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    out.push({ name: path.split('/').pop() || m[1] || 'file', sandboxPath: path, messageId: msg.id });
  }

  // Canvas documents (canmore) carry their content inline.
  if (typeof msg.recipient === 'string' && msg.recipient.startsWith('canmore.')) {
    const raw = (msg.content?.parts ?? []).find((p: unknown) => typeof p === 'string');
    try {
      const doc = JSON.parse(raw as string);
      const content = doc?.content ?? doc?.updates?.map((u: any) => u?.replacement).join('\n');
      if (content) {
        out.push({ name: doc.name || 'canvas', kind: doc.type || 'text/markdown', content, language: doc.language });
      }
    } catch {
      /* not a textdoc payload */
    }
  }

  return out.length ? out : undefined;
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
      const attachments = extractAttachments(msg);
      if (!text.trim() && !attachments) continue;
      const slug = msg.metadata?.model_slug;
      if (slug) model = slug;
      messages.push({
        id: msg.id,
        role,
        content: text,
        model: slug,
        createdAt: toIso(msg.create_time),
        attachments,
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
