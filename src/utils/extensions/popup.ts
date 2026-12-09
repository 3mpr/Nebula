import { contentScriptShimSource } from './contentShim';
import { getExtensionFile, getExtensionFileText } from './store';
import type { InstalledExtension } from './types';

/**
 * Action popup (`manifest.action.default_popup`) support, v1.
 *
 * The popup page is rendered in a sandboxed `srcdoc` iframe (see
 * {@link renderExtensionPopup}), so it has no extension-relative base URL.
 * Local `<script src>` and stylesheet `<link href>` references that resolve
 * inside the extension package are therefore inlined into the HTML.
 *
 * Out of scope in v1: rewriting `chrome-extension://<id>/...` references to
 * blob: URLs. Such references (in HTML attributes, CSS `url()`, images,
 * fetch calls, ...) are left exactly as-is and will not load inside the
 * srcdoc iframe. Likewise, external (`http(s):`, `data:`, `blob:`, ...)
 * references are left untouched.
 */

const POPUP_SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads';

/** Normalize a package-relative path the way stored file keys look. */
function normalizePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

function pathCandidates(...paths: Array<string | null | undefined>): string[] {
  const candidates: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string' || !path) continue;
    if (!candidates.includes(path)) candidates.push(path);
  }
  return candidates;
}

async function readExtensionText(extId: string, path: string): Promise<string | null> {
  try {
    const text = await getExtensionFileText(extId, path);
    if (typeof text === 'string') return text;
    if (text !== null && text !== undefined) return String(text);
  } catch {
    // fall through to the Blob-based read below
  }
  try {
    const blob = await getExtensionFile(extId, path);
    if (blob) return await blob.text();
  } catch {
    // unreadable file: treated as missing
  }
  return null;
}

async function readExtensionTextFromCandidates(
  extId: string,
  candidates: string[],
  cache: Map<string, string | null>,
): Promise<string | null> {
  for (const path of candidates) {
    if (cache.has(path)) {
      const cached = cache.get(path) ?? null;
      if (cached !== null) return cached;
      continue;
    }
    const text = await readExtensionText(extId, path);
    cache.set(path, text);
    if (text !== null) return text;
  }
  return null;
}

/** Directory segments of the popup page inside the extension package. */
function popupDirectory(popupPath: string): string[] {
  const parts = normalizePath(popupPath)
    .split('/')
    .filter((segment) => segment !== '');
  parts.pop();
  return parts;
}

/**
 * Resolve a `<script src>` / `<link href>` reference against the popup
 * page's location. Returns null for references that must be left alone:
 * empty, protocol-relative, or carrying any URL scheme (`http:`, `data:`,
 * `blob:`, `chrome-extension:`, ...).
 */
function resolveLocalRef(popupPath: string, ref: string): string | null {
  const clean = (ref.trim().split(/[?#]/)[0] ?? '').replace(/\\/g, '/');
  if (!clean) return null;
  if (clean.startsWith('//')) return null;
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(clean)) return null;

  const decoded = safeDecode(clean);
  const segments: string[] = decoded.startsWith('/') ? [] : [...popupDirectory(popupPath)];
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function getAttr(attrs: string, name: string): string | null {
  const pattern = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'` + "`" + `>]+))`,
    'i',
  );
  const match = pattern.exec(attrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

function removeAttr(attrs: string, name: string): string {
  const pattern = new RegExp(
    `\\s+${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'` + "`" + `>]+)`,
    'i',
  );
  return attrs.replace(pattern, '');
}

/** Keep inlined file contents from terminating the wrapping element. */
function escapeClosingTag(text: string, tag: 'script' | 'style'): string {
  return text.replace(new RegExp(`</${tag}`, 'gi'), `<\\/${tag}`);
}

function isInlineableLink(attrs: string, href: string): boolean {
  const rel = getAttr(attrs, 'rel');
  if (rel) {
    return rel
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .includes('stylesheet');
  }
  const cleanHref = href.split(/[?#]/)[0] ?? '';
  return /\.css$/i.test(cleanHref);
}

/**
 * Inline local `<script src>` bodies and stylesheet `<link href>` contents
 * (as `<style>` elements) where the referenced file resolves inside the
 * extension package. Everything else — external URLs, `chrome-extension:`
 * references, and files that cannot be read — is left as-is.
 */
async function inlineLocalAssets(
  html: string,
  extId: string,
  popupPath: string,
): Promise<string> {
  const cache = new Map<string, string | null>();

  const loadRef = async (ref: string): Promise<string | null> => {
    const resolved = resolveLocalRef(popupPath, ref);
    if (!resolved) return null;
    const asWritten = normalizePath(ref.trim().split(/[?#]/)[0] ?? '');
    return readExtensionTextFromCandidates(extId, pathCandidates(resolved, asWritten), cache);
  };

  const scriptTexts = new Map<string, string>();
  const scriptScanRe = /<script\b([^>]*)>(?:[\s\S]*?<\/script\s*>)?/gi;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = scriptScanRe.exec(html)) !== null) {
    const src = getAttr(scriptMatch[1] ?? '', 'src');
    if (!src || scriptTexts.has(src) || !resolveLocalRef(popupPath, src)) continue;
    const text = await loadRef(src);
    if (text !== null) scriptTexts.set(src, text);
  }

  const linkTexts = new Map<string, string>();
  const linkScanRe = /<link\b([^>]*?)\/?>/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkScanRe.exec(html)) !== null) {
    const attrs = linkMatch[1] ?? '';
    const href = getAttr(attrs, 'href');
    if (!href || linkTexts.has(href) || !isInlineableLink(attrs, href)) continue;
    if (!resolveLocalRef(popupPath, href)) continue;
    const text = await loadRef(href);
    if (text !== null) linkTexts.set(href, text);
  }

  let inlined = html.replace(
    /<script\b([^>]*)>(?:[\s\S]*?<\/script\s*>)?/gi,
    (full: string, attrs: string) => {
      const src = getAttr(attrs, 'src');
      if (!src) return full;
      const text = scriptTexts.get(src);
      if (text === undefined) return full;
      const cleanAttrs = removeAttr(attrs, 'src').replace(/\s*\/\s*$/, '');
      return `<script${cleanAttrs}>${escapeClosingTag(text, 'script')}</script>`;
    },
  );

  inlined = inlined.replace(/<link\b([^>]*?)\/?>/gi, (full: string, attrs: string) => {
    const href = getAttr(attrs, 'href');
    if (!href) return full;
    const text = linkTexts.get(href);
    if (text === undefined) return full;
    const cleanAttrs = removeAttr(removeAttr(attrs, 'href'), 'rel').replace(/\s*\/\s*$/, '');
    return `<style${cleanAttrs}>${escapeClosingTag(text, 'style')}</style>`;
  });

  return inlined;
}

/**
 * Read the extension's action popup page, inlining its local scripts and
 * stylesheets. Returns null when the extension declares no
 * `action.default_popup` or the popup file cannot be read.
 */
export async function extensionActionPopup(
  ext: InstalledExtension,
): Promise<{ html: string; title: string } | null> {
  try {
    if (!ext || typeof ext.id !== 'string' || !ext.id) return null;

    const action = ext.manifest?.action;
    const popupPath = action?.default_popup;
    if (typeof popupPath !== 'string' || !popupPath.trim()) return null;

    const cache = new Map<string, string | null>();
    const rawHtml = await readExtensionTextFromCandidates(
      ext.id,
      pathCandidates(popupPath, normalizePath(popupPath)),
      cache,
    );
    if (rawHtml === null) return null;

    const html = await inlineLocalAssets(rawHtml, ext.id, popupPath);
    const title = action?.default_title || ext.name || ext.manifest?.name || '';
    return { html, title: typeof title === 'string' ? title : String(title) };
  } catch {
    return null;
  }
}

/**
 * Inject the content-script `chrome.*` shim before the popup's own scripts.
 *
 * The background-worker shim is not reused here: it assumes Worker-global
 * `postMessage` semantics, whereas in the popup iframe `postMessage` goes
 * to the parent window — exactly what the content-script shim targets.
 * Insertion points, in order: before the first `<script`, before `</head>`,
 * or prepended to the document.
 */
function injectContentShim(html: string, extId: string): string {
  let source = '';
  try {
    source = contentScriptShimSource(extId) ?? '';
  } catch {
    source = '';
  }
  if (!source) return html;

  const tag = `<script>${escapeClosingTag(source, 'script')}</script>`;

  const scriptMatch = /<script\b/i.exec(html);
  if (scriptMatch) {
    const index = scriptMatch.index;
    return `${html.slice(0, index)}${tag}${html.slice(index)}`;
  }

  const headMatch = /<\/head\s*>/i.exec(html);
  if (headMatch) {
    const index = headMatch.index;
    return `${html.slice(0, index)}${tag}${html.slice(index)}`;
  }

  return `${tag}${html}`;
}

function clearContainer(container: HTMLElement): void {
  try {
    container.innerHTML = '';
  } catch {
    // a non-DOM container may reject innerHTML; child removal below still runs
  }
  const candidate = container as unknown as {
    firstChild?: unknown;
    removeChild?: (child: unknown) => unknown;
  };
  let guard = 0;
  while (candidate.firstChild && guard < 100) {
    guard += 1;
    try {
      if (typeof candidate.removeChild !== 'function') break;
      candidate.removeChild(candidate.firstChild);
    } catch {
      break;
    }
  }
}

/**
 * Render the extension's action popup into `container` as a sandboxed
 * `srcdoc` iframe running the page with the `chrome.*` content shim
 * injected ahead of its own scripts. Returns false (leaving `container`
 * untouched) when the extension has no readable popup.
 */
export async function renderExtensionPopup(
  container: HTMLElement,
  ext: InstalledExtension,
): Promise<boolean> {
  try {
    if (!container || !ext || typeof ext.id !== 'string' || !ext.id) return false;

    const popup = await extensionActionPopup(ext);
    if (!popup) return false;

    const doc =
      container.ownerDocument ??
      (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') return false;

    const iframe = doc.createElement('iframe') as HTMLIFrameElement;
    const html = injectContentShim(popup.html, ext.id);

    try {
      iframe.setAttribute('sandbox', POPUP_SANDBOX);
    } catch {
      // property assignment below still applies it in DOM implementations
    }
    try {
      iframe.sandbox = POPUP_SANDBOX;
    } catch {
      // attribute above already applies it
    }

    if (popup.title) {
      try {
        iframe.title = popup.title;
      } catch {
        // title attribute below still applies it
      }
      try {
        iframe.setAttribute('title', popup.title);
      } catch {
        // non-fatal
      }
    }

    try {
      iframe.srcdoc = html;
    } catch {
      // attribute assignment below still applies it
    }
    try {
      iframe.setAttribute('srcdoc', html);
    } catch {
      // property above already applies it
    }

    try {
      iframe.style.border = 'none';
      iframe.style.width = '100%';
      iframe.style.height = '100%';
    } catch {
      // sizing is cosmetic; ignore exotic iframe objects
    }

    let appended = false;
    try {
      if (typeof container.appendChild === 'function') {
        clearContainer(container);
        container.appendChild(iframe);
        appended = true;
      }
    } catch {
      appended = false;
    }
    if (!appended) {
      try {
        container.replaceChildren(iframe);
        appended = true;
      } catch {
        appended = false;
      }
    }

    return appended;
  } catch {
    return false;
  }
}
