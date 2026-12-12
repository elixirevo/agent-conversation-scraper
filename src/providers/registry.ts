import type { Provider } from '../lib/schema.js';
import type { ProviderAdapter } from './types.js';
import { chatgpt } from './chatgpt.js';
import { claude } from './claude.js';
import { gemini } from './gemini.js';

import { grok, manus, perplexity } from './rendered.js';

export const ADAPTERS: ProviderAdapter[] = [chatgpt, claude, gemini, grok, manus, perplexity];

export function adapterForHost(host: string): ProviderAdapter | null {
  return ADAPTERS.find((a) => a.hostMatch(host)) ?? null;
}

export function adapterForUrl(url: string): ProviderAdapter | null {
  try {
    return adapterForHost(new URL(url).hostname);
  } catch {
    return null;
  }
}

export function adapterById(id: Provider): ProviderAdapter | null {
  return ADAPTERS.find((a) => a.id === id) ?? null;
}
