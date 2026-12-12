# Agent Conversation Scraper

A Chrome extension (Manifest V3) that saves your **Claude**, **ChatGPT**, **Gemini**, **Grok**, **Manus**, **Perplexity**,
**GitHub Copilot**, **Microsoft Copilot**, **Qwen**, **DeepSeek**, and **Kimi** conversations to local **JSON + Markdown** files.

- **Single save** — a floating 💾 button (and a popup button) saves the
  conversation you're currently viewing.
- **Bulk export** — from the popup, list conversations from the provider and
  export a selected subset.
- **One file, not dozens** — output is bundled into a single `.zip` (a whole
  bulk export becomes one archive). Can be turned off in Settings.
- **File artifacts too** — uploads, generated images, and artifact/canvas
  documents are saved into a `<conversation>_files/` folder and linked from the
  Markdown (images are embedded). Size-capped and toggleable in Settings.
- **Hybrid extraction** — it prefers each site's internal API responses
  (clean, structured) and falls back to scraping the rendered DOM when needed.
- **Local only** — files go straight to your browser's Downloads folder via
  `chrome.downloads`. Nothing is sent anywhere else.

## How it works

| Layer | File | Role |
| --- | --- | --- |
| Page (MAIN world) | `src/page/interceptor.ts` | Patches `fetch`/`XHR` to observe conversation API responses. |
| Content (ISOLATED) | `src/content/content-script.ts` | Bridges captures to the SW, DOM fallback scraper, same-origin fetch proxy, save button. |
| Background | `src/background/service-worker.ts` | Normalizes, downloads, dedup index, bulk queue. |
| Adapters | `src/providers/*.ts` | Per-provider routes and conversation parsing. |
| UI | `src/popup/*`, `src/options/*` | Save / export UI and settings. |

Everything is normalized to the common model in `src/lib/schema.ts`.

### File artifacts

Each provider adapter records artifacts as message `attachments`; the service
worker then materializes them via `src/lib/collect-assets.ts`.

| Source | ChatGPT | Claude | Gemini |
| --- | --- | --- | --- |
| Uploads | `metadata.attachments` → file id | `attachments` (text inlined) | URL scan |
| Generated images | `image_asset_pointer` / tool results | `files[]` URLs | URL scan of the model turn |
| Generated files | `sandbox:` links in the reply text | `create_file` + `present_files` | — |
| Documents | canvas (`canmore`) textdocs | `artifacts` tool_use blocks | — |

Inline content (artifacts, canvas, `create_file` text) is written straight to a
file — Claude's presented files have no download endpoint, so the inline text is
the authoritative source. Remote bytes are downloaded **in the page** so the
user's session is reused:

- stored files — `/backend-api/files/{id}/download` → signed same-origin URL
- interpreter output (`sandbox:/mnt/data/x.md`) —
  `/backend-api/conversation/{convId}/interpreter/download?message_id=…&sandbox_path=…`

Both return a same-origin URL that **requires credentials** (403 without).
Cross-origin CDN links are tried without credentials first, then with.

## Build & install

```bash
npm install
npm run build        # compiles TypeScript -> dist/ and copies static assets
```

Then in Chrome:

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** → select the `dist/` folder.
3. Open a conversation on any supported site and click 💾,
   or use the toolbar popup.

`npm run watch` rebuilds TypeScript on change (reload the extension in Chrome to
pick up changes).

## Test

```bash
npm run build && npm test   # node:test against compiled dist/
```

## Notes & limitations

- **Qwen, DeepSeek and Kimi** use the signed-in chat tab for current saves and bulk export. Refresh the tab after installing or updating the extension. Select conversations in the popup to export their histories without navigating away.
- **GitHub Copilot** on `github.com/copilot` lists Copilot chats, including archived tasks and legacy threads when available. After installing or reloading the extension, refresh the signed-in Copilot tab once so the extension can reuse its history connection.
- **Microsoft Copilot** on `copilot.com` lists conversations visible in the sidebar or on the All chats page. Keep the tab open while exporting. The extension reads each selected transcript through the signed-in session and leaves the open conversation in place.
- **Grok, Manus and Perplexity** retrieve the conversation list and selected histories through the signed-in provider tab. You can keep reading the same conversation throughout a bulk export. Keep that provider tab open until the download finishes. If the library lookup fails, Manus and Perplexity can list conversations already visible in the sidebar. Saving the current conversation can also use the rendered page as a fallback.
- **Selector drift:** the DOM fallback selectors (in `content-script.ts`) and
  the API endpoint shapes (in `providers/*.ts`) track the live web apps and may
  need updates when those UIs change. Verify against DevTools → Network.
- **Gemini** reads the sidebar for its conversation list and fetches selected
  histories through the site's `batchexecute` RPC in the same tab.
- **ChatGPT** bulk export needs the page's auth token, which is captured after
  the app makes its first request — reload the tab if listing returns an auth error.
- **Zip downloads** are built in the service worker and turned into a Blob URL by
  an Offscreen Document (`src/offscreen/`). Turning zip off in Settings falls back
  to individual `data:`-URL file downloads.
- Personal-backup use only — respect each service's Terms of Service and keep the
  bulk request delay reasonable.
