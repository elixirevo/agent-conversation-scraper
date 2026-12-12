// Runs in the ISOLATED world on the chat sites. Responsibilities:
//   1. Bridge: forward the MAIN-world interceptor's postMessages to the SW.
//   2. DOM fallback: scrape the rendered conversation when asked.
//   3. Same-origin fetch proxy for bulk export (reuses the page's session).
//   4. Inject a floating "Save" button.
//
// Self-contained classic script: type-only imports (erased at compile time).
import type { Provider, Conversation, ConversationRef, Message, Role } from '../lib/schema.js';
import type {
  RuntimeMessage,
  TabMessage,
  SaveResult,
  FetchJsonResult,
  FetchAssetResult,
  ScrapeDomResult,
  GeminiFetchResult,
  ListResult,
} from '../lib/messages.js';

const WINDOW_TAG = 'acs-interceptor';

// --- provider detection (inlined; mirrors providers/registry) --------------
function detectProvider(): 'chatgpt' | 'claude' | 'gemini' | null {
  const h = location.hostname;
  if (h.endsWith('chatgpt.com') || h.endsWith('openai.com')) return 'chatgpt';
  if (h.endsWith('claude.ai')) return 'claude';
  if (h.endsWith('gemini.google.com')) return 'gemini';
  return null;
}

function conversationId(provider: Provider): string {
  const path = location.pathname;
  let m: RegExpMatchArray | null = null;
  if (provider === 'chatgpt') m = path.match(/\/c\/([0-9a-f-]{36})/);
  else if (provider === 'claude') m = path.match(/\/chat\/([0-9a-f-]{36})/);
  else if (provider === 'gemini') m = path.match(/\/app\/([a-z0-9_-]+)/i);
  return m ? m[1] : '';
}

function pageTitle(provider: 'chatgpt' | 'claude' | 'gemini'): string {
  const raw = document.title || '';
  const suffix: Record<'chatgpt' | 'claude' | 'gemini', RegExp> = {
    chatgpt: /\s*[-|]\s*ChatGPT\s*$/i,
    claude: /\s*[-|]\s*Claude\s*$/i,
    gemini: /\s*[-|]\s*Gemini\s*$/i,
  };
  return raw.replace(suffix[provider], '').trim() || 'Untitled conversation';
}

// After the extension is reloaded/updated, already-injected content scripts
// become orphaned and their chrome.* calls throw "Extension context
// invalidated". Guard every proactive message send.
function extensionAlive(): boolean {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
}
function safeSendMessage(message: unknown): void {
  if (!extensionAlive()) return;
  try {
    const p = chrome.runtime.sendMessage(message as RuntimeMessage);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* orphaned content script — ignore */
  }
}

// --- 1. bridge: interceptor -> service worker ------------------------------
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data as { __acs?: string; kind?: string; url?: string; body?: unknown; authToken?: string };
  if (!data || data.__acs !== WINDOW_TAG || !detectProvider()) return;
  safeSendMessage({
    type: 'CAPTURE',
    url: data.url ?? '',
    body: data.body,
    authToken: data.authToken,
    origin: location.origin,
  } satisfies RuntimeMessage);
});

// --- 2 & 3. requests from the service worker -------------------------------
chrome.runtime.onMessage.addListener((message: TabMessage, _sender, sendResponse) => {
  if (message.type === 'SCRAPE_DOM') {
    try {
      const conversation = scrapeCurrentConversation();
      const res: ScrapeDomResult = { ok: true, conversation };
      sendResponse(res);
    } catch (e) {
      sendResponse({ ok: false, error: (e as Error)?.message ?? String(e) } as ScrapeDomResult);
    }
    return; // synchronous
  }

  if (message.type === 'FETCH_JSON') {
    if (new URL(message.url, location.href).origin !== location.origin) {
      sendResponse({ ok: false, error: 'The provider tab changed.' });
      return;
    }
    fetch(message.url, {
      credentials: 'include', headers: message.headers ?? {},
      method: message.post ? 'POST' : 'GET', body: message.post ? JSON.stringify(message.post) : undefined,
    })
      .then(async (r) => {
        let body: unknown;
        if (location.hostname === 'copilot.com' && message.headers?.['X-Streaming'] === 'true' && r.ok) {
          const lines = (await r.text()).split(/\r?\n/).filter(line => line.trim());
          body = lines.map(line => JSON.parse(line)).filter(part => part.messages || part.isLastPage || part.result)
            .map(({ messages, isLastPage, result, conversationId, chatName, pageDirection }) =>
              ({ messages, isLastPage, result, conversationId, chatName, pageDirection }));
        } else {
          body = await r.json().catch(() => null);
        }
        sendResponse({ ok: r.ok, status: r.status, body } as FetchJsonResult);
      })
      .catch((e) => sendResponse({ ok: false, error: String(e) } as FetchJsonResult));
    return true; // async response
  }

  if (message.type === 'GEMINI_LIST') {
    try {
      sendResponse({ ok: true, items: geminiListFromDom() } as ListResult);
    } catch (e) {
      sendResponse({ ok: false, error: (e as Error)?.message ?? String(e) } as ListResult);
    }
    return; // synchronous
  }

  if (message.type === 'FETCH_ASSET') {
    fetchAsset(message)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: (e as Error)?.message ?? String(e) } as FetchAssetResult));
    return true; // async response
  }

  if (message.type === 'GEMINI_FETCH') {
    geminiAgentFetch(message.id)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: (e as Error)?.message ?? String(e) } as GeminiFetchResult));
    return true; // async response
  }
  return undefined;
});

// --- asset download --------------------------------------------------------
// Runs in the page so requests carry the user's session. ChatGPT serves file
// bytes behind an id that must first be exchanged for a signed CDN URL.
function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

interface ChatGptFileInfo {
  download_url?: string;
  file_name?: string;
  metadata?: { name?: string };
}

async function resolveChatGptEndpoint(
  path: string,
  headers: Record<string, string>,
): Promise<{ url?: string; name?: string }> {
  const res = await fetch(path, { credentials: 'include', headers });
  if (!res.ok) throw new Error(`file lookup HTTP ${res.status}`);
  const json = (await res.json()) as ChatGptFileInfo;
  return { url: json.download_url, name: json.file_name ?? json.metadata?.name };
}

/** Stored-file id -> signed URL. */
function resolveChatGptAsset(assetId: string, headers: Record<string, string>) {
  return resolveChatGptEndpoint(`/backend-api/files/${encodeURIComponent(assetId)}/download`, headers);
}

/** Code-interpreter output path (e.g. /mnt/data/report.md) -> signed URL. */
function resolveChatGptSandbox(
  conversationId: string,
  messageId: string,
  sandboxPath: string,
  headers: Record<string, string>,
) {
  const query = `message_id=${encodeURIComponent(messageId)}&sandbox_path=${encodeURIComponent(sandboxPath)}`;
  return resolveChatGptEndpoint(
    `/backend-api/conversation/${encodeURIComponent(conversationId)}/interpreter/download?${query}`,
    headers,
  );
}

async function fetchAsset(req: {
  url?: string;
  assetId?: string;
  sandboxPath?: string;
  conversationId?: string;
  messageId?: string;
  headers?: Record<string, string>;
  maxBytes: number;
}): Promise<FetchAssetResult> {
  const headers = req.headers ?? {};
  let url = req.url;
  let name: string | undefined;

  if (req.assetId) {
    const resolved = await resolveChatGptAsset(req.assetId, headers);
    url = resolved.url ?? url;
    name = resolved.name;
  } else if (req.sandboxPath) {
    if (!req.conversationId || !req.messageId) return { ok: false, error: 'sandbox file needs conversation context' };
    const resolved = await resolveChatGptSandbox(req.conversationId, req.messageId, req.sandboxPath, headers);
    url = resolved.url ?? url;
    name = resolved.name ?? req.sandboxPath.split('/').pop();
  }
  if (!url) return { ok: false, error: 'no asset URL' };

  const absolute = url.startsWith('http') ? url : location.origin + (url.startsWith('/') ? url : '/' + url);
  const sameOrigin = absolute.startsWith(location.origin);

  // Same-origin file endpoints require the session (ChatGPT's signed download
  // URL is same-origin and 403s without it). Cross-origin CDNs usually reject
  // credentials, so try without first and only then with.
  const modes: RequestCredentials[] = sameOrigin ? ['include'] : ['omit', 'include'];
  let res: Response | null = null;
  for (const credentials of modes) {
    try {
      const attempt = await fetch(absolute, { credentials, headers: sameOrigin ? headers : {} });
      res = attempt;
      if (attempt.ok) break;
    } catch {
      /* CORS/network failure — try the next mode */
    }
  }
  if (!res) return { ok: false, error: 'network error' };
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };

  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length === 0) return { ok: false, error: 'empty file' };
  if (buf.length > req.maxBytes) return { ok: false, error: `too large (${Math.round(buf.length / 1024)} KB)` };

  return { ok: true, b64: bytesToBase64(buf), mime: res.headers.get('content-type') ?? undefined, name };
}

// --- DOM scraper -----------------------------------------------------------
// Best-effort, selector-based. These selectors track the current web UIs and
// will need occasional updates; the network path is preferred when available.

function elText(el: Element | null): string {
  return el ? ((el as HTMLElement).innerText ?? el.textContent ?? '').trim() : '';
}

function pushMessage(list: Message[], role: Role, content: string): void {
  if (content.trim()) list.push({ role, content });
}

function scrapeChatGPT(): Message[] {
  const messages: Message[] = [];
  document.querySelectorAll('[data-message-author-role]').forEach((el) => {
    const role = el.getAttribute('data-message-author-role');
    const norm: Role | null = role === 'user' ? 'user' : role === 'assistant' ? 'assistant' : role === 'tool' ? 'tool' : null;
    if (!norm) return;
    const body = el.querySelector('.markdown, .whitespace-pre-wrap') ?? el;
    pushMessage(messages, norm, elText(body));
  });
  return messages;
}

function scrapeClaude(): Message[] {
  const messages: Message[] = [];
  document.querySelectorAll('[data-testid="user-message"], .font-claude-message, .font-claude-response').forEach((el) => {
    const isUser = el.matches('[data-testid="user-message"]');
    pushMessage(messages, isUser ? 'user' : 'assistant', elText(el));
  });
  return messages;
}

function scrapeGemini(): Message[] {
  const messages: Message[] = [];
  const turns = document.querySelectorAll('user-query, model-response');
  turns.forEach((el) => {
    const isUser = el.tagName.toLowerCase() === 'user-query';
    const body = el.querySelector('.query-text, .markdown, .model-response-text, message-content') ?? el;
    pushMessage(messages, isUser ? 'user' : 'assistant', elText(body));
  });
  if (messages.length === 0) {
    // Fallback for UI variations: read query/response text blocks directly.
    document.querySelectorAll('.query-text, .model-response-text, message-content').forEach((el) => {
      const isUser = !!el.closest('user-query, .user-query, [class*="query" i]');
      pushMessage(messages, isUser ? 'user' : 'assistant', elText(el));
    });
  }
  console.debug('[acs] gemini scrape:', turns.length, 'turns ->', messages.length, 'messages');
  return messages;
}

function scrapeCurrentConversation(): Conversation {
  const provider = detectProvider();
  if (!provider) throw new Error('Unsupported site');
  const messages =
    provider === 'chatgpt' ? scrapeChatGPT() : provider === 'claude' ? scrapeClaude() : scrapeGemini();
  if (messages.length === 0) {
    throw new Error('No messages found in the page — the site layout may have changed.');
  }
  const id = conversationId(provider) || `dom-${Date.now()}`;
  return {
    provider,
    conversationId: id,
    title: pageTitle(provider),
    url: location.href,
    messages,
    scrapedAt: new Date().toISOString(),
    source: 'dom',
  };
}

// --- Gemini bulk export (network RPC, no navigation) -----------------------
// Gemini has no REST API, but its batchexecute RPC can be replayed in the
// background. The MAIN-world agent (page/gemini-agent.ts) performs the
// authenticated fetch using the page's session tokens; here we relay to it and
// read the conversation list straight from the sidebar links.
let geminiReqSeq = 0;
const geminiPending = new Map<number, (r: GeminiFetchResult) => void>();

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const d = event.data as { __acs?: string; reqId?: number; ok?: boolean; text?: string; error?: string };
  if (!d || d.__acs !== 'acs-gemini-res' || d.reqId == null) return;
  const cb = geminiPending.get(d.reqId);
  if (cb) {
    geminiPending.delete(d.reqId);
    cb({ ok: !!d.ok, text: d.text, error: d.error });
  }
});

function geminiAgentFetch(convId: string, timeoutMs = 25000): Promise<GeminiFetchResult> {
  return new Promise((resolve) => {
    const reqId = ++geminiReqSeq;
    const timer = setTimeout(() => {
      geminiPending.delete(reqId);
      resolve({ ok: false, error: 'Gemini agent timed out' });
    }, timeoutMs);
    geminiPending.set(reqId, (r) => {
      clearTimeout(timer);
      resolve(r);
    });
    window.postMessage({ __acs: 'acs-gemini-req', reqId, convId }, location.origin);
  });
}

function geminiListFromDom(): ConversationRef[] {
  const out: ConversationRef[] = [];
  const seen = new Set<string>();
  document.querySelectorAll<HTMLAnchorElement>('a[href^="/app/"]').forEach((a) => {
    const m = (a.getAttribute('href') || '').match(/\/app\/([0-9a-f]{10,})/);
    if (!m || seen.has(m[1])) return;
    seen.add(m[1]);
    const title = (a.innerText || a.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 200);
    out.push({ provider: 'gemini', conversationId: m[1], title: title || 'Gemini conversation' });
  });
  if (out.length === 0) throw new Error('No Gemini conversations found in the sidebar.');
  console.debug('[acs] gemini list:', out.length, 'conversations');
  return out;
}

// --- 4. floating save button ----------------------------------------------
const BTN_ID = 'acs-save-btn';

function showToast(text: string, ok: boolean): void {
  const t = document.createElement('div');
  t.textContent = text;
  Object.assign(t.style, {
    position: 'fixed',
    right: '16px',
    bottom: '64px',
    zIndex: '2147483647',
    padding: '8px 12px',
    borderRadius: '8px',
    font: '13px system-ui, sans-serif',
    color: '#fff',
    background: ok ? '#16a34a' : '#dc2626',
    boxShadow: '0 2px 8px rgba(0,0,0,.3)',
  });
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

function ensureButton(): void {
  if (location.hostname === 'github.com' && !/^\/copilot(?:\/|$)/.test(location.pathname)) {
    document.getElementById(BTN_ID)?.remove();
    return;
  }
  if (document.getElementById(BTN_ID)) return;
  if (!document.body) return;
  const btn = document.createElement('button');
  btn.id = BTN_ID;
  btn.textContent = '💾 Save';
  btn.title = 'Save this conversation to your PC';
  Object.assign(btn.style, {
    position: 'fixed',
    right: '16px',
    bottom: '16px',
    zIndex: '2147483647',
    padding: '8px 14px',
    borderRadius: '999px',
    border: 'none',
    cursor: 'pointer',
    font: '13px system-ui, sans-serif',
    color: '#fff',
    background: '#4f46e5',
    boxShadow: '0 2px 10px rgba(0,0,0,.3)',
  });
  btn.addEventListener('click', () => {
    const reset = () => {
      btn.disabled = false;
      btn.textContent = '💾 Save';
    };
    if (!extensionAlive()) {
      showToast('Extension was reloaded — refresh the page.', false);
      return;
    }
    btn.disabled = true;
    btn.textContent = '⏳ Saving…';
    const msg: RuntimeMessage = { type: 'SAVE_CURRENT', pageUrl: location.href };
    try {
      chrome.runtime.sendMessage(msg, (res: SaveResult) => {
        reset();
        if (chrome.runtime.lastError) showToast('Save failed: ' + chrome.runtime.lastError.message, false);
        else if (res?.ok) showToast(`Saved: ${res.title ?? 'conversation'}`, true);
        else showToast('Save failed: ' + (res?.error ?? 'unknown error'), false);
      });
    } catch {
      reset();
      showToast('Extension was reloaded — refresh the page.', false);
    }
  });
  document.body.appendChild(btn);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', ensureButton);
} else {
  ensureButton();
}
// SPA navigations replace the DOM; keep the button present. Stop once the
// extension is reloaded (this content script is then orphaned).
const buttonInterval = setInterval(() => {
  if (!extensionAlive()) {
    clearInterval(buttonInterval);
    document.getElementById(BTN_ID)?.remove();
    return;
  }
  ensureButton();
}, 2000);
