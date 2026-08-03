// Helpers for saving file artifacts (uploads, generated images, artifacts/
// canvas documents) alongside the conversation text.

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/html': 'html',
  'application/json': 'json',
  'application/zip': 'zip',
};

const LANG_EXT: Record<string, string> = {
  javascript: 'js',
  typescript: 'ts',
  jsx: 'jsx',
  tsx: 'tsx',
  python: 'py',
  java: 'java',
  csharp: 'cs',
  cpp: 'cpp',
  c: 'c',
  go: 'go',
  rust: 'rs',
  ruby: 'rb',
  php: 'php',
  swift: 'swift',
  kotlin: 'kt',
  sql: 'sql',
  bash: 'sh',
  shell: 'sh',
  yaml: 'yaml',
  json: 'json',
  html: 'html',
  css: 'css',
  markdown: 'md',
};

/** Pick a file extension from a mime type, artifact type or language hint. */
export function extensionFor(hint?: string, language?: string, name?: string): string {
  if (name && /\.[a-z0-9]{1,8}$/i.test(name)) return '';
  if (language && LANG_EXT[language.toLowerCase()]) return '.' + LANG_EXT[language.toLowerCase()];
  if (hint) {
    const h = hint.toLowerCase();
    if (MIME_EXT[h]) return '.' + MIME_EXT[h];
    if (h.includes('code')) return language && LANG_EXT[language] ? '.' + LANG_EXT[language] : '.txt';
    if (h.includes('markdown')) return '.md';
    if (h.includes('html')) return '.html';
    if (h.includes('svg')) return '.svg';
    if (h.includes('json')) return '.json';
    if (h.startsWith('image/')) return '.' + (MIME_EXT[h] ?? 'png');
  }
  return '.txt';
}

/**
 * Make a string safe to use as a file name inside the archive. Providers may
 * return a full storage path (e.g. "user-x/hash/mnt/data/plot.png"), so keep
 * only the last segment.
 */
export function safeFileName(name: string, fallback = 'file'): string {
  const basename = (name || '').split(/[\/\\]/).pop() ?? '';
  const cleaned = basename
    .replace(/[:*?"<>|\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

/** Deduplicate names within one conversation's files/ folder. */
export function uniqueName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  used.add(name);
  return name;
}

/** True for URLs worth trying to download as a conversation asset. */
export function looksLikeAssetUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  if (/\.(png|jpe?g|gif|webp|svg|pdf|csv|zip|mp4|mp3|wav|docx?|xlsx?|pptx?)(\?|$)/i.test(url)) return true;
  return /googleusercontent\.com|lh\d\.google|storage\.googleapis\.com|oaiusercontent\.com/i.test(url);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
