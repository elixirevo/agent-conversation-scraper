import type { Conversation, ConversationRef, Provider, Role } from '../lib/schema.js';

export interface ParseContext {
  /** Canonical page URL of the conversation. */
  pageUrl: string;
  origin: string;
  /** Provider-specific extra context captured from network traffic (e.g. Claude org id). */
  orgId?: string;
}

export interface ApiClassification {
  kind: 'conversation' | 'list';
  conversationId?: string;
}

export interface ProviderAdapter {
  id: Provider;
  hostMatch(host: string): boolean;

  /** Extract a conversationId from a page URL, e.g. https://chatgpt.com/c/<id>. */
  parsePageUrl(url: string): string | null;

  /** Classify an intercepted API URL, or null if not relevant to us. */
  classifyApi(url: string): ApiClassification | null;

  /** Pull provider context (e.g. Claude org id) out of an API URL. */
  extractContext?(url: string): Partial<ParseContext> | null;

  /** Normalize a network conversation payload into a Conversation. */
  parseConversation(body: unknown, ctx: ParseContext): Conversation | null;

  /** Normalize a network list payload into refs (for bulk export). */
  parseList?(body: unknown): ConversationRef[];

  /** Relative API path to list conversations, or null if not (yet) possible. */
  listApiUrl?(ctx: ParseContext, offset: number): string | null;

  /** Relative API path to fetch one conversation, or null. */
  conversationApiUrl?(id: string, ctx: ParseContext): string | null;

  /** Canonical web URL for a conversation id. */
  pageUrlFor(id: string): string;

  /** Does bulk fetch require replaying the captured Authorization header? */
  needsAuthHeader: boolean;

  /** True when bulk export is supported for this provider. */
  supportsBulk: boolean;

  /** True when bulk export works by driving the page's DOM rather than the API (Gemini). */
  domBulk?: boolean;
  /** Site history transport for multi-request or cursor-paginated APIs. */
  historySite?: import('./history.js').HistorySite;
}

/** Map a provider-specific role string to our normalized Role, or null to drop. */
export function normalizeRole(role: unknown): Role | null {
  switch (role) {
    case 'user':
    case 'human':
      return 'user';
    case 'assistant':
    case 'model':
      return 'assistant';
    case 'system':
      return 'system';
    case 'tool':
      return 'tool';
    default:
      return null;
  }
}

/** Convert an epoch-seconds float (or ISO string) to an ISO 8601 string. */
export function toIso(value: unknown): string | undefined {
  if (typeof value === 'number' && isFinite(value)) {
    return new Date(value * 1000).toISOString();
  }
  if (typeof value === 'string' && value) {
    const d = new Date(value);
    return isNaN(d.getTime()) ? value : d.toISOString();
  }
  return undefined;
}
