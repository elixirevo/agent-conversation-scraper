// Message contracts between the extension contexts:
//   page (interceptor)  --window.postMessage-->  content script
//   content script      --chrome.runtime-------->  service worker
//   popup / options     --chrome.runtime-------->  service worker
import type { Conversation, ConversationRef, Provider } from './schema.js';

/** Tag used on every window.postMessage from the MAIN-world interceptor. */
export const WINDOW_TAG = 'acs-interceptor';

/** Raw event forwarded from the page interceptor to the content script. */
export interface InterceptEvent {
  __acs: typeof WINDOW_TAG;
  kind: 'response' | 'auth';
  url: string;
  status?: number;
  body?: unknown;
  authToken?: string;
}

/** Messages sent to the service worker via chrome.runtime.sendMessage. */
export type RuntimeMessage =
  // content script -> SW: something interesting was seen on the page
  | { type: 'CAPTURE'; url: string; body?: unknown; authToken?: string; origin: string }
  // popup/button -> SW: save the conversation currently open in a tab
  | { type: 'SAVE_CURRENT'; tabId?: number; pageUrl?: string }
  // popup -> SW: list all conversations for bulk export
  | { type: 'LIST_CONVERSATIONS'; provider: Provider; tabId: number }
  // popup -> SW: export a selected set of conversations
  | { type: 'EXPORT_SELECTED'; provider: Provider; tabId: number; ids: string[] }
  // popup -> SW: which provider/conversation is the active tab on?
  | { type: 'GET_TAB_CONTEXT'; tabId: number };

/** Messages sent from the SW to a content script (chrome.tabs.sendMessage). */
export type TabMessage =
  // SW -> content: scrape the currently rendered conversation from the DOM
  | { type: 'SCRAPE_DOM' }
  | { type: 'PROVIDER_HISTORY'; provider: 'qwen' | 'deepseek' | 'kimi'; path: string; post?: object }
  | { type: 'GITHUB_COPILOT_HISTORY'; path: string }
  | { type: 'MANUS_HISTORY'; request: { operation: 'list'; offset: number } | { operation: 'read'; id: string; before?: string; olderCursor?: string } }
  | { type: 'READ_THREAD'; provider: Provider; id: string }
  | { type: 'LIST_THREADS'; provider: Provider }
  // SW -> content: run a same-origin fetch (reuses the page's session cookies)
  | { type: 'FETCH_JSON'; url: string; post?: object; headers?: Record<string, string> }
  // SW -> content: read the Gemini conversation list from the sidebar (no navigation)
  | { type: 'GEMINI_LIST' }
  // SW -> content: fetch one Gemini conversation via the batchexecute RPC (no navigation)
  | { type: 'GEMINI_FETCH'; id: string }
  // SW -> content: download an attachment's bytes (same-origin session reused)
  | {
      type: 'FETCH_ASSET';
      url?: string;
      assetId?: string;
      /** ChatGPT sandbox output; needs conversationId + messageId to resolve. */
      sandboxPath?: string;
      conversationId?: string;
      messageId?: string;
      headers?: Record<string, string>;
      maxBytes: number;
    };

export interface SaveResult {
  ok: boolean;
  error?: string;
  conversationId?: string;
  title?: string;
  savedCount?: number;
  /** Bulk export: how many items failed to fetch/parse. */
  failedCount?: number;
  /** Bulk export: short human-readable breakdown, e.g. "3 failed, 2 empty". */
  note?: string;
}

export interface TabContext {
  provider: Provider | null;
  conversationId?: string;
  hasCapture: boolean;
}

export interface ListResult {
  ok: boolean;
  error?: string;
  items?: ConversationRef[];
}

/** Progress pushed to the popup during a bulk export (chrome.runtime.sendMessage). */
export interface ExportProgress {
  type: 'EXPORT_PROGRESS';
  done: number;
  total: number;
  label?: string;
  finished?: boolean;
}

export interface ScrapeDomResult {
  ok: boolean;
  error?: string;
  conversation?: Conversation;
}

export interface FetchAssetResult {
  ok: boolean;
  error?: string;
  /** File bytes, base64-encoded. */
  b64?: string;
  mime?: string;
  name?: string;
}

export interface GeminiFetchResult {
  ok: boolean;
  error?: string;
  /** Raw batchexecute response text, parsed in the service worker. */
  text?: string;
}

/** Persisted (chrome.storage.session) so the popup can restore in-flight state. */
export interface ExportState {
  running: boolean;
  finished: boolean;
  provider: Provider | null;
  done: number;
  total: number;
  savedCount: number;
  error?: string;
  updatedAt: number;
}

export interface FetchJsonResult {
  ok: boolean;
  status?: number;
  error?: string;
  body?: unknown;
}
