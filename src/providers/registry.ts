import type { Provider } from '../lib/schema.js';
import type { ProviderAdapter } from './types.js';
import { chatgpt } from './chatgpt.js';
import { claude } from './claude.js';
import { gemini } from './gemini.js';

import { grok, manus, perplexity, githubCopilot, microsoftCopilot, qwen, deepseek, kimi } from './rendered.js';

export const ADAPTERS: ProviderAdapter[] = [chatgpt, claude, gemini, grok, manus, perplexity, githubCopilot, microsoftCopilot, qwen, deepseek, kimi];

export function adapterForHost(host: string): ProviderAdapter | null {
  return ADAPTERS.find((a) => a.hostMatch(host)) ?? null;
}

export function adapterForUrl(url: string): ProviderAdapter | null {
  try {
    const { hostname, pathname, protocol } = new URL(url);
    if (hostname === 'github.com' && (protocol !== 'https:' || !/^\/copilot(?:\/|$)/.test(pathname))) return null;
    return adapterForHost(hostname);
  } catch {
    return null;
  }
}

export function adapterById(id: Provider): ProviderAdapter | null {
  return ADAPTERS.find((a) => a.id === id) ?? null;
}
