import type { Conversation, Provider } from './schema.js';

// Tracks which conversations have already been saved so bulk export can skip
// unchanged ones and the popup can show a "saved" badge. Kept in
// chrome.storage.local (survives browser restarts).

export interface SavedEntry {
  provider: Provider;
  conversationId: string;
  title: string;
  hash: string;
  messageCount: number;
  savedAt: string;
}

const KEY = 'savedIndex';

/** Fast, dependency-free 32-bit hash (djb2) of the message contents. */
export function contentHash(c: Conversation): string {
  let h = 5381;
  const s = c.messages.map((m) => `${m.role}:${m.content}`).join('\n');
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

export async function getSavedIndex(): Promise<Record<string, SavedEntry>> {
  const stored = await chrome.storage.local.get(KEY);
  return (stored[KEY] as Record<string, SavedEntry>) ?? {};
}

function keyOf(provider: Provider, id: string): string {
  return `${provider}:${id}`;
}

export async function isUnchanged(c: Conversation): Promise<boolean> {
  const index = await getSavedIndex();
  const entry = index[keyOf(c.provider, c.conversationId)];
  return !!entry && entry.hash === contentHash(c);
}

export async function markSaved(c: Conversation): Promise<void> {
  const index = await getSavedIndex();
  index[keyOf(c.provider, c.conversationId)] = {
    provider: c.provider,
    conversationId: c.conversationId,
    title: c.title,
    hash: contentHash(c),
    messageCount: c.messages.length,
    savedAt: new Date().toISOString(),
  };
  await chrome.storage.local.set({ [KEY]: index });
}
