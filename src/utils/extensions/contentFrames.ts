/**
 * Frame enumeration and content-script phase scheduling helpers.
 *
 * {@link enumerateSameOriginFrames} walks a root window/document and its
 * nested iframes in depth-first pre-order (the top frame is frameId 0),
 * skipping cross-origin or otherwise unreadable frames. The workspace
 * already enumerates frames to build the host's `applyContentScripts`
 * argument; this module is the reusable version of that walk, plus the
 * matching-time helpers the host needs:
 *
 * - {@link frameUrlForMatching} resolves the URL a rule should match
 *   against, including the `about:blank`/`about:srcdoc` inheritance rule.
 * - {@link scheduleByPhase} runs tasks in `document_start` ->
 *   `document_end` -> `document_idle` order (stable within a phase),
 *   deferring idle tasks to `requestIdleCallback` while still awaiting
 *   them, so a caller awaiting the returned promise sees every task done.
 */

/** One same-origin frame: the top frame or a readable descendant iframe. */
export interface FrameLike {
  window: Window;
  document: Document;
  url: string;
  /** Depth-first index: the top frame is 0, descendants follow in DFS order. */
  frameId: number;
  isTop: boolean;
}

/** Root frame passed to {@link enumerateSameOriginFrames}. */
export interface FrameRoot {
  window: Window;
  document: Document;
  url: string;
}

/**
 * Decodes an iframe `src` (e.g. a Scramjet-proxied URL) back to the real
 * URL, as {@link enumerateSameOriginFrames} would otherwise report the
 * proxied `src`/`location.href`. Return `null` to keep the fallback URL.
 */
export type DecodeFrameUrl = (src: string, win: Window) => string | null;

/** A unit of work for {@link scheduleByPhase}. */
export interface PhaseTask<T> {
  runAt?: string | null;
  run: () => Promise<T> | T;
}

/** Alias kept short for call sites that schedule many tasks. */
export type ScheduleTask<T> = PhaseTask<T>;

/** True for `about:blank`/`about:srcdoc` frame URLs (ignoring `#`/`?` suffixes). */
export function isAboutBlankUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = String(url).trim().toLowerCase();
  return (
    trimmed === 'about:blank' ||
    trimmed === 'about:srcdoc' ||
    trimmed.startsWith('about:blank#') ||
    trimmed.startsWith('about:blank?') ||
    trimmed.startsWith('about:srcdoc#') ||
    trimmed.startsWith('about:srcdoc?')
  );
}

/**
 * The URL a content-script rule should be matched against for `frame`.
 *
 * Chrome semantics: an `about:blank`/`about:srcdoc` frame matches its
 * *parent* frame's URL, but only when the rule sets `match_about_blank`;
 * without it the frame's own (blank) URL is used, which no ordinary match
 * pattern accepts. Non-blank frames always use their own URL.
 */
export function frameUrlForMatching(
  frame: Pick<FrameLike, 'url'> | { url?: string } | string | null | undefined,
  parentUrl?: string | null,
  matchAboutBlank?: boolean | null,
): string {
  const url = typeof frame === 'string' ? frame : (frame?.url ?? '');
  if (matchAboutBlank && parentUrl && isAboutBlankUrl(url)) return parentUrl;
  return url || '';
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function locationHref(win: Window | null | undefined, doc: Document | null | undefined): string {
  try {
    const href = win?.location?.href;
    if (typeof href === 'string' && href) return href;
  } catch {
    // Cross-origin window/location access throws; fall through to the doc.
  }
  try {
    const href = doc?.location?.href;
    if (typeof href === 'string' && href) return href;
  } catch {
    // Best-effort only.
  }
  return '';
}

function iframeAttribute(el: HTMLIFrameElement, name: string): string | null {
  try {
    const value = el.getAttribute?.(name);
    return value === undefined ? null : value;
  } catch {
    return null;
  }
}

function resolveFrameUrl(
  el: HTMLIFrameElement,
  win: Window,
  doc: Document,
  parentWin: Window,
  decodeUrl?: DecodeFrameUrl,
): string {
  const srcAttr = safeString(iframeAttribute(el, 'src'));
  let srcProp = '';
  try {
    srcProp = safeString(el.src);
  } catch {
    srcProp = '';
  }
  const location = locationHref(win, doc);

  // srcdoc documents report `about:srcdoc` in Chrome but `about:blank`
  // (or an empty href) in some DOMs; normalize from the attribute so
  // frameUrlForMatching sees a blankish URL either way.
  const srcdocAttr = iframeAttribute(el, 'srcdoc');
  let srcdocProp: unknown;
  try {
    srcdocProp = (el as unknown as { srcdoc?: unknown }).srcdoc;
  } catch {
    srcdocProp = undefined;
  }
  if (srcdocAttr !== null || (typeof srcdocProp === 'string' && srcdocProp)) {
    return location.toLowerCase().startsWith('about:srcdoc') ? location : 'about:srcdoc';
  }

  const src = srcAttr || srcProp;
  if (decodeUrl && src && !isAboutBlankUrl(src)) {
    try {
      const decoded = decodeUrl(src, win);
      if (typeof decoded === 'string' && decoded.length > 0) return decoded;
    } catch {
      // Fall through to the raw src/location below.
    }
  }

  // An iframe whose `src` is set but whose document is still the initial
  // about:blank one should report the target src, not about:blank.
  if (location && !(isAboutBlankUrl(location) && src && !isAboutBlankUrl(src))) {
    return location;
  }
  if (src) {
    try {
      return new URL(src, locationHref(parentWin, null) || location || undefined).href;
    } catch {
      return src;
    }
  }
  return location;
}

function iframeElements(doc: Document): HTMLIFrameElement[] {
  try {
    const found = doc.querySelectorAll<HTMLIFrameElement>('iframe');
    if (found && found.length > 0) return Array.from(found);
  } catch {
    // Fall through to getElementsByTagName.
  }
  try {
    return Array.from(doc.getElementsByTagName('iframe')) as HTMLIFrameElement[];
  } catch {
    return [];
  }
}

/**
 * Enumerates the top frame plus every readable (same-origin) descendant
 * iframe, depth-first pre-order: frameIds are 0..n-1 in the returned
 * array, so `frames[frame.frameId] === frame` and frame 0 is the top.
 *
 * Cross-origin frames (unreadable `contentDocument`), frames whose
 * accessors throw, and already-visited windows/documents (cycles) are
 * skipped without consuming a frameId. `about:blank`/`about:srcdoc`
 * frames keep their blank URL here; use {@link frameUrlForMatching}
 * with the parent frame's URL at match time.
 *
 * `decodeUrl`, when given, maps an iframe's `src` to its real URL
 * (e.g. unwrapping a proxy prefix); a `null`/empty/throwing result
 * falls back to the frame's location/src.
 */
export function enumerateSameOriginFrames(
  root: FrameRoot,
  decodeUrl?: DecodeFrameUrl,
): FrameLike[] {
  const frames: FrameLike[] = [];
  if (!root) return frames;

  let topWin: Window | null = null;
  let topDoc: Document | null = null;
  try {
    topWin = root.window ?? null;
  } catch {
    topWin = null;
  }
  try {
    topDoc = root.document ?? null;
  } catch {
    topDoc = null;
  }
  if (!topWin || !topDoc) return frames;

  const visitedWindows = new Set<Window>([topWin]);
  const visitedDocuments = new Set<Document>([topDoc]);

  let topUrl = safeString(root.url);
  if (!topUrl) topUrl = locationHref(topWin, topDoc);
  frames.push({
    window: topWin,
    document: topDoc,
    url: topUrl,
    frameId: 0,
    isTop: true,
  });

  const walk = (doc: Document, parentWin: Window): void => {
    for (const el of iframeElements(doc)) {
      try {
        let win: Window | null = null;
        try {
          win = el.contentWindow;
        } catch {
          win = null;
        }
        if (!win || visitedWindows.has(win)) continue;
        visitedWindows.add(win);

        let childDoc: Document | null = null;
        try {
          childDoc = el.contentDocument;
        } catch {
          childDoc = null;
        }
        if (!childDoc || visitedDocuments.has(childDoc)) continue;
        visitedDocuments.add(childDoc);

        frames.push({
          window: win,
          document: childDoc,
          url: resolveFrameUrl(el, win, childDoc, parentWin, decodeUrl),
          frameId: frames.length,
          isTop: false,
        });
        walk(childDoc, win);
      } catch {
        // Skip this frame (and its subtree); keep walking siblings.
      }
    }
  };

  walk(topDoc, topWin);
  return frames;
}

/** Phase rank: document_start (0) -> document_end (1) -> document_idle (2). */
export function documentPhaseRank(runAt?: string | null): number {
  const phase = String(runAt ?? '').trim().toLowerCase();
  if (phase === 'document_start') return 0;
  if (phase === 'document_end') return 1;
  // document_idle, and anything unrecognized/missing (Chrome's default).
  return 2;
}

function deferIdle(): Promise<void> {
  return new Promise<void>((resolve) => {
    const ric = (globalThis as unknown as { requestIdleCallback?: unknown })
      .requestIdleCallback;
    if (typeof ric === 'function') {
      try {
        (ric as (callback: () => void) => unknown)(() => resolve());
        return;
      } catch {
        // Fall through to the timer below.
      }
    }
    setTimeout(resolve, 0);
  });
}

/**
 * Runs `tasks` grouped by phase — every `document_start` task, then every
 * `document_end` task, then every `document_idle` task (missing/unknown
 * `runAt` counts as idle) — preserving the input order within each phase.
 *
 * Tasks run sequentially. Each idle task is first deferred via
 * `globalThis.requestIdleCallback` (falling back to a 0ms timer), but the
 * returned promise does not settle until every task has run, so callers
 * that `await` it (e.g. the extension host's apply) observe completion.
 *
 * Resolves with the task values in *execution* (phase) order. A failing
 * task does not stop the rest: every task is attempted, then the promise
 * rejects with the first error in execution order.
 */
export async function scheduleByPhase<T>(
  tasks: ReadonlyArray<PhaseTask<T>>,
): Promise<T[]> {
  if (!tasks || tasks.length === 0) return [];

  const ordered = tasks
    .map((task, index) => ({ task, index, rank: documentPhaseRank(task?.runAt) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);

  const results: T[] = [];
  let firstError: unknown;
  let hasError = false;

  for (const { task, rank } of ordered) {
    try {
      if (rank === 2) await deferIdle();
      results.push(await task.run());
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }
  }

  if (hasError) throw firstError;
  return results;
}
