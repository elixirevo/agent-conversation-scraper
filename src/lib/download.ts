import type { Conversation } from './schema.js';
import { conversationToMarkdown } from './to-markdown.js';
import { buildFilename } from './slug.js';
import type { Settings } from './settings.js';
import type { ZipEntry } from './zip.js';

// UTF-8 safe data: URL, used for the non-zip (individual files) path.
function dataUrl(mime: string, text: string): string {
  return `data:${mime};charset=utf-8,${encodeURIComponent(text)}`;
}

/** Low-level: start a download and resolve with its id. */
export function startDownload(url: string, filename: string): Promise<number> {
  return new Promise((resolve, reject) => {
    chrome.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false }, (id) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(id ?? -1);
    });
  });
}

/** The JSON/Markdown files for one conversation, as in-memory zip entries. */
export function conversationEntries(c: Conversation, settings: Settings): ZipEntry[] {
  const enc = new TextEncoder();
  const base = buildFilename(c); // e.g. "chatgpt/2026-07-08_title_ab12cd"
  const entries: ZipEntry[] = [];
  if (settings.saveJson) entries.push({ name: `${base}.json`, data: enc.encode(JSON.stringify(c, null, 2)) });
  if (settings.saveMarkdown) entries.push({ name: `${base}.md`, data: enc.encode(conversationToMarkdown(c)) });
  return entries;
}

/** Non-zip path: download one asset entry as its own file. */
export async function downloadEntry(entry: ZipEntry, settings: Settings, toBase64: (b: Uint8Array) => string): Promise<void> {
  await startDownload(`data:application/octet-stream;base64,${toBase64(entry.data)}`, `${settings.folder}/${entry.name}`);
}

/** Non-zip path: download the JSON/Markdown of one conversation as separate files. */
export async function downloadIndividual(c: Conversation, settings: Settings): Promise<void> {
  const base = `${settings.folder}/${buildFilename(c)}`;
  const jobs: Promise<number>[] = [];
  if (settings.saveJson) jobs.push(startDownload(dataUrl('application/json', JSON.stringify(c, null, 2)), `${base}.json`));
  if (settings.saveMarkdown) jobs.push(startDownload(dataUrl('text/markdown', conversationToMarkdown(c)), `${base}.md`));
  if (jobs.length === 0) throw new Error('Both JSON and Markdown output are disabled in settings.');
  await Promise.all(jobs);
}
