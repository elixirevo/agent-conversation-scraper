import type { Attachment, ConversationRef, Message } from '../lib/schema.js';
import type { ReadJson } from './history.js';

type Site = 'github-copilot' | 'microsoft-copilot';
type Item = Record<string, unknown>;
const obj = (v: unknown): Item => v && typeof v === 'object' && !Array.isArray(v) ? v as Item : {};
const text = (v: unknown) => typeof v === 'string' ? v : '';

function items(value: unknown, name: string): Item[] {
  if (!Array.isArray(value)) throw new Error('Unrecognized ' + name + ' history.');
  return value.map(obj);
}

function files(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  return value.map(obj).flatMap(f => {
    const url = text(f.url || f.imageUrl || f.downloadUrl);
    return /^https:\/\//.test(url) ? [{ url, name: text(f.name || f.fileName) || undefined, kind: text(f.mediaType || f.mimeType) || undefined }] : [];
  });
}

// Follow the next Link supplied by the API. Task lists can also signal the
// next numbered page in the response body.
async function* githubPages(read: ReadJson, path: string, field: string, initialQuery = '') {
  let query = initialQuery;
  const seen = new Set<string>();
  const ids = new Set<string>();
  for (;;) {
    if (seen.has(query)) throw new Error('GitHub Copilot repeated a history page.');
    seen.add(query);
    const raw = await read(path + query);
    const data = obj(raw);
    const rows = items(Array.isArray(raw) ? raw : data[field] ?? data.items, 'GitHub Copilot ' + field);
    yield { data, rows };
    const params = new URLSearchParams(query);
    const pageSize = Number(params.get('per_page'));
    const nextQuery = text(data.nextQuery);
    const hasMore = data.has_next_page ?? data.has_more ?? (pageSize > 0 && rows.length === pageSize);
    const cursor = text(data.next_cursor);
    if (!nextQuery && !cursor && !hasMore) return;
    if (!rows.some(row => !ids.has(text(row.id)))) throw new Error('GitHub Copilot returned no new history entries.');
    for (const row of rows) ids.add(text(row.id));
    if (nextQuery) query = nextQuery;
    else {
      if (cursor) params.set('cursor', cursor);
      else params.set('page', String(Number(params.get('page') || 1) + 1));
      query = '?' + params;
    }
  }
}

export async function listGithubCopilotHistory(read: ReadJson): Promise<ConversationRef[]> {
  const refs = new Map<string, ConversationRef>();
  function add(batch: Item[], prefix = '') {
    for (const entry of batch) {
      const key = text(entry.id);
      if (!key) throw new Error('Missing GitHub Copilot conversation ID.');
      const id = prefix + key;
      refs.set(id, {
        conversationId: id, provider: 'github-copilot', title: text(entry.name || entry.title) || key,
        updatedAt: text(entry.updated_at || entry.updatedAt || entry.last_updated_at) || undefined,
      });
    }
  }
  for (const archived of [false, true]) {
    const query = '?page=1&archived=' + archived + '&per_page=25&type=chat';
    for await (const { rows } of githubPages(read, '/agents/tasks', 'tasks', query)) add(rows);
  }
  for await (const { rows } of githubPages(read, '/github/chat/threads', 'threads')) add(rows, 'thread-');
  return [...refs.values()];
}

async function githubThread(read: ReadJson, threadId: string) {
  let title = '';
  let leaf = 'root';
  const nodes = new Map<string, { row: Item; parent: string }>();
  for await (const { data, rows } of githubPages(read, '/github/chat/threads/' + threadId + '/messages', 'messages')) {
    const thread = obj(data.thread);
    if (thread.id && thread.id !== threadId) throw new Error('GitHub Copilot returned a different thread.');
    title ||= text(thread.name);
    for (const row of rows) {
      const id = text(row.id);
      if (!id) throw new Error('Missing GitHub Copilot message ID.');
      if (id === 'root' || nodes.has(id)) continue;
      if (row.threadID && row.threadID !== threadId) throw new Error('GitHub Copilot returned a different thread.');
      // Legacy flat histories have implicit links to the previous message.
      nodes.set(id, { row, parent: nodes.size ? text(row.parentMessageID) || leaf : 'root' });
      leaf = id;
    }
  }
  const messages: Message[] = [];
  while (leaf !== 'root') {
    const node = nodes.get(leaf);
    if (!node) throw new Error('Missing parent in GitHub Copilot thread.');
    nodes.delete(leaf);
    const { row } = node;
    if (row.role === 'user' || row.role === 'assistant') {
      const attachments = files(row.mediaContent);
      messages.push({ id: leaf, role: row.role, content: text(row.content), createdAt: text(row.createdAt) || undefined,
        ...(attachments.length && { attachments }) });
    }
    leaf = node.parent;
  }
  return { title, messages: messages.reverse() };
}

async function githubMessages(read: ReadJson, id: string) {
  if (id.startsWith('thread-')) return githubThread(read, id.slice(7));
  const raw = obj(await read('/agents/tasks/' + id));
  const task = obj(raw.task ?? raw);
  if (task.id !== id) throw new Error('GitHub Copilot returned a different task.');
  const messages = new Map<string, Message>();
  for (const session of items(task.sessions, 'GitHub Copilot sessions')) {
    const sessionId = text(session.id);
    if (!/^[\w-]+$/.test(sessionId)) throw new Error('Missing GitHub Copilot session ID.');
    for await (const { rows } of githubPages(read, '/agents/sessions/' + sessionId + '/events', 'events')) {
      for (const event of rows) {
        const role = event.type === 'user.message' ? 'user' : event.type === 'assistant.message' ? 'assistant' : null;
        if (!role) continue;
        const data = obj(event.data);
        const content = text(data.content);
        const attachments = files(data.attachments);
        if (!content && !attachments.length) continue;
        const key = text(event.id || data.messageId);
        if (!key) throw new Error('Missing GitHub Copilot event ID.');
        messages.set(key, { id: key, role, content, createdAt: text(event.timestamp) || undefined, ...(attachments.length && { attachments }) });
      }
    }
  }
  return { title: text(task.name), messages: chronological([...messages.values()]) };
}

function chronological(messages: Message[]): Message[] {
  // Stable sort preserves the server order for entries sharing a timestamp.
  return messages.every(m => m.createdAt && Number.isFinite(Date.parse(m.createdAt)))
    ? messages.sort((a, b) => Date.parse(a.createdAt!) - Date.parse(b.createdAt!)) : messages;
}

async function microsoftMessages(read: ReadJson, id: string) {
  const stream = await read('/chat/conversation/' + id + '?direction=Backward', undefined, {
    Accept: 'application/x-ndjson,application/json', 'X-Streaming': 'true', 'X-Route-Id': 'chat-history',
  });
  const records = items(stream, 'Microsoft Copilot transcript');
  const backward: Message[][] = [];
  const forward: Message[][] = [];
  let complete = false;
  let title = '';
  for (const part of records) {
    if (part.conversationId && part.conversationId !== id) throw new Error('Microsoft Copilot returned a different conversation.');
    const status = obj(part.result).value;
    if (status && status !== 'Success') throw new Error('Microsoft Copilot could not load the conversation.');
    title ||= text(part.chatName || part.conversationTitle);
    if (part.isLastPage === true) complete = true;
    const batch: Message[] = [];
    for (const m of items(part.messages ?? [], 'Microsoft Copilot messages')) {
      const role = m.author === 'user' ? 'user' : m.author === 'bot' || m.author === 'assistant' ? 'assistant' : null;
      if (!role || (m.messageType && m.messageType !== 'Chat') || m.addToChainOfThought) continue;
      const content = text(m.text);
      const attachments = files(m.attachments);
      if (!content && !attachments.length) continue;
      const key = text(m.messageId);
      if (!key) throw new Error('Missing Microsoft Copilot message ID.');
      batch.push({ id: key, role, content, createdAt: text(m.createdAt || m.timestamp) || undefined,
        ...(attachments.length && { attachments }) });
    }
    if (part.pageDirection === 'Forward') forward.push(batch);
    else backward.push(batch);
  }
  if (!complete) throw new Error('Microsoft Copilot returned an incomplete transcript.');
  const byId = new Map<string, Message>();
  for (const batch of [...backward.reverse(), ...forward]) {
    for (const message of batch) byId.set(message.id!, message);
  }
  return { title, messages: [...byId.values()] };
}

export function readCopilotHistory(site: Site, read: ReadJson, id: string) {
  return site === 'github-copilot' ? githubMessages(read, id) : microsoftMessages(read, id);
}
