/**
 * CRX2/CRX3 container parsing and plain ZIP extraction: extracts the
 * extension package's ZIP archive (Firefox XPIs are plain zips).
 *
 * - CRX3: magic "Cr24", version 3 (u32LE), header length (u32LE, length of
 *   the header protobuf that follows), then that many header bytes, then ZIP.
 * - CRX2: magic "Cr24", version 2 (u32LE), public-key length (u32LE),
 *   signature length (u32LE), then key and signature bytes, then ZIP.
 *
 * `headerLength` in the parsed header is the total number of bytes before
 * the ZIP archive (i.e. the same value as `zipOffset`, since the header
 * starts at byte 0): for CRX3 it is 12 + the header-length field, for CRX2
 * it is 16 + publicKeyLength + signatureLength.
 *
 * ZIP entries are located through the end-of-central-directory record.
 * Compression methods 0 (stored) and 8 (deflate) are supported; deflate
 * uses the browser `DecompressionStream` by default and can be injected
 * (e.g. with node's zlib) for tests.
 */

export type CrxErrorCode =
    | "invalid-crx"
    | "unsupported-zip"
    | "entry-too-large"
    | "too-many-entries"
    | "duplicate-entry";

export class CrxError extends Error {
    readonly code: CrxErrorCode;

    constructor(code: CrxErrorCode, message?: string) {
        super(message ?? code);
        this.name = "CrxError";
        this.code = code;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export interface CrxEntry {
    name: string;
    data: Uint8Array;
}

export type InflateFn = (data: Uint8Array) => Promise<Uint8Array>;

export type ExtensionPackageKind = "crx" | "zip";

export interface UnzipArchiveOptions {
    inflate?: InflateFn;
    maxEntries?: number;
    maxEntryBytes?: number;
    maxTotalBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const EOCD_MIN_LENGTH = 22;
const MAX_ZIP_COMMENT = 0xffff;

const utf8Decoder = new TextDecoder("utf-8");

function assertBytes(bytes: Uint8Array, what: string): void {
    if (!(bytes instanceof Uint8Array)) {
        throw new CrxError("invalid-crx", `${what} must be a Uint8Array`);
    }
}

function viewOf(bytes: Uint8Array): DataView {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readU16(view: DataView, offset: number, what: string): number {
    if (offset < 0 || offset + 2 > view.byteLength) {
        throw new CrxError("invalid-crx", `truncated ${what}`);
    }
    try {
        return view.getUint16(offset, true);
    } catch {
        throw new CrxError("invalid-crx", `truncated ${what}`);
    }
}

function readU32(view: DataView, offset: number, what: string): number {
    if (offset < 0 || offset + 4 > view.byteLength) {
        throw new CrxError("invalid-crx", `truncated ${what}`);
    }
    try {
        return view.getUint32(offset, true);
    } catch {
        throw new CrxError("invalid-crx", `truncated ${what}`);
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Caps an entry path before embedding it in an error message. */
function shortenPath(name: string): string {
    return name.length > 100 ? `${name.slice(0, 100)}...` : name;
}

export function parseCrxHeader(bytes: Uint8Array): {
    version: number;
    zipOffset: number;
    headerLength: number;
} {
    assertBytes(bytes, "crx data");
    if (
        bytes.length < 4 ||
        bytes[0] !== 0x43 || // C
        bytes[1] !== 0x72 || // r
        bytes[2] !== 0x32 || // 2
        bytes[3] !== 0x34 // 4
    ) {
        throw new CrxError("invalid-crx", "invalid CRX magic");
    }
    if (bytes.length < 8) {
        throw new CrxError("invalid-crx", "truncated CRX header");
    }
    const view = viewOf(bytes);
    const version = readU32(view, 4, "CRX header");
    if (version === 3) {
        if (bytes.length < 12) {
            throw new CrxError("invalid-crx", "truncated CRX3 header");
        }
        const declaredHeaderLength = readU32(view, 8, "CRX3 header");
        const zipOffset = 12 + declaredHeaderLength;
        if (zipOffset > bytes.length) {
            throw new CrxError("invalid-crx", "CRX3 header extends beyond end of data");
        }
        return { version, zipOffset, headerLength: zipOffset };
    }
    if (version === 2) {
        if (bytes.length < 16) {
            throw new CrxError("invalid-crx", "truncated CRX2 header");
        }
        const publicKeyLength = readU32(view, 8, "CRX2 header");
        const signatureLength = readU32(view, 12, "CRX2 header");
        const zipOffset = 16 + publicKeyLength + signatureLength;
        if (zipOffset > bytes.length) {
            throw new CrxError("invalid-crx", "CRX2 header extends beyond end of data");
        }
        return { version, zipOffset, headerLength: zipOffset };
    }
    throw new CrxError("invalid-crx", `unsupported CRX version ${version}`);
}

export function detectExtensionPackageKind(bytes: Uint8Array): ExtensionPackageKind | null {
    try {
        if (!(bytes instanceof Uint8Array) || bytes.length < 4) {
            return null;
        }
        if (bytes[0] === 0x43 && bytes[1] === 0x72 && bytes[2] === 0x32 && bytes[3] === 0x34) {
            return "crx";
        }
        if (
            bytes[0] === 0x50 && // P
            bytes[1] === 0x4b && // K
            ((bytes[2] === 0x03 && bytes[3] === 0x04) || // local file header
                (bytes[2] === 0x05 && bytes[3] === 0x06)) // empty zip (EOCD only)
        ) {
            return "zip";
        }
        return null;
    } catch {
        return null;
    }
}

/** Minimal structural shapes so this file needs no DOM stream typings. */
interface ByteReaderLike {
    read(): Promise<{ done: boolean; value?: unknown }>;
    releaseLock?: () => void;
}

interface ByteReadableStreamLike {
    getReader(): ByteReaderLike;
}

interface ByteTransformStreamLike {
    readable: ByteReadableStreamLike;
}

type DecompressionStreamCtor = new (format: string) => ByteTransformStreamLike;

interface ByteStreamControllerLike {
    enqueue(chunk: Uint8Array): void;
    close(): void;
}

interface ByteReadableStreamCtorLike {
    new (source: {
        start(controller: ByteStreamControllerLike): void;
    }): {
        pipeThrough(transform: ByteTransformStreamLike): ByteReadableStreamLike;
    };
}

export async function defaultInflate(data: Uint8Array): Promise<Uint8Array> {
    assertBytes(data, "inflate input");
    const globals = globalThis as unknown as {
        DecompressionStream?: unknown;
        ReadableStream?: unknown;
    };
    const DecompressionStreamCtor = globals.DecompressionStream;
    if (typeof DecompressionStreamCtor !== "function") {
        throw new CrxError("unsupported-zip", "no inflate implementation available");
    }
    const ReadableStreamCtor = globals.ReadableStream;
    if (typeof ReadableStreamCtor !== "function") {
        throw new CrxError("unsupported-zip", "no inflate implementation available");
    }
    try {
        const decompressor = new (DecompressionStreamCtor as DecompressionStreamCtor)(
            "deflate-raw"
        );
        const input = new (ReadableStreamCtor as ByteReadableStreamCtorLike)({
            start(controller) {
                if (data.byteLength > 0) {
                    controller.enqueue(data);
                }
                controller.close();
            }
        });
        const reader = input.pipeThrough(decompressor).getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                if (value === undefined) {
                    continue;
                }
                let chunk: Uint8Array;
                if (value instanceof Uint8Array) {
                    chunk = value;
                } else if (ArrayBuffer.isView(value)) {
                    chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
                } else if (value instanceof ArrayBuffer) {
                    chunk = new Uint8Array(value);
                } else {
                    throw new Error("inflate produced a non-binary chunk");
                }
                if (chunk.byteLength > 0) {
                    chunks.push(chunk);
                    total += chunk.byteLength;
                }
            }
        } finally {
            try {
                reader.releaseLock?.();
            } catch {
                // Releasing the lock is best-effort cleanup only.
            }
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return out;
    } catch (error) {
        if (error instanceof CrxError) {
            throw error;
        }
        throw new CrxError("unsupported-zip", `inflate failed: ${errorMessage(error)}`);
    }
}

function findEocd(zip: Uint8Array, view: DataView): number {
    if (zip.length < EOCD_MIN_LENGTH) {
        throw new CrxError("invalid-crx", "truncated zip: end of central directory not found");
    }
    const minPos = Math.max(0, zip.length - EOCD_MIN_LENGTH - MAX_ZIP_COMMENT);
    for (let pos = zip.length - EOCD_MIN_LENGTH; pos >= minPos; pos -= 1) {
        if (
            zip[pos] !== 0x50 ||
            zip[pos + 1] !== 0x4b ||
            zip[pos + 2] !== 0x05 ||
            zip[pos + 3] !== 0x06
        ) {
            continue;
        }
        const commentLength = readU16(view, pos + 20, "zip end of central directory");
        if (pos + EOCD_MIN_LENGTH + commentLength === zip.length) {
            return pos;
        }
    }
    throw new CrxError("invalid-crx", "zip end of central directory not found");
}

async function unzipZipCore(
    zip: Uint8Array,
    opts?: UnzipArchiveOptions
): Promise<CrxEntry[]> {
    const inflate = opts?.inflate ?? defaultInflate;
    const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const maxEntryBytes = opts?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    const maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

    const view = viewOf(zip);

    const eocdPos = findEocd(zip, view);
    const totalEntries = readU16(view, eocdPos + 10, "zip end of central directory");
    const centralDirSize = readU32(view, eocdPos + 12, "zip end of central directory");
    const centralDirOffset = readU32(view, eocdPos + 16, "zip end of central directory");
    if (
        totalEntries === 0xffff ||
        centralDirSize === 0xffffffff ||
        centralDirOffset === 0xffffffff
    ) {
        throw new CrxError("unsupported-zip", "zip64 not supported");
    }
    const centralDirEnd = centralDirOffset + centralDirSize;
    if (centralDirEnd > eocdPos) {
        throw new CrxError(
            "invalid-crx",
            "truncated zip: central directory extends beyond end of central directory"
        );
    }

    const entries: CrxEntry[] = [];
    const seen = new Set<string>();
    let fileCount = 0;
    let totalBytes = 0;
    let pos = centralDirOffset;

    for (let i = 0; i < totalEntries; i += 1) {
        if (pos + 46 > centralDirEnd) {
            throw new CrxError("invalid-crx", "truncated zip: central directory entry");
        }
        if (readU32(view, pos, "zip central directory") !== CENTRAL_HEADER_SIG) {
            throw new CrxError("invalid-crx", "invalid zip: bad central directory signature");
        }
        const flags = readU16(view, pos + 8, "zip central directory");
        const method = readU16(view, pos + 10, "zip central directory");
        const compressedSize = readU32(view, pos + 20, "zip central directory");
        const uncompressedSize = readU32(view, pos + 24, "zip central directory");
        const nameLen = readU16(view, pos + 28, "zip central directory");
        const extraLen = readU16(view, pos + 30, "zip central directory");
        const commentLen = readU16(view, pos + 32, "zip central directory");
        const localHeaderOffset = readU32(view, pos + 42, "zip central directory");
        if (
            compressedSize === 0xffffffff ||
            uncompressedSize === 0xffffffff ||
            localHeaderOffset === 0xffffffff
        ) {
            throw new CrxError("unsupported-zip", "zip64 not supported");
        }
        const nameStart = pos + 46;
        const nameEnd = nameStart + nameLen;
        const entryEnd = nameEnd + extraLen + commentLen;
        if (entryEnd > centralDirEnd) {
            throw new CrxError("invalid-crx", "truncated zip: central directory entry name");
        }
        const nextPos = entryEnd;
        const rawName = utf8Decoder.decode(zip.subarray(nameStart, nameEnd));

        // Normalize: backslashes become slashes, leading "./" is stripped
        // repeatedly, and empty / "." segments collapse away. Directory
        // entries (trailing slash) and empty names are skipped before the
        // security checks below.
        const slashName = rawName.replace(/\\/g, "/");
        const isDirectory = slashName.endsWith("/");
        let stripped = slashName;
        while (stripped.startsWith("./")) {
            stripped = stripped.slice(2);
        }
        const segments = stripped.split("/").filter((segment) => segment !== "" && segment !== ".");
        const normalized = segments.join("/");
        if (isDirectory || normalized === "") {
            pos = nextPos;
            continue;
        }

        if (
            rawName.startsWith("/") ||
            rawName.startsWith("\\") ||
            /^[a-zA-Z]:/.test(rawName) ||
            /^[a-zA-Z]:/.test(normalized) ||
            rawName.includes("\0") ||
            segments.includes("..")
        ) {
            throw new CrxError("invalid-crx", `unsafe entry path: ${shortenPath(rawName)}`);
        }

        if ((flags & 0x0001) !== 0) {
            throw new CrxError(
                "unsupported-zip",
                `encrypted zip entry not supported: ${shortenPath(normalized)}`
            );
        }
        if (method !== 0 && method !== 8) {
            throw new CrxError(
                "unsupported-zip",
                `unsupported compression method ${method} for entry: ${shortenPath(normalized)}`
            );
        }

        if (seen.has(normalized)) {
            throw new CrxError("duplicate-entry", `duplicate entry: ${shortenPath(normalized)}`);
        }
        seen.add(normalized);

        fileCount += 1;
        if (fileCount > maxEntries) {
            throw new CrxError("too-many-entries", `too many entries (max ${maxEntries})`);
        }
        if (uncompressedSize > maxEntryBytes) {
            throw new CrxError(
                "entry-too-large",
                `entry too large: ${shortenPath(normalized)} (${uncompressedSize} bytes exceeds ${maxEntryBytes})`
            );
        }
        if (totalBytes + uncompressedSize > maxTotalBytes) {
            throw new CrxError(
                "entry-too-large",
                `entry too large: ${shortenPath(normalized)} (cumulative size exceeds ${maxTotalBytes})`
            );
        }
        totalBytes += uncompressedSize;

        if (localHeaderOffset + 30 > zip.length) {
            throw new CrxError(
                "invalid-crx",
                `truncated zip: local file header for ${shortenPath(normalized)}`
            );
        }
        if (readU32(view, localHeaderOffset, "zip local file header") !== LOCAL_HEADER_SIG) {
            throw new CrxError(
                "invalid-crx",
                `invalid zip: bad local file header signature for ${shortenPath(normalized)}`
            );
        }
        const localNameLen = readU16(view, localHeaderOffset + 26, "zip local file header");
        const localExtraLen = readU16(view, localHeaderOffset + 28, "zip local file header");
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataStart > zip.length || dataEnd > zip.length) {
            throw new CrxError(
                "invalid-crx",
                `truncated zip: entry data for ${shortenPath(normalized)}`
            );
        }
        const compressedData = zip.subarray(dataStart, dataEnd);

        let data: Uint8Array;
        if (method === 0) {
            if (compressedData.length !== uncompressedSize) {
                throw new CrxError(
                    "invalid-crx",
                    `zip entry size mismatch: ${shortenPath(normalized)}`
                );
            }
            data = Uint8Array.from(compressedData);
        } else if (uncompressedSize === 0 && compressedSize === 0) {
            data = new Uint8Array(0);
        } else if (compressedSize === 0) {
            throw new CrxError(
                "invalid-crx",
                `zip entry size mismatch: ${shortenPath(normalized)}`
            );
        } else {
            let inflated: Uint8Array;
            try {
                inflated = await inflate(compressedData);
            } catch (error) {
                if (error instanceof CrxError) {
                    throw error;
                }
                throw new CrxError(
                    "unsupported-zip",
                    `failed to inflate entry ${shortenPath(normalized)}: ${errorMessage(error)}`
                );
            }
            if (!(inflated instanceof Uint8Array)) {
                throw new CrxError(
                    "unsupported-zip",
                    `inflate did not return a Uint8Array for entry ${shortenPath(normalized)}`
                );
            }
            if (inflated.length !== uncompressedSize) {
                throw new CrxError(
                    "invalid-crx",
                    `zip entry size mismatch: ${shortenPath(normalized)}`
                );
            }
            data = Uint8Array.from(inflated);
        }

        entries.push({ name: normalized, data });
        pos = nextPos;
    }

    return entries;
}

export async function unzipZipArchive(
    bytes: Uint8Array,
    opts?: {
        inflate?: InflateFn;
        maxEntries?: number;
        maxEntryBytes?: number;
        maxTotalBytes?: number;
    }
): Promise<CrxEntry[]> {
    try {
        assertBytes(bytes, "zip data");
        return await unzipZipCore(bytes, opts);
    } catch (error) {
        if (error instanceof CrxError) {
            throw error;
        }
        if (error instanceof RangeError) {
            throw new CrxError("invalid-crx", `invalid zip data: ${errorMessage(error)}`);
        }
        throw error;
    }
}

export async function unzipCrx(
    bytes: Uint8Array,
    opts?: {
        inflate?: InflateFn;
        maxEntries?: number;
        maxEntryBytes?: number;
        maxTotalBytes?: number;
    }
): Promise<CrxEntry[]> {
    try {
        assertBytes(bytes, "crx data");
        const { zipOffset } = parseCrxHeader(bytes);
        return await unzipZipCore(bytes.subarray(zipOffset), opts);
    } catch (error) {
        if (error instanceof CrxError) {
            throw error;
        }
        if (error instanceof RangeError) {
            throw new CrxError("invalid-crx", `invalid crx/zip data: ${errorMessage(error)}`);
        }
        throw error;
    }
}

export async function unzipExtensionPackage(
    bytes: Uint8Array,
    opts?: {
        inflate?: InflateFn;
        maxEntries?: number;
        maxEntryBytes?: number;
        maxTotalBytes?: number;
    }
): Promise<CrxEntry[]> {
    const kind = detectExtensionPackageKind(bytes);
    if (kind === "crx") {
        return unzipCrx(bytes, opts);
    }
    if (kind === "zip") {
        return unzipZipArchive(bytes, opts);
    }
    throw new CrxError(
        "invalid-crx",
        "invalid extension package: unrecognized kind, expected CRX (Cr24) or ZIP (PK) archive"
    );
}
