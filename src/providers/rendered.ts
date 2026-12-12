import type { ProviderAdapter } from './types.js';

function renderedAdapter(
  id: NonNullable<ProviderAdapter['historySite']>,
  hosts: string[],
  route: RegExp,
  pathFor: (id: string) => string,
): ProviderAdapter {
  return {
    id,
    hostMatch: (host) => hosts.includes(host),
    parsePageUrl: (url) => route.exec(new URL(url).pathname)?.[1] ?? null,
    pageUrlFor: (key) => 'https://' + hosts[0] + pathFor(encodeURIComponent(key)),
    needsAuthHeader: false,
    supportsBulk: true,
    historySite: id,
    classifyApi: () => null,
    parseConversation: () => null,
  };
}

export const grok = renderedAdapter('grok', ['grok.com'], /^\/c\/([\w-]+)\/?$/, id => '/c/' + id);
export const manus = renderedAdapter('manus', ['manus.im'], /^\/app\/([\w-]+)\/?$/, id => '/app/' + id);
export const perplexity = renderedAdapter(
  'perplexity', ['www.perplexity.ai', 'perplexity.ai'], /^\/(?:session|search)\/([\w-]+)\/?$/,
  id => (/^[\da-f-]{36}$/i.test(id) ? '/session/' : '/search/') + id,
);

export const microsoftCopilot = renderedAdapter(
  'microsoft-copilot', ['copilot.com'], /^\/chat\/conversation\/([\w-]+)(?:\/[\w-]+)?\/?$/, id => '/chat/conversation/' + id,
);

export const githubCopilot: ProviderAdapter = {
  ...renderedAdapter('github-copilot', ['github.com'], /^\/copilot\/tasks\/([\w-]+)\/?$/,
    id => id.startsWith('thread-') ? '/copilot/c/' + id.slice(7) : '/copilot/tasks/' + id),
  parsePageUrl(url) {
    const match = /^\/copilot\/(tasks|c)\/([\w-]+)\/?$/.exec(new URL(url).pathname);
    return match ? (match[1] === 'c' ? 'thread-' : '') + match[2] : null;
  },
};

export const qwen = renderedAdapter('qwen', ['chat.qwen.ai'], /^\/c\/([\w-]+)\/?$/, id => '/c/' + id);
export const deepseek = renderedAdapter('deepseek', ['chat.deepseek.com'], /^\/a\/chat\/s\/([\w-]+)\/?$/, id => '/a/chat/s/' + id);
export const kimi = renderedAdapter('kimi', ['www.kimi.ai'], /^\/chat\/(?!history\/?$)([\w-]+)\/?$/, id => '/chat/' + id);
