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
      get: async id => { assert.equal(id, tabId); return { id, url: origin + '/another-chat' }; },
      sendMessage: (id, msg, done) => {
        assert.equal(id, tabId);
        if (msg.type === 'MANUS_HISTORY') {
          assert.deepEqual([msg.request.operation, msg.request.id], ['read', 'other']);
          return done({ ok: true, body: { turns: [{ events: [q] }], events: [] } });
        }
        assert.equal(msg.type, 'FETCH_JSON');
        assert.equal(new URL(msg.url).origin, origin);
        assert.match(new URL(msg.url).pathname, /\/other(?:\/|$)/);
        let body;
        if (origin.includes('perplexity')) body = { entries: [{ query_str: 'Question', answer: 'Answer' }] };
        else if (msg.post) body = { responses: [{ responseId: 'q', sender: 'human', message: 'Question' }] };
        else body = { responseNodes: [{ responseId: 'q' }] };
        done({ ok: true, body });
      },
    },
  };
  await import('../dist/background/service-worker.js');
  for (const [provider, host] of [['grok', 'grok.com'], ['manus', 'manus.im'], ['perplexity', 'www.perplexity.ai']]) {
    origin = 'https://' + host;
    output = null;
    const result = await new Promise(resolve => handle({ type: 'EXPORT_SELECTED', provider, tabId, ids: ['other'] }, {}, resolve));
    assert.equal(result.savedCount, 1, result.error);
    assert.equal(output.conversationId, 'other');
    assert.equal(output.provider, provider);
    assert.equal(output.source, 'network');
  }
});
