// Runs in the page's MAIN world at document_start. Monkey-patches fetch and
// XHR to observe the internal API responses the chat apps use to load
// conversations, and forwards them to the content script via window.postMessage.
//
// This file must stay self-contained (no runtime imports) because it is
// injected as a classic content script, not an ES module.
(() => {
  const TAG = 'acs-interceptor';
  // Coarse URL hints. Precise classification happens in the service worker.
  const HINTS = [
    '/backend-api/conversation', // ChatGPT (single + list)
    '/chat_conversations', // Claude (single + list)
  ];
  const AUTH_HINTS = ['/backend-api/', '/api/organizations/'];

  const interesting = (url: string) => HINTS.some((h) => url.includes(h));
  const authRelevant = (url: string) => AUTH_HINTS.some((h) => url.includes(h));

  function post(detail: Record<string, unknown>): void {
    try {
      window.postMessage({ __acs: TAG, ...detail }, window.location.origin);
    } catch {
      /* ignore */
    }
  }

  function emitResponse(url: string, status: number, text: string): void {
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* leave as text */
    }
    post({ kind: 'response', url, status, body });
  }

  // --- fetch ---------------------------------------------------------------
  const origFetch = window.fetch;
  window.fetch = function (this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
    const [input, init] = args;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;

    if (url && authRelevant(url)) {
      try {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        const auth = headers.get('authorization');
        if (auth) post({ kind: 'auth', url, authToken: auth });
      } catch {
        /* ignore */
      }
    }

    const p = origFetch.apply(this as typeof globalThis, args);
    if (url && interesting(url)) {
      p.then((res) => {
        try {
          res
            .clone()
            .text()
            .then((text) => emitResponse(url, res.status, text))
            .catch(() => {});
        } catch {
          /* ignore */
        }
        return res;
      }).catch(() => {});
    }
    return p;
  };

  // --- XMLHttpRequest -------------------------------------------------------
  const OrigOpen = XMLHttpRequest.prototype.open;
  const OrigSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method: string, url: string | URL, ...rest: unknown[]) {
    (this as XMLHttpRequest & { __acsUrl?: string }).__acsUrl = typeof url === 'string' ? url : url.href;
    // @ts-expect-error passthrough to original signature
    return OrigOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...sendArgs: unknown[]) {
    const url = (this as XMLHttpRequest & { __acsUrl?: string }).__acsUrl;
    if (url && interesting(url)) {
      this.addEventListener('load', function (this: XMLHttpRequest) {
        try {
          emitResponse(url, this.status, this.responseText);
        } catch {
          /* ignore */
        }
      });
    }
    // @ts-expect-error passthrough to original signature
    return OrigSend.apply(this, sendArgs);
  };
})();
