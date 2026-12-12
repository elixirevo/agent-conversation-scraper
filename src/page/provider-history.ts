// Reuse the web client's own session on these three origins. Headers stay in
// this document and are sent only to a fixed, read-only history endpoint.
(() => {
  const host = location.hostname;
  const fetchPage = window.fetch.bind(window);
  const kimi = '/apiv2/kimi.gateway.chat.v1.ChatService/';
  const qwenDetail = /^\/api\/v2\/chats\/[a-f0-9-]{36}$/i;
  const sessionHeaders = new Headers();
  const keep = /^(authorization|version|source|timezone|accept-language|x-(?:app-version|client-[\w-]+|platform|language|locale|msh-[\w-]+))$/i;

  function historyPath(path: string): boolean {
    if (host === 'chat.qwen.ai') return ['/api/v2/chats/', '/api/v2/chats/pinned'].includes(path) || qwenDetail.test(path);
    if (host === 'chat.deepseek.com') return ['/api/v0/chat_session/fetch_page', '/api/v0/chat/history_messages'].includes(path);
    return host === 'www.kimi.ai' && [kimi + 'ListChats', kimi + 'ListMessages'].includes(path);
  }
  function observe(rawUrl: string, method: string): boolean {
    const url = new URL(rawUrl, location.href);
    if (url.origin !== location.origin) return false;
    if (host === 'www.kimi.ai') {
      // The home page can load a feed instead of the legacy chat list.
      return method === 'POST' && (historyPath(url.pathname) ||
        /^\/apiv2\/kimi\.gateway\.[\w.]+Service\/(ListFeeds|GetChat|ListPinnedChats)$/.test(url.pathname));
    }
    return method === 'GET' && historyPath(url.pathname);
  }
  function remember(name: string, value: string) {
    if (keep.test(name)) sessionHeaders.set(name, value);
  }

  window.fetch = function(input, init) {
    try {
      const req = input instanceof Request ? input : undefined;
      if (observe(req?.url ?? String(input), (init?.method ?? req?.method ?? 'GET').toUpperCase())) {
        new Headers(init?.headers ?? req?.headers).forEach((value, name) => remember(name, value));
      }
    } catch { /* The site's fetch handles invalid requests itself. */ }
    return fetchPage(input, init);
  };
  // Qwen's web client also uses XMLHttpRequest for history reads.
  const tracked = new WeakSet<XMLHttpRequest>();
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method: string, url: string | URL, async: boolean = true, username?: string | null, password?: string | null) {
    tracked.delete(this);
    try { if (observe(String(url), method.toUpperCase())) tracked.add(this); } catch { /* unrelated request */ }
    return open.call(this, method, url, async, username, password);
  };
  const setHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
    if (tracked.has(this)) remember(name, value);
    return setHeader.call(this, name, value);
  };

  window.addEventListener('message', async event => {
    const port = event.ports[0];
    if (event.source !== window || event.origin !== location.origin || !port || event.data?.type !== 'acs-provider-history') return;
    try {
      const { path, post } = event.data;
      const url = new URL(path, location.origin);
      if (url.origin !== location.origin || !historyPath(url.pathname) || Boolean(post) !== (host === 'www.kimi.ai')) {
        throw new Error('Unknown history request.');
      }
      const headers = new Headers(sessionHeaders);
      headers.set('Accept', 'application/json');
      if (host === 'chat.qwen.ai') {
        headers.set('X-Request-Id', crypto.randomUUID());
        headers.set('Content-Type', 'application/json');
      }
      if (post) {
        headers.set('Content-Type', 'application/json');
        headers.set('Connect-Protocol-Version', '1');
      }
      const res = await fetchPage(url, { method: post ? 'POST' : 'GET', headers,
        body: post ? JSON.stringify(post) : undefined, credentials: 'include', redirect: 'error',
        signal: AbortSignal.timeout(25000) });
      if (!res.ok) throw new Error('History HTTP ' + res.status + '. Refresh the signed-in provider tab and try again.');
      port.postMessage({ ok: true, body: await res.json() });
    } catch (e) {
      port.postMessage({ ok: false, error: (e as Error).message });
    } finally { port.close(); }
  });
})();
