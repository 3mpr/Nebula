export type ExtensionErrorCode =
  | 'invalid-manifest'
  | 'mv2-unsupported'
  | 'missing-manifest'
  | 'duplicate-extension'
  | 'not-found'
  | 'storage-unavailable'
  | 'unsupported-api'
  | 'invalid-match-pattern';

export class ExtensionError extends Error {
  readonly code: ExtensionErrorCode;

  constructor(code: ExtensionErrorCode, message: string) {
    super(message);
    this.name = 'ExtensionError';
    this.code = code;
    Object.setPrototypeOf(this, ExtensionError.prototype);
  }
}

export function isExtensionError(v: unknown): v is ExtensionError {
  return v instanceof ExtensionError;
}
