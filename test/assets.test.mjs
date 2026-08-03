// Run after `npm run build`. Covers file-artifact extraction for all three
// providers plus the naming/collection layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatgpt } from '../dist/providers/chatgpt.js';
import { claude } from '../dist/providers/claude.js';
import { parseGeminiConversation } from '../dist/lib/gemini-rpc.js';
import { collectAssets } from '../dist/lib/collect-assets.js';
import { conversationToMarkdown } from '../dist/lib/to-markdown.js';
import { extensionFor, uniqueName, safeFileName } from '../dist/lib/assets.js';

const CTX = { pageUrl: 'https://chatgpt.com/c/abc', origin: 'https://chatgpt.com' };
const SETTINGS = { folder: 'f', saveJson: true, saveMarkdown: true, zip: true, saveAssets: true, maxAssetMb: 25, providers: {}, bulkDelayMs: 0 };

test('chatgpt: extracts generated images, uploads and canvas docs', () => {
  const body = {
    conversation_id: 'abc', title: 'T', current_node: 'n2',
    mapping: {
      n1: { id: 'n1', parent: null, children: ['n2'], message: {
        id: 'n1', author: { role: 'user' },
        content: { content_type: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-IMG1' }, 'look'] },
        metadata: { attachments: [{ id: 'file-UP1', name: 'notes.pdf', mimeType: 'application/pdf' }] },
      } },
      n2: { id: 'n2', parent: 'n1', children: [], message: {
        id: 'n2', author: { role: 'assistant' }, recipient: 'canmore.create_textdoc',
        content: { content_type: 'text', parts: [JSON.stringify({ name: 'app', type: 'code/python', language: 'python', content: 'print(1)' })] },
      } },
    },
  };
  const conv = chatgpt.parseConversation(body, CTX);
  const user = conv.messages[0];
  assert.equal(user.attachments.length, 2);
  assert.equal(user.attachments[0].assetId, 'file-IMG1');
  assert.equal(user.attachments[1].assetId, 'file-UP1');
  const canvas = conv.messages[1].attachments[0];
  assert.equal(canvas.content, 'print(1)');
  assert.equal(canvas.language, 'python');
});

test('claude: extracts uploads, files and artifacts', () => {
  const body = {
    uuid: 'u1', name: 'C',
    chat_messages: [{
      uuid: 'm1', sender: 'assistant',
      content: [
        { type: 'text', text: 'here' },
        { type: 'tool_use', name: 'artifacts', input: { title: 'chart', type: 'application/vnd.ant.code', language: 'javascript', content: 'const a=1' } },
      ],
      files: [{ file_name: 'pic.png', file_kind: 'image', preview_url: '/api/files/x/preview' }],
      attachments: [{ file_name: 'doc.txt', file_type: 'text/plain', extracted_content: 'hello' }],
    }],
  };
  const conv = claude.parseConversation(body, { pageUrl: 'https://claude.ai/chat/u1', origin: 'https://claude.ai' });
  const kinds = conv.messages[0].attachments.map((a) => a.name);
  assert.deepEqual(kinds, ['doc.txt', 'pic.png', 'chart']);
  assert.equal(conv.messages[0].attachments[1].url, '/api/files/x/preview');
  assert.equal(conv.messages[0].attachments[2].content, 'const a=1');
});

test('gemini: picks up media URLs but ignores card_content markers', () => {
  const turn = [['c', 'r'], ['c', 'r', 'rc'],
    [['q', null, null, null, [[]]], 2],
    [[['rc', ['http://googleusercontent.com/card_content/0\nanswer', 'https://lh3.googleusercontent.com/img=w500']]]]];
  const resp = ")]}'\n\n9\n" + JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify([[turn]]), null, null, null, 'generic']]);
  const conv = parseGeminiConversation(resp, { id: 'g', title: 'G', url: 'u' });
  const assistant = conv.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.content, 'answer');
  assert.equal(assistant.attachments.length, 1);
  assert.match(assistant.attachments[0].url, /lh3\.googleusercontent/);
});

test('collectAssets writes inline content, downloads remote bytes, links markdown', async () => {
  const conv = {
    provider: 'claude', conversationId: 'x', title: 'T', url: 'https://claude.ai/chat/x', scrapedAt: '', source: 'network',
    messages: [{ role: 'assistant', content: 'hi', attachments: [
      { name: 'chart', kind: 'application/vnd.ant.code', language: 'javascript', content: 'const a=1' },
      { name: 'pic', kind: 'image', url: '/api/files/x' },
      { name: 'broken', url: '/api/files/y' },
    ] }],
  };
  const fetcher = async (msg) =>
    msg.url === '/api/files/x' ? { ok: true, b64: btoa('PNGDATA'), mime: 'image/png' } : { ok: false, error: 'HTTP 404' };
  const res = await collectAssets(conv, SETTINGS, 'claude/T_files', 'T_files', fetcher, {});

  assert.equal(res.saved, 2);
  assert.equal(res.failed, 1);
  assert.deepEqual(res.entries.map((e) => e.name), ['claude/T_files/chart.js', 'claude/T_files/pic.png']);
  assert.equal(new TextDecoder().decode(res.entries[0].data), 'const a=1');

  const md = conversationToMarkdown(conv);
  assert.match(md, /\[chart\]\(T_files\/chart\.js\)/);
  assert.match(md, /!\[pic\]\(T_files\/pic\.png\)/); // image embed
  // A failed download keeps a usable link to the original, made absolute.
  assert.match(md, /\[broken\]\(https:\/\/claude\.ai\/api\/files\/y\)/);
});

test('collectAssets respects the size limit and the off switch', async () => {
  const make = () => ({ provider: 'claude', conversationId: 'x', title: 'T', url: 'u', scrapedAt: '', source: 'network',
    messages: [{ role: 'user', content: '', attachments: [{ name: 'big', url: '/a' }] }] });
  const tooBig = async (msg) => ({ ok: false, error: `too large (99999 KB)`, ...msg });
  assert.equal((await collectAssets(make(), SETTINGS, 'd', 'r', tooBig, {})).failed, 1);
  const off = await collectAssets(make(), { ...SETTINGS, saveAssets: false }, 'd', 'r', tooBig, {});
  assert.deepEqual(off.entries, []);
});

test('naming: extensions by mime/language, and de-duplication', () => {
  assert.equal(extensionFor('image/png'), '.png');
  assert.equal(extensionFor('application/vnd.ant.code', 'python'), '.py');
  assert.equal(extensionFor(undefined, undefined, 'already.pdf'), ''); // keeps existing extension
  const used = new Set();
  assert.equal(uniqueName('a.png', used), 'a.png');
  assert.equal(uniqueName('a.png', used), 'a-2.png');
});

// Regressions for bugs found against the live ChatGPT API.
test('naming: a full storage path collapses to its basename', () => {
  assert.equal(safeFileName('user-8guz/10d96f/mnt/data/final_architecture.png'), 'final_architecture.png');
  assert.equal(safeFileName(''), 'file');
});

test('chatgpt: picks up sandbox: download links from the reply text', () => {
  const body = {
    conversation_id: 'c1', title: 'T', current_node: 'n1',
    mapping: { n1: { id: 'n1', parent: null, children: [], message: {
      id: 'msg-9', author: { role: 'assistant' },
      content: { content_type: 'text', parts: [
        'Here you go:\n\n[정리 MD 파일](sandbox:/mnt/data/guide.md) and [again](sandbox:/mnt/data/guide.md)\n[data](sandbox:/mnt/data/rows.csv)',
      ] },
    } } },
  };
  const atts = chatgpt.parseConversation(body, CTX).messages[0].attachments;
  assert.equal(atts.length, 2); // duplicate link collapsed
  assert.deepEqual(atts.map((a) => a.name), ['guide.md', 'rows.csv']);
  assert.equal(atts[0].sandboxPath, '/mnt/data/guide.md');
  assert.equal(atts[0].messageId, 'msg-9'); // needed to resolve the download
});

test('claude: saves files made with create_file, named/typed via present_files', () => {
  const body = {
    uuid: 'u', name: 'C',
    chat_messages: [{ uuid: 'm', sender: 'assistant', content: [
      { type: 'tool_use', name: 'create_file', input: { path: '/home/claude/llm_wiki.md', file_text: '# Wiki\nbody' } },
      { type: 'tool_result', name: 'present_files', content: [
        { type: 'local_resource', file_path: '/mnt/user-data/outputs/llm_wiki.md', name: 'llm wiki', mime_type: 'text/markdown' },
      ] },
      { type: 'tool_use', name: 'create_file', input: { path: '/home/claude/empty.md', file_text: '   ' } },
    ] }],
  };
  const atts = claude.parseConversation(body, { pageUrl: 'https://claude.ai/chat/u', origin: 'https://claude.ai' })
    .messages[0].attachments;
  assert.equal(atts.length, 1); // blank file skipped
  assert.equal(atts[0].name, 'llm_wiki.md'); // basename keeps the real extension
  assert.equal(atts[0].kind, 'text/markdown'); // mime from present_files
  assert.equal(atts[0].content, '# Wiki\nbody'); // content is inline, no download
});

test('chatgpt: accepts both file_ and file- asset id shapes', () => {
  const mk = (pointer) => ({
    conversation_id: 'c', title: 'T', current_node: 'n1',
    mapping: { n1: { id: 'n1', parent: null, children: [], message: {
      id: 'n1', author: { role: 'assistant' },
      content: { content_type: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer', asset_pointer: pointer }] },
    } } },
  });
  const underscore = chatgpt.parseConversation(mk('file-service://file_00000000ee1072'), CTX);
  assert.equal(underscore.messages[0].attachments[0].assetId, 'file_00000000ee1072');
  const hyphen = chatgpt.parseConversation(mk('file-service://file-ABC123'), CTX);
  assert.equal(hyphen.messages[0].attachments[0].assetId, 'file-ABC123');
});
