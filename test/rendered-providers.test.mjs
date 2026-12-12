import test from 'node:test';
import assert from 'node:assert/strict';
import { adapterForUrl } from '../dist/providers/registry.js';
import { getSettings } from '../dist/lib/settings.js';

test('rendered providers distinguish conversation pages from their landing pages', () => {
  for (const [provider, home, path] of [
    ['qwen', 'https://chat.qwen.ai', '/c/test-id'],
    ['deepseek', 'https://chat.deepseek.com', '/a/chat/s/test-id'],
    ['kimi', 'https://www.kimi.ai', '/chat/test-id'],
    ['grok', 'https://grok.com', '/c/test-id'],
    ['manus', 'https://manus.im', '/app/test-id'],
    ['perplexity', 'https://www.perplexity.ai', '/session/00000000-0000-0000-0000-000000000000'],
    ['perplexity', 'https://perplexity.ai', '/search/test-slug'],
  ]) {
    const adapter = adapterForUrl(home);
    assert.equal(adapter.id, provider);
    assert.equal(adapter.parsePageUrl(home), null);
    const id = path.split('/').pop();
    assert.equal(adapter.parsePageUrl(home + path + '?source=sidebar'), id);
    assert.equal(new URL(adapter.pageUrlFor(id)).pathname, path);
    assert.equal(adapter.parsePageUrl(home + path + '/settings'), null);
  }
  assert.equal(adapterForUrl('https://www.kimi.ai').parsePageUrl('https://www.kimi.ai/chat/history'), null);
  assert.equal(adapterForUrl('https://examplegrok.com'), null);
});

test('existing settings enable new providers and retain previous choices', async (t) => {
  t.after(() => delete globalThis.chrome);
  globalThis.chrome = { storage: { local: { get: async () => ({ settings: { providers: { claude: false } } }) } } };
  const { providers } = await getSettings();
  assert.deepEqual(providers, { chatgpt: true, claude: false, gemini: true, grok: true, manus: true, perplexity: true, 'github-copilot': true, 'microsoft-copilot': true, qwen: true, deepseek: true, kimi: true });
});

test('Copilot landing pages support bulk export and conversation URLs round-trip', () => {
  const github = adapterForUrl('https://github.com/copilot?ref=home');
  assert.equal(github.id, 'github-copilot');
  assert.equal(github.parsePageUrl('https://github.com/copilot'), null);
  for (const [url, id] of [
    ['https://github.com/copilot/tasks/abc', 'abc'],
    ['https://github.com/copilot/c/abc', 'thread-abc'],
  ]) {
    assert.equal(github.parsePageUrl(url), id);
    assert.equal(github.pageUrlFor(id), url);
  }
  for (const path of ['/octocat/project', '/copilots']) assert.equal(adapterForUrl('https://github.com' + path), null);
  const ms = adapterForUrl('https://copilot.com/home');
  assert.equal(ms.id, 'microsoft-copilot');
  assert.equal(ms.parsePageUrl('https://copilot.com/home'), null);
  assert.equal(ms.parsePageUrl('https://copilot.com/chat/conversation/abc/message-id'), 'abc');
  assert.equal(ms.pageUrlFor('abc'), 'https://copilot.com/chat/conversation/abc');
});
