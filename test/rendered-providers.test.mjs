import test from 'node:test';
import assert from 'node:assert/strict';
import { adapterForUrl } from '../dist/providers/registry.js';
import { getSettings } from '../dist/lib/settings.js';

test('rendered providers distinguish conversation pages from their landing pages', () => {
  for (const [provider, home, path] of [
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
  assert.equal(adapterForUrl('https://examplegrok.com'), null);
});

test('existing settings enable new providers and retain previous choices', async (t) => {
  t.after(() => delete globalThis.chrome);
  globalThis.chrome = { storage: { local: { get: async () => ({ settings: { providers: { claude: false } } }) } } };
  const { providers } = await getSettings();
  assert.deepEqual(providers, { chatgpt: true, claude: false, gemini: true, grok: true, manus: true, perplexity: true });
});
