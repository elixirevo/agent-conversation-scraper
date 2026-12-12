import type { Provider } from './schema.js';

export interface Settings {
  /** Root subfolder inside the browser's Downloads directory. */
  folder: string;
  saveJson: boolean;
  saveMarkdown: boolean;
  /** Bundle output into a single .zip instead of separate file downloads. */
  zip: boolean;
  /** Also save file artifacts (uploads, generated images, artifacts/canvas docs). */
  saveAssets: boolean;
  /** Skip any single asset larger than this, in MB. */
  maxAssetMb: number;
  /** Per-provider enable/disable. */
  providers: Record<Provider, boolean>;
  /** Delay between requests during bulk export, in ms (be nice to the server). */
  bulkDelayMs: number;
}

export const DEFAULT_SETTINGS: Settings = {
  folder: 'agent-conversations',
  saveJson: true,
  saveMarkdown: true,
  zip: true,
  saveAssets: true,
  maxAssetMb: 25,
  providers: { chatgpt: true, claude: true, gemini: true, grok: true, manus: true, perplexity: true, 'github-copilot': true, 'microsoft-copilot': true, qwen: true, deepseek: true, kimi: true },
  bulkDelayMs: 800,
};

const KEY = 'settings';

export async function getSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(KEY);
  const s = stored[KEY] as Partial<Settings> | undefined;
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    providers: { ...DEFAULT_SETTINGS.providers, ...(s?.providers ?? {}) },
  };
}

export async function saveSettings(s: Settings): Promise<void> {
  await chrome.storage.local.set({ [KEY]: s });
}
