// Runs in the ISOLATED world on the chat sites. Responsibilities:
//   1. Bridge: forward the MAIN-world interceptor's postMessages to the SW.
//   2. DOM fallback: scrape the rendered conversation when asked.
//   3. Same-origin fetch proxy for bulk export (reuses the page's session).
//   4. Inject a floating "Save" button.
//
// Self-contained classic script: type-only imports (erased at compile time).
import type { Provider, Conversation, Message, Role } from '../lib/schema.js';
import type {
  RuntimeMessage,
  TabMessage,
  SaveResult,
  FetchJsonResult,
  ScrapeDomResult,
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

// --- 1. bridge: interceptor -> service worker ------------------------------
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data as { __acs?: string; kind?: string; url?: string; body?: unknown; authToken?: string };
  if (!data || data.__acs !== WINDOW_TAG) return;
  const message: RuntimeMessage = {
    type: 'CAPTURE',
    url: data.url ?? '',
    body: data.body,
    authToken: data.authToken,
    origin: location.origin,
  };
  chrome.runtime.sendMessage(message).catch(() => {});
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
  document.querySelectorAll('user-query, model-response').forEach((el) => {
    const isUser = el.tagName.toLowerCase() === 'user-query';
    const body = el.querySelector('.query-text, .markdown, .model-response-text') ?? el;
    pushMessage(messages, isUser ? 'user' : 'assistant', elText(body));
  });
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
    btn.disabled = true;
    btn.textContent = '⏳ Saving…';
    const msg: RuntimeMessage = { type: 'SAVE_CURRENT', pageUrl: location.href };
    chrome.runtime.sendMessage(msg, (res: SaveResult) => {
      btn.disabled = false;
      btn.textContent = '💾 Save';
      if (chrome.runtime.lastError) showToast('Save failed: ' + chrome.runtime.lastError.message, false);
      else if (res?.ok) showToast(`Saved: ${res.title ?? 'conversation'}`, true);
      else showToast('Save failed: ' + (res?.error ?? 'unknown error'), false);
    });
  });
  document.body.appendChild(btn);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', ensureButton);
} else {
  ensureButton();
}
// SPA navigations replace the DOM; keep the button present.
setInterval(ensureButton, 2000);
