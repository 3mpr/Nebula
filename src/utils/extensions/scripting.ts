/**
 * Script/style injection helpers for the extension runtime.
 *
 * Injected scripts execute in the target document's browsing context (the
 * realm of the `win` passed by callers). Each script is wrapped in an async
 * sentinel promise on that window so its value (or error) can be reported
 * back to the caller: {@link executeScriptInDocument} resolves with the
 * per-script values, or rejects with the first script error after every
 * script has been attempted.
 *
 * Timing: a script (or a whole call) may carry a `runAt` phase
 * (`document_start` / `document_end` / `document_idle`). Phased calls run
 * their scripts in phase order, waiting for the phase via
 * {@link waitForDocumentPhase} — except `document_start`, which injects
 * immediately even while the document is still `loading`. Scripts without
 * a `runAt` keep the legacy behavior: inject immediately, no waiting.
 */

export type DocumentRunAt = 'document_start' | 'document_end' | 'document_idle';

export interface InjectScript {
  code?: string;
  fileText?: string;
  args?: unknown[];
  /** Injection phase; defaults to immediate (legacy) unless set here or via call options. */
  runAt?: string;
  /** Snake-case alias for `runAt` (manifest-style spelling). */
  run_at?: string;
}

/** Call-level timing options for {@link executeScriptInDocument}. */
export interface ExecuteScriptOptions {
  runAt?: string;
  run_at?: string;
}

export type ArgsByIndex =
  | Array<unknown[] | undefined>
  | Record<string, unknown[] | undefined>
  | Record<number, unknown[] | undefined>;

export interface InsertCssOptions {
  [key: string]: unknown;
}

function validateJsonSerializable(
  value: unknown,
  ancestors: Set<object>,
  isTop: boolean,
  isArrayElement = false,
): void {
  if (value === undefined) {
    // Top-level `undefined` means "no args"; `undefined` object values are
    // dropped by JSON.stringify. `undefined` array elements are rejected.
    if (isTop || !isArrayElement) return;
    throw new TypeError('serializeArgs: undefined is not JSON-serializable');
  }
  if (value === null) return;
  const type = typeof value;
  if (type === 'string' || type === 'boolean' || type === 'number') return;
  if (type === 'bigint' || type === 'function' || type === 'symbol') {
    throw new TypeError(`serializeArgs: ${type} values are not JSON-serializable`);
  }
  // Objects (arrays and plain objects) are validated deeply.
  const obj = value as object;
  if (ancestors.has(obj)) {
    throw new TypeError('serializeArgs: circular structures are not JSON-serializable');
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(value)) {
      for (const element of value) {
        validateJsonSerializable(element, ancestors, false, true);
      }
      return;
    }
    for (const entryValue of Object.values(value as Record<string, unknown>)) {
      validateJsonSerializable(entryValue, ancestors, false);
    }
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * JSON-serializes script arguments for embedding in an inline script.
 * The top-level `undefined` (no arguments) serializes to the literal
 * `undefined`; anything else that is not deeply JSON-serializable
 * (circular structures, BigInt/function/Symbol values, or `undefined`
 * elements) throws a {@link TypeError} instead of silently degrading.
 */
export function serializeArgs(args: unknown): string {
  validateJsonSerializable(args, new Set<object>(), true);
  const json = JSON.stringify(args);
  if (json === undefined) return 'undefined';
  // Escape characters that could terminate the inline <script> block if
  // the serialized text is later parsed as HTML (e.g. "</script>"), plus
  // the JS line terminators U+2028/U+2029. The escapes are valid inside
  // JSON string literals, so the parsed value is unchanged.
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function removeElement(el: Element): void {
  try {
    el.remove();
    return;
  } catch {
    // Fall through to manual detachment below.
  }
  try {
    el.parentNode?.removeChild(el);
  } catch {
    // Best-effort cleanup only.
  }
}

function injectionParent(doc: Document): Element | null {
  try {
    return doc.head || doc.body || doc.documentElement || null;
  } catch {
    return null;
  }
}

let execCounter = 0;

function executionSentinelKey(): string {
  try {
    const cryptoObj = (globalThis as { crypto?: { randomUUID?: unknown } }).crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      const uuid = String((cryptoObj.randomUUID as () => unknown).call(cryptoObj)).replace(/-/g, '');
      if (uuid) return `__sfExec_${uuid}`;
    }
  } catch {
    // Fall through to the counter-based key below.
  }
  execCounter += 1;
  return `__sfExec_${Date.now().toString(36)}_${execCounter}_${Math.random().toString(36).slice(2)}`;
}

const EXEC_TIMEOUT_MS = 10_000;

type ScriptOutcome = { ok: true; value: unknown } | { ok: false; error: string };

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || 'error';
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  try {
    return String(error);
  } catch {
    return 'error';
  }
}

/**
 * Normalizes a `runAt` value to a known phase. Missing/unrecognized
 * values fall back to `document_idle`, Chrome's default.
 */
export function normalizeRunAt(runAt?: string | null): DocumentRunAt {
  const phase = String(runAt ?? '').trim().toLowerCase();
  if (phase === 'document_start') return 'document_start';
  if (phase === 'document_end') return 'document_end';
  return 'document_idle';
}

function explicitRunAt(value: unknown): DocumentRunAt | undefined {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  return normalizeRunAt(String(value));
}

function phaseRankOf(phase: DocumentRunAt | undefined): number {
  // Unphased (legacy) scripts inject immediately, alongside document_start.
  if (!phase || phase === 'document_start') return 0;
  return phase === 'document_end' ? 1 : 2;
}

function readyStateOf(doc: Document): string {
  try {
    return String((doc as unknown as { readyState?: unknown })?.readyState ?? '');
  } catch {
    return '';
  }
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

interface MinimalEventTarget {
  addEventListener?: (type: string, handler: () => void) => void;
  removeEventListener?: (type: string, handler: () => void) => void;
}

function waitForInteractive(doc: Document): Promise<void> {
  const state = readyStateOf(doc);
  if (state === 'interactive' || state === 'complete') return Promise.resolve();

  const target = doc as unknown as MinimalEventTarget;
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      try {
        target.removeEventListener?.('DOMContentLoaded', onDomContentLoaded);
      } catch {
        // Best-effort cleanup only.
      }
      try {
        target.removeEventListener?.('readystatechange', onReadyStateChange);
      } catch {
        // Best-effort cleanup only.
      }
      resolve();
    };
    const onDomContentLoaded = (): void => finish();
    const onReadyStateChange = (): void => {
      const current = readyStateOf(doc);
      if (current === 'interactive' || current === 'complete') finish();
    };
    const poll = (): void => {
      if (settled) return;
      const current = readyStateOf(doc);
      if (current === 'interactive' || current === 'complete') {
        finish();
        return;
      }
      timer = setTimeout(poll, 10);
    };

    try {
      if (typeof target.addEventListener === 'function') {
        target.addEventListener('DOMContentLoaded', onDomContentLoaded);
        target.addEventListener('readystatechange', onReadyStateChange);
      }
    } catch {
      // Polling below still observes readyState transitions.
    }
    timer = setTimeout(poll, 0);
  });
}

/**
 * Resolves when `doc` reaches the requested injection phase.
 *
 * - `document_start`: resolves immediately, even while
 *   `doc.readyState === 'loading'` — callers inject into whatever parent
 *   exists now (`documentElement` if `head`/`body` are not parsed yet).
 * - `document_end`: resolves once the document is `interactive` or
 *   `complete` (DOMContentLoaded or later).
 * - `document_idle` (and missing/unknown values): `document_end`, then
 *   deferred to `requestIdleCallback` (0ms timer fallback). This is the
 *   Nebula approximation of Chrome's idle phase; it does not additionally
 *   wait for the window `load` event.
 */
export async function waitForDocumentPhase(
  doc: Document,
  runAt?: string | null,
): Promise<void> {
  const phase = normalizeRunAt(runAt);
  if (phase === 'document_start') return;
  if (!doc) {
    if (phase === 'document_idle') await deferIdle();
    return;
  }
  await waitForInteractive(doc);
  if (phase === 'document_idle') await deferIdle();
}

export function executeScriptInDocument(
  doc: Document,
  win: Window,
  scripts: Array<InjectScript>,
  args?: unknown[],
  options?: ExecuteScriptOptions,
): Promise<unknown[]>;
export function executeScriptInDocument(
  doc: Document,
  scripts: Array<InjectScript>,
  argsByIndex?: ArgsByIndex | unknown[],
  options?: ExecuteScriptOptions,
): Promise<unknown[]>;
/**
 * Injects and executes inline scripts in `doc`.
 *
 * Legacy calling convention: `(doc, win, scripts, args?)` sets
 * `window.__sfExtArgs__` to `args` (JSON-serialized) for every script.
 * The `(doc, scripts, argsByIndex?)` convention (and a per-index record
 * or an array-of-arrays passed as the legacy `args`) sets it per script.
 * A script may also carry its own `args`.
 *
 * Each script runs inside a sentinel promise stored on the target window
 * (`window.__sfExec_<uuid>`); that promise is awaited (10s timeout) and
 * deleted afterwards. A sentinel that never appears after the append tick
 * is reported as `blocked (possibly CSP)`. Resolves with the array of
 * per-script values; if any script fails, rejects with the first error
 * after all scripts have been attempted.
 *
 * Timing: when any script carries `runAt` (or the trailing `options`
 * object sets one for the whole call), scripts run in phase order —
 * `document_start` first (injected immediately, even while
 * `doc.readyState === 'loading'`, into `head`/`body`/`documentElement`,
 * whichever exists), then `document_end`, then `document_idle` — waiting
 * via {@link waitForDocumentPhase} before the latter two. Order is stable
 * within a phase, and the resolved values stay in input order. Without
 * any explicit phase the legacy immediate behavior is unchanged.
 */
export async function executeScriptInDocument(
  doc: Document,
  winOrScripts: unknown,
  scriptsOrArgs?: unknown,
  maybeArgs?: unknown,
  maybeOptions?: unknown,
): Promise<unknown[]> {
  let win: Window | null | undefined;
  let scripts: Array<InjectScript>;
  let argsRaw: unknown;
  let perIndex = false;
  let options: ExecuteScriptOptions | undefined;
  const asOptions = (value: unknown): ExecuteScriptOptions | undefined => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    if (!('runAt' in value) && !('run_at' in value)) return undefined;
    return value as ExecuteScriptOptions;
  };

  if (Array.isArray(winOrScripts)) {
    // (doc, scripts, argsByIndex?) convention.
    scripts = winOrScripts as Array<InjectScript>;
    argsRaw = scriptsOrArgs;
    perIndex = true;
    options = asOptions(maybeArgs);
  } else {
    win = winOrScripts as Window | null | undefined;
    scripts = scriptsOrArgs as Array<InjectScript>;
    argsRaw = maybeArgs;
    options = asOptions(maybeOptions);
    if (argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw)) {
      const keys = Object.keys(argsRaw as Record<string, unknown>);
      if (keys.length > 0 && keys.every((key) => /^\d+$/.test(key))) perIndex = true;
    } else if (
      Array.isArray(argsRaw) &&
      Array.isArray(scripts) &&
      scripts.length > 1 &&
      argsRaw.length === scripts.length &&
      argsRaw.every((entry) => Array.isArray(entry) || entry === undefined || entry === null)
    ) {
      perIndex = true;
    }
  }

  if (!doc) throw new TypeError('executeScriptInDocument requires a document');
  if (!Array.isArray(scripts)) throw new TypeError('executeScriptInDocument requires a scripts array');
  if (scripts.length === 0) return [];

  // No upfront injection-parent check: the parent is resolved per script
  // at injection time below, so `document_end`/`document_idle` waits can
  // let `head`/`body` appear first (and `document_start` while loading
  // falls back to `documentElement`). A missing parent is reported as a
  // per-script failure with the same message, thrown after the loop.
  const phases = scripts.map((script) =>
    explicitRunAt(
      script?.runAt ?? script?.run_at ?? options?.runAt ?? options?.run_at,
    ),
  );
  const executionOrder = scripts
    .map((_, index) => index)
    .sort((a, b) => phaseRankOf(phases[a]) - phaseRankOf(phases[b]) || a - b);
  const waitedPhases = new Set<DocumentRunAt>();

  let resolvedWin: Window | null | undefined = win;
  if (!resolvedWin) {
    try {
      resolvedWin = doc.defaultView ?? undefined;
    } catch {
      resolvedWin = undefined;
    }
  }

  const rawArgsFor = (index: number, script: InjectScript | undefined): unknown => {
    if (script && (script as { args?: unknown }).args !== undefined) {
      return (script as { args?: unknown }).args;
    }
    if (perIndex) {
      if (Array.isArray(argsRaw)) return argsRaw[index];
      if (argsRaw && typeof argsRaw === 'object') {
        const record = argsRaw as Record<string, unknown>;
        return record[String(index)] ?? record[index as unknown as string];
      }
      return undefined;
    }
    return argsRaw;
  };

  // Validate/serialize every script's arguments up front (TypeError on
  // non-JSON-serializable args) so nothing is injected partially.
  const serializedArgs = scripts.map((script, index) => serializeArgs(rawArgsFor(index, script)));

  // Outcomes are collected in execution order, then mapped back to input
  // order after the loop so resolved values line up with `scripts`.
  const executionOutcomes: ScriptOutcome[] = [];

  for (const index of executionOrder) {
    const phase = phases[index];
    if (phase && phase !== 'document_start' && !waitedPhases.has(phase)) {
      waitedPhases.add(phase);
      await waitForDocumentPhase(doc, phase);
    }
    const script = scripts[index];
    const source = script?.code || script?.fileText || '';
    const key = executionSentinelKey();
    let el: HTMLScriptElement | null = null;
    const parent = injectionParent(doc);
    if (!parent) {
      executionOutcomes.push({
        ok: false,
        error: 'executeScriptInDocument: no head/body/documentElement to append scripts',
      });
      continue;
    }
    try {
      el = doc.createElement('script');
      el.textContent =
        `window.__sfExtArgs__ = ${serializedArgs[index]};\n` +
        `(window.${key} = (async () => { try { return { ok: true, value: await (async () => {\n${source}\n})() }; } catch (e) { return { ok: false, error: String(e && e.message || e) }; } })());`;
      parent.appendChild(el);

      // Inline scripts run on append; one tick is enough for the sentinel
      // to appear. If it never does, execution was blocked (CSP/syntax).
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      let sentinel: unknown;
      let hasSentinel = false;
      if (resolvedWin) {
        try {
          sentinel = (resolvedWin as unknown as Record<string, unknown>)[key];
          hasSentinel = sentinel !== undefined || key in resolvedWin;
        } catch {
          hasSentinel = false;
        }
      }
      if (!hasSentinel) {
        executionOutcomes.push({ ok: false, error: 'blocked (possibly CSP)' });
        continue;
      }

      const sentinelPromise = Promise.resolve(sentinel as PromiseLike<unknown>);
      // Guard against an unhandled rejection if the timeout wins below.
      sentinelPromise.catch(() => undefined);
      const timeoutMarker = { timeout: true } as const;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<typeof timeoutMarker>((resolve) => {
        timer = setTimeout(() => resolve(timeoutMarker), EXEC_TIMEOUT_MS);
      });
      let raced: unknown;
      try {
        raced = await Promise.race([sentinelPromise, timeoutPromise]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (raced === timeoutMarker) {
        executionOutcomes.push({ ok: false, error: 'timeout' });
        continue;
      }
      if (raced && typeof raced === 'object' && 'ok' in (raced as Record<string, unknown>)) {
        const result = raced as { ok: unknown; value?: unknown; error?: unknown };
        if (result.ok) {
          executionOutcomes.push({ ok: true, value: result.value });
        } else {
          executionOutcomes.push({ ok: false, error: result.error ? String(result.error) : 'error' });
        }
      } else {
        executionOutcomes.push({ ok: true, value: raced });
      }
    } catch (error) {
      executionOutcomes.push({ ok: false, error: errorMessage(error) });
    } finally {
      if (el) removeElement(el);
      if (resolvedWin) {
        try {
          delete (resolvedWin as unknown as Record<string, unknown>)[key];
        } catch {
          try {
            (resolvedWin as unknown as Record<string, unknown>)[key] = undefined;
          } catch {
            // Best-effort cleanup only.
          }
        }
      }
    }
  }

  const outcomes: ScriptOutcome[] = new Array<ScriptOutcome>(scripts.length);
  executionOrder.forEach((index, executionPosition) => {
    outcomes[index] = executionOutcomes[executionPosition];
  });

  const firstFailure = outcomes.find((outcome) => !outcome.ok);
  if (firstFailure && !firstFailure.ok) {
    throw new Error(firstFailure.error);
  }
  return outcomes.map((outcome) => (outcome.ok ? outcome.value : undefined));
}

export function injectScriptNow(
  doc: Document,
  win: Window,
  script: InjectScript | Array<InjectScript>,
  args?: unknown[],
): Promise<unknown[]>;
export function injectScriptNow(
  doc: Document,
  script: InjectScript | Array<InjectScript>,
  args?: unknown[],
): Promise<unknown[]>;
/**
 * Injects script(s) immediately, ignoring any `runAt` phase on them (the
 * `document_start` behavior: no {@link waitForDocumentPhase} wait, even
 * while the document is still `loading`). Accepts the same two calling
 * conventions as {@link executeScriptInDocument} with a single script (or
 * an array of scripts): `(doc, win, script?, args?)` or `(doc, script?,
 * args?)`, where `args` is the legacy shared `window.__sfExtArgs__` value
 * applied to every script that does not carry its own `args`. Resolves
 * with the per-script values, exactly like `executeScriptInDocument`.
 */
export async function injectScriptNow(
  doc: Document,
  winOrScript: unknown,
  scriptOrArgs?: unknown,
  maybeArgs?: unknown,
): Promise<unknown[]> {
  const asScriptArray = (value: unknown): Array<InjectScript> => {
    if (Array.isArray(value)) return value as Array<InjectScript>;
    if (value && typeof value === 'object') return [value as InjectScript];
    return [];
  };
  const stripPhase = (list: Array<InjectScript>): Array<InjectScript> =>
    list.map((script) =>
      script && typeof script === 'object'
        ? { ...script, runAt: undefined, run_at: undefined }
        : script,
    );
  const isScriptLike = (value: unknown): boolean =>
    Array.isArray(value) ||
    (!!value &&
      typeof value === 'object' &&
      ('code' in value || 'fileText' in value || 'runAt' in value || 'run_at' in value));

  if (isScriptLike(winOrScript)) {
    const sharedArgs = scriptOrArgs;
    const scripts = stripPhase(asScriptArray(winOrScript)).map((script) =>
      script && typeof script === 'object'
        ? {
            ...script,
            args: script.args !== undefined ? script.args : (sharedArgs as unknown[] | undefined),
          }
        : script,
    );
    return executeScriptInDocument(doc, scripts);
  }
  const scripts = stripPhase(asScriptArray(scriptOrArgs));
  return executeScriptInDocument(
    doc,
    winOrScript as Window,
    scripts,
    maybeArgs as unknown[] | undefined,
  );
}

/** Simple stable hash of a CSS text, used as the dedupe tag value. */
function cssTextHash(cssText: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < cssText.length; i += 1) {
    hash ^= cssText.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${cssText.length.toString(36)}-${hash.toString(36)}`;
}

const CSS_HASH_ATTRIBUTE = 'data-sf-ext-css';

function styleHashOf(el: Element): string | null {
  try {
    if (typeof el.getAttribute === 'function') {
      const value = el.getAttribute(CSS_HASH_ATTRIBUTE);
      if (typeof value === 'string' && value) return value;
    }
  } catch {
    // Fall through to the dataset read below.
  }
  try {
    const dataset = (el as unknown as { dataset?: Record<string, unknown> }).dataset;
    const value = dataset?.sfExtCss;
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}

function setStyleHash(el: Element, hash: string): void {
  try {
    if (typeof el.setAttribute === 'function') {
      el.setAttribute(CSS_HASH_ATTRIBUTE, hash);
      return;
    }
  } catch {
    // Fall through to dataset assignment below.
  }
  try {
    const target = el as unknown as { dataset?: Record<string, string> };
    if (!target.dataset || typeof target.dataset !== 'object') target.dataset = {};
    target.dataset.sfExtCss = hash;
  } catch {
    // Best-effort tagging only.
  }
}

function taggedStyleElements(doc: Document): Array<{ el: Element; hash: string }> {
  const found: Array<{ el: Element; hash: string }> = [];
  let elements: Element[] = [];
  try {
    elements = Array.from(doc.querySelectorAll('style'));
  } catch {
    elements = [];
  }
  if (elements.length === 0) {
    try {
      elements = Array.from(doc.getElementsByTagName('style'));
    } catch {
      elements = [];
    }
  }
  for (const el of elements) {
    const hash = styleHashOf(el);
    if (hash) found.push({ el, hash });
  }
  return found;
}

/**
 * Injects stylesheets into `doc` as persistent `<style>` elements tagged
 * with `data-sf-ext-css="<hash of css>"`. CSS whose hash is already
 * present in the document is skipped. Resolves with the number of style
 * elements added; injection is otherwise best-effort.
 */
export async function insertCssIntoDocument(
  doc: Document,
  cssTexts: string[],
  opts?: InsertCssOptions,
): Promise<number> {
  void opts;
  let added = 0;
  try {
    if (!doc || !Array.isArray(cssTexts)) return 0;
    const parent = injectionParent(doc);
    if (!parent) return 0;
    const present = new Set<string>(taggedStyleElements(doc).map((entry) => entry.hash));
    for (const cssText of cssTexts) {
      const text = typeof cssText === 'string' ? cssText : String(cssText ?? '');
      const hash = cssTextHash(text);
      if (present.has(hash)) continue;
      const el = doc.createElement('style');
      el.textContent = text;
      setStyleHash(el, hash);
      parent.appendChild(el);
      present.add(hash);
      added += 1;
    }
  } catch {
    // Best-effort only; report what was added before the failure.
  }
  return added;
}

/**
 * Removes `<style>` elements previously added by
 * {@link insertCssIntoDocument} whose `data-sf-ext-css` hash matches one
 * of `cssTexts`. Resolves with the number of elements removed.
 */
export async function removeCssFromDocument(
  doc: Document,
  cssTexts: string[],
  opts?: InsertCssOptions,
): Promise<number> {
  void opts;
  let removed = 0;
  try {
    if (!doc || !Array.isArray(cssTexts) || cssTexts.length === 0) return 0;
    const hashes = new Set(
      cssTexts.map((cssText) => cssTextHash(typeof cssText === 'string' ? cssText : String(cssText ?? ''))),
    );
    for (const { el, hash } of taggedStyleElements(doc)) {
      if (!hashes.has(hash)) continue;
      removeElement(el);
      removed += 1;
    }
  } catch {
    // Best-effort only; report what was removed before the failure.
  }
  return removed;
}
