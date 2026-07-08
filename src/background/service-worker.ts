import { adapterForUrl, adapterForHost, adapterById } from '../providers/registry.js';
import type { ParseContext } from '../providers/types.js';
import type { Conversation, ConversationRef, Provider } from '../lib/schema.js';
import { downloadConversation } from '../lib/download.js';
import { markSaved, isUnchanged } from '../lib/saved-index.js';
import { getSettings } from '../lib/settings.js';
import type {
  RuntimeMessage,
  TabMessage,
  SaveResult,
  ListResult,
  TabContext,
  FetchJsonResult,
  ScrapeDomResult,
} from '../lib/messages.js';

// --- session-scoped state (survives SW restarts, cleared on browser close) --
async function sset(key: string, value: unknown): Promise<void> {
  await chrome.storage.session.set({ [key]: value });
}
async function sget<T>(key: string): Promise<T | undefined> {
  const s = await chrome.storage.session.get(key);
  return s[key] as T | undefined;
}
const capKey = (p: Provider, id: string) => `cap:${p}:${id}`;
const authKey = (origin: string) => `auth:${origin}`;
const orgKey = (origin: string) => `org:${origin}`;

async function authHeaders(origin: string): Promise<Record<string, string>> {
  const token = await sget<string>(authKey(origin));
  return token ? { Authorization: token } : {};
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// --- tab messaging ---------------------------------------------------------
function sendToTab<T>(tabId: number, message: TabMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(resp as T);
    });
  });
}

async function fetchViaTab(tabId: number, origin: string, url: string, headers: Record<string, string>): Promise<unknown> {
  const absolute = url.startsWith('http') ? url : origin + url;
  const res = await sendToTab<FetchJsonResult>(tabId, { type: 'FETCH_JSON', url: absolute, headers });
  if (!res.ok) throw new Error(res.error ?? `HTTP ${res.status ?? '?'}`);
  return res.body;
}

// --- capture handling ------------------------------------------------------
async function onCapture(msg: Extract<RuntimeMessage, { type: 'CAPTURE' }>): Promise<void> {
  const adapter = adapterForUrl(msg.url) ?? adapterForHost(new URL(msg.origin).hostname);
  if (!adapter) return;

  if (msg.authToken) {
    await sset(authKey(msg.origin), msg.authToken);
    return;
  }
  const ctx = adapter.extractContext?.(msg.url);
  if (ctx?.orgId) await sset(orgKey(msg.origin), ctx.orgId);

  const cls = adapter.classifyApi(msg.url);
  if (cls?.kind === 'conversation' && cls.conversationId && msg.body) {
    await sset(capKey(adapter.id, cls.conversationId), msg.body);
  }
}

// --- save the currently open conversation ----------------------------------
async function saveCurrent(tabId: number, pageUrl: string): Promise<SaveResult> {
  const adapter = adapterForUrl(pageUrl);
  if (!adapter) return { ok: false, error: 'Unsupported site' };

  const settings = await getSettings();
  if (!settings.providers[adapter.id]) return { ok: false, error: `${adapter.id} is disabled in settings` };

  const origin = new URL(pageUrl).origin;
  const orgId = await sget<string>(orgKey(origin));
  const ctx: ParseContext = { pageUrl, origin, orgId };
  const convId = adapter.parsePageUrl(pageUrl);
  let conversation: Conversation | null = null;

  // 1) use an already-intercepted network response, if we have one
  if (convId) {
    const cached = await sget<unknown>(capKey(adapter.id, convId));
    if (cached) conversation = adapter.parseConversation(cached, ctx);
  }

  // 2) otherwise actively fetch the conversation API (still "network" quality)
  if (!conversation && convId && adapter.conversationApiUrl) {
    try {
      const path = adapter.conversationApiUrl(convId, ctx);
      if (path) {
        const headers = adapter.needsAuthHeader ? await authHeaders(origin) : {};
        const body = await fetchViaTab(tabId, origin, path, headers);
        conversation = adapter.parseConversation(body, ctx);
      }
    } catch {
      /* fall through to DOM */
    }
  }

  // 3) last resort: scrape the rendered DOM
  if (!conversation) {
    const res = await sendToTab<ScrapeDomResult>(tabId, { type: 'SCRAPE_DOM' });
    if (!res.ok || !res.conversation) return { ok: false, error: res.error ?? 'Could not read the conversation' };
    conversation = res.conversation;
  }

  await downloadConversation(conversation, settings);
  await markSaved(conversation);
  return { ok: true, conversationId: conversation.conversationId, title: conversation.title };
}

// --- popup: what is this tab? ----------------------------------------------
async function getTabContext(tabId: number): Promise<TabContext> {
  const tab = await chrome.tabs.get(tabId);
  const adapter = tab.url ? adapterForUrl(tab.url) : null;
  if (!adapter || !tab.url) return { provider: null, hasCapture: false };
  const convId = adapter.parsePageUrl(tab.url) ?? undefined;
  const hasCapture = convId ? !!(await sget(capKey(adapter.id, convId))) : false;
  return { provider: adapter.id, conversationId: convId, hasCapture };
}

// --- bulk export: list ------------------------------------------------------
async function listConversations(provider: Provider, tabId: number): Promise<ListResult> {
  const adapter = adapterById(provider);
  if (!adapter?.supportsBulk) return { ok: false, error: `Bulk export is not supported for ${provider}` };

  const tab = await chrome.tabs.get(tabId);
  if (!tab.url) return { ok: false, error: 'Could not read the active tab URL' };
  const origin = new URL(tab.url).origin;
  const ctx: ParseContext = { pageUrl: tab.url, origin, orgId: await sget<string>(orgKey(origin)) };

  if (adapter.needsAuthHeader && !(await sget(authKey(origin)))) {
    return { ok: false, error: 'No auth token found yet — reload the page, then try again.' };
  }
  if (adapter.id === 'claude' && !ctx.orgId) {
    return { ok: false, error: 'Open a Claude chat first so the extension can detect your organization.' };
  }

  const headers = adapter.needsAuthHeader ? await authHeaders(origin) : {};
  const items: ConversationRef[] = [];
  try {
    for (let offset = 0; offset < 5000; offset += 100) {
      const path = adapter.listApiUrl?.(ctx, offset);
      if (!path) break;
      const body = await fetchViaTab(tabId, origin, path, headers);
      const batch = adapter.parseList?.(body) ?? [];
      items.push(...batch);
      if (batch.length < 100) break;
      await delay(200);
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  return { ok: true, items };
}

// --- bulk export: fetch + save selected ------------------------------------
async function exportSelected(provider: Provider, tabId: number, ids: string[]): Promise<SaveResult> {
  const adapter = adapterById(provider);
  if (!adapter?.supportsBulk) return { ok: false, error: `Bulk export is not supported for ${provider}` };

  const settings = await getSettings();
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url) return { ok: false, error: 'Could not read the active tab URL' };
  const origin = new URL(tab.url).origin;
  const baseCtx: ParseContext = { pageUrl: tab.url, origin, orgId: await sget<string>(orgKey(origin)) };
  const headers = adapter.needsAuthHeader ? await authHeaders(origin) : {};

  let done = 0;
  let saved = 0;
  const total = ids.length;
  for (const id of ids) {
    try {
      const path = adapter.conversationApiUrl?.(id, baseCtx);
      if (!path) throw new Error('No conversation API URL');
      const body = await fetchViaTab(tabId, origin, path, headers);
      const conv = adapter.parseConversation(body, { ...baseCtx, pageUrl: adapter.pageUrlFor(id) });
      if (conv && conv.messages.length && !(await isUnchanged(conv))) {
        await downloadConversation(conv, settings);
        await markSaved(conv);
        saved++;
      }
    } catch {
      /* keep going; the count reflects successes */
    }
    done++;
    chrome.runtime.sendMessage({ type: 'EXPORT_PROGRESS', done, total, label: id }).catch(() => {});
    if (done < total) await delay(settings.bulkDelayMs);
  }
  chrome.runtime.sendMessage({ type: 'EXPORT_PROGRESS', done, total, finished: true }).catch(() => {});
  return { ok: true, savedCount: saved };
}

// --- message router --------------------------------------------------------
async function handle(message: RuntimeMessage, sender: chrome.runtime.MessageSender): Promise<unknown> {
  switch (message.type) {
    case 'CAPTURE':
      await onCapture(message);
      return { ok: true };
    case 'SAVE_CURRENT': {
      const tabId = message.tabId ?? sender.tab?.id;
      const pageUrl = message.pageUrl ?? sender.tab?.url;
      if (tabId == null || !pageUrl) return { ok: false, error: 'Missing tab context' } satisfies SaveResult;
      return saveCurrent(tabId, pageUrl);
    }
    case 'GET_TAB_CONTEXT':
      return getTabContext(message.tabId);
    case 'LIST_CONVERSATIONS':
      return listConversations(message.provider, message.tabId);
    case 'EXPORT_SELECTED':
      return exportSelected(message.provider, message.tabId, message.ids);
    default:
      return { ok: false, error: 'Unknown message' };
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  handle(message, sender)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: (e as Error)?.message ?? String(e) }));
  return true; // async response
});
