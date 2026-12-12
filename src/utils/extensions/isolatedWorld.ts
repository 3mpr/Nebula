/**
 * True-ish isolated worlds for extension content scripts.
 *
 * Content code runs in a hidden, same-origin helper iframe's realm (its
 * own JS intrinsics/globals) but receives the HOST document/window through
 * a Proxy facade, so page scripts cannot see or clobber extension globals
 * and vice versa. This mirrors Chrome's isolated worlds closely enough
 * for global/intrinsic separation; it is NOT a security boundary against
 * a determined same-origin page (see the iframe notes in
 * {@link createIsolatedWorld}).
 *
 * Execution model (consistent with `./scripting`):
 *
 * - Scripts run by calling `eval` on the helper window with a generated
 *   wrapper source. The wrapper is a function whose parameters shadow
 *   `window`/`self`/`globalThis`/`document`/host constructors with
 *   facade-derived values (parameters are used instead of `const`
 *   declarations because a `const globalThis` in the same scope would put
 *   earlier `globalThis` reads in its temporal dead zone).
 * - Code is first executed via a direct `eval(code)` inside that wrapper,
 *   which gives Chrome-like completion-value semantics:
 *   `world.eval("window.__probe")` resolves to the property value, and
 *   bare assignments/`var` behave as they do in a classic script's
 *   function scope (see the limitation below).
 * - If the eval'd code contains a top-level `return` (or `await`), the
 *   direct eval fails at parse time with a SyntaxError before any side
 *   effects run; the call then falls back to the scripting.ts style —
 *   the code baked directly into an async arrow body — which supports
 *   the `return <value>;` convention used by
 *   {@link executeScriptInDocument}. A runtime SyntaxError thrown by
 *   user code whose message mentions return/await would also trigger
 *   this fallback and re-run the code once; that is the one documented
 *   double-execution edge.
 * - Top-level `var`/`function` declarations in content code stay local
 *   to the per-call wrapper function instead of landing on the isolated
 *   global the way they would in Chrome. Globals assigned via
 *   `window.x = ...` / `globalThis.x = ...` DO persist across evals of
 *   the same world (in the facade backing store), and undeclared
 *   assignments (`x = 1`) land on the helper realm's global object,
 *   which also persists and is invisible to the host.
 * - Arguments are validated and serialized with `serializeArgs` (same
 *   JSON-only contract as scripting.ts) and baked into the wrapper
 *   source, so `__sfArgs__` inside content code is a fresh helper-realm
 *   copy of the args value.
 * - Results/errors use the scripting.ts sentinel shape
 *   (`{ ok: true, value }` / `{ ok: false, error }`); failures reject
 *   with `Error(error)`, and a per-call timeout (default 10s) rejects
 *   with `Error('timeout')`.
 *
 * The code string is executed via `eval`, never parsed as HTML, so a
 * `"</script>"` substring in content code is harmless.
 */

import { serializeArgs } from './scripting';

export interface IsolatedWorld {
  id: number;
  eval(code: string, args?: unknown): Promise<unknown>;
  dispose(): void;
  readonly disposed: boolean;
}

export interface CreateIsolatedWorldOptions {
  hostWindow: Window;
  hostDocument: Document;
  chrome?: unknown;
  timeoutMs?: number;
}

const DEFAULT_EVAL_TIMEOUT_MS = 10_000;
const LOAD_TIMEOUT_MS = 1500;

/**
 * Host constructors/namespaces returned RAW (unbound) from the facade so
 * `new` and `instanceof` behave: content code creates host-realm nodes
 * and events, and host constructors recognize them.
 */
const HOST_CTOR_NAMES: ReadonlySet<string> = new Set([
  'HTMLElement',
  'Element',
  'Node',
  'Document',
  'HTMLDocument',
  'Event',
  'CustomEvent',
  'MutationObserver',
  'ResizeObserver',
  'IntersectionObserver',
  'CSS',
  'DOMParser',
  'XMLSerializer',
  'NodeFilter',
  'Range',
  'Selection',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
  'FocusEvent',
  'InputEvent',
  'UIEvent',
  'Blob',
  'File',
  'FileReader',
  'FormData',
  'URL',
  'URLSearchParams',
  'AbortController',
  'AbortSignal',
  'TextEncoder',
  'TextDecoder'
]);

/**
 * Plain host functions returned bound-to-hostWindow (cached per
 * property): called unbound from the helper realm they would throw
 * "Illegal invocation" or lose their receiver (this is also why
 * `getComputedStyle` — a window function, not a constructor — is handled
 * here rather than with the raw constructors above).
 */
const HOST_FN_NAMES: ReadonlySet<string> = new Set([
  'fetch',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'queueMicrotask',
  'btoa',
  'atob',
  'structuredClone',
  'getComputedStyle',
  'matchMedia'
]);

/** Host singletons passed through by reference from the facade. */
const HOST_DIRECT_NAMES: ReadonlySet<string> = new Set([
  'location',
  'navigator',
  'history',
  'localStorage',
  'sessionStorage',
  'customElements'
]);

/**
 * Names destructured from the facade as wrapper parameters, so bare
 * identifiers in content code (`document`, `HTMLElement`,
 * `MutationObserver`, ...) resolve to the host values instead of the
 * helper realm's own.
 */
const FACADE_PARAM_NAMES: readonly string[] = [
  'window',
  'self',
  'globalThis',
  'document',
  'location',
  'navigator',
  'chrome',
  'console',
  ...HOST_CTOR_NAMES,
  ...HOST_FN_NAMES,
  '__sfArgs__'
];

type Outcome =
  | { ok: true; value: unknown }
  | { ok: false; error: string; syntax?: boolean };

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
 * Races a (possibly cross-realm) promise against a timeout, following
 * the scripting.ts sentinel idiom: the raced promise gets a no-op catch
 * guard so a timeout win cannot produce an unhandled rejection later.
 */
async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => undefined);
  const timeoutMarker = { timeout: true } as const;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<typeof timeoutMarker>((resolve) => {
    timer = setTimeout(() => resolve(timeoutMarker), timeoutMs);
  });
  try {
    const raced = await Promise.race([guarded, timeoutPromise]);
    if (raced === timeoutMarker) throw new Error('timeout');
    return raced;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function facadeParamList(): string {
  return FACADE_PARAM_NAMES.join(', ');
}

function facadeArgList(): string {
  return FACADE_PARAM_NAMES.map((name) => {
    if (name === 'window' || name === 'self' || name === 'globalThis') return '__sfFacade__';
    if (name === '__sfArgs__') return '__sfArgs__';
    return `__sfFacade__.${name}`;
  }).join(', ');
}

/**
 * Direct-eval wrapper: executes `code` via `eval(__sfCode__)` inside the
 * parameter-shadowed function, giving completion-value semantics and
 * classic-script scoping. Top-level `return`/`await` in the code fails
 * here at parse time (flagged via `syntax: true`) and the caller falls
 * back to the baked wrapper below.
 */
function buildEvalSource(code: string, serializedArgs: string): string {
  return (
    `(function(__sfFacade__, __sfArgs__, __sfCode__) {` +
    `return (function(${facadeParamList()}) {` +
    `return (async function() {` +
    `try { return { ok: true, value: await eval(__sfCode__) }; }` +
    `catch (e) { return { ok: false, error: String(e && e.message || e), syntax: (e instanceof SyntaxError) }; }` +
    `})();` +
    `}).call(__sfFacade__, ${facadeArgList()});` +
    `})(globalThis.__sfIsoFacade__, (${serializedArgs}), ${JSON.stringify(code)})`
  );
}

/**
 * Baked wrapper (scripting.ts style): the code is inlined into an async
 * arrow body, supporting top-level `return` and `await`. Used only as
 * the fallback for code that direct eval cannot parse.
 */
function buildBakedSource(code: string, serializedArgs: string): string {
  return (
    `(function(__sfFacade__, __sfArgs__) {` +
    `return (function(${facadeParamList()}) {` +
    `return (async function() {` +
    `try { return { ok: true, value: await (async function() {\n${code}\n})() }; }` +
    `catch (e) { return { ok: false, error: String(e && e.message || e) }; }` +
    `})();` +
    `}).call(__sfFacade__, ${facadeArgList()});` +
    `})(globalThis.__sfIsoFacade__, (${serializedArgs}))`
  );
}

type FacadeStore = Record<string | symbol, unknown>;

/**
 * Builds the host-window facade proxy handed to content code as its
 * `window`/`self`/`globalThis`.
 *
 * Reads resolve in this order: (1) the world's backing store (values
 * set by content code, plus the injected `chrome`), (2)
 * `window`/`self`/`globalThis` → the facade itself, (3) known host
 * constructors → raw host values, (4) `document` and the host
 * singletons (`location`, `navigator`, ...) → host values, (5) anything
 * else → the host window's value, with functions returned as cached
 * host-bound versions.
 *
 * Writes ALWAYS go to the backing store, never to the host window —
 * including assignments to `location`/`document`/`navigator`/etc.
 * (documented deviation: content code shadowing `window.location`
 * affects only its own reads afterwards). The store is null-prototype
 * so `constructor`/`toString` are not reported as backing-store props.
 */
function createFacade(
  hostWindow: Window,
  hostDocument: Document,
  store: FacadeStore,
): { facade: Record<string | symbol, unknown>; boundCache: Map<string | symbol, unknown> } {
  const boundCache = new Map<string | symbol, unknown>();

  const hostGet = (prop: string | symbol): unknown => {
    try {
      return Reflect.get(hostWindow, prop, hostWindow);
    } catch {
      return undefined;
    }
  };

  const boundFor = (prop: string | symbol, fn: (...args: never[]) => unknown): unknown => {
    const cached = boundCache.get(prop);
    if (cached !== undefined) return cached;
    let bound: unknown;
    try {
      bound = (fn as (...args: unknown[]) => unknown).bind(hostWindow);
    } catch {
      bound = fn;
    }
    boundCache.set(prop, bound);
    return bound;
  };

  const facade: Record<string | symbol, unknown> = new Proxy(
    {},
    {
      get(_target, prop) {
        if (Object.prototype.hasOwnProperty.call(store, prop)) return store[prop];
        if (prop === 'window' || prop === 'self' || prop === 'globalThis') return facade;
        if (prop === 'document') return hostDocument;
        if (typeof prop === 'string') {
          if (HOST_DIRECT_NAMES.has(prop)) return hostGet(prop);
          if (HOST_CTOR_NAMES.has(prop)) return hostGet(prop);
          if (HOST_FN_NAMES.has(prop)) {
            const value = hostGet(prop);
            return typeof value === 'function'
              ? boundFor(prop, value as (...args: never[]) => unknown)
              : value;
          }
        }
        const value = hostGet(prop);
        return typeof value === 'function'
          ? boundFor(prop, value as (...args: never[]) => unknown)
          : value;
      },
      set(_target, prop, value) {
        store[prop] = value;
        return true;
      },
      has(_target, prop) {
        if (Object.prototype.hasOwnProperty.call(store, prop)) return true;
        try {
          return prop in hostWindow;
        } catch {
          return false;
        }
      },
      deleteProperty(_target, prop) {
        return Reflect.deleteProperty(store, prop);
      },
      defineProperty(_target, prop, descriptor) {
        try {
          // Forced configurable: the proxy target has no own props, so
          // reporting a stored prop as non-configurable would violate
          // proxy invariants.
          return Reflect.defineProperty(store, prop, { ...descriptor, configurable: true });
        } catch {
          return false;
        }
      },
      ownKeys() {
        const keys: Array<string | symbol> = [];
        const seen = new Set<string | symbol>();
        const push = (key: string | symbol): void => {
          if (!seen.has(key)) {
            seen.add(key);
            keys.push(key);
          }
        };
        try {
          for (const key of Reflect.ownKeys(hostWindow)) {
            // Only advertise host keys whose descriptor is retrievable;
            // ownKeys/getOwnPropertyDescriptor must stay consistent.
            try {
              if (Reflect.getOwnPropertyDescriptor(hostWindow, key) !== undefined) push(key);
            } catch {
              // Skip keys that cannot be described.
            }
          }
        } catch {
          // Host enumeration unavailable; store keys below still apply.
        }
        for (const key of Reflect.ownKeys(store)) push(key);
        return keys;
      },
      getOwnPropertyDescriptor(_target, prop) {
        const storeDesc = Reflect.getOwnPropertyDescriptor(store, prop);
        if (storeDesc) return { ...storeDesc, configurable: true };
        try {
          const hostDesc = Reflect.getOwnPropertyDescriptor(hostWindow, prop);
          if (hostDesc) return { ...hostDesc, configurable: true };
        } catch {
          // Fall through to "no such property".
        }
        return undefined;
      }
    },
  );

  return { facade, boundCache };
}

let nextWorldId = 0;

/**
 * Creates an isolated world backed by a hidden helper iframe in
 * `hostDocument`.
 *
 * The iframe is deliberately NOT sandboxed and has an empty `srcdoc`
 * document: the sandbox attribute would block the parent-side `eval`
 * this implementation relies on, and an empty same-origin document
 * needs no privileges beyond its own realm. Note the tradeoff: unlike
 * Chrome's isolated worlds (which are invisible to the page), a
 * determined same-origin page can enumerate frames and SEE this helper
 * iframe in the DOM — the isolation here is genuinely about JS
 * globals/intrinsics (page scripts cannot read or clobber extension
 * globals, and extension code cannot be clobbered by page intrinsics
 * pollution), not about DOM invisibility.
 */
export async function createIsolatedWorld(
  options: CreateIsolatedWorldOptions,
): Promise<IsolatedWorld> {
  if (!options || !options.hostWindow || !options.hostDocument) {
    throw new TypeError('createIsolatedWorld requires hostWindow and hostDocument');
  }
  const { hostWindow, hostDocument } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS;

  const iframe = hostDocument.createElement('iframe');
  try {
    iframe.style.setProperty('display', 'none', 'important');
    iframe.style.setProperty('width', '0px');
    iframe.style.setProperty('height', '0px');
    iframe.style.setProperty('border', '0px');
  } catch {
    // Style is cosmetic; a detached/foreign style object must not
    // prevent world creation.
  }
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('tabindex', '-1');
  // No `sandbox` attribute (see the doc comment above). The srcdoc
  // document is intentionally empty: all it provides is a fresh realm.
  iframe.srcdoc = '<!doctype html><title></title>';

  let parent: Element | null = null;
  try {
    parent = hostDocument.documentElement ?? hostDocument.body ?? hostDocument.head ?? null;
  } catch {
    parent = null;
  }
  if (!parent) {
    throw new Error(
      'createIsolatedWorld: no documentElement/body/head to append the helper iframe',
    );
  }
  parent.appendChild(iframe);

  // Wait for the helper document when it is not already complete,
  // with a bounded fallback: proceed as long as a content window
  // exists (the realm is usable well before `load` in practice).
  let initialReadyState: string | undefined;
  try {
    initialReadyState = iframe.contentWindow?.document?.readyState;
  } catch {
    initialReadyState = undefined;
  }
  if (initialReadyState !== 'complete') {
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        timer = undefined;
        resolve();
      };
      try {
        iframe.addEventListener('load', finish, { once: true });
      } catch {
        // The timeout below still bounds the wait.
      }
      timer = setTimeout(finish, LOAD_TIMEOUT_MS);
    });
  }

  let helperWin: (Window & Record<string, unknown>) | null = null;
  try {
    helperWin = (iframe.contentWindow ?? null) as
      | (Window & Record<string, unknown>)
      | null;
  } catch {
    helperWin = null;
  }
  if (!helperWin) {
    try {
      iframe.remove();
    } catch {
      // Best-effort cleanup only.
    }
    throw new Error('createIsolatedWorld: helper iframe has no contentWindow');
  }

  const store: FacadeStore = Object.create(null) as FacadeStore;
  if (options.chrome !== undefined) store.chrome = options.chrome;
  const { facade, boundCache } = createFacade(hostWindow, hostDocument, store);

  nextWorldId += 1;
  const id = nextWorldId;
  let disposed = false;

  const unwrapOutcome = (result: unknown): unknown => {
    if (result && typeof result === 'object' && 'ok' in (result as Record<string, unknown>)) {
      const outcome = result as Outcome;
      if (outcome.ok) return outcome.value;
      throw new Error(outcome.ok === false ? outcome.error || 'error' : 'error');
    }
    return result;
  };

  const attempt = async (source: string): Promise<unknown> => {
    const currentWin = iframe.contentWindow as (Window & Record<string, unknown>) | null;
    if (!currentWin) throw new Error('isolated world helper window unavailable');
    if (typeof currentWin.eval !== 'function') {
      throw new Error('isolated world helper window eval unavailable');
    }
    currentWin.__sfIsoFacade__ = facade;
    try {
      const raw = currentWin.eval(source);
      return await raceWithTimeout(Promise.resolve(raw as PromiseLike<unknown>), timeoutMs);
    } finally {
      try {
        delete currentWin.__sfIsoFacade__;
      } catch {
        // Best-effort cleanup only.
      }
    }
  };

  const asHostError = (error: unknown): Error => {
    if (error instanceof Error) return error;
    return new Error(errorMessage(error));
  };

  const evalInWorld = async (code: string, args?: unknown): Promise<unknown> => {
    if (disposed) throw new Error('isolated world disposed');
    if (typeof code !== 'string') {
      throw new TypeError('isolatedWorld.eval: code must be a string');
    }
    // Same JSON-only contract as scripting.ts; validates (TypeError on
    // circular/BigInt/function args) and produces the text baked into
    // the wrapper source.
    const serializedArgs = serializeArgs(args);

    let first: unknown;
    try {
      first = await attempt(buildEvalSource(code, serializedArgs));
    } catch (error) {
      throw asHostError(error);
    }

    const firstOutcome =
      first && typeof first === 'object'
        ? (first as Outcome & { syntax?: boolean })
        : null;
    if (
      firstOutcome &&
      firstOutcome.ok === false &&
      firstOutcome.syntax === true &&
      /return|await/i.test(String(firstOutcome.error ?? ''))
    ) {
      // Parse-level failure of the direct eval (top-level return/await):
      // nothing executed yet, so the baked (scripting.ts-style) retry
      // below is the first actual execution.
      if (disposed) throw new Error('isolated world disposed');
      let second: unknown;
      try {
        second = await attempt(buildBakedSource(code, serializedArgs));
      } catch (error) {
        throw asHostError(error);
      }
      return unwrapOutcome(second);
    }

    return unwrapOutcome(first);
  };

  const world: IsolatedWorld = {
    id,
    eval: evalInWorld,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        iframe.remove();
      } catch {
        try {
          iframe.parentNode?.removeChild(iframe);
        } catch {
          // Best-effort cleanup only.
        }
      }
      for (const key of Reflect.ownKeys(store)) {
        try {
          delete store[key];
        } catch {
          // Best-effort cleanup only.
        }
      }
      boundCache.clear();
    },
    get disposed(): boolean {
      return disposed;
    }
  };

  return world;
}

interface RegistryRecord {
  promise: Promise<IsolatedWorld>;
  world?: IsolatedWorld;
}

const registry = new WeakMap<Document, Map<string, RegistryRecord>>();

/**
 * Returns the isolated world registered for (`hostDocument`, `key`),
 * creating it on first use. Concurrent and later calls with the same
 * document+key share one creation promise and therefore receive the
 * SAME world instance. `chrome`/`timeoutMs` options are only applied
 * when the world is first created; later calls with the same key
 * ignore them.
 */
export async function acquireIsolatedWorld(
  hostDocument: Document,
  hostWindow: Window,
  key: string,
  options?: { chrome?: unknown; timeoutMs?: number },
): Promise<IsolatedWorld> {
  let byKey = registry.get(hostDocument);
  if (!byKey) {
    byKey = new Map<string, RegistryRecord>();
    registry.set(hostDocument, byKey);
  }
  const existing = byKey.get(key);
  if (existing) return existing.promise;

  const record: RegistryRecord = {
    promise: undefined as unknown as Promise<IsolatedWorld>
  };
  let promise: Promise<IsolatedWorld>;
  promise = createIsolatedWorld({
    hostWindow,
    hostDocument,
    chrome: options?.chrome,
    timeoutMs: options?.timeoutMs
  })
    .then((world) => {
      record.world = world;
      return world;
    })
    .catch((error: unknown) => {
      // Do not pin a failed creation in the registry: a later acquire
      // for the same key should retry from scratch.
      if (byKey.get(key)?.promise === promise) byKey.delete(key);
      throw error;
    });
  record.promise = promise;
  byKey.set(key, record);
  return promise;
}

/**
 * Disposes every isolated world registered for `hostDocument` and
 * drops the registry entry. Worlds still being created are disposed
 * as soon as their creation resolves.
 */
export function releaseIsolatedWorldsForDocument(hostDocument: Document): void {
  const byKey = registry.get(hostDocument);
  if (!byKey) return;
  registry.delete(hostDocument);
  for (const record of byKey.values()) {
    if (record.world) {
      try {
        record.world.dispose();
      } catch {
        // Best-effort cleanup only.
      }
    } else {
      record.promise
        .then((world) => {
          try {
            world.dispose();
          } catch {
            // Best-effort cleanup only.
          }
        })
        .catch(() => undefined);
    }
  }
}

/** Whether an isolated world is registered for (`hostDocument`, `key`). */
export function hasIsolatedWorld(hostDocument: Document, key: string): boolean {
  try {
    return registry.get(hostDocument)?.has(key) ?? false;
  } catch {
    return false;
  }
}
