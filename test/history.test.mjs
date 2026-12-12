import test from 'node:test';
import assert from 'node:assert/strict';
import { listHistory, readHistory } from '../dist/providers/history.js';

test('Grok follows library page tokens and exports the requested response branch', async () => {
  const paths = [];
  const refs = await listHistory('grok', async path => {
    paths.push(path);
    return paths.length === 1
      ? { conversations: [{ conversationId: 'first', title: 'First' }], nextPageToken: 'a+b' }
      : { conversations: [{ conversationId: 'other', title: 'Other' }] };
  });
  assert.equal(new URL(paths[1], 'https://grok.com').searchParams.get('pageToken'), 'a+b');
  assert.deepEqual(refs.map(r => r.conversationId), ['first', 'other']);
  const responses = [
    { responseId: 'q', sender: 'human', message: 'Question', createTime: '2026-10-01' },
    { responseId: 'a', parentResponseId: 'q', sender: 'model', message: 'Original', createTime: '2026-10-02' },
    { responseId: 'b', parentResponseId: 'q', sender: 'assistant', message: 'Retry', createTime: '2026-10-03' },
  ];
  const read = async (path, body) => {
    if (path.endsWith('/response-node?includeThreads=true')) return { responseNodes: responses };
    assert.ok(path.endsWith('/other/load-responses'));
    assert.deepEqual(body.responseIds, ['q', 'a', 'b']);
    return { responses };
  };
  const result = await readHistory('grok', read, 'other', 'https://grok.com/c/other?rid=a', refs[1].title);
  assert.deepEqual(result.messages.map(m => m.content), ['Question', 'Original']);
  assert.equal(result.title, 'Other');
  assert.equal(result.source, 'network');
});

test('Grok first questions can share a parent outside the response list', async () => {
  const nodes = [
    { responseId: 'q1', sender: 'human', parentResponseId: 'conversation-root' },
    { responseId: 'a1', sender: 'assistant', parentResponseId: 'q1' },
    { responseId: 'q2', sender: 'human', parentResponseId: 'a1' },
    { responseId: 'a2', sender: 'assistant', parentResponseId: 'q2' },
    { responseId: 'edited-q1', sender: 'human', parentResponseId: 'conversation-root' },
    { responseId: 'alternate', sender: 'assistant', parentResponseId: 'edited-q1' },
  ];
  const read = async (_path, body) => {
    if (!body) return { responseNodes: nodes };
    return { responses: nodes.map(({ responseId, sender }, index) => ({
      responseId, sender, message: responseId, createTime: '2026-10-0' + (index + 1),
    })) };
  };
  const url = 'https://grok.com/c/example';
  const selected = await readHistory('grok', read, 'example', url + '?rid=a2');
  assert.deepEqual(selected.messages.map(m => m.id), ['q1', 'a1', 'q2', 'a2']);
  const latest = await readHistory('grok', read, 'example', url);
  assert.deepEqual(latest.messages.map(m => m.id), ['edited-q1', 'alternate']);
});

test('Grok detects a missing reply between two user turns', async () => {
  const responses = [
    { responseId: 'first', parentResponseId: 'conversation-root', sender: 'human', message: 'First' },
    { responseId: 'next', parentResponseId: 'missing-reply', sender: 'human', message: 'Next' },
  ];
  const read = async (_path, body) => body ? { responses } : { responseNodes: responses };
  await assert.rejects(readHistory('grok', read, 'example', 'https://grok.com/c/example?rid=next'), /Missing parent/);
});

test('Perplexity pages through library POSTs and decodes all exchanges from thread pages', async () => {
  const calls = [];
  const refs = await listHistory('perplexity', async (path, body) => {
    assert.match(path, /list_ask_threads/);
    calls.push(body.offset);
    return Array.from({ length: body.offset ? 1 : 50 }, (_, i) => ({ context_uuid: 'id-' + (body.offset + i), title: 'Thread' }));
  });
  assert.deepEqual(calls, [0, 50]);
  assert.equal(refs.length, 51);
  function entry(i) {
    return { backend_uuid: 'turn-' + i, query_str: 'Q' + i, text: JSON.stringify([
      { step_type: 'FINAL', content: { answer: JSON.stringify({ answer: 'A' + i, web_results: [{ url: 'https://example.com/' }] }) } },
    ]) };
  }
  const result = await readHistory('perplexity', async path => {
    const query = new URL(path, 'https://www.perplexity.ai').searchParams;
    return query.has('cursor')
      ? { entries: [entry(2)], has_next_page: false }
      : { entries: [entry(1)], has_next_page: true, next_cursor: '+2', thread_metadata: { title: 'Both turns' } };
  }, 'other', 'https://www.perplexity.ai/search/other');
  assert.equal(result.title, 'Both turns');
  assert.deepEqual(result.messages.map(m => m.content.split('\n')[0]), ['Q1', 'A1', 'Q2', 'A2']);
  assert.match(result.messages[1].content, /\[1\]: https:\/\/example.com/);
});

test('Manus merges earlier turns and within-turn history, preserving order and attachments', async () => {
  const event = (id, timestamp, sender) => ({ id, timestamp, sender, type: 'chat', content: id });
  const q = event('q', 1, 'user');
  const a = event('a', 2, 'assistant');
  a.attachments = [{ fileName: 'drawing.png', url: 'https://example.com/drawing.png' }];
  const read = async path => {
    const query = new URL(path, 'https://api.manus.im').searchParams;
    if (query.has('olderCursor')) return { events: [a] };
    if (query.has('before')) return { turns: [{ userChatId: 'q', prevId: null, events: [q], olderCursor: 'older-items' }], events: [] };
    return { data: { sessionMeta: { title: 'Document' }, turns: [{ userChatId: 'latest', prevId: 'q', events: [event('latest', 3, 'user')] }], events: [] } };
  };
  const result = await readHistory('manus', read, 'other', 'https://manus.im/app/other');
  assert.equal(result.title, 'Document');
  assert.deepEqual(result.messages.map(m => m.id), ['q', 'a', 'latest']);
  assert.equal(result.messages[1].attachments[0].name, 'drawing.png');
});

test('incomplete histories fail the selected item instead of exporting a truncated conversation', async () => {
  await assert.rejects(readHistory('grok', async path => path.includes('response-node')
    ? { responseNodes: [{ responseId: 'missing' }] } : { responses: [] }, 'other', 'https://grok.com/c/other'), /incomplete/);
  await assert.rejects(readHistory('perplexity', async () => ({ entries: [{ query_str: 'Question' }] }),
    'other', 'https://www.perplexity.ai/search/other'), /question and answer/);
});

test('worker exports an unopened conversation for each provider using only the original tab', async t => {
  const tabId = 19;
  const storage = { settings: { zip: false, saveAssets: false, saveMarkdown: false } };
  const area = { get: async key => ({ [key]: storage[key] }), set: async patch => Object.assign(storage, patch) };
  let origin;
  let handle;
  let output;
  const q = { id: 'q', type: 'chat', sender: 'user', timestamp: 1, content: 'Question' };
  t.after(() => delete globalThis.chrome);
  globalThis.chrome = {
    runtime: { onMessage: { addListener: fn => { handle = fn; } }, sendMessage: async () => {} },
    storage: { session: area, local: area },
    downloads: { onChanged: { addListener() {} }, download: ({ url }, done) => {
      output = JSON.parse(decodeURIComponent(url.split(',').slice(1).join(',')));
      done(1);
    } },
    tabs: {
      get: async id => { assert.equal(id, tabId); return { id, url: origin + (origin === 'https://github.com' ? '/copilot/tasks/open' : '/another-chat') }; },
      sendMessage: (id, msg, done) => {
        assert.equal(id, tabId);
        if (msg.type === 'PROVIDER_HISTORY') {
          let body;
          if (msg.provider === 'deepseek') {
            assert.equal(msg.path, '/api/v0/chat/history_messages?chat_session_id=other');
            body = { code: 0, data: { biz_code: 0, biz_data: { chat_session: { id: 'other', current_message_id: 1 },
              chat_messages: [{ message_id: 1, role: 'USER', fragments: [{ type: 'REQUEST', content: 'Question' }] }] } } };
          } else if (msg.provider === 'kimi') {
            assert.ok(msg.path.endsWith('/ListMessages'));
            assert.equal(msg.post.chatId, 'other');
            body = { messages: [{ id: 'q', role: 'user', blocks: [{ text: { content: 'Question' } }] }] };
          } else {
            assert.ok(msg.path.startsWith('/api/v2/chats/other?'));
            body = { success: true, data: { id: 'other', chat: { history: { currentId: 'q', messages: { q: {
              id: 'q', role: 'user', content: 'Question' } } } } } };
          }
          return done({ ok: true, body });
        }
        if (msg.type === 'MANUS_HISTORY') {
          assert.deepEqual([msg.request.operation, msg.request.id], ['read', 'other']);
          return done({ ok: true, body: { turns: [{ events: [q] }], events: [] } });
        }
        if (msg.type === 'GITHUB_COPILOT_HISTORY') {
          if (msg.path === '/agents/tasks/other') return done({ ok: true, body: { id: 'other', sessions: [{ id: 's' }] } });
          assert.equal(msg.path, '/agents/sessions/s/events');
          return done({ ok: true, body: { events: [{ type: 'user.message', id: 'q', data: { content: 'Question' } }] } });
        }
        assert.equal(msg.type, 'FETCH_JSON');
        assert.equal(new URL(msg.url).origin, origin);
        assert.match(new URL(msg.url).pathname, /\/other(?:\/|$)/);
        let body;
        if (origin.includes('perplexity')) body = { entries: [{ query_str: 'Question', answer: 'Answer' }] };
        else if (origin === 'https://copilot.com') {
          assert.equal(msg.headers['X-Streaming'], 'true');
          body = [{ messages: [{ messageId: 'q', author: 'user', text: 'Question' }] }, { isLastPage: true }];
        } else if (msg.post) body = { responses: [{ responseId: 'q', sender: 'human', message: 'Question' }] };
        else body = { responseNodes: [{ responseId: 'q' }] };
        done({ ok: true, body });
      },
    },
  };
  await import('../dist/background/service-worker.js');
  for (const [provider, host] of [['grok', 'grok.com'], ['manus', 'manus.im'], ['perplexity', 'www.perplexity.ai'],
    ['github-copilot', 'github.com'], ['microsoft-copilot', 'copilot.com'],
    ['qwen', 'chat.qwen.ai'], ['deepseek', 'chat.deepseek.com'], ['kimi', 'www.kimi.ai']]) {
    origin = 'https://' + host;
    output = null;
    const result = await new Promise(resolve => handle({ type: 'EXPORT_SELECTED', provider, tabId, ids: ['other'] }, {}, resolve));
    assert.equal(result.savedCount, 1, result.error);
    assert.equal(output.conversationId, 'other');
    assert.equal(output.provider, provider);
    assert.equal(output.source, 'network');
  }
});

test('GitHub Copilot lists active and archived pages and keeps legacy thread IDs distinct', async () => {
  const refs = await listHistory('github-copilot', async path => {
    if (path === '/github/chat/threads') return { threads: [{ id: 'same', name: 'Legacy' }] };
    const url = new URL(path, 'https://github.com');
    assert.equal(url.pathname, '/agents/tasks');
    assert.equal(url.searchParams.get('type'), 'chat');
    if (url.searchParams.get('archived') === 'true') return { tasks: [{ id: 'archived' }] };
    if (url.searchParams.get('page') === '1') return { tasks: [{ id: 'same' }], has_next_page: true };
    return { tasks: [{ id: 'other' }], has_next_page: false };
  });
  assert.deepEqual(refs.map(r => r.conversationId), ['same', 'other', 'archived', 'thread-same']);
});

test('GitHub Copilot assembles session event pages and drops duplicate and internal events', async () => {
  const question = { id: 'q', type: 'user.message', timestamp: '2026-01-01', data: { content: 'Question' } };
  const answer = { id: 'a', type: 'assistant.message', timestamp: '2026-01-02', data: { content: 'Answer' } };
  const read = async path => {
    if (path === '/agents/tasks/task') return { id: 'task', name: 'Task', sessions: [{ id: 's2' }, { id: 's1' }] };
    if (path === '/agents/sessions/s2/events') return { events: [answer] };
    if (path === '/agents/sessions/s1/events') return { events: [question], nextQuery: '?after=q' };
    assert.equal(path, '/agents/sessions/s1/events?after=q');
    return [question, { id: 'tool', type: 'tool.execution_complete' }];
  };
  const result = await readHistory('github-copilot', read, 'task', 'https://github.com/copilot/tasks/task');
  assert.deepEqual(result.messages.map(m => m.content), ['Question', 'Answer']);
});

test('GitHub Copilot legacy threads follow the current server branch across flat and parent-linked messages', async () => {
  const read = async () => ({ thread: { id: 'x', name: 'Legacy' }, messages: [
    { id: 'q', role: 'user', content: 'Question' },
    { id: 'first', role: 'assistant', content: 'Original' },
    { id: 'retry', parentMessageID: 'q', role: 'assistant', content: 'Retry' },
  ] });
  const result = await readHistory('github-copilot', read, 'thread-x', 'https://github.com/copilot/c/x');
  assert.equal(result.title, 'Legacy');
  assert.deepEqual(result.messages.map(m => m.id), ['q', 'retry']);
});

test('Microsoft Copilot restores backward history pages and rejects incomplete or mismatched streams', async () => {
  const messages = [
    { messageId: 'q', author: 'user', text: 'Question', messageType: 'Chat' },
    { messageId: 'a', author: 'bot', text: 'Answer', messageType: 'Chat' },
  ];
  const stream = [
    { conversationId: 'other', messages: [messages[1]] },
    { conversationId: 'other', chatName: 'Thread', messages: [messages[0]] },
    { pageDirection: 'Forward', messages: [messages[1], { messageId: 'internal', author: 'bot', messageType: 'InternalSearchQuery', text: 'query' }] },
    { isLastPage: true, result: { value: 'Success' } },
  ];
  const read = async response => readHistory('microsoft-copilot', async (path, post, headers) => {
    assert.equal(path, '/chat/conversation/other?direction=Backward');
    assert.equal(post, undefined);
    assert.equal(headers['X-Route-Id'], 'chat-history');
    return response;
  }, 'other', 'https://copilot.com/chat/conversation/other');
  const result = await read(stream);
  assert.equal(result.title, 'Thread');
  assert.deepEqual(result.messages.map(m => m.content), ['Question', 'Answer']);
  await assert.rejects(read(stream.slice(0, -1)), /incomplete/);
  await assert.rejects(read([{ conversationId: 'wrong', isLastPage: true }]), /different conversation/);
  await assert.rejects(read([{ isLastPage: true, result: { value: 'Unauthorized' } }]), /could not load/);
});

test('Qwen follows older pages and keeps only the selected answer branch', async () => {
  const result = await readHistory('qwen', async path => {
    const older = new URL(path, 'https://chat.qwen.ai').searchParams.get('cursor');
    const messages = older ? { q: { id: 'q', role: 'user', content: 'Prompt' } }
      : { a: { id: 'a', parentId: 'q', role: 'assistant', content: 'Original' },
          b: { id: 'b', parent_id: 'q', role: 'assistant', content_list: [{ phase: 'think', content: 'Hide' }, { phase: 'answer', content: 'Retry' }] } };
    return { success: true, data: { id: 'other', chat: { history: {
      currentId: 'a', messages, pagination: { has_more_older: !older, oldest_id: 'a' },
    } } } };
  }, 'other', 'https://chat.qwen.ai/c/other?resId=b');
  assert.deepEqual(result.messages.map(m => m.content), ['Prompt', 'Retry']);
});

test('DeepSeek uses the selected numeric message and exports only prompt and response fragments', async () => {
  const get = messages => async () => ({ code: 0, data: { biz_code: 0, biz_data: {
    chat_session: { id: 'other', title: 'Chat', current_message_id: 2 }, chat_messages: messages,
  } } });
  const msgs = [
    { message_id: 1, parent_id: null, role: 'USER', fragments: [{ type: 'REQUEST', content: 'Prompt' }] },
    { message_id: 2, parent_id: 1, role: 'ASSISTANT', fragments: [{ type: 'THINK', content: 'Hide' }, { type: 'RESPONSE', content: 'Answer' }] },
    { message_id: 3, parent_id: 1, role: 'ASSISTANT', fragments: [{ type: 'RESPONSE', content: 'Retry' }] },
  ];
  const url = 'https://chat.deepseek.com/a/chat/s/other';
  assert.deepEqual((await readHistory('deepseek', get(msgs), 'other', url)).messages.map(m => m.content), ['Prompt', 'Answer']);
  await assert.rejects(readHistory('deepseek', get(msgs.slice(1)), 'other', url), /Incomplete/);
});

test('Kimi reassembles paged messages through their parents including a virtual first parent', async () => {
  const result = await readHistory('kimi', async (path, body) => {
    assert.equal(path, '/apiv2/kimi.gateway.chat.v1.ChatService/ListMessages');
    assert.equal(body.chatId, 'other');
    return body.pageToken ? { messages: [
      { id: 'u', parent_id: 's', role: 'user', blocks: [{ text: { content: 'Prompt' } }] },
      { id: 's', role: 'system', parent_id: 'virtual' },
    ] }
      : { next_page_token: 'older', messages: [
        { id: 'a2', parent_id: 'u', create_time: '2026-12-02', role: 'assistant', blocks: [{ think: {} }, { text: { content: 'Retry' } }] },
        { id: 'a1', parent_id: 'u', create_time: '2026-12-01', role: 'assistant', blocks: [{ text: { content: 'Old' } }] },
      ] };
  }, 'other', 'https://www.kimi.ai/chat/other');
  assert.deepEqual(result.messages.map(m => m.content), ['Prompt', 'Retry']);
});

test('Qwen, DeepSeek and Kimi lists advance their respective cursors and merge pinned results', async () => {
  const qwen = await listHistory('qwen', async path => ({ success: true, data: path.endsWith('pinned') ? [{ id: 'p' }]
    : path.endsWith('1') ? [{ id: 'a' }, { id: 'p' }] : path.endsWith('2') ? [{ id: 'b' }] : [] }));
  assert.deepEqual(qwen.map(r => r.conversationId), ['p', 'a', 'b']);
  const ds = await listHistory('deepseek', async path => {
    const next = new URL(path, 'https://chat.deepseek.com').searchParams.get('lte_cursor.updated_at');
    return { code: 0, data: { biz_code: 0, biz_data: { chat_sessions: next ? [{ id: 'b' }] : [{ id: 'a', pinned: true, updated_at: 123 }],
      has_more: !next } } };
  });
  assert.deepEqual(ds.map(r => r.conversationId), ['a', 'b']);
  const k = await listHistory('kimi', async (_path, body) => body.pageToken ? { chats: [{ id: 'b' }] }
    : { pinned_chats: [{ id: 'p' }], chats: [{ id: 'a' }], next_page_token: 'more' });
  assert.deepEqual(k.map(r => r.conversationId), ['p', 'a', 'b']);
});
