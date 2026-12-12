import type { ProviderAdapter } from './types.js';

function renderedAdapter(
  id: 'grok' | 'manus' | 'perplexity',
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
