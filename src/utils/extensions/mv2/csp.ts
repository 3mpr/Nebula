/**
 * Minimal parsing of an extension `content_security_policy` value.
 *
 * Two manifest forms are accepted:
 *
 * - MV2 (string): `"script-src 'self'; object-src 'self'"` — the string is
 *   split on `;`, each segment's first whitespace-separated token is the
 *   directive name and the remaining tokens are its values.
 * - MV3 (object): `{ extension_pages, sandbox }` — each string field is
 *   parsed as above and all directives are flattened into one record.
 *   When the same directive appears in both fields (or twice in one
 *   string), the values are merged in encounter order and a warning is
 *   recorded; the two MV3 contexts are not kept separate.
 *
 * Directive names are lowercased. Values are tokenized on whitespace and
 * kept as-is except that one matching pair of surrounding single or
 * double quotes is stripped: `'self'` becomes `self`, `'unsafe-inline'`
 * becomes `unsafe-inline`, while `blob:` or `https://example.com` are
 * unchanged. Tokens are not deduplicated and value case is preserved.
 * Empty segments (extra or trailing `;`) are ignored.
 *
 * Invalid input (anything other than a non-empty string or an object
 * with a string `extension_pages`/`sandbox` field) yields empty
 * directives plus a warning; this module never throws.
 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stripSurroundingQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === "'" || first === '"') && last === first) {
      return token.slice(1, -1);
    }
  }
  return token;
}

function mergeDirective(
  directives: Record<string, string[]>,
  warnings: string[],
  name: string,
  values: string[]
): void {
  if (Object.prototype.hasOwnProperty.call(directives, name)) {
    warnings.push(`Duplicate directive "${name}": values merged.`);
    directives[name].push(...values);
    return;
  }
  // defineProperty (rather than assignment) so a directive literally
  // named "__proto__" becomes an own property instead of mutating the
  // result object's prototype.
  Object.defineProperty(directives, name, {
    value: [...values],
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function parseCspString(
  text: string,
  directives: Record<string, string[]>,
  warnings: string[],
  field?: string
): void {
  let sawDirective = false;
  for (const rawSegment of text.split(';')) {
    const segment = rawSegment.trim();
    if (segment === '') continue;
    sawDirective = true;
    const tokens = segment.split(/\s+/);
    const name = tokens[0].toLowerCase();
    const values = tokens
      .slice(1)
      .map(stripSurroundingQuotes)
      .filter((value) => value !== '');
    mergeDirective(directives, warnings, name, values);
  }
  if (!sawDirective) {
    warnings.push(
      field === undefined
        ? 'Invalid content security policy: policy is empty.'
        : `Invalid content security policy: "${field}" is empty.`
    );
  }
}

const INVALID_POLICY =
  'Invalid content security policy: expected a string or an object with ' +
  '"extension_pages" and/or "sandbox".';

/**
 * Parse a `content_security_policy` value (MV2 string form or MV3
 * `{ extension_pages, sandbox }` object form) into directives.
 *
 * Duplicate directives merge (values concatenated in encounter order)
 * with a `"Duplicate directive ..."` warning. Invalid input returns
 * empty directives plus at least one warning and never throws.
 */
export function parseExtensionCsp(value: unknown): {
  directives: Record<string, string[]>;
  warnings: string[];
} {
  const directives: Record<string, string[]> = {};
  const warnings: string[] = [];

  if (typeof value === 'string') {
    parseCspString(value, directives, warnings);
    return { directives, warnings };
  }

  if (isPlainObject(value)) {
    let sawKnownField = false;
    for (const field of ['extension_pages', 'sandbox'] as const) {
      const fieldValue = value[field];
      if (fieldValue === undefined) continue;
      sawKnownField = true;
      if (typeof fieldValue !== 'string') {
        warnings.push(`Invalid content security policy: "${field}" must be a string.`);
        continue;
      }
      parseCspString(fieldValue, directives, warnings, field);
    }
    if (!sawKnownField) {
      warnings.push(INVALID_POLICY);
    }
    return { directives, warnings };
  }

  warnings.push(INVALID_POLICY);
  return { directives, warnings };
}

const QUOTED_CSP_KEYWORDS = new Set([
  'self',
  'none',
  'unsafe-inline',
  'unsafe-eval',
  'wasm-unsafe-eval',
  'unsafe-hashes',
  'strict-dynamic',
  'report-sample',
  'inline-speculation-rules'
]);

function quoteCspToken(token: string): string {
  const lower = token.toLowerCase();
  if (
    QUOTED_CSP_KEYWORDS.has(lower) ||
    lower.startsWith('nonce-') ||
    lower.startsWith('sha256-') ||
    lower.startsWith('sha384-') ||
    lower.startsWith('sha512-')
  ) {
    return `'${token}'`;
  }
  return token;
}

/**
 * The effective script source list for an extension page, as tokens
 * joined with single spaces, with CSP keyword/nonce/hash tokens
 * re-quoted — e.g. `"script-src 'self' 'unsafe-eval'; object-src 'self'"`
 * yields `"'self' 'unsafe-eval'"`. URL/scheme tokens (`blob:`,
 * `https://example.com`) stay unquoted. The directive name is not
 * included.
 *
 * Directive lookup falls back `script-src` > `script-src-elem` >
 * `default-src`; a present-but-empty directive yields `"'none'"`.
 *
 * Reads only the MV3 `content_security_policy.extension_pages` field
 * (never the separate `sandbox` context), or the whole policy when it
 * is in MV2 string form (which applies to extension pages). Returns
 * `undefined` when none of the three directives is present.
 */
export function extensionPageCsp(manifest: any): string | undefined {
  if (!isPlainObject(manifest)) return undefined;
  const policy = manifest.content_security_policy;
  let source: string | undefined;
  if (typeof policy === 'string') {
    source = policy;
  } else if (isPlainObject(policy) && typeof policy.extension_pages === 'string') {
    source = policy.extension_pages;
  } else {
    return undefined;
  }
  const directives = parseExtensionCsp(source).directives;
  let tokens: string[] | undefined;
  for (const directive of ['script-src', 'script-src-elem', 'default-src'] as const) {
    if (Object.prototype.hasOwnProperty.call(directives, directive)) {
      tokens = directives[directive];
      break;
    }
  }
  if (tokens === undefined) return undefined;
  if (tokens.length === 0) return "'none'";
  return tokens.map(quoteCspToken).join(' ');
}
