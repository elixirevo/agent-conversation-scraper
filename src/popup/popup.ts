import { PROVIDER_LABELS, type ConversationRef, type Provider } from '../lib/schema.js';
import type { SaveResult, ListResult, TabContext, ExportProgress, RuntimeMessage } from '../lib/messages.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function getActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function send<T>(message: RuntimeMessage): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
}

function setStatus(el: HTMLElement, text: string, kind: '' | 'ok' | 'err' = ''): void {
  el.textContent = text;
  el.className = 'status' + (kind ? ' ' + kind : '');
}

let activeTabId: number | undefined;
let activePageUrl: string | undefined;
let provider: Provider | null = null;
let listItems: ConversationRef[] = [];

// --- tab switching ---------------------------------------------------------
document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

// --- init ------------------------------------------------------------------
async function init(): Promise<void> {
  const tab = await getActiveTab();
  activeTabId = tab?.id;
  activePageUrl = tab?.url;
  const badge = $<HTMLSpanElement>('provider-badge');

  if (activeTabId == null) {
    badge.textContent = 'no tab';
    return;
  }
  const ctx = await send<TabContext>({ type: 'GET_TAB_CONTEXT', tabId: activeTabId });
  provider = ctx.provider;

  if (!provider) {
    badge.textContent = 'unsupported';
    setStatus($('current-hint'), 'This page is not a supported chat site.', '');
    return;
  }
  badge.textContent = PROVIDER_LABELS[provider];
  badge.classList.add('on');
  $('current-hint').textContent = ctx.conversationId
    ? 'Ready to save the open conversation.'
    : 'Open a specific conversation to save it.';
  ($('save-current') as HTMLButtonElement).disabled = !ctx.conversationId;
  ($('load-list') as HTMLButtonElement).disabled = false;
}

// --- current conversation --------------------------------------------------
$('save-current').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('save-current');
  btn.disabled = true;
  setStatus($('current-status'), 'Saving…');
  try {
    const res = await send<SaveResult>({ type: 'SAVE_CURRENT', tabId: activeTabId, pageUrl: activePageUrl });
    if (res.ok) setStatus($('current-status'), `Saved: ${res.title ?? 'conversation'}`, 'ok');
    else setStatus($('current-status'), res.error ?? 'Failed', 'err');
  } catch (e) {
    setStatus($('current-status'), (e as Error).message, 'err');
  } finally {
    btn.disabled = false;
  }
});

// --- bulk export -----------------------------------------------------------
$('load-list').addEventListener('click', async () => {
  if (!provider || activeTabId == null) return;
  const btn = $<HTMLButtonElement>('load-list');
  btn.disabled = true;
  setStatus($('bulk-status'), 'Loading conversation list…');
  try {
    const res = await send<ListResult>({ type: 'LIST_CONVERSATIONS', provider, tabId: activeTabId });
    if (!res.ok || !res.items) {
      setStatus($('bulk-status'), res.error ?? 'Failed to load', 'err');
      btn.disabled = false;
      return;
    }
    listItems = res.items;
    renderList();
    $('list-controls').hidden = false;
    setStatus($('bulk-status'), `${listItems.length} conversations found.`, 'ok');
  } catch (e) {
    setStatus($('bulk-status'), (e as Error).message, 'err');
  } finally {
    btn.disabled = false;
  }
});

function renderList(): void {
  const list = $('list');
  list.innerHTML = '';
  listItems.forEach((it, i) => {
    const row = document.createElement('label');
    row.className = 'row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.i = String(i);
    cb.checked = true;
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = it.title;
    title.title = it.title;
    const date = document.createElement('span');
    date.className = 'date';
    date.textContent = (it.updatedAt ?? it.createdAt ?? '').slice(0, 10);
    row.append(cb, title, date);
    list.appendChild(row);
  });
  $('count').textContent = String(listItems.length);
  ($('select-all') as HTMLInputElement).checked = true;
}

$('select-all').addEventListener('change', (e) => {
  const checked = (e.target as HTMLInputElement).checked;
  $('list')
    .querySelectorAll<HTMLInputElement>('input[type=checkbox]')
    .forEach((cb) => (cb.checked = checked));
});

$('export-selected').addEventListener('click', async () => {
  if (!provider || activeTabId == null) return;
  const ids = Array.from($('list').querySelectorAll<HTMLInputElement>('input[type=checkbox]'))
    .filter((cb) => cb.checked)
    .map((cb) => listItems[Number(cb.dataset.i)].conversationId);
  if (ids.length === 0) {
    setStatus($('bulk-status'), 'Nothing selected.', 'err');
    return;
  }
  const btn = $<HTMLButtonElement>('export-selected');
  btn.disabled = true;
  $('progress').hidden = false;
  setStatus($('bulk-status'), `Exporting ${ids.length}…`);
  try {
    const res = await send<SaveResult>({ type: 'EXPORT_SELECTED', provider, tabId: activeTabId, ids });
    if (res.ok) setStatus($('bulk-status'), `Done — saved ${res.savedCount ?? 0} of ${ids.length}.`, 'ok');
    else setStatus($('bulk-status'), res.error ?? 'Failed', 'err');
  } catch (e) {
    setStatus($('bulk-status'), (e as Error).message, 'err');
  } finally {
    btn.disabled = false;
  }
});

// live progress from the service worker
chrome.runtime.onMessage.addListener((msg: ExportProgress) => {
  if (msg?.type !== 'EXPORT_PROGRESS') return;
  const pct = msg.total ? Math.round((msg.done / msg.total) * 100) : 0;
  ($('progress-bar') as HTMLDivElement).style.width = pct + '%';
});

$('open-options').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

init();
