# Agent Conversation Scraper

A Chrome extension (Manifest V3) that saves your **Claude**, **ChatGPT**, and
**Gemini** conversations to local **JSON + Markdown** files.

- **Single save** — a floating 💾 button (and a popup button) saves the
  conversation you're currently viewing.
- **Bulk export** — from the popup, list all your conversations on a site and
  export a selected subset.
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
| Adapters | `src/providers/*.ts` | Per-provider parsing (ChatGPT, Claude via network; Gemini via DOM). |
| UI | `src/popup/*`, `src/options/*` | Save / export UI and settings. |

Everything is normalized to the common model in `src/lib/schema.ts`.

## Build & install

```bash
npm install
npm run build        # compiles TypeScript -> dist/ and copies static assets
```

Then in Chrome:

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** → select the `dist/` folder.
3. Open a conversation on chatgpt.com / claude.ai / gemini.google.com and click 💾,
   or use the toolbar popup.

`npm run watch` rebuilds TypeScript on change (reload the extension in Chrome to
pick up changes).

## Test

```bash
npm run build && npm test   # node:test against compiled dist/
```

## Notes & limitations

- **Selector drift:** the DOM fallback selectors (in `content-script.ts`) and
  the API endpoint shapes (in `providers/*.ts`) track the live web apps and may
  need updates when those UIs change. Verify against DevTools → Network.
- **Gemini** uses an obfuscated `batchexecute` RPC, so it is DOM-only and has no
  bulk export.
- **ChatGPT** bulk export needs the page's auth token, which is captured after
  the app makes its first request — reload the tab if listing returns an auth error.
- **Large exports:** downloads use `data:` URLs from the service worker. For very
  large conversations, switching to an Offscreen Document + Blob URL would be the
  next improvement.
- Personal-backup use only — respect each service's Terms of Service and keep the
  bulk request delay reasonable.
```
