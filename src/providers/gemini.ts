import type { ProviderAdapter } from './types.js';

// Gemini loads conversations through Google's `batchexecute` RPC (rpcid
// "hNvQHb"). Single-save uses the DOM scraper; bulk export replays that RPC in
// the background (no navigation) via the MAIN-world agent + lib/gemini-rpc.
// See memory/gemini-rpc.md and lib/gemini-rpc.ts.

export const gemini: ProviderAdapter = {
  id: 'gemini',
  needsAuthHeader: false,
  // Bulk export replays the batchexecute RPC in the background (handled as a
  // special case in the service worker); domBulk marks that non-REST path.
  supportsBulk: true,
  domBulk: true,

  hostMatch: (host) => host.endsWith('gemini.google.com'),

  parsePageUrl(url) {
    const m = new URL(url).pathname.match(/\/app\/([a-z0-9_-]+)/i);
    return m ? m[1] : null;
  },

  // No network interception path — always fall through to DOM scraping.
  classifyApi: () => null,
  parseConversation: () => null,

  pageUrlFor: (id) => `https://gemini.google.com/app/${id}`,
};
