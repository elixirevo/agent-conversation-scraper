// GitHub uses separate history clients for Copilot tasks and legacy threads.
// Keep each client's request options on the page and reuse them only for reads
// against that client's original API origin.
(() => {
  const original = window.fetch.bind(window);
  const clients = new Map<string, (path: string) => Promise<Response>>();
  const githubApi = 'https://api.github.com';
  const copilotApi = /^https:\/\/api(?:\.(?:individual|business|enterprise))?\.githubcopilot\.com$/;
  const taskPath = /^\/agents\/(?:tasks(?:\/[\da-f-]{36})?|sessions\/[\w-]+\/events)$/i;
  const threadPath = /^\/github\/chat\/threads(?:\/[\w-]+\/messages)?$/;
  const queryFields = new Set(['page', 'per_page', 'archived', 'type', 'after', 'before', 'cursor']);

  function familyOf(path: string): string | undefined {
    if (taskPath.test(path)) return 'tasks';
    if (threadPath.test(path)) return 'threads';
    return undefined;
  }

  window.fetch = (input, init) => {
    try {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? String(input), location.href);
      const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && (url.origin === githubApi || copilotApi.test(url.origin))) {
        const prefix = url.origin === githubApi ? '/cmc_internal/api' : '';
        const family = url.pathname.startsWith(prefix + '/') && familyOf(url.pathname.slice(prefix.length));
        if (family) {
          const template = new Request(input, init);
          clients.set(family, path => original(url.origin + prefix + path, {
            method: 'GET', headers: template.headers, credentials: template.credentials,
            redirect: 'error', signal: AbortSignal.timeout(30000),
          }));
        }
      }
    } catch { /* Leave request validation and handling to the original fetch. */ }
    return original(input, init);
  };

  window.addEventListener('pagehide', () => clients.clear());
  window.addEventListener('message', async event => {
    const port = event.ports[0];
    if (event.source !== window || event.origin !== location.origin || !port ||
        event.data?.type !== 'acs-github-copilot-history' || !/^\/copilot(?:\/|$)/.test(location.pathname)) return;
    try {
      const path = event.data.path;
      if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('Invalid history path.');
      const url = new URL(path, location.origin);
      const family = familyOf(url.pathname);
      if (!family || url.origin !== location.origin || [...url.searchParams.keys()].some(key => !queryFields.has(key))) {
        throw new Error('Unknown GitHub Copilot history operation.');
      }
      const client = clients.get(family);
      if (!client) {
        // Some versions of the web client only connect one of the two libraries.
        if (clients.size && ['/agents/tasks', '/github/chat/threads'].includes(url.pathname)) {
          port.postMessage({ ok: true, body: family === 'tasks' ? { tasks: [] } : { threads: [] } });
          return;
        }
        throw new Error('Refresh the signed-in GitHub Copilot tab to connect its history.');
      }
      const response = await client(url.pathname + url.search);
      if (!response.ok) throw new Error('GitHub Copilot history HTTP ' + response.status);
      let body = await response.json();
      // The service supplies RFC 8288 links on paginated endpoints. Only use
      // the query string, and only if the link points back to this same resource.
      const nextHref = /<([^>]+)>;\s*rel="next"/i.exec(response.headers.get('Link') ?? '')?.[1];
      if (nextHref) {
        const current = new URL(response.url);
        const next = new URL(nextHref, current);
        if (next.origin !== current.origin || next.pathname !== current.pathname || !next.search ||
            [...next.searchParams.keys()].some(key => !queryFields.has(key))) throw new Error('Invalid GitHub Copilot next page.');
        body = { ...(Array.isArray(body) ? { items: body } : body), nextQuery: next.search };
      }
      port.postMessage({ ok: true, body });
    } catch (error) {
      port.postMessage({ ok: false, error: (error as Error).message });
    } finally {
      port.close();
    }
  });
})();
