// Runs in Gemini's MAIN world. It does NOT patch fetch/XHR (so it never shows
// up in the page's own request stacks / CSP reports). It only exposes a
// postMessage API to fetch a conversation via the batchexecute RPC, using the
// session tokens on window.WIZ_global_data. See memory/gemini-rpc.md.
//
// Self-contained classic script (no runtime imports).
(() => {
  const REQ = 'acs-gemini-req';
  const RES = 'acs-gemini-res';

  function tokens(): { at?: string; sid?: string; bl?: string; hl?: string } {
    const g = (window as unknown as { WIZ_global_data?: Record<string, string> }).WIZ_global_data || {};
    return { at: g.SNlM0e, sid: g.FdrFJe, bl: g.cfb2h, hl: g.TuX5cc || 'en' };
  }

  async function fetchConversation(convId: string): Promise<{ ok: boolean; text?: string; error?: string }> {
    try {
      const t = tokens();
      if (!t.at || !t.sid) return { ok: false, error: 'Gemini session tokens not found (reload the page).' };
      const inner = JSON.stringify([`c_${convId}`, 10, null, 1, [1], [4], null, 1]);
      const body = new URLSearchParams({
        'f.req': JSON.stringify([[['hNvQHb', inner, null, 'generic']]]),
        at: t.at,
      }).toString();
      const query = new URLSearchParams({
        rpcids: 'hNvQHb',
        'source-path': '/app/' + convId,
        'f.sid': t.sid,
        bl: t.bl ?? '',
        hl: t.hl ?? 'en',
        _reqid: String(Math.floor(100000 + Math.random() * 899999)),
        rt: 'c',
      }).toString();
      const res = await fetch('/_/BardChatUi/data/batchexecute?' + query, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body,
      });
      const text = await res.text();
      return res.ok ? { ok: true, text } : { ok: false, error: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, error: (e as Error)?.message ?? String(e) };
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const d = event.data as { __acs?: string; reqId?: number; convId?: string };
    if (!d || d.__acs !== REQ || !d.convId) return;
    fetchConversation(d.convId).then((r) => {
      window.postMessage({ __acs: RES, reqId: d.reqId, ...r }, window.location.origin);
    });
  });
})();
