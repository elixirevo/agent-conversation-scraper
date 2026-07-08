import type { Conversation } from './schema.js';
import { conversationToMarkdown } from './to-markdown.js';
import { buildFilename } from './slug.js';
import type { Settings } from './settings.js';

// UTF-8 safe data: URL. Data URLs work from the MV3 service worker (which has
// no URL.createObjectURL). Fine for typical conversation sizes; for very large
// exports an Offscreen Document + Blob URL would be the next step (see README).
function dataUrl(mime: string, text: string): string {
  return `data:${mime};charset=utf-8,${encodeURIComponent(text)}`;
}

function triggerDownload(url: string, filename: string): Promise<number> {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, conflictAction: 'uniquify', saveAs: false },
      (id) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve(id ?? -1);
      },
    );
  });
}

/** Write a conversation to the Downloads folder as JSON and/or Markdown. */
export async function downloadConversation(c: Conversation, settings: Settings): Promise<void> {
  const base = `${settings.folder}/${buildFilename(c)}`;
  const jobs: Promise<number>[] = [];
  if (settings.saveJson) {
    jobs.push(triggerDownload(dataUrl('application/json', JSON.stringify(c, null, 2)), `${base}.json`));
  }
  if (settings.saveMarkdown) {
    jobs.push(triggerDownload(dataUrl('text/markdown', conversationToMarkdown(c)), `${base}.md`));
  }
  if (jobs.length === 0) throw new Error('Both JSON and Markdown output are disabled in settings.');
  await Promise.all(jobs);
}
