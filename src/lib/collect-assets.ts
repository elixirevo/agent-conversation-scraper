import type { Conversation } from './schema.js';
import type { Settings } from './settings.js';
import type { FetchAssetResult, TabMessage } from './messages.js';
import type { ZipEntry } from './zip.js';
import { base64ToBytes, extensionFor, safeFileName, uniqueName } from './assets.js';

/**
 * Turn a conversation's attachments into files.
 *
 * Inline content (artifacts, canvas docs, extracted upload text) is written
 * directly; remote files are downloaded through the tab so the page's session
 * is reused. Each attachment gets `savedPath` set so the Markdown can link to
 * it. Failures are collected, never thrown — a missing image must not lose the
 * conversation itself.
 */
export async function collectAssets(
  conv: Conversation,
  settings: Settings,
  /** Folder inside the archive that holds this conversation's files. */
  zipDir: string,
  /** Same folder, relative to the .md document, for the links. */
  relPrefix: string,
  fetchViaTab: (msg: TabMessage) => Promise<FetchAssetResult>,
  authHeaders: Record<string, string> = {},
): Promise<{ entries: ZipEntry[]; saved: number; failed: number; errors: string[] }> {
  const entries: ZipEntry[] = [];
  const errors: string[] = [];
  const used = new Set<string>();
  const enc = new TextEncoder();
  const maxBytes = Math.max(1, settings.maxAssetMb) * 1024 * 1024;
  let saved = 0;
  let failed = 0;

  if (!settings.saveAssets) return { entries, saved, failed, errors };

  for (const message of conv.messages) {
    for (const att of message.attachments ?? []) {
      const label = safeFileName(att.name ?? 'file');

      // 1. Inline text (artifacts, canvas, extracted upload content).
      if (att.content && att.content.trim()) {
        const fileName = uniqueName(label + extensionFor(att.kind, att.language, label), used);
        entries.push({ name: `${zipDir}/${fileName}`, data: enc.encode(att.content) });
        att.savedPath = `${relPrefix}/${fileName}`;
        saved++;
        continue;
      }

      // 2. Remote bytes (uploads, generated images, interpreter outputs).
      if (!att.url && !att.assetId && !att.sandboxPath) continue;
      try {
        const res = await fetchViaTab({
          type: 'FETCH_ASSET',
          url: att.url,
          assetId: att.assetId,
          sandboxPath: att.sandboxPath,
          conversationId: conv.conversationId,
          messageId: att.messageId ?? message.id,
          headers: authHeaders,
          maxBytes,
        });
        if (!res.ok || !res.b64) throw new Error(res.error ?? 'download failed');
        const base = safeFileName(res.name ?? att.name ?? 'file');
        const fileName = uniqueName(base + extensionFor(res.mime ?? att.kind, att.language, base), used);
        entries.push({ name: `${zipDir}/${fileName}`, data: base64ToBytes(res.b64) });
        att.savedPath = `${relPrefix}/${fileName}`;
        if (res.mime && !att.kind) att.kind = res.mime;
        saved++;
      } catch (e) {
        failed++;
        const msg = `${label}: ${(e as Error)?.message ?? String(e)}`;
        if (errors.length < 3) errors.push(msg);
        console.warn('[acs] asset failed —', msg);
      }
    }
  }

  return { entries, saved, failed, errors };
}
