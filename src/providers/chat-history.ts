import type { Attachment, ConversationRef, Message } from '../lib/schema.js';
import type { ReadJson } from './history.js';

export type ChatSite = 'qwen' | 'deepseek' | 'kimi';
type Row = Record<string, unknown>;
type Transcript = { title: string; messages: Message[] };
const kimiService = '/apiv2/kimi.gateway.chat.v1.ChatService/';
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const str = (value: unknown) => typeof value === 'string' ? value : '';
const key = (value: unknown) => typeof value === 'number' ? String(value) : str(value);

function rows(value: unknown, label: string): Row[] {
  if (!Array.isArray(value)) throw new Error('Unrecognized ' + label + ' response.');
  return value.map(row);
}
function iso(value: unknown) {
  if (typeof value !== 'number') return str(value) || undefined;
  return new Date(value < 1e11 ? value * 1000 : value).toISOString();
}
function qwenData(value: unknown) {
  const response = row(value);
  if (response.success !== true) {
    const code = str(row(response.data).code);
    throw new Error('Qwen could not load chat history' + (/^[A-Z_0-9-]{1,60}$/i.test(code) ? ' (' + code + ')' : '') + '.');
  }
  return response.data;
}
function deepseekData(value: unknown) {
  const response = row(value);
  const data = row(response.data);
  if (response.code !== 0 || data.biz_code !== 0) throw new Error('DeepSeek could not load the signed-in chat history.');
  return row(data.biz_data);
}
function nextCursor(cursor: string, seen: Set<string>) {
  if (!cursor || seen.has(cursor)) throw new Error('History pagination stopped before the last page.');
  seen.add(cursor);
  return cursor;
}

export async function listChats(provider: ChatSite, read: ReadJson): Promise<ConversationRef[]> {
  const refs = new Map<string, ConversationRef>();
  const seen = new Set<string>();
  function add(entries: Row[]) {
    for (const entry of entries) {
      const id = str(entry.id);
      if (!id) throw new Error('Missing ' + provider + ' conversation ID.');
      refs.set(id, { provider, conversationId: id, title: str(entry.title || entry.name) || id,
        updatedAt: iso(entry.updated_at ?? entry.updateTime ?? entry.update_time) });
    }
  }
  if (provider === 'qwen') {
    add(rows(qwenData(await read('/api/v2/chats/pinned')), 'Qwen pinned chats'));
    for (let page = 1;; page++) {
      const batch = rows(qwenData(await read('/api/v2/chats/?page=' + page)), 'Qwen chats');
      if (!batch.length) break;
      nextCursor(str(batch.at(-1)?.id), seen);
      add(batch);
    }
  } else if (provider === 'deepseek') {
    const query = new URLSearchParams({ 'lte_cursor.pinned': 'false', count: '50' });
    for (;;) {
      const data = deepseekData(await read('/api/v0/chat_session/fetch_page?' + query));
      const sessions = rows(data.chat_sessions, 'DeepSeek sessions');
      add(sessions);
      if (!data.has_more) break;
      const last = sessions.at(-1);
      if (typeof last?.updated_at !== 'number') throw new Error('Missing DeepSeek history cursor.');
      query.set('lte_cursor.pinned', String(last.pinned === true));
      query.set('lte_cursor.updated_at', String(last.updated_at));
      nextCursor(query.toString(), seen);
    }
  } else {
    let pageToken = '';
    do {
      const page = row(await read(kimiService + 'ListChats', { pageSize: 50, pageToken, includePinned: true }));
      // ProtoJSON omits empty repeated fields.
      add(rows(page.pinnedChats ?? page.pinned_chats ?? [], 'Kimi pinned chats'));
      add(rows(page.chats ?? [], 'Kimi chats'));
      pageToken = str(page.nextPageToken ?? page.next_page_token);
      if (pageToken) nextCursor(pageToken, seen);
    } while (pageToken);
  }
  return [...refs.values()];
}

// Walk from the displayed answer to the first prompt. Reject missing ancestors
// rather than writing a truncated or mixed-branch conversation.
function branch(nodes: Map<string, Row>, leaf: string, rootParent = ''): Row[] {
  const ordered: Row[] = [];
  const seen = new Set<string>();
  while (leaf && leaf !== rootParent) {
    const node = nodes.get(leaf);
    if (!node || seen.has(leaf)) throw new Error('Incomplete conversation branch.');
    seen.add(leaf);
    ordered.push(node);
    leaf = key(node.parentId ?? node.parent_id);
  }
  return ordered.reverse();
}

function files(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  return value.map(row).flatMap(entry => {
    const file = row(entry.file ?? entry);
    const meta = row(file.meta);
    const blob = row(file.blob);
    const url = str(file.url || file.downloadUrl || file.download_url || file.imageUrl || blob.signUrl || blob.sign_url);
    const name = str(file.name || file.fileName || file.file_name || file.filename || file.title || meta.name);
    const kind = str(file.mimeType || file.content_type || meta.contentType || meta.content_type);
    return url.startsWith('https://') ? [{ url, name: name || undefined, kind: kind || undefined }] : [];
  });
}
function message(role: unknown, id: string, content: string, attachments: Attachment[], time: unknown, model?: unknown): Message[] {
  if (role !== 'user' && role !== 'assistant') return [];
  if (!content && !attachments.length) return [];
  return [{ id, role, content, createdAt: iso(time), ...(model ? { model: str(model) } : {}), ...(attachments.length ? { attachments } : {}) }];
}

async function qwenHistory(read: ReadJson, id: string, selected: string | null): Promise<Transcript> {
  const nodes = new Map<string, Row>();
  const seen = new Set<string>();
  let leaf = '';
  let title = '';
  const query = new URLSearchParams({ direction: 'up', limit: '50' });
  for (;;) {
    const data = row(qwenData(await read('/api/v2/chats/' + id + '?' + query)));
    if (data.id && data.id !== id) throw new Error('Qwen returned a different conversation.');
    const chat = row(data.chat);
    const history = row(chat.history);
    if (!history.messages || Array.isArray(history.messages)) throw new Error('Missing Qwen message tree.');
    for (const [id, value] of Object.entries(row(history.messages))) nodes.set(id, row(value));
    title ||= str(data.title || chat.title);
    leaf ||= str(history.currentId);
    const page = row(history.pagination);
    if (!page.has_more_older) break;
    query.set('cursor', nextCursor(str(page.oldest_id), seen));
  }
  const messages = branch(nodes, selected || leaf).flatMap(item => {
    const parts = Array.isArray(item.content_list) ? item.content_list.map(row) : [];
    const content = str(item.content) || parts.filter(p => p.phase === 'answer').map(p => str(p.content)).join('');
    return message(item.role, str(item.id), content, files(item.files), item.timestamp, item.model);
  });
  return { title, messages };
}

async function deepseekHistory(read: ReadJson, id: string): Promise<Transcript> {
  // Omitting cache_version asks for the complete message tree.
  const data = deepseekData(await read('/api/v0/chat/history_messages?chat_session_id=' + id));
  const session = row(data.chat_session);
  if (session.id !== id) throw new Error('DeepSeek returned a different conversation.');
  const messages = rows(data.chat_messages, 'DeepSeek messages');
  const nodes = new Map(messages.map(m => [key(m.message_id), m]));
  const latest = messages.reduce((max, m) => Math.max(max, Number(m.message_id)), 0);
  const chain = branch(nodes, key(session.current_message_id ?? latest));
  return { title: str(session.title), messages: chain.flatMap(item => {
    const fragments = Array.isArray(item.fragments) ? item.fragments.map(row) : [];
    const content = fragments.filter(f => f.type === 'REQUEST' || f.type === 'RESPONSE').map(f => str(f.content)).join('\n\n') || str(item.content);
    const attachments = fragments.flatMap(f => files(f.files));
    return message(str(item.role).toLowerCase(), key(item.message_id), content, attachments, item.inserted_at);
  }) };
}

async function kimiHistory(read: ReadJson, id: string): Promise<Transcript> {
  const seen = new Set<string>();
  let pageToken = '';
  const nodes = new Map<string, Row>();
  do {
    const page = row(await read(kimiService + 'ListMessages', { chatId: id, pageSize: 100, pageToken }));
    for (const item of rows(page.messages ?? [], 'Kimi messages')) {
      const mid = str(item.id);
      if (!mid) throw new Error('Missing Kimi message ID.');
      nodes.set(mid, item);
    }
    pageToken = str(page.nextPageToken ?? page.next_page_token);
    if (pageToken) nextCursor(pageToken, seen);
  } while (pageToken);
  // Kimi's invisible system message points at an unlisted root. Older
  // transcripts can start directly with the user's first prompt.
  const entries = [...nodes.values()];
  const parentOf = (m: Row) => str(m.parentId ?? m.parent_id);
  const roots = entries.filter(m => !nodes.has(parentOf(m)));
  const marker = parentOf(roots[0] ?? {});
  const rootParent = roots.every(m => (m.role === 'system' || m.role === 'user') && parentOf(m) === marker) ? marker : '';
  const parents = new Set(entries.map(parentOf));
  const leaves = entries.filter(m => !parents.has(str(m.id)));
  // Prefer the newest completed branch when the service returns sibling replies.
  leaves.sort((a, b) => str(b.createTime ?? b.create_time).localeCompare(str(a.createTime ?? a.create_time)));
  const ordered = branch(nodes, str(leaves[0]?.id), rootParent);
  return { title: '', messages: ordered.flatMap(item => {
    const blocks = rows(item.blocks ?? [], 'Kimi message blocks');
    const content = blocks.map(b => str(row(b.text).content)).filter(Boolean).join('\n\n');
    const attachments = files(blocks.map(b => b.file || b.image || b.resourceLink || b.resource_link));
    for (const block of blocks) {
      const artifact = row(block.artifact);
      if (str(artifact.content)) attachments.push({ name: str(artifact.title || artifact.path) || 'artifact', content: str(artifact.content) });
    }
    return message(item.role, str(item.id), content, attachments, item.createTime ?? item.create_time);
  }) };
}

export function readChat(provider: ChatSite, read: ReadJson, id: string, url: URL): Promise<Transcript> {
  if (provider === 'qwen') return qwenHistory(read, id, url.searchParams.get('resId'));
  if (provider === 'deepseek') return deepseekHistory(read, id);
  return kimiHistory(read, id);
}
