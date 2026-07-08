import type { ProviderAdapter } from './types.js';

// Gemini loads conversations through Google's obfuscated `batchexecute` RPC,
// whose payloads are positional arrays with no stable schema. Reliable network
// parsing isn't practical, so Gemini is handled purely via the DOM scraper in
// the content script. Bulk export is therefore not supported here.

export const gemini: ProviderAdapter = {
  id: 'gemini',
  needsAuthHeader: false,
  // Bulk export is done by driving the sidebar in the content script, since the
  // batchexecute RPC can't be parsed reliably.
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
