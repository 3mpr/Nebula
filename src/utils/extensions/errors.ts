export type ExtensionErrorCode =
  | 'invalid-manifest'
  | 'mv2-unsupported'
  | 'missing-manifest'
  | 'missing-file'
  | 'duplicate-extension'
  | 'not-found'
  | 'storage-unavailable'
  | 'quota-exceeded'
  | 'unsupported-format'
  | 'unsupported-api'
  | 'invalid-match-pattern';

export interface ExtensionErrorOptions {
  cause?: unknown;
  field?: string;
}

export type ExtensionErrorInit = ExtensionErrorOptions;

export class ExtensionError extends Error {
  readonly code: ExtensionErrorCode;
  readonly cause?: unknown;
  readonly field?: string;

  constructor(
    code: ExtensionErrorCode,
    message: string,
    options?: ExtensionErrorOptions | unknown,
  ) {
    super(message);
    this.name = 'ExtensionError';
    this.code = code;
    Object.setPrototypeOf(this, ExtensionError.prototype);
    let cause: unknown;
    let field: string | undefined;
    let hasCause = false;
    if (
      options !== undefined &&
      options !== null &&
      typeof options === 'object' &&
      !(options instanceof Error) &&
      ('cause' in (options as Record<string, unknown>) ||
        'field' in (options as Record<string, unknown>))
    ) {
      const opts = options as ExtensionErrorOptions;
      field = opts.field;
      if ('cause' in opts) {
        cause = opts.cause;
        hasCause = true;
      }
    } else if (options !== undefined) {
      cause = options;
      hasCause = true;
    }
    if (field !== undefined) this.field = field;
    if (hasCause) this.cause = cause;
  }
}

export function isExtensionError(v: unknown): v is ExtensionError {
  return v instanceof ExtensionError;
}
