/**
 * Script/style injection helpers for the extension runtime.
 *
 * Injected scripts execute in the target document's browsing context (the
 * realm of the `win` passed by callers). Script results are unsupported in
 * v1: injected code cannot return values to the caller, so
 * {@link executeScriptInDocument} resolves with an array of `undefined`,
 * one entry per injected script.
 */

/**
 * JSON-serializes script arguments for embedding in an inline script.
 * Falls back to the literal `undefined` when serialization is impossible
 * (e.g. circular structures, BigInt values, or no arguments provided).
 */
function serializeArgs(args: unknown): string {
  try {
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
  } catch {
    return 'undefined';
  }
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

/**
 * Injects and executes inline scripts in `doc`.
 *
 * Each script's `code` (or `fileText`) runs with `window.__sfExtArgs__` set
 * to `args` (JSON-serialized, or `undefined` when serialization is not
 * possible). Script elements are removed after one load tick. Any failure
 * is swallowed and reported as an empty result array.
 */
export async function executeScriptInDocument(
  doc: Document,
  win: Window,
  scripts: Array<{ code?: string; fileText?: string }>,
  args?: unknown[]
): Promise<unknown[]> {
  void win;
  const appended: HTMLScriptElement[] = [];
  try {
    if (!doc || !Array.isArray(scripts)) return [];
    const serializedArgs = serializeArgs(args);
    const parent = doc.head || doc.body;
    if (!parent) return [];
    for (const script of scripts) {
      const source = script?.code || script?.fileText || '';
      const el = doc.createElement('script');
      el.textContent = `window.__sfExtArgs__ = ${serializedArgs};\n${source}`;
      parent.appendChild(el);
      appended.push(el);
    }
    // Let the injected scripts run for one load tick, then clean up.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    for (const el of appended) removeElement(el);
    return scripts.map(() => undefined);
  } catch {
    for (const el of appended) removeElement(el);
    return [];
  }
}

/**
 * Injects stylesheets into `doc` as persistent `<style>` elements.
 * Failures are swallowed; style injection is best-effort.
 */
export async function insertCssIntoDocument(
  doc: Document,
  cssTexts: string[]
): Promise<void> {
  try {
    if (!doc || !Array.isArray(cssTexts)) return;
    const parent = doc.head || doc.body;
    if (!parent) return;
    for (const cssText of cssTexts) {
      const el = doc.createElement('style');
      el.textContent = cssText ?? '';
      parent.appendChild(el);
    }
  } catch {
    // Best-effort only; ignore failures.
  }
}
