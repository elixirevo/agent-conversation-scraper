import type { Attachment, Conversation, Message } from './schema.js';
import { looksLikeAssetUrl } from './assets.js';

// Parses Google's `batchexecute` RPC responses used by gemini.google.com to
// load a conversation (rpcid "hNvQHb"). See memory/gemini-rpc.md for the full
// reverse-engineered protocol. Runs in the service worker (tested).

export interface BatchPayload {
  rpcid: string;
  data: unknown;
}

/**
 * Decode a batchexecute response into its wrb.fr payloads. Uses bracket
 * matching (not the byte-length prefixes) so multibyte content is handled.
 */
export function decodeBatchExecute(text: string): BatchPayload[] {
  const out: BatchPayload[] = [];
  const n = text.length;
  let i = text.indexOf('[');
  while (i >= 0 && i < n) {
    while (i < n && text[i] !== '[') i++;
    if (i >= n) break;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let j = i;
    for (; j < n; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '[') depth++;
      else if (c === ']') {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
    }
    try {
      const arr = JSON.parse(text.slice(i, j)) as unknown[];
      for (const e of arr) {
        if (Array.isArray(e) && e[0] === 'wrb.fr') {
          out.push({ rpcid: e[1] as string, data: e[2] ? JSON.parse(e[2] as string) : null });
        }
      }
    } catch {
      /* not a JSON chunk; skip */
    }
    i = j;
  }
  return out;
}

const asString = (v: unknown): string => (typeof v === 'string' ? v : '');

function cleanModelText(s: string): string {
  // Gemini prefixes some card responses with a googleusercontent URL line.
  return s.replace(/^https?:\/\/googleusercontent\.com\/\S+\n?/gm, '').trim();
}

function findModelName(node: unknown): string | undefined {
  let found: string | undefined;
  (function walk(v: unknown) {
    if (found || v == null) return;
    if (typeof v === 'string') {
      if (/^\d\.\d\s*(Pro|Flash|Ultra|Nano)/i.test(v)) found = v;
    } else if (Array.isArray(v)) v.forEach(walk);
  })(node);
  return found;
}

/**
 * Gemini's payload has no stable field for generated/uploaded media, so we
 * scan the turn for asset-shaped URLs. Skips the `card_content` marker URLs
 * that prefix some text responses.
 */
function collectAssets(node: unknown, label: string): Attachment[] | undefined {
  const urls = new Set<string>();
  (function walk(v: unknown) {
    if (typeof v === 'string') {
      if (v.includes('googleusercontent.com/card_content/')) return;
      if (looksLikeAssetUrl(v)) urls.add(v);
    } else if (Array.isArray(v)) v.forEach(walk);
  })(node);
  if (urls.size === 0) return undefined;
  return Array.from(urls).map((url, i) => ({ name: `${label}-${i + 1}`, kind: 'image', url }));
}

export interface GeminiMeta {
  id: string;
  title: string;
  url: string;
}

/** Parse a Gemini conversation-load response into a normalized Conversation. */
export function parseGeminiConversation(text: string, meta: GeminiMeta): Conversation | null {
  const payloads = decodeBatchExecute(text);
  const conv = payloads.find((p) => p.rpcid === 'hNvQHb') ?? payloads[0];
  const turns = (conv?.data as unknown[] | undefined)?.[0];
  if (!Array.isArray(turns)) return null;

  const messages: Message[] = [];
  let model: string | undefined;
  for (const t of turns as any[]) {
    const userText = asString(t?.[2]?.[0]?.[0]);
    const modelText = cleanModelText(asString(t?.[3]?.[0]?.[0]?.[1]?.[0]));
    const userAssets = collectAssets(t?.[2], 'upload');
    const modelAssets = collectAssets(t?.[3], 'generated');
    if (userText || userAssets) messages.push({ role: 'user', content: userText, attachments: userAssets });
    if (modelText || modelAssets) {
      messages.push({ role: 'assistant', content: modelText, model, attachments: modelAssets });
    }
    if (!model) model = findModelName(t?.[3]);
  }
  if (messages.length === 0) return null;

  return {
    provider: 'gemini',
    conversationId: meta.id,
    title: meta.title || 'Gemini conversation',
    url: meta.url,
    model,
    messages,
    scrapedAt: new Date().toISOString(),
    source: 'network',
  };
}
