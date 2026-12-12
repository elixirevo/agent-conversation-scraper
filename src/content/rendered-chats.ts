// ISOLATED-world reader for providers that expose the transcript in the page.
import type { Attachment, Conversation, ConversationRef, Message } from '../lib/schema.js';
import type { TabMessage } from '../lib/messages.js';

type RenderedProvider = 'qwen' | 'deepseek' | 'kimi' | 'grok' | 'manus' | 'perplexity' | 'github-copilot' | 'microsoft-copilot';
const threadHost: Record<string, RenderedProvider> = {
  'chat.qwen.ai': 'qwen', 'chat.deepseek.com': 'deepseek', 'www.kimi.ai': 'kimi',
  'github.com': 'github-copilot', 'copilot.com': 'microsoft-copilot',
  'grok.com': 'grok', 'manus.im': 'manus',
  'www.perplexity.ai': 'perplexity', 'perplexity.ai': 'perplexity',
};
const threadSelectors = {
  qwen: { user: '.qwen-chat-message-user .user-message-content', assistant: '.qwen-chat-message-assistant .phase-answer' },
  deepseek: { user: '.ds-message.d29f3d7d', assistant: '.ds-assistant-message-main-content' },
  kimi: { user: '.segment-user .user-content', assistant: '.segment-assistant .markdown' },
  'github-copilot': {
    user: '[aria-label="Session timeline"] [class*="UserMessage__"] .markdown-body, [data-testid="user-message"] .markdown-body',
    assistant: '[aria-label="Session timeline"] [class*="assistantText__"] .markdown-body, [data-testid="assistant-message"] .markdown-body',
  },
  'microsoft-copilot': {
    user: '[role="article"] [data-testid="chatOutput"]',
    assistant: '[role="article"] [data-testid="markdown-reply"]',
  },
  grok: {
    user: '[data-testid="user-message"] [data-bubble-text]',
    assistant: '[data-testid="assistant-message"] [data-response-markdown]',
  },
  manus: {
    user: '#manus-chat-box [data-chat-question-bubble], [data-testid="manus-chat-box"] [data-chat-question-bubble]',
    assistant: '#manus-chat-box .manus-markdown.chat-message-body, [data-testid="manus-chat-box"] .manus-markdown.chat-message-body',
  },
  perplexity: {
    user: '[class~="group/user-bubble"] [data-renderer]',
    assistant: '[class~="group/final-text"] .prose',
  },
};

const pauseThread = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function waitForThread<T>(read: () => T | null, error: string): Promise<T> {
  const until = Date.now() + 20000;
  do {
    const value = read();
    if (value !== null) return value;
    await pauseThread(250);
  } while (Date.now() < until);
  throw new Error(error);
}

function webUrl(value: string | null): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value, location.href);
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

// Keep answer links, lists and code blocks in the Markdown representation.
function threadText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (!(node instanceof HTMLElement)) return '';
  if (node.matches('button, [role="button"]:not(:has(a[href])), [role="toolbar"], [hidden], [aria-hidden="true"], style, script')) return '';
  if (node.matches('br')) return '\n';
  if (node.matches('pre')) return '\n\n```\n' + (node.querySelector('code') ?? node).textContent + '\n```\n\n';
  const body = Array.from(node.childNodes, threadText).join('');
  if (node instanceof HTMLAnchorElement && webUrl(node.href)) return '[' + (body.trim() || node.href) + '](' + node.href + ')';
  if (node.matches('h1,h2,h3,h4,h5,h6')) return '\n\n' + '#'.repeat(Number(node.tagName[1])) + ' ' + body + '\n\n';
  if (node.matches('li')) return '\n- ' + body.trim();
  if (node.matches('p,div,ul,ol,blockquote')) return '\n' + body + '\n';
  if (node.matches('strong,b')) return '**' + body + '**';
  if (node.matches('code')) return '`' + body + '`';
  return body;
}

function readRenderedMessages(provider: RenderedProvider): Message[] {
  const selectors = threadSelectors[provider];
  const result: Message[] = [];
  let entry: string | null = null;
  for (const el of document.querySelectorAll(selectors.user + ', ' + selectors.assistant)) {
    const role = el.matches(selectors.user) ? 'user' : 'assistant';
    const event = el.closest('[data-event-id], [id^="response-"]');
    if (provider === 'perplexity' && role === 'user') {
      entry = el.closest('[data-workflow-entry]')?.getAttribute('data-workflow-entry') ?? null;
    }
    const id = entry !== null ? entry + '-' + role : event?.getAttribute('data-event-id') || event?.id.replace(/^response-/, '') || undefined;
    const content = threadText(el).trim();
    const attachments: Attachment[] = [];
    if (provider !== 'perplexity') {
      const owner = event ?? el;
      for (const img of owner.querySelectorAll<HTMLImageElement>('img[alt][src]')) {
        const url = webUrl(img.currentSrc || img.src);
        if (url && img.alt && !attachments.some(a => a.url === url.href)) {
          attachments.push({ name: img.alt, url: url.href, kind: 'image' });
        }
      }
    }
    if (content || attachments.length) {
      result.push({ id, role, content, ...(attachments.length && { attachments }) });
    }
  }
  return result;
}

// Grok and Manus mount rows around the viewport. Collect by message id while
// moving from the first row to the last, then restore the reader's position.
async function readVirtualLog(provider: RenderedProvider, log: HTMLElement, checkPage: () => void): Promise<Message[]> {
  if (log.scrollHeight <= log.clientHeight + 1) return readRenderedMessages(provider);
  const initial = log.scrollTop;
  const rows = new Map<string, Message>();
  try {
    log.scrollTo({ top: 0, behavior: 'instant' });
    let previousTop = -1;
    while (true) {
      await pauseThread(250);
      checkPage();
      if (log.scrollTop === previousTop) throw new Error('The transcript stopped scrolling. Try saving again.');
      previousTop = log.scrollTop;
      if (!log.isConnected || !log.clientHeight) throw new Error('The transcript changed. Try saving again.');
      for (const row of readRenderedMessages(provider)) {
        if (!row.id) throw new Error('Could not identify a message.');
        rows.set(row.id, row);
      }
      if (log.scrollTop + log.clientHeight >= log.scrollHeight - 1) break;
      log.scrollBy({ top: Math.max(1, Math.floor(log.clientHeight * 0.8)), behavior: 'instant' });
    }
  } finally {
    log.scrollTo({ top: initial, behavior: 'instant' });
  }
  return [...rows.values()];
}

// A newly opened Perplexity session can mount just the latest exchange.
// Its turn navigation and numbered workflow entries identify missing history.
async function readPerplexity(checkPage: () => void): Promise<Message[]> {
  const turnButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('button[class~="group/bar"]'));
  const rows = new Map<string, Message>();
  function collect() {
    checkPage();
    const messages = readRenderedMessages('perplexity');
    for (const message of messages) if (message.id) rows.set(message.id, message);
    return messages;
  }
  const visible = collect();
  const buttons = turnButtons();
  const count = Math.max(buttons.length, ...Array.from(document.querySelectorAll<HTMLElement>('[data-workflow-entry]'),
    el => Number(el.dataset.workflowEntry) + 1));
  if (!count) return visible;
  const log = document.querySelector<HTMLElement>('.scrollable-container:has([data-workflow-entry])');
  const initial = log?.scrollTop;
  try {
    for (let i = 0; i < count; i++) {
      if (rows.has(i + '-user') && rows.has(i + '-assistant')) continue;
      const button = turnButtons()[i];
      if (button) button.click();
      else if (i === 0) log?.scrollTo({ top: 0, behavior: 'instant' });
      await waitForThread(() => {
        collect();
        return rows.has(i + '-user') && rows.has(i + '-assistant') ? true : null;
      }, 'An exchange is still loading. Open the completed answer and try again.');
    }
    const ordered: Message[] = [];
    for (let i = 0; i < count; i++) ordered.push(rows.get(i + '-user')!, rows.get(i + '-assistant')!);
    return ordered;
  } finally {
    if (log && initial !== undefined) log.scrollTo({ top: initial, behavior: 'instant' });
  }
}

function copilotId(provider: RenderedProvider, path: string): string | undefined {
  if (provider === 'microsoft-copilot') return /^\/chat\/conversation\/([\w-]+)(?:\/[\w-]+)?\/?$/.exec(path)?.[1];
  const match = /^\/copilot\/(tasks|c)\/([\w-]+)\/?$/.exec(path);
  return match ? (match[1] === 'c' ? 'thread-' : '') + match[2] : undefined;
}

async function readThread(provider: RenderedProvider, id: string): Promise<Conversation> {
  const path = location.pathname.replace(/\/$/, '');
  const checkPage = () => {
    const openId = provider.endsWith('-copilot') ? copilotId(provider, path) : path.split('/').pop();
    if (path !== location.pathname.replace(/\/$/, '') || openId !== id) {
      throw new Error('The open conversation has changed.');
    }
  };
  checkPage();
  const s = threadSelectors[provider];
  await waitForThread(() => document.querySelector(s.user + ', ' + s.assistant), 'No conversation messages appeared.');
  // Allow the rest of the stored transcript to mount after its first row.
  await pauseThread(500);
  checkPage();
  const viewport = {
    grok: '[data-testid="chat-transcript-scroller"]',
    manus: '#manus-chat-scroll-viewport [role="region"]',
    qwen: null, deepseek: null, kimi: null, perplexity: null, 'github-copilot': null, 'microsoft-copilot': null,
  }[provider];
  const log = viewport && document.querySelector<HTMLElement>(viewport);
  let messages: Message[];
  if (provider === 'perplexity') messages = await readPerplexity(checkPage);
  else if (log) messages = await readVirtualLog(provider, log, checkPage);
  else messages = readRenderedMessages(provider);
  checkPage();
  if (!messages.length) throw new Error('No messages found in the open conversation.');
  const title = document.title.replace(/\s*[-|]\s*(Grok|Manus|Perplexity)\s*$/i, '').trim();
  return {
    provider, conversationId: id,
    title: title && title.toLowerCase() !== provider ? title : messages[0].content.slice(0, 100) || 'Untitled conversation',
    url: location.origin + path, messages, scrapedAt: new Date().toISOString(), source: 'dom',
  };
}

async function listThreads(provider: RenderedProvider): Promise<ConversationRef[]> {
  const selector = {
    'github-copilot': 'a[href^="/copilot/tasks/"], a[href^="/copilot/c/"]',
    'microsoft-copilot': 'a[href*="/chat/conversation/"]',
    qwen: 'a[href^="/c/"]',
    deepseek: 'a[href^="/a/chat/s/"]',
    kimi: 'a[href^="/chat/"]',
    grok: 'a[href^="/c/"]',
    manus: '[data-session-item][data-session-id]',
    perplexity: '[class~="group/sidebar-row"] a[href], a[href^="/session/"][role="listitem"]',
  }[provider];
  return waitForThread(() => {
    const refs = new Map<string, ConversationRef>();
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      let id: string | undefined;
      if (provider === 'deepseek') id = el.getAttribute('href')?.match(/^\/a\/chat\/s\/([\w-]+)\/?(?:\?|$)/)?.[1];
      else if (provider === 'kimi') id = el.getAttribute('href')?.match(/^\/chat\/(?!history(?:\/|\?|$))([\w-]+)\/?(?:\?|$)/)?.[1];
      else if (provider === 'grok' || provider === 'qwen') id = el.getAttribute('href')?.match(/^\/c\/([\w-]+)/)?.[1];
      else if (provider === 'manus') id = el.dataset.sessionId;
      else {
        const url = webUrl(el.getAttribute('href'));
        if (url?.origin !== location.origin) continue;
        if (provider.endsWith('-copilot')) id = copilotId(provider, url.pathname);
        else id = /^\/(?:session|search)\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
      }
      if (!id || !/^[\w-]+$/.test(id)) continue;
      const title = el.getAttribute('aria-label') || el.innerText.trim() || id;
      refs.set(id, { provider, conversationId: id, title });
    }
    return refs.size ? [...refs.values()] : null;
  }, 'No recent conversations found. Open the conversation history and try again.');
}

// The MessagePort carries just this response and is closed on timeout.
function requestPageHistory(type: string, request: object): Promise<unknown> {
  const channel = new MessageChannel();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      channel.port1.close();
      reject(new Error('History request timed out. Reload the tab and try again.'));
    }, 30000);
    channel.port1.onmessage = event => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(event.data);
    };
    window.postMessage({ ...request, type }, location.origin, [channel.port2]);
  });
}

chrome.runtime.onMessage.addListener((msg: TabMessage, _sender, respond) => {
  if (msg.type === 'PROVIDER_HISTORY' && msg.provider === threadHost[location.hostname]) {
    requestPageHistory('acs-provider-history', { path: msg.path, post: msg.post }).then(respond, e => respond({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'GITHUB_COPILOT_HISTORY' && location.hostname === 'github.com' && /^\/copilot(?:\/|$)/.test(location.pathname)) {
    requestPageHistory('acs-github-copilot-history', { path: msg.path }).then(respond, e => respond({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'MANUS_HISTORY' && location.hostname === 'manus.im') {
    requestPageHistory('acs-manus-history', msg.request).then(respond, e => respond({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type !== 'READ_THREAD' && msg.type !== 'LIST_THREADS') return;
  const provider = threadHost[location.hostname];
  if (msg.provider !== provider || !provider) {
    respond({ ok: false, error: 'The provider tab changed.' });
    return;
  }
  const task = msg.type === 'LIST_THREADS'
    ? listThreads(provider).then(items => ({ ok: true, items }))
    : readThread(provider, msg.id).then(conversation => ({ ok: true, conversation }));
  task.then(respond, err => respond({ ok: false, error: String(err.message ?? err) }));
  return true;
});
