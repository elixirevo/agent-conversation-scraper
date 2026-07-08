// Offscreen document: the service worker has no URL.createObjectURL, so it
// hands binary (base64) here to mint a Blob URL that chrome.downloads can use.

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface OffscreenMessage {
  target?: string;
  kind?: 'blob' | 'revoke';
  b64?: string;
  mime?: string;
  url?: string;
}

chrome.runtime.onMessage.addListener((message: OffscreenMessage, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;
  if (message.kind === 'blob' && message.b64) {
    const blob = new Blob([base64ToBytes(message.b64) as unknown as BlobPart], {
      type: message.mime ?? 'application/octet-stream',
    });
    sendResponse(URL.createObjectURL(blob));
    return true;
  }
  if (message.kind === 'revoke' && message.url) {
    URL.revokeObjectURL(message.url);
    sendResponse(true);
    return true;
  }
  return false;
});
