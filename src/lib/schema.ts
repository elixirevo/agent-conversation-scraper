// Common, provider-agnostic conversation model. Every provider adapter
// normalizes its raw payload (network JSON or scraped DOM) into this shape.

export type Provider = 'chatgpt' | 'claude' | 'gemini';

export type Role = 'user' | 'assistant' | 'system' | 'tool';

export interface Attachment {
  name?: string;
  /** mime type, or a coarse kind like 'image' | 'file' | 'code'. */
  kind?: string;
  url?: string;
  /** inline textual content, when available. */
  content?: string;
}

export interface Message {
  id?: string;
  role: Role;
  /** Message body as Markdown/plain text. */
  content: string;
  model?: string;
  /** ISO 8601 timestamp, when known. */
  createdAt?: string;
  attachments?: Attachment[];
  metadata?: Record<string, unknown>;
}

export interface Conversation {
  provider: Provider;
  conversationId: string;
  title: string;
  /** Canonical web URL of the conversation. */
  url: string;
  model?: string;
  createdAt?: string;
  updatedAt?: string;
  messages: Message[];
  /** ISO 8601 timestamp of when this backup was taken. */
  scrapedAt: string;
  /** Where the data came from. */
  source: 'network' | 'dom';
}

/** Lightweight reference used by the bulk-export list UI. */
export interface ConversationRef {
  provider: Provider;
  conversationId: string;
  title: string;
  updatedAt?: string;
  createdAt?: string;
}

export const PROVIDER_LABELS: Record<Provider, string> = {
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  gemini: 'Gemini',
};
