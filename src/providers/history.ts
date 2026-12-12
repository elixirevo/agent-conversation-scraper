// Readers for the history served to the signed-in web apps. The transport is
// supplied by the worker so pagination and normalization can be tested offline.
import { listChats, readChat, type ChatSite } from './chat-history.js';
import { listGithubCopilotHistory, readCopilotHistory } from './copilot.js';
import type { Attachment, Conversation, ConversationRef, Message } from '../lib/schema.js';

export type HistorySite = ChatSite | 'grok' | 'manus' | 'perplexity' | 'github-copilot' | 'microsoft-copilot';
export type ReadJson = (path: string, post?: object, headers?: Record<string, string>) => Promise<unknown>;
type Row = Record<string, unknown>;
function row(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}
const str = (value: unknown): string => typeof value === 'string' ? value : '';
function records(value: unknown, label: string): Row[] {
  if (!Array.isArray(value)) throw new Error('Unrecognized ' + label + ' response.');
  return value.map(row);
}
function decode(value: unknown): unknown {
  if (typeof value === 'string' && /^[\[{]/.test(value.trim())) {
    try { return JSON.parse(value); } catch { /* plain Markdown */ }
  }
  return value;
}

export async function listHistory(site: Exclude<HistorySite, 'microsoft-copilot'>, read: ReadJson): Promise<ConversationRef[]> {
  if (site === 'qwen' || site === 'deepseek' || site === 'kimi') return listChats(site, read);
  if (site === 'github-copilot') return listGithubCopilotHistory(read);
  const items = new Map<string, ConversationRef>();
  let offset = 0;
  let cursor = '';
  const cursors = new Set<string>();
  while (true) {
    let batch: Row[];
    if (site === 'grok') {
      const query = new URLSearchParams({ pageSize: '50' });
      if (cursor) query.set('pageToken', cursor);
      const page = row(await read('/rest/app-chat/conversations?' + query));
      batch = records(page.conversations, 'Grok list');
      cursor = str(page.nextPageToken);
    } else if (site === 'manus') {
      const page = row(await read('/session.v1.SessionService/ListSessions', { limit: 50, offset }));
      batch = records(page.sessions ?? [], 'Manus list');
    } else {
      const page = await read('/rest/thread/list_ask_threads?version=2.18&source=default',
        { limit: 50, offset, ascending: false, search_term: '' });
      batch = records(Array.isArray(page) ? page : row(page).threads, 'Perplexity list');
    }
    const previous = items.size;
    for (const item of batch) {
      const id = str(item.conversationId ?? item.uid ?? item.context_uuid ?? item.slug);
      if (!id) throw new Error('Missing conversation identifier in ' + site + ' history.');
      items.set(id, {
        provider: site, conversationId: id,
        title: str(item.title || item.thread_title || item.query_str) || id,
      });
    }
    if (site === 'grok' ? !cursor : batch.length < 50) break;
    if (items.size === previous || (cursor && cursors.has(cursor))) throw new Error('Conversation list pagination stalled.');
    if (cursor) cursors.add(cursor);
    offset += batch.length;
  }
  return [...items.values()];
}

function attachments(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    const file = row(item);
    const url = str(file.url ?? file.fileUrl ?? file.downloadUrl);
    if (!/^https?:\/\//i.test(url)) return [];
    return [{ url, name: str(file.name || file.fileName || file.filename) || undefined,
      kind: str(file.mimeType || file.type) || undefined }];
  });
}

async function grokMessages(read: ReadJson, id: string, leaf: string | null): Promise<Message[]> {
  const base = '/rest/app-chat/conversations/' + id;
  const tree = row(await read(base + '/response-node?includeThreads=true'));
  const nodes = records(tree.responseNodes, 'Grok response tree');
  const nodesById = new Map(nodes.map(node => [str(node.responseId), node]));
  const ids = [...nodesById.keys()].filter(Boolean);
  const rows = new Map<string, Row>();
  for (let i = 0; i < ids.length; i += 50) {
    const responseIds = ids.slice(i, i + 50);
    const page = row(await read(base + '/load-responses', { responseIds }));
    for (const item of records(page.responses, 'Grok messages')) {
      const key = str(item.responseId);
      const node = nodesById.get(key);
      if (node) rows.set(key, {
        ...item,
        sender: item.sender ?? node.sender,
        parentResponseId: 'parentResponseId' in node ? node.parentResponseId : item.parentResponseId,
      });
    }
    if (responseIds.some(key => !rows.has(key))) throw new Error('Grok returned an incomplete message batch.');
  }
  let ordered = ids.map(key => rows.get(key)!);
  // A regenerated reply can have siblings. Follow the selected response when
  // present, or the latest response's parent chain for a library export.
  const newest = ordered.slice().sort((a, b) => str(a.createTime).localeCompare(str(b.createTime))).at(-1);
  if (newest && ordered.some(x => x.parentResponseId)) {
    // Grok can give the first prompt (and edits of it) the same unlisted
    // parent. A different missing parent further into the chat is a real gap.
    const roots = ordered.filter(item => !rows.has(str(item.parentResponseId)));
    const rootParent = str(roots[0]?.parentResponseId);
    const virtualRoot = roots.every(item => item.parentResponseId === rootParent
      && ['human', 'user'].includes(str(item.sender).toLowerCase())) ? rootParent : '';
    const chain: Row[] = [];
    const seen = new Set<string>();
    let current = rows.get(leaf ?? '') ?? newest;
    while (current) {
      const key = str(current.responseId);
      if (seen.has(key)) throw new Error('Invalid Grok response chain.');
      seen.add(key);
      chain.push(current);
      const parent = str(current.parentResponseId);
      if (!parent || parent === virtualRoot) break;
      const previous = rows.get(parent);
      if (!previous) throw new Error('Missing parent in Grok history.');
      current = previous;
    }
    ordered = chain.reverse();
  }
  return ordered.flatMap(item => {
    const sender = str(item.sender).toLowerCase();
    const role = sender === 'human' || sender === 'user' ? 'user' : sender === 'assistant' || sender === 'model' ? 'assistant' : null;
    const files = attachments(item.fileAttachments);
    if (Array.isArray(item.generatedImageUrls)) {
      for (const path of item.generatedImageUrls) {
        if (typeof path !== 'string' || !path) continue;
        const url = new URL(path, 'https://assets.grok.com/');
        if (url.protocol === 'https:') files.push({ url: url.href, kind: 'image' });
      }
    }
    if (!role || (!str(item.message) && !files.length)) return [];
    return [{ role, id: str(item.responseId), content: str(item.message), createdAt: str(item.createTime) || undefined,
      model: str(item.model) || undefined, ...(files.length ? { attachments: files } : {}) }];
  });
}

function parsePerplexity(entry: Row): Message[] {
  let question = str(entry.query_str || row(entry.query).text || entry.query);
  let answer = '';
  let sources: unknown;
  function takeAnswer(value: unknown) {
    const parsed = decode(value);
    answer = str(row(parsed).answer || row(parsed).text || parsed) || answer;
    sources = row(parsed).web_results ?? sources;
  }
  takeAnswer(entry.answer);
  for (const source of [entry.text, entry.steps, entry.blocks, entry.structured_answer]) {
    const blocks = decode(source);
    if (!Array.isArray(blocks)) continue;
    for (const raw of blocks) {
      const block = row(raw);
      const content = row(block.content);
      if (block.step_type === 'INITIAL_QUERY') question ||= str(content.query);
      if (block.step_type === 'FINAL') takeAnswer(content.answer);
      if (block.intended_usage === 'ask_text' || block.type === 'markdown') takeAnswer(row(block.markdown_block).answer ?? block.markdown);
      if (block.step_type === 'SEARCH_RESULTS') sources = content.web_results;
    }
  }
  if (!question || !answer) throw new Error('Could not read the question and answer in a Perplexity entry.');
  const links = Array.isArray(sources) ? sources.map(row).filter(s => /^https?:\/\//i.test(str(s.url))) : [];
  if (links.length) answer += '\n\n' + links.map((s, i) => `[${i + 1}]: ${s.url}`).join('\n');
  return [{ role: 'user', content: question }, { role: 'assistant', content: answer }];
}

async function perplexityHistory(read: ReadJson, id: string) {
  const messages: Message[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let title = '';
  let cursor = '';
  for (let offset = 0;;) {
    const params = new URLSearchParams({ version: '2.18', source: 'default', limit: '50', from_first: 'true' });
    if (cursor) params.set('cursor', cursor);
    else params.set('offset', String(offset));
    const page = row(await read('/rest/thread/' + id + '?' + params));
    const entries = records(page.entries, 'Perplexity thread');
    title ||= str(page.title || row(page.thread_metadata).title);
    for (const entry of entries) {
      const key = str(entry.backend_uuid || entry.uuid);
      if (key && seen.has(key)) throw new Error('Perplexity returned overlapping history pages.');
      if (key) seen.add(key);
      messages.push(...parsePerplexity(entry));
    }
    offset += entries.length;
    if (page.has_next_page === false || offset >= Number(page.total_entries)) break;
    cursor = str(page.next_cursor);
    if (cursor) {
      if (cursors.has(cursor)) throw new Error('Perplexity pagination stalled.');
      cursors.add(cursor);
    } else if (entries.length < 50 && page.has_next_page !== true) break;
    if (!entries.length || entries.some(e => !str(e.backend_uuid || e.uuid))) {
      throw new Error('Missing Perplexity pagination identifiers.');
    }
  }
  return { title, messages };
}

async function manusHistory(read: ReadJson, id: string) {
  const events = new Map<string, Row>();
  const cursors = new Set<string>();
  const params = new URLSearchParams({ sessionId: id, type: 'private', layout: 'events' });
  async function view(query: URLSearchParams) {
    const response = row(await read('/api/chat/getSessionView?' + query));
    return row(response.data ?? response);
  }
  let title = '';
  function remember(value: unknown) {
    for (const event of records(value, 'Manus events')) {
      if (event.type === 'chat' && !event.noRender) {
        if (!str(event.id)) throw new Error('Missing Manus message identifier.');
        events.set(str(event.id), event);
      }
    }
  }
  function advance(cursor: string) {
    if (!cursor || cursors.has(cursor)) throw new Error('Manus history pagination stalled.');
    cursors.add(cursor);
  }
  while (true) {
    const page = await view(params);
    const turns = records(page.turns, 'Manus turns');
    title ||= str(row(page.sessionMeta).title);
    remember(page.events);
    for (const turn of turns) {
      remember(turn.events);
      let older = str(turn.olderCursor);
      while (older) {
        advance(older);
        const query = new URLSearchParams({ sessionId: id, type: 'private', layout: 'events', olderCursor: older });
        const part = await view(query);
        remember(part.events);
        older = str(part.olderCursor);
      }
    }
    if (!(page.hasMoreBefore ?? (turns[0]?.prevId != null))) break;
    const before = str(turns[0]?.userChatId);
    advance(before);
    params.set('before', before);
  }
  const messages: Message[] = [];
  for (const event of [...events.values()].sort((a, b) => Number(a.timestamp) - Number(b.timestamp))) {
    const role = event.sender;
    if (role !== 'user' && role !== 'assistant') continue;
    const files = attachments(event.attachments);
    const content = str(event.content).replace(/\]\(sandbox:([^)]*)\)/g, (_match, path: string) =>
      '](https://manus.im/app/' + id + '?' + new URLSearchParams({ previewEventId: str(event.id), previewSandboxPath: path }) + ')');
    if (content || files.length) messages.push({ role, id: str(event.id), content, ...(files.length ? { attachments: files } : {}) });
  }
  return { title, messages };
}

export async function readHistory(site: HistorySite, read: ReadJson, id: string, pageUrl: string, listTitle?: string): Promise<Conversation> {
  if (!/^[\w-]+$/.test(id)) throw new Error('Invalid conversation identifier.');
  const url = new URL(pageUrl);
  const result = site === 'qwen' || site === 'deepseek' || site === 'kimi' ? await readChat(site, read, id, url)
    : site === 'github-copilot' || site === 'microsoft-copilot' ? await readCopilotHistory(site, read, id)
    : site === 'grok' ? { messages: await grokMessages(read, id, url.searchParams.get('rid')), title: '' }
    : site === 'manus' ? await manusHistory(read, id) : await perplexityHistory(read, id);
  if (!result.messages.length) throw new Error('No messages returned for the selected conversation.');
  return { provider: site, conversationId: id, url: url.origin + url.pathname, source: 'network',
    scrapedAt: new Date().toISOString(), messages: result.messages,
    title: result.title || listTitle || result.messages[0].content.slice(0, 100) || 'Untitled conversation' };
}
