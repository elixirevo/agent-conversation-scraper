import { listHistory, readHistory, type ReadJson, type HistorySite } from '../providers/history.js';
import { adapterForUrl, adapterForHost, adapterById } from '../providers/registry.js';
import type { ParseContext } from '../providers/types.js';
import type { Conversation, ConversationRef, Provider } from '../lib/schema.js';
import { conversationEntries, downloadIndividual, downloadEntry, startDownload } from '../lib/download.js';
import { collectAssets } from '../lib/collect-assets.js';
import { makeZip, bytesToBase64, type ZipEntry } from '../lib/zip.js';
import { buildFilename, isoDate } from '../lib/slug.js';
import { parseGeminiConversation } from '../lib/gemini-rpc.js';
import { markSaved } from '../lib/saved-index.js';
import { getSettings, type Settings } from '../lib/settings.js';
import type {
  RuntimeMessage,
  TabMessage,
  SaveResult,
  ListResult,
  TabContext,
  FetchJsonResult,
  FetchAssetResult,
  ScrapeDomResult,
  GeminiFetchResult,
  ExportState,
  ExportProgress,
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

// --- export state (so the popup can restore after it auto-closes) ----------
async function setExportState(patch: Partial<ExportState>): Promise<void> {
  const cur =
    (await sget<ExportState>('exportState')) ??
    { running: false, finished: false, provider: null, done: 0, total: 0, savedCount: 0, updatedAt: 0 };
  await sset('exportState', { ...cur, ...patch, updatedAt: Date.now() });
}
function broadcastProgress(p: Omit<ExportProgress, 'type'>): void {
  chrome.runtime.sendMessage({ type: 'EXPORT_PROGRESS', ...p } satisfies ExportProgress).catch(() => {});
}
async function beginExport(provider: Provider, total: number): Promise<void> {
  await setExportState({ running: true, finished: false, provider, done: 0, total, savedCount: 0, error: undefined });
  broadcastProgress({ done: 0, total });
}
async function reportProgress(done: number, total: number, saved: number): Promise<void> {
  await setExportState({ done, total, savedCount: saved });
  broadcastProgress({ done, total });
}
async function endExport(saved: number, total: number, error?: string): Promise<void> {
  await setExportState({ running: false, finished: true, done: total, total, savedCount: saved, error });
  broadcastProgress({ done: total, total, finished: true });
}

// --- offscreen document: mint Blob URLs for zip downloads ------------------
let offscreenReady: Promise<void> | null = null;
function ensureOffscreen(): Promise<void> {
  if (!offscreenReady) {
    offscreenReady = (async () => {
      try {
        await chrome.offscreen.createDocument({
          url: 'offscreen/offscreen.html',
          reasons: ['BLOBS'] as unknown as chrome.offscreen.Reason[],
          justification: 'Create Blob URLs to download zipped conversation archives.',
        });
      } catch {
        /* a document already exists — fine */
      }
    })();
  }
  return offscreenReady;
}

const pendingRevoke = new Map<number, string>();
chrome.downloads.onChanged.addListener((d) => {
  const state = d.state?.current;
  if (state === 'complete' || state === 'interrupted') {
    const url = pendingRevoke.get(d.id);
    if (url) {
      chrome.runtime.sendMessage({ target: 'offscreen', kind: 'revoke', url }).catch(() => {});
      pendingRevoke.delete(d.id);
    }
  }
});

// Ask the offscreen document for a Blob URL, retrying until its message
// listener is ready (createDocument resolves before the script registers).
async function blobUrlViaOffscreen(b64: string, mime: string): Promise<string | null> {
  try {
    await ensureOffscreen();
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        const url = await chrome.runtime.sendMessage({ target: 'offscreen', kind: 'blob', b64, mime });
        if (typeof url === 'string' && url) return url;
      } catch {
        /* offscreen listener not up yet */
      }
      await delay(100);
    }
  } catch {
    /* offscreen unavailable */
  }
  offscreenReady = null; // force recreation on the next attempt
  return null;
}

async function downloadZip(entries: ZipEntry[], zipPath: string): Promise<void> {
  const bytes = await makeZip(entries);
  const b64 = bytesToBase64(bytes);
  const blobUrl = await blobUrlViaOffscreen(b64, 'application/zip');
  // Fall back to a data: URL if the offscreen document couldn't be used, so a
  // download always happens (data: URLs are fine for typical archive sizes).
  const url = blobUrl ?? `data:application/zip;base64,${b64}`;
  if (!blobUrl) console.warn('[acs] offscreen unavailable — using data: URL fallback');
  console.info('[acs] downloading zip:', zipPath, `(${entries.length} files, ${bytes.length} bytes)`);
  const id = await startDownload(url, zipPath);
  if (blobUrl) pendingRevoke.set(id, blobUrl);
}

/**
 * Download a conversation's file artifacts into `<conversation-name>_files/`.
 * Must run BEFORE serializing, since it stamps `savedPath` onto attachments so
 * the JSON and Markdown can link to them.
 */
async function assetEntriesFor(
  c: Conversation,
  settings: Settings,
  tabId: number,
  headers: Record<string, string>,
): Promise<ZipEntry[]> {
  const zipDir = `${buildFilename(c)}_files`;
  const relPrefix = zipDir.split('/').pop() ?? 'files';
  const res = await collectAssets(
    c,
    settings,
    zipDir,
    relPrefix,
    (msg) => sendToTab<FetchAssetResult>(tabId, msg),
    headers,
  );
  if (res.saved || res.failed) {
    console.info('[acs] assets:', res.saved, 'saved,', res.failed, 'failed', res.errors.length ? res.errors : '');
  }
  return res.entries;
}

/** Save one conversation as a zip (json+md+files) or as individual files. */
async function saveBundle(
  c: Conversation,
  settings: Settings,
  tabId: number,
  headers: Record<string, string> = {},
): Promise<void> {
  const assets = await assetEntriesFor(c, settings, tabId, headers);
  if (settings.zip) {
    await downloadZip([...conversationEntries(c, settings), ...assets], `${settings.folder}/${buildFilename(c)}.zip`);
  } else {
    await downloadIndividual(c, settings);
    for (const e of assets) await downloadEntry(e, settings, bytesToBase64);
  }
}

/** Download a set of conversations: one combined zip, or individual files. */
async function finalizeExport(
  convs: Conversation[],
  assets: ZipEntry[],
  settings: Settings,
  provider: Provider,
): Promise<void> {
  if (convs.length === 0) return;
  if (settings.zip) {
    const entries = [...convs.flatMap((c) => conversationEntries(c, settings)), ...assets];
    await downloadZip(entries, `${settings.folder}/${provider}-export-${isoDate()}.zip`);
  } else {
    for (const c of convs) await downloadIndividual(c, settings);
    for (const e of assets) await downloadEntry(e, settings, bytesToBase64);
  }
}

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

function historyTransport(tabId: number, site: HistorySite, origin: string): ReadJson {
  return async (path, post, headers) => {
    const url = new URL(path, origin);
    let message: TabMessage;
    if (site === 'qwen' || site === 'deepseek' || site === 'kimi') {
      message = { type: 'PROVIDER_HISTORY', provider: site, path, post };
    } else if (site === 'github-copilot') {
      message = { type: 'GITHUB_COPILOT_HISTORY', path };
    } else if (site === 'manus') {
      const params = url.searchParams;
      message = { type: 'MANUS_HISTORY', request: post
        ? { operation: 'list', offset: (post as { offset: number }).offset }
        : { operation: 'read', id: params.get('sessionId') ?? '',
            before: params.get('before') ?? undefined, olderCursor: params.get('olderCursor') ?? undefined } };
    } else {
      message = { type: 'FETCH_JSON', url: url.href, post, headers: { ...(post && { 'content-type': 'application/json' }), ...headers } };
    }
    const result = await sendToTab<FetchJsonResult>(tabId, message);
    if (!result?.ok) throw new Error(result?.error || site + ' history HTTP ' + (result?.status ?? '?'));
    return result.body;
  };
}

async function readRendered(tabId: number, provider: Provider, id: string): Promise<Conversation> {
  const res = await sendToTab<ScrapeDomResult>(tabId, { type: 'READ_THREAD', provider, id });
  if (!res?.ok || !res.conversation) throw new Error(res?.error ?? 'Could not read the conversation');
  return res.conversation;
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
  const ctx: ParseContext = { pageUrl, origin, orgId: await sget<string>(orgKey(origin)) };
  const convId = adapter.parsePageUrl(pageUrl);
  let conversation: Conversation | null = null;

  if (adapter.historySite) {
    if (!convId) return { ok: false, error: 'Open a specific conversation to save it.' };
    try {
      conversation = await readHistory(adapter.historySite, historyTransport(tabId, adapter.historySite, origin), convId, pageUrl);
    } catch {
      // The already open conversation is also available when a site API changes.
      conversation = await readRendered(tabId, adapter.id, convId);
    }
  } else if (convId) {
    const cached = await sget<unknown>(capKey(adapter.id, convId));
    if (cached) conversation = adapter.parseConversation(cached, ctx);
  }
  if (!conversation && convId && adapter.conversationApiUrl) {
    try {
      const path = adapter.conversationApiUrl(convId, ctx);
      if (path) {
        const headers = adapter.needsAuthHeader ? await authHeaders(origin) : {};
        conversation = adapter.parseConversation(await fetchViaTab(tabId, origin, path, headers), ctx);
      }
    } catch {
      /* fall through to DOM */
    }
  }
  if (!conversation) {
    const res = await sendToTab<ScrapeDomResult>(tabId, { type: 'SCRAPE_DOM' });
    if (!res.ok || !res.conversation) return { ok: false, error: res.error ?? 'Could not read the conversation' };
    conversation = res.conversation;
  }

  await saveBundle(conversation, settings, tabId, adapter.needsAuthHeader ? await authHeaders(origin) : {});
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

  if (!(await getSettings()).providers[provider]) return { ok: false, error: provider + ' is disabled in settings' };
  if (adapter.historySite) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url || adapterForUrl(tab.url)?.id !== provider) return { ok: false, error: 'The provider tab changed.' };
    if (adapter.historySite === 'microsoft-copilot') {
      return sendToTab<ListResult>(tabId, { type: 'LIST_THREADS', provider });
    }
    try {
      const read = historyTransport(tabId, adapter.historySite, new URL(tab.url).origin);
      return { ok: true, items: await listHistory(adapter.historySite, read) };
    } catch (e) {
      // As on Gemini, currently loaded sidebar entries are usable when the
      // library endpoint is unavailable. Listing never clicks into a chat.
      if (provider !== 'grok') {
        const sidebar = await sendToTab<ListResult>(tabId, { type: 'LIST_THREADS', provider });
        if (sidebar?.ok) return sidebar;
      }
      throw e;
    }
  }

  // Gemini: read the list straight from the sidebar (no navigation).
  if (adapter.domBulk) {
    try {
      return await sendToTab<ListResult>(tabId, { type: 'GEMINI_LIST' });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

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
      const batch = adapter.parseList?.(await fetchViaTab(tabId, origin, path, headers)) ?? [];
      items.push(...batch);
      if (batch.length < 100) break;
      await delay(200);
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  return { ok: true, items };
}

// --- bulk export: fetch/scrape + save selected -----------------------------
async function exportSelected(provider: Provider, tabId: number, ids: string[]): Promise<SaveResult> {
  const adapter = adapterById(provider);
  if (!adapter?.supportsBulk) return { ok: false, error: `Bulk export is not supported for ${provider}` };

  const settings = await getSettings();
  if (!settings.providers[provider]) return { ok: false, error: provider + ' is disabled in settings' };
  await beginExport(provider, ids.length);

  // Explicit "export selected" downloads everything the user picked. We do NOT
  // skip already-saved conversations here (that silently produced "saved 0").
  const convs: Conversation[] = [];
  const assetEntries: ZipEntry[] = [];
  let saved = 0;
  let failed = 0;
  let empty = 0;
  const errors: string[] = [];

  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url || adapterForUrl(tab.url)?.id !== provider) throw new Error('The provider tab changed.');
    const origin = new URL(tab.url).origin;
    const ctx: ParseContext = { pageUrl: tab.url, origin, orgId: await sget<string>(orgKey(origin)) };
    const headers = adapter.needsAuthHeader ? await authHeaders(origin) : {};
    const geminiList = adapter.domBulk
      ? await sendToTab<ListResult>(tabId, { type: 'GEMINI_LIST' }).catch(() => null)
      : null;
    const cache = await sget<{ provider: Provider; items: ConversationRef[] }>('listCache');
    const refs = geminiList?.items ?? (cache?.provider === provider ? cache.items : []);
    const titles = new Map(refs.map(r => [r.conversationId, r.title]));

    async function collect(conv: Conversation | null, assetTab: number): Promise<void> {
      if (!conv?.messages.length) {
        empty++;
        return;
      }
      assetEntries.push(...await assetEntriesFor(conv, settings, assetTab, headers));
      convs.push(conv);
      saved++;
    }

    let done = 0;
    for (const id of ids) {
      try {
        const pageUrl = adapter.pageUrlFor(id);
        if (adapter.historySite) {
          const read = historyTransport(tabId, adapter.historySite, origin);
          await collect(await readHistory(adapter.historySite, read, id, pageUrl, titles.get(id)), tabId);
        } else if (adapter.domBulk) {
          const r = await sendToTab<GeminiFetchResult>(tabId, { type: 'GEMINI_FETCH', id });
          if (!r.ok || !r.text) throw new Error(r.error ?? 'fetch failed');
          await collect(parseGeminiConversation(r.text, { id, title: titles.get(id) ?? 'Gemini conversation', url: pageUrl }), tabId);
        } else {
          const path = adapter.conversationApiUrl?.(id, ctx);
          if (!path) throw new Error('No conversation API URL (missing org id?)');
          const body = await fetchViaTab(tabId, origin, path, headers);
          await collect(adapter.parseConversation(body, { ...ctx, pageUrl }), tabId);
        }
      } catch (e) {
        failed++;
        const msg = (e as Error)?.message ?? String(e);
        if (errors.length < 3) errors.push(msg);
        console.warn('[acs] export: failed', provider, id, msg);
      }
      await reportProgress(++done, ids.length, saved);
      if (done < ids.length) await delay(settings.bulkDelayMs);
    }

    await finalizeExport(convs, assetEntries, settings, provider);
    for (const conv of convs) await markSaved(conv);

    const parts: string[] = [];
    if (failed) parts.push(`${failed} failed`);
    if (empty) parts.push(`${empty} empty`);
    const note = parts.join(', ') || undefined;
    const hint =
      saved === 0
        ? errors[0] ??
          (empty ? 'Conversations came back empty/unparseable — see the service worker console.' : undefined)
        : undefined;

    await endExport(saved, ids.length, hint);
    return { ok: true, savedCount: saved, failedCount: failed, note, error: hint };
  } catch (e) {
    await endExport(saved, ids.length, (e as Error).message);
    return { ok: false, error: (e as Error).message };
  }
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

chrome.runtime.onMessage.addListener((message: RuntimeMessage & { target?: string }, sender, sendResponse) => {
  // Messages addressed to the offscreen document are handled there.
  if (message?.target === 'offscreen') return false;
  // Progress relayed from the Gemini content-script loop: keep export state fresh.
  if ((message as unknown as ExportProgress)?.type === 'EXPORT_PROGRESS') {
    const p = message as unknown as ExportProgress;
    setExportState({ done: p.done, total: p.total }).catch(() => {});
    return false; // the popup consumes this directly; no response needed
  }
  handle(message, sender)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: (e as Error)?.message ?? String(e) }));
  return true; // async response
});
