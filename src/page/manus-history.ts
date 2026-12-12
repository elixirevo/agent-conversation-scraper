// Run in the same page context as the Manus client. Keep its API request
// template in this tab. Only the two read operations below can reuse it.
(() => {
  const api = 'https://api.manus.im';
  const list = '/session.v1.SessionService/ListSessions';
  const view = '/api/chat/getSessionView';
  let template: Headers | undefined;
  const original = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
    if (url.origin === api && (url.pathname.startsWith('/session.v1.SessionService/') || url.pathname === view)) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (headers.has('authorization')) template = headers;
    }
    return original(input, init);
  };
  window.addEventListener('message', async event => {
    const msg = event.data;
    const port = event.ports[0];
    if (event.source !== window || event.origin !== location.origin || msg?.type !== 'acs-manus-history' || !port) return;
    try {
      if (!template) throw new Error('Reload the signed-in Manus page and try again.');
      let url: URL;
      let body: string | undefined;
      if (msg.operation === 'list' && Number.isSafeInteger(msg.offset) && msg.offset >= 0) {
        url = new URL(list, api);
        body = JSON.stringify({ limit: 50, offset: msg.offset });
      } else if (msg.operation === 'read' && typeof msg.id === 'string' && /^[\w-]+$/.test(msg.id)) {
        url = new URL(view, api);
        url.search = new URLSearchParams({ sessionId: msg.id, layout: 'events', type: 'private' }).toString();
        for (const key of ['before', 'olderCursor']) if (typeof msg[key] === 'string') url.searchParams.set(key, msg[key]);
      } else throw new Error('Unknown Manus history request.');
      const headers = new Headers(template);
      headers.set('content-type', 'application/json');
      const res = await original(url, { method: body ? 'POST' : 'GET', body, headers,
        redirect: 'error', credentials: 'include', signal: AbortSignal.timeout(25000) });
      if (!res.ok) throw new Error('Manus history HTTP ' + res.status);
      port.postMessage({ ok: true, body: await res.json() });
    } catch (e) {
      port.postMessage({ ok: false, error: (e as Error).message });
    } finally {
      port.close();
    }
  });
})();
