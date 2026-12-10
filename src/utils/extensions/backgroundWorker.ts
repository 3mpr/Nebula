import { backgroundShimSource } from "./backgroundShim";
import type { ExtensionI18n, ExtensionResources } from "./backgroundShim";
import { getExtensionFileText } from "./store";
import { EXT_MESSAGE_NS, isExtMessage, makeExtMessage } from "./messaging";
import type { InstalledExtension } from "./types";

export interface BackgroundWorkerHandle {
    extId: string;
    worker: Worker;
    post: (payload: unknown) => void;
    postMessage?: (payload: unknown) => void;
    terminate: () => void;
    onMessage: (cb: (msg: any) => void) => void;
    onDead?: (err?: unknown) => void;
}

type RuntimeLike = {
    onMessage: (extId: string, msg: any, reply: (r: any) => void) => void;
};

type NotifyRuntime = (msg: any, reply: (r: any) => void) => void;
type ReadFileText = (extId: string, path: string) => Promise<string | null>;
type FetchText = (path: string) => Promise<string | null>;

const LOADED_FOOTER = "\n;globalThis.postMessage({kind:'__loaded'});\n";
const LOAD_TIMEOUT_MS = 15000;

function firstNonEmptyString(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === "string" && value.length > 0) return value;
    }
    return "";
}

function firstFunction(...values: unknown[]): ((...args: any[]) => any) | undefined {
    for (const value of values) {
        if (typeof value === "function") return value as (...args: any[]) => any;
    }
    return undefined;
}

function errorText(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    try {
        return String(error);
    } catch {
        return "unknown error";
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeDecode(text: string): string {
    try {
        return decodeURIComponent(text);
    } catch {
        return text;
    }
}

function normalizePosixPath(path: unknown): string {
    const clean = safeDecode(String(path ?? "")).split(/[?#]/)[0] ?? "";
    const out: string[] = [];
    for (const part of clean.split("/")) {
        if (part === "" || part === ".") continue;
        if (part === "..") {
            out.pop();
            continue;
        }
        out.push(part);
    }
    return out.join("/");
}

function dirnamePosix(path: string): string {
    const normalized = normalizePosixPath(path);
    const idx = normalized.lastIndexOf("/");
    return idx > 0 ? normalized.slice(0, idx) : "";
}

function resolvePosixPath(baseDir: string, rel: string): string {
    const cleanRel = String(rel ?? "");
    if (cleanRel.startsWith("/")) return normalizePosixPath(cleanRel);
    if (!baseDir) return normalizePosixPath(cleanRel);
    return normalizePosixPath(`${baseDir}/${cleanRel}`);
}

function skipQuoted(source: string, start: number, quote: string): number {
    let i = start + 1;
    while (i < source.length) {
        const ch = source[i];
        if (ch === "\\") {
            i += 2;
            continue;
        }
        if (ch === quote) return i + 1;
        i += 1;
    }
    return source.length;
}

function skipTemplate(source: string, start: number): number {
    let i = start + 1;
    while (i < source.length) {
        const ch = source[i];
        if (ch === "\\") {
            i += 2;
            continue;
        }
        if (ch === "`") return i + 1;
        i += 1;
    }
    return source.length;
}

function skipLineComment(source: string, start: number): number {
    const idx = source.indexOf("\n", start + 2);
    return idx === -1 ? source.length : idx;
}

function skipBlockComment(source: string, start: number): number {
    const idx = source.indexOf("*/", start + 2);
    return idx === -1 ? source.length : idx + 2;
}

function skipWhitespaceAndComments(source: string, start: number): number {
    let i = start;
    for (;;) {
        while (i < source.length && /\s/.test(source[i]!)) i += 1;
        if (source.startsWith("//", i)) {
            i = skipLineComment(source, i);
            continue;
        }
        if (source.startsWith("/*", i)) {
            i = skipBlockComment(source, i);
            continue;
        }
        return i;
    }
}

function findMatchingParen(source: string, openIndex: number): number {
    let depth = 0;
    let i = openIndex;
    while (i < source.length) {
        const ch = source[i]!;
        if (ch === "/" && source[i + 1] === "/") {
            i = skipLineComment(source, i);
            continue;
        }
        if (ch === "/" && source[i + 1] === "*") {
            i = skipBlockComment(source, i);
            continue;
        }
        if (ch === "'" || ch === '"') {
            i = skipQuoted(source, i, ch);
            continue;
        }
        if (ch === "`") {
            i = skipTemplate(source, i);
            continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
            depth -= 1;
            if (depth === 0) return i;
        }
        i += 1;
    }
    return -1;
}

interface CallSite {
    start: number;
    end: number;
    argsText: string;
}

function findImportScriptsCalls(source: string): CallSite[] {
    const sites: CallSite[] = [];
    let i = 0;
    while (i < source.length) {
        const ch = source[i]!;
        if (ch === "/" && source[i + 1] === "/") {
            i = skipLineComment(source, i);
            continue;
        }
        if (ch === "/" && source[i + 1] === "*") {
            i = skipBlockComment(source, i);
            continue;
        }
        if (ch === "'" || ch === '"') {
            i = skipQuoted(source, i, ch);
            continue;
        }
        if (ch === "`") {
            i = skipTemplate(source, i);
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < source.length && /[A-Za-z0-9_$]/.test(source[i]!)) i += 1;
            const word = source.slice(start, i);
            if (word === "importScripts") {
                const open = skipWhitespaceAndComments(source, i);
                if (source[open] === "(") {
                    const close = findMatchingParen(source, open);
                    if (close !== -1) {
                        let effectiveStart = start;
                        const before = source.slice(0, start);
                        if (before.endsWith("globalThis.")) effectiveStart = start - "globalThis.".length;
                        else if (before.endsWith("self.")) effectiveStart = start - "self.".length;
                        else if (before.endsWith("this.")) effectiveStart = start - "this.".length;
                        sites.push({
                            start: effectiveStart,
                            end: close + 1,
                            argsText: source.slice(open + 1, close)
                        });
                        i = close + 1;
                        continue;
                    }
                }
            }
            continue;
        }
        i += 1;
    }
    return sites;
}

function splitTopLevelArgs(argsText: string): string[] {
    if (!argsText.trim()) return [];
    const args: string[] = [];
    let depth = 0;
    let quote = "";
    let current = "";
    for (let i = 0; i < argsText.length; i += 1) {
        const ch = argsText[i]!;
        if (quote) {
            current += ch;
            if (ch === "\\" && i + 1 < argsText.length) {
                current += argsText[i + 1];
                i += 1;
            } else if (ch === quote) {
                quote = "";
            }
            continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === "(" || ch === "[" || ch === "{") depth += 1;
        else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
        if (ch === "," && depth === 0) {
            args.push(current);
            current = "";
            continue;
        }
        current += ch;
    }
    args.push(current);
    return args;
}

function decodeStringLiteralContent(inner: string): string {
    let result = "";
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i]!;
        if (ch !== "\\") {
            result += ch;
            continue;
        }
        const next = inner[i + 1];
        if (next === undefined) {
            result += "\\";
            break;
        }
        i += 1;
        switch (next) {
            case "n":
                result += "\n";
                break;
            case "r":
                result += "\r";
                break;
            case "t":
                result += "\t";
                break;
            case "b":
                result += "\b";
                break;
            case "f":
                result += "\f";
                break;
            case "v":
                result += "\v";
                break;
            case "0":
                result += "\0";
                break;
            case "\n":
                break;
            case "x": {
                const hex = inner.slice(i + 1, i + 3);
                if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                    result += String.fromCharCode(parseInt(hex, 16));
                    i += 2;
                } else result += "x";
                break;
            }
            case "u": {
                if (inner[i + 1] === "{") {
                    const close = inner.indexOf("}", i + 2);
                    if (close !== -1) {
                        const code = parseInt(inner.slice(i + 2, close), 16);
                        if (Number.isFinite(code)) result += String.fromCodePoint(code);
                        i = close;
                    } else result += "u";
                } else {
                    const hex = inner.slice(i + 1, i + 5);
                    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                        result += String.fromCharCode(parseInt(hex, 16));
                        i += 4;
                    } else result += "u";
                }
                break;
            }
            default:
                result += next;
                break;
        }
    }
    return result;
}

function parseStringLiteralArg(argText: string): string | null {
    const trimmed = argText.trim();
    const single = /^'((?:\\.|[^'\\])*)'$/s.exec(trimmed);
    if (single) return decodeStringLiteralContent(single[1]!);
    const double = /^"((?:\\.|[^"\\])*)"$/s.exec(trimmed);
    if (double) return decodeStringLiteralContent(double[1]!);
    return null;
}

function resolveImportSpec(spec: string, currentPath: string, extId: string): string {
    const prefix = `chrome-extension://${extId}/`;
    if (spec.startsWith(prefix)) return normalizePosixPath(spec.slice(prefix.length));
    if (spec.startsWith("/")) return normalizePosixPath(spec);
    return resolvePosixPath(dirnamePosix(currentPath), spec);
}

async function inlineClassicImportScripts(
    source: string,
    currentPath: string,
    extId: string,
    fetchText: FetchText,
    stack: string[],
    depth: number
): Promise<string> {
    const sites = findImportScriptsCalls(source);
    if (sites.length === 0) return source;
    let result = "";
    let last = 0;
    for (const site of sites) {
        const args = splitTopLevelArgs(site.argsText).map((arg) => arg.trim());
        if (args.length === 0) {
            throw new Error(`importScripts in ${currentPath} requires a string-literal argument`);
        }
        const replacements: string[] = [];
        for (const argText of args) {
            const literal = parseStringLiteralArg(argText);
            if (literal === null) {
                throw new Error(
                    `importScripts in ${currentPath} must use a string literal, got: ${argText.trim()}`
                );
            }
            const resolved = resolveImportSpec(literal, currentPath, extId);
            if (depth >= 10) {
                replacements.push(`/* importScripts depth limit reached for ${resolved} in ${currentPath} */\n`);
                continue;
            }
            if (stack.includes(resolved)) {
                replacements.push(`/* importScripts cycle skipped: ${resolved} in ${currentPath} */\n`);
                continue;
            }
            const text = await fetchText(resolved);
            if (typeof text !== "string") {
                throw new Error(
                    `importScripts failed to load "${resolved}" referenced from ${currentPath}`
                );
            }
            const processed = await inlineClassicImportScripts(
                text,
                resolved,
                extId,
                fetchText,
                [...stack, resolved],
                depth + 1
            );
            replacements.push(processed + `\n;//# sourceURL=chrome-extension://${extId}/${resolved}\n`);
        }
        result += source.slice(last, site.start);
        result += replacements.join("\n");
        last = site.end;
    }
    result += source.slice(last);
    return result;
}

interface ModuleSpecifierMatch {
    spec: string;
    start: number;
    end: number;
    resolved?: string;
}

function collectModuleSpecifiers(source: string): ModuleSpecifierMatch[] {
    const matches: ModuleSpecifierMatch[] = [];
    const patterns: RegExp[] = [
        /\bimport\s*\(\s*(['"])([^'"]+?)\1\s*\)/g,
        /\b(?:import|export)\s*(?:[^'"();]*?\bfrom\s*)?(['"])([^'"]+?)\1/g
    ];
    for (const pattern of patterns) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(source)) !== null) {
            const quote = match[1]!;
            const spec = match[2]!;
            const quoteIndex = match[0].indexOf(quote);
            if (quoteIndex === -1) continue;
            const start = match.index + quoteIndex;
            matches.push({ spec, start, end: start + spec.length + 2 });
        }
    }
    matches.sort((a, b) => a.start - b.start);
    const deduped: ModuleSpecifierMatch[] = [];
    let lastEnd = -1;
    for (const match of matches) {
        if (match.start < lastEnd) continue;
        deduped.push(match);
        lastEnd = match.end;
    }
    return deduped;
}

function classifyModuleSpecifier(spec: string, currentPath: string, extId: string): string | null {
    const prefix = `chrome-extension://${extId}/`;
    if (spec.startsWith(prefix)) return normalizePosixPath(spec.slice(prefix.length));
    if (spec.startsWith("//")) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec)) return null;
    const pathPart = spec.split(/[?#]/)[0] ?? "";
    if (
        pathPart.startsWith("./") ||
        pathPart.startsWith("../") ||
        pathPart === "." ||
        pathPart === ".." ||
        pathPart.startsWith("/")
    ) {
        return resolveImportSpec(pathPart, currentPath, extId);
    }
    if (/\.(?:mjs|cjs|js|ts|tsx|jsx)$/i.test(pathPart)) {
        return resolvePosixPath(dirnamePosix(currentPath), pathPart);
    }
    return null;
}

async function buildModuleWorkerBlobs(
    entrySource: string,
    entryPath: string,
    extId: string,
    shimSource: string,
    fetchText: FetchText,
    objectUrls: string[]
): Promise<string> {
    const sources = new Map<string, string>();
    const depsByPath = new Map<string, ModuleSpecifierMatch[]>();
    sources.set(entryPath, entrySource);
    const queue: string[] = [entryPath];
    for (let qi = 0; qi < queue.length; qi += 1) {
        const currentPath = queue[qi]!;
        const currentSource = sources.get(currentPath);
        if (typeof currentSource !== "string") continue;
        const matches = collectModuleSpecifiers(currentSource);
        for (const match of matches) {
            const resolved = classifyModuleSpecifier(match.spec, currentPath, extId);
            if (!resolved) continue;
            match.resolved = resolved;
            if (!sources.has(resolved)) {
                const text = await fetchText(resolved);
                if (typeof text !== "string") {
                    throw new Error(
                        `Failed to load module "${match.spec}" (${resolved}) imported from ${currentPath}`
                    );
                }
                sources.set(resolved, text);
                queue.push(resolved);
            }
        }
        depsByPath.set(currentPath, matches);
    }

    const shimUrl = URL.createObjectURL(new Blob([shimSource], { type: "text/javascript" }));
    objectUrls.push(shimUrl);
    const urlsByPath = new Map<string, string>();
    const state = new Map<string, "visiting" | "done">();

    const ensure = (path: string): string | null => {
        const existing = urlsByPath.get(path);
        if (existing) return existing;
        if (state.get(path) === "visiting") return null;
        const sourceText = sources.get(path);
        if (typeof sourceText !== "string") return null;
        state.set(path, "visiting");
        const matches = depsByPath.get(path) ?? [];
        const seenDeps = new Set<string>();
        for (const match of matches) {
            if (!match.resolved || seenDeps.has(match.resolved)) continue;
            seenDeps.add(match.resolved);
            ensure(match.resolved);
        }
        let rewritten = sourceText;
        const rewriteMatches = matches
            .filter((m) => m.resolved && urlsByPath.has(m.resolved))
            .sort((a, b) => b.start - a.start);
        for (const match of rewriteMatches) {
            const url = urlsByPath.get(match.resolved!);
            if (!url) continue;
            rewritten =
                rewritten.slice(0, match.start) + JSON.stringify(url) + rewritten.slice(match.end);
        }
        const isEntry = path === entryPath;
        const content =
            (isEntry ? `import ${JSON.stringify(shimUrl)};\n` : "") +
            rewritten +
            `\n//# sourceURL=chrome-extension://${extId}/${path}\n` +
            (isEntry ? LOADED_FOOTER : "");
        const url = URL.createObjectURL(new Blob([content], { type: "text/javascript" }));
        objectUrls.push(url);
        urlsByPath.set(path, url);
        state.set(path, "done");
        return url;
    };

    const entryUrl = ensure(entryPath);
    if (!entryUrl) throw new Error(`Failed to build module worker entry for ${extId}: ${entryPath}`);
    return entryUrl;
}

/**
 * Start an extension's MV3 background service worker inside a Web Worker.
 *
 * The worker script is a Blob built from the chrome.* shim
 * (`backgroundShimSource`) followed by the extension's service-worker file
 * (read through the extension store). Messages the shim posts back across
 * the `superfission-ext` bridge are forwarded to `runtime.onMessage`, whose
 * reply callback posts the response straight back into the worker.
 *
 * Returns `null` when the extension declares no `background.service_worker`.
 * Otherwise the returned promise resolves only after the worker posts its
 * internal `__loaded` marker (15s timeout) and rejects when the worker
 * errors before that marker.
 *
 * The extension host also calls this with a single options object
 * (`{ extId, serviceWorkerPath, source, getFileText, onMessage, ... }`), so
 * that shape — and a positional `(extId, source, onMessage)` form — are
 * accepted alongside the primary `(ext, runtime)` signature.
 */
export async function startBackgroundWorker(
    ext: InstalledExtension,
    runtime: RuntimeLike,
    ...rest: unknown[]
): Promise<BackgroundWorkerHandle | null> {
    const extAny: any = ext as any;
    const runtimeAny: any = runtime as any;
    const restFn = firstFunction(...rest);

    let extId = "";
    let serviceWorkerPath = "";
    let inlineSource: string | undefined;
    let readFileText: ReadFileText | undefined;
    let notifyRuntime: NotifyRuntime | undefined;

    if (typeof extAny === "string") {
        // Positional form: startBackgroundWorker(extId, source, onMessage).
        extId = extAny;
        if (typeof runtimeAny === "string") inlineSource = runtimeAny;
        const runtimeFn = firstFunction(runtimeAny?.onMessage, runtimeAny?.onmessage);
        if (runtimeFn) {
            notifyRuntime = (msg, reply) => runtimeFn(extId, msg, reply);
        } else {
            const positionalFn = firstFunction(runtimeAny, restFn);
            if (positionalFn) notifyRuntime = (msg, reply) => positionalFn(msg, reply);
        }
    } else if (extAny && typeof extAny === "object") {
        extId = firstNonEmptyString(
            extAny.id,
            extAny.extId,
            extAny.extensionId,
            extAny.extension?.id,
            extAny.record?.id
        );
        serviceWorkerPath = firstNonEmptyString(
            extAny.manifest?.background?.service_worker,
            extAny.background?.service_worker,
            extAny.manifest?.background?.serviceWorker,
            extAny.serviceWorkerPath,
            extAny.serviceWorker,
            extAny.extension?.manifest?.background?.service_worker,
            extAny.record?.manifest?.background?.service_worker,
            extAny.manifest?.service_worker
        );
        if (typeof extAny.source === "string") inlineSource = extAny.source;
        else if (typeof extAny.code === "string") inlineSource = extAny.code;

        const runtimeFn = firstFunction(runtimeAny?.onMessage, runtimeAny?.onmessage);
        const optionsFn = firstFunction(extAny.onMessage, extAny.onmessage);
        if (runtimeAny && typeof runtimeAny === "object" && runtimeFn) {
            // Primary signature: runtime.onMessage(extId, msg, reply).
            notifyRuntime = (msg, reply) => runtimeFn(extId, msg, reply);
        } else if (typeof runtimeAny === "function") {
            notifyRuntime = (msg, reply) => runtimeAny(extId, msg, reply);
        } else if (optionsFn) {
            // Extension host options: onMessage(msg, reply).
            notifyRuntime = (msg, reply) => optionsFn(msg, reply);
        } else if (restFn) {
            notifyRuntime = (msg, reply) => restFn(msg, reply);
        }
    } else {
        return null;
    }

    // Flattened candidate objects for the optional host-supplied fields.
    const candidateObjects: any[] = [];
    for (const candidate of [extAny, runtimeAny, ...rest]) {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
        candidateObjects.push(candidate);
        if (candidate.extension && typeof candidate.extension === "object") {
            candidateObjects.push(candidate.extension);
        }
        if (candidate.record && typeof candidate.record === "object") {
            candidateObjects.push(candidate.record);
        }
    }
    const pickFirstValue = (getter: (obj: any) => unknown): unknown => {
        for (const obj of candidateObjects) {
            try {
                const value = getter(obj);
                if (value !== undefined && value !== null && value !== "") return value;
            } catch {
                // Ignore throwing getters on host-supplied objects.
            }
        }
        return undefined;
    };

    if (!serviceWorkerPath) {
        const pickedPath = pickFirstValue((obj) => obj.serviceWorkerPath ?? obj.serviceWorker);
        if (typeof pickedPath === "string") serviceWorkerPath = pickedPath;
    }
    if (!inlineSource) {
        const pickedSource = pickFirstValue((obj) =>
            typeof obj.source === "string" ? obj.source : typeof obj.code === "string" ? obj.code : undefined
        );
        if (typeof pickedSource === "string") inlineSource = pickedSource;
    }
    {
        const readFn = firstFunction(
            ...candidateObjects.map((obj) =>
                firstFunction(obj.getExtensionFileText, obj.getFileText, obj.readFile, obj.getFile)
            )
        );
        if (readFn) readFileText = readFn as ReadFileText;
    }

    const typeValue =
        pickFirstValue((obj) => obj.manifest?.background?.type) ??
        pickFirstValue((obj) => obj.background?.type) ??
        pickFirstValue((obj) => obj.type) ??
        pickFirstValue((obj) => obj.workerType);
    const workerType = typeof typeValue === "string" && typeValue ? typeValue : undefined;
    let isModuleFlag: boolean | undefined;
    for (const obj of candidateObjects) {
        if (typeof obj.isModule === "boolean") {
            isModuleFlag = obj.isModule;
            break;
        }
        if (typeof obj.module === "boolean") {
            isModuleFlag = obj.module;
            break;
        }
    }
    const isModule = workerType === "module" || isModuleFlag === true;

    let manifestOpt: unknown;
    for (const obj of candidateObjects) {
        if (isRecord(obj.manifest)) {
            manifestOpt = obj.manifest;
            break;
        }
        if (isRecord(obj) && typeof obj.manifest_version !== "undefined") {
            manifestOpt = obj;
            break;
        }
    }

    let resourcesOpt: ExtensionResources | undefined;
    for (const obj of candidateObjects) {
        if (!isRecord(obj.resources)) continue;
        const filtered: ExtensionResources = {};
        for (const [key, value] of Object.entries(obj.resources)) {
            if (typeof value === "string") filtered[key] = value;
        }
        resourcesOpt = filtered;
        break;
    }

    let i18nOpt: ExtensionI18n | undefined;
    for (const obj of candidateObjects) {
        if (!isRecord(obj.i18n)) continue;
        const candidate = obj.i18n as any;
        if (!isRecord(candidate.messages) && typeof candidate.uiLanguage !== "string") continue;
        i18nOpt = {
            messages: isRecord(candidate.messages)
                ? (candidate.messages as ExtensionI18n["messages"])
                : {},
            uiLanguage: typeof candidate.uiLanguage === "string" ? candidate.uiLanguage : "en"
        };
        break;
    }

    let onDeadOpt: ((err?: unknown) => void) | undefined;
    for (const obj of candidateObjects) {
        if (typeof obj.onDead === "function") {
            onDeadOpt = obj.onDead as (err?: unknown) => void;
            break;
        }
    }

    if (!serviceWorkerPath && inlineSource === undefined) return null;
    if (!extId) {
        console.error("[extensions] Cannot start background worker without an extension id.");
        return null;
    }

    const fetchText: FetchText = async (rawPath: string): Promise<string | null> => {
        const normalized = normalizePosixPath(rawPath);
        const candidates = Array.from(
            new Set([rawPath, normalized, `./${normalized}`, `/${normalized}`].filter(Boolean))
        );
        for (const candidate of candidates) {
            try {
                const text = readFileText
                    ? await readFileText(extId, candidate)
                    : await getExtensionFileText(extId, candidate);
                if (typeof text === "string") return text;
            } catch {
                // Try the next candidate spelling.
            }
        }
        return null;
    };

    let fileContent: string | null | undefined = inlineSource;
    if (fileContent === undefined) {
        try {
            fileContent = readFileText
                ? await readFileText(extId, serviceWorkerPath)
                : await getExtensionFileText(extId, serviceWorkerPath);
            if (typeof fileContent !== "string") fileContent = await fetchText(serviceWorkerPath);
        } catch (error) {
            console.error(
                `[extensions] Failed to load background worker "${serviceWorkerPath}" for ${extId}: ${errorText(error)}`
            );
            return null;
        }
    }
    if (typeof fileContent !== "string") {
        console.error(
            `[extensions] Background worker file not found for ${extId}: ${serviceWorkerPath}`
        );
        return null;
    }

    const entryPath = normalizePosixPath(serviceWorkerPath) || "background.js";
    const swDir = dirnamePosix(entryPath);
    const objectUrls: string[] = [];
    const revokeObjectUrls = (): void => {
        for (const url of objectUrls.splice(0)) {
            if (typeof URL.revokeObjectURL === "function") {
                try {
                    URL.revokeObjectURL(url);
                } catch {
                    // Best effort; the worker itself is already terminated.
                }
            }
        }
    };

    let worker: Worker;
    try {
        const shim = backgroundShimSource(extId, manifestOpt, i18nOpt, resourcesOpt, swDir);
        if (isModule) {
            const entryUrl = await buildModuleWorkerBlobs(
                fileContent,
                entryPath,
                extId,
                shim,
                fetchText,
                objectUrls
            );
            worker = new Worker(entryUrl, { type: "module" });
        } else {
            const inlined = await inlineClassicImportScripts(
                fileContent,
                entryPath,
                extId,
                fetchText,
                [entryPath],
                0
            );
            const blob = new Blob([`${shim}\n${inlined}${LOADED_FOOTER}`], {
                type: "text/javascript"
            });
            const objectUrl = URL.createObjectURL(blob);
            objectUrls.push(objectUrl);
            worker = new Worker(objectUrl, workerType === "module" ? { type: "module" } : undefined);
        }
    } catch (error) {
        console.error(
            `[extensions] Failed to start background worker for ${extId}: ${errorText(error)}`
        );
        revokeObjectUrls();
        throw error instanceof Error ? error : new Error(errorText(error));
    }

    const listeners = new Set<(msg: any) => void>();
    let terminated = false;
    let loaded = false;
    let loadFailed = false;
    let lastEvent: unknown;
    let lastErrorEvent: unknown;
    const queuedPosts: unknown[] = [];
    let handleRef: BackgroundWorkerHandle | undefined;

    let resolveLoaded: () => void = () => {};
    let rejectLoaded: (err: unknown) => void = () => {};
    const loadedPromise = new Promise<void>((resolve, reject) => {
        resolveLoaded = resolve;
        rejectLoaded = reject;
    });
    // Avoid an unhandled rejection when nobody awaits the start promise yet.
    loadedPromise.catch(() => {});

    let loadTimer: ReturnType<typeof setTimeout> | undefined;
    const clearLoadTimer = (): void => {
        if (loadTimer !== undefined) {
            try {
                clearTimeout(loadTimer);
            } catch {
                // Ignore.
            }
            loadTimer = undefined;
        }
    };

    const deadCallbacks = new Set<(...args: any[]) => void>();
    if (onDeadOpt) deadCallbacks.add(onDeadOpt);
    let deadNotified = false;
    // Dual-purpose: the host registers a watcher by calling
    // `handle.onDead(watcherFn)`, while other callers assign a plain
    // `(err) => void` callback to the property. Calling it with a
    // non-function argument invokes the registered callbacks.
    const handleOnDead = (arg?: unknown): void => {
        if (typeof arg === "function") {
            deadCallbacks.add(arg as (...args: any[]) => void);
            return;
        }
        invokeDeadCallbacks(arg);
    };
    const invokeDeadCallbacks = (reason?: unknown): void => {
        if (deadNotified) return;
        deadNotified = true;
        const callbacks = new Set<(...args: any[]) => void>(deadCallbacks);
        deadCallbacks.clear();
        if (onDeadOpt) callbacks.add(onDeadOpt);
        const externalOnDead = handleRef?.onDead;
        if (handleRef && typeof externalOnDead === "function" && externalOnDead !== (handleOnDead as any)) {
            handleRef.onDead = undefined;
            callbacks.add(externalOnDead);
        }
        for (const callback of callbacks) {
            try {
                callback(reason);
            } catch (error) {
                console.error(
                    `[extensions] Background worker onDead callback for ${extId} failed: ${errorText(error)}`
                );
            }
        }
    };

    const terminateInternal = (
        reason?: unknown,
        opts: { notifyDead?: boolean; rejectLoad?: boolean } = {}
    ): void => {
        if (terminated) return;
        terminated = true;
        clearLoadTimer();
        listeners.clear();
        queuedPosts.length = 0;
        try {
            worker.terminate();
        } catch {
            // Best effort; termination must not block shutdown.
        }
        revokeObjectUrls();
        if (opts.rejectLoad && !loaded && !loadFailed) {
            loadFailed = true;
            rejectLoaded(
                reason instanceof Error
                    ? reason
                    : new Error(
                          reason !== undefined
                              ? errorText(reason)
                              : `Background worker for ${extId} terminated before load`
                      )
            );
        }
        if (opts.notifyDead) invokeDeadCallbacks(reason);
    };

    const postPayload = (payload: unknown): void => {
        if (terminated || loadFailed) return;
        if (!loaded) {
            queuedPosts.push(payload);
            return;
        }
        try {
            worker.postMessage(payload as any);
        } catch (error) {
            console.error(
                `[extensions] Failed to post to background worker for ${extId}: ${errorText(error)}`
            );
        }
    };

    const onWorkerMessage = (event: any): void => {
        if (terminated) return;
        // Registered via both `onmessage` and `addEventListener` below; a
        // single dispatch passes the same event object to both, so drop the
        // duplicate delivery.
        if (event !== null && (typeof event === "object" || typeof event === "function")) {
            if (event === lastEvent) return;
            lastEvent = event;
        }
        const msg: any = event && typeof event === "object" && "data" in event ? event.data : event;

        const isLoadedMarker =
            msg !== null &&
            typeof msg === "object" &&
            (msg.kind === "__loaded" || msg.payload?.kind === "__loaded");
        if (isLoadedMarker) {
            if (!loaded && !loadFailed) {
                loaded = true;
                clearLoadTimer();
                resolveLoaded();
                const flush = queuedPosts.splice(0);
                for (const payload of flush) {
                    try {
                        worker.postMessage(payload as any);
                    } catch (error) {
                        console.error(
                            `[extensions] Failed to flush queued message to background worker for ${extId}: ${errorText(error)}`
                        );
                    }
                }
            }
            return;
        }

        for (const listener of Array.from(listeners)) {
            try {
                listener(msg);
            } catch (error) {
                console.error(
                    `[extensions] Background worker message listener for ${extId} failed: ${errorText(error)}`
                );
            }
        }

        const isShimMessage =
            isExtMessage(msg) ||
            (msg !== null && typeof msg === "object" && msg.ns === EXT_MESSAGE_NS);
        if (!isShimMessage || !notifyRuntime) return;
        try {
            notifyRuntime(msg, (resp: any) => {
                try {
                    worker.postMessage(resp);
                } catch (error) {
                    console.error(
                        `[extensions] Failed to reply to background worker for ${extId}: ${errorText(error)}`
                    );
                }
            });
        } catch (error) {
            console.error(
                `[extensions] Background worker message handler for ${extId} failed: ${errorText(error)}`
            );
        }
    };

    try {
        worker.onmessage = onWorkerMessage as any;
    } catch {
        // Some Worker-like objects are read-only; the listener below covers them.
    }
    if (typeof worker.addEventListener === "function") {
        try {
            worker.addEventListener("message", onWorkerMessage as any);
        } catch {
            // The `onmessage` assignment above covers this worker.
        }
    }

    const onWorkerError = (event: any): void => {
        if (terminated) return;
        if (event !== null && (typeof event === "object" || typeof event === "function")) {
            if (event === lastErrorEvent) return;
            lastErrorEvent = event;
        }
        const detail =
            event && typeof event === "object" && typeof event.message === "string" && event.message
                ? event.message
                : errorText(event);
        if (!loaded) {
            const err = event instanceof Error ? event : new Error(detail);
            console.error(`[extensions] Background worker for ${extId} error: ${detail}`);
            terminateInternal(err, { notifyDead: true, rejectLoad: true });
            return;
        }
        console.error(`[extensions] Background worker for ${extId} error: ${detail}`);
    };

    try {
        worker.onerror = onWorkerError as any;
    } catch {
        // Best effort; the `error` listener below covers read-only workers.
    }
    if (typeof worker.addEventListener === "function") {
        try {
            worker.addEventListener("error", onWorkerError as any);
        } catch {
            // The `onerror` assignment above covers this worker.
        }
    }

    const handle: BackgroundWorkerHandle = {
        extId,
        worker,
        post: postPayload,
        postMessage: postPayload,
        terminate: (): void => {
            terminateInternal(undefined, { notifyDead: true, rejectLoad: true });
        },
        onMessage: (cb: (msg: any) => void): void => {
            listeners.add(cb);
        },
        onDead: handleOnDead as (err?: unknown) => void
    };
    handleRef = handle;

    loadTimer = setTimeout(() => {
        if (loaded || terminated || loadFailed) return;
        const err = new Error(
            `Background worker for ${extId} timed out after ${LOAD_TIMEOUT_MS}ms waiting for __loaded`
        );
        console.error(`[extensions] ${err.message}`);
        terminateInternal(err, { notifyDead: true, rejectLoad: true });
    }, LOAD_TIMEOUT_MS);

    postPayload(makeExtMessage(extId, "ready"));

    await loadedPromise;
    return handle;
}
