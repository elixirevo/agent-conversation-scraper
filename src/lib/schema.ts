// Common, provider-agnostic conversation model. Every provider adapter
// normalizes its raw payload (network JSON or scraped DOM) into this shape.

export type Provider = 'chatgpt' | 'claude' | 'gemini' | 'grok' | 'manus' | 'perplexity' | 'github-copilot' | 'microsoft-copilot' | 'qwen' | 'deepseek' | 'kimi';

export type Role = 'user' | 'assistant' | 'system' | 'tool';

export interface Attachment {
  name?: string;
  /** mime type, or a coarse kind like 'image' | 'file' | 'code'. */
  kind?: string;
  /** Remote URL to download the bytes from (absolute, or same-origin path). */
  url?: string;
  /** ChatGPT file-service pointer id (e.g. "file-ABC"), resolved before download. */
  assetId?: string;
  /** ChatGPT code-interpreter output path (e.g. "/mnt/data/report.md"). */
  sandboxPath?: string;
  /** Message that produced the file — required to resolve a sandboxPath. */
  messageId?: string;
  /** Language hint for code artifacts, used to pick a file extension. */
  language?: string;
  /** Inline textual content (artifacts, canvas docs, extracted upload text). */
  content?: string;
  /** Where the file was written inside the archive, once saved. */
  savedPath?: string;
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
  grok: 'Grok',
  manus: 'Manus',
  perplexity: 'Perplexity',
  qwen: 'Qwen',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  'github-copilot': 'GitHub Copilot',
  'microsoft-copilot': 'Microsoft Copilot',
};
