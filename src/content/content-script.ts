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
  ScrapeDomResult,
  ScrapeManyResult,
  ListResult,
} from '../lib/messages.js';

const WINDOW_TAG = 'acs-interceptor';

// --- provider detection (inlined; mirrors providers/registry) --------------
function detectProvider(): Provider | null {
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

function pageTitle(provider: Provider): string {
  const raw = document.title || '';
  const suffix: Record<Provider, RegExp> = {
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
  if (!data || data.__acs !== WINDOW_TAG) return;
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
    fetch(message.url, { credentials: 'include', headers: message.headers ?? {} })
      .then(async (r) => {
        const body = await r.json().catch(() => null);
        sendResponse({ ok: r.ok, status: r.status, body } as FetchJsonResult);
      })
      .catch((e) => sendResponse({ ok: false, error: String(e) } as FetchJsonResult));
    return true; // async response
  }

  if (message.type === 'DOM_LIST') {
    geminiCollectList()
      .then((items) => sendResponse({ ok: true, items } as ListResult))
      .catch((e) => sendResponse({ ok: false, error: (e as Error)?.message ?? String(e) } as ListResult));
    return true; // async response
  }

  if (message.type === 'DOM_SCRAPE_MANY') {
    geminiScrapeMany(message.ids)
      .then((conversations) => sendResponse({ ok: true, conversations } as ScrapeManyResult))
      .catch((e) => sendResponse({ ok: false, error: (e as Error)?.message ?? String(e) } as ScrapeManyResult));
    return true; // async response
  }
  return undefined;
});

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

// --- Gemini bulk export (DOM traversal) ------------------------------------
// Gemini has no parseable API, so bulk export drives the sidebar: expand the
// conversation list, then open + scrape each conversation. These selectors are
// the most fragile part of the extension and may need tuning against the live UI.
const GEMINI_ITEM_SELECTORS = [
  '[data-test-id="conversation"]',
  '.conversation-items-container [role="button"]',
  'conversations-list [role="listitem"]',
  '.conversation',
];
const GEMINI_SHOW_MORE_SELECTORS = ['[data-test-id="show-more-button"]', 'button[aria-label*="more" i]'];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function geminiItemElements(): HTMLElement[] {
  for (const sel of GEMINI_ITEM_SELECTORS) {
    const els = Array.from(document.querySelectorAll<HTMLElement>(sel));
    if (els.length) {
      console.debug('[acs] gemini items via', JSON.stringify(sel), '=', els.length);
      return els;
    }
  }
  return [];
}

async function geminiExpandSidebar(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    let acted = false;
    for (const sel of GEMINI_SHOW_MORE_SELECTORS) {
      const btn = document.querySelector<HTMLElement>(sel);
      if (btn) {
        btn.click();
        acted = true;
      }
    }
    const before = geminiItemElements();
    before[before.length - 1]?.scrollIntoView({ block: 'end' });
    await sleep(500);
    const after = geminiItemElements();
    if (!acted && after.length === before.length) break; // nothing new loaded
  }
}

function geminiTitleOf(el: HTMLElement): string {
  const t = (el.getAttribute('aria-label') || el.innerText || el.textContent || '').trim();
  return t.replace(/\s+/g, ' ').slice(0, 200) || 'Gemini conversation';
}

async function geminiCollectList(): Promise<ConversationRef[]> {
  if (detectProvider() !== 'gemini') throw new Error('Not a Gemini tab');
  await geminiExpandSidebar();
  const els = geminiItemElements();
  console.debug('[acs] gemini list:', els.length, 'sidebar items');
  if (!els.length) throw new Error('Could not find the Gemini conversation list (selectors may need updating).');
  return els.map((el, i) => ({
    provider: 'gemini' as Provider,
    conversationId: `gem-${i}`, // positional; resolved to the real id after opening
    title: geminiTitleOf(el),
  }));
}

function geminiConversationReady(): boolean {
  return (
    document.querySelector('user-query, model-response, .query-text, .model-response-text, message-content') != null
  );
}

async function geminiWaitForConversation(): Promise<void> {
  for (let i = 0; i < 24; i++) {
    if (geminiConversationReady()) {
      await sleep(500); // let render/stream settle
      return;
    }
    await sleep(250);
  }
}

async function geminiScrapeMany(ids: string[]): Promise<Conversation[]> {
  if (detectProvider() !== 'gemini') throw new Error('Not a Gemini tab');
  await geminiExpandSidebar();
  const snapshot = geminiItemElements(); // stable element refs for this run
  const wanted = ids
    .map((id) => Number(id.replace(/^gem-/, '')))
    .filter((i) => Number.isInteger(i) && snapshot[i]);
  console.debug('[acs] gemini export: requested', ids.length, '-> resolved', wanted.length, 'items');

  const out: Conversation[] = [];
  let done = 0;
  let empty = 0;
  for (const index of wanted) {
    const el = snapshot[index];
    const fallbackTitle = geminiTitleOf(el);
    try {
      el.scrollIntoView({ block: 'center' });
      // The list item itself may be a wrapper; prefer an inner link/button.
      const clickable = (el.querySelector('a, [role="button"], button') as HTMLElement | null) ?? el;
      clickable.click();
      await geminiWaitForConversation();
      const messages = scrapeGemini();
      if (messages.length) {
        const domTitle = pageTitle('gemini');
        out.push({
          provider: 'gemini',
          conversationId: conversationId('gemini') || `dom-${Date.now()}-${index}`,
          title: domTitle !== 'Untitled conversation' ? domTitle : fallbackTitle,
          url: location.href,
          messages,
          scrapedAt: new Date().toISOString(),
          source: 'dom',
        });
      } else {
        empty++;
        console.warn('[acs] gemini export: 0 messages for item', index, JSON.stringify(fallbackTitle));
      }
    } catch (e) {
      console.warn('[acs] gemini export: error on item', index, (e as Error)?.message ?? e);
    }
    done++;
    safeSendMessage({ type: 'EXPORT_PROGRESS', done, total: wanted.length });
    await sleep(300);
  }
  console.info('[acs] gemini export: scraped', out.length, 'of', wanted.length, `(${empty} empty)`);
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
  if (!detectProvider() || document.getElementById(BTN_ID)) return;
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
