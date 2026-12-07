import { timingSafeEqual } from "node:crypto";

export type CatalogType = "theme" | "plugin-page" | "plugin-sw";

export interface PackageBody {
    uuid: string;
    title: string;
    image: string;
    author: string;
    version: string;
    description: string;
    tags: string[];
    payload: string;
    background_video?: string;
    background_image?: string;
    type: CatalogType;
}

export function isSafePackageName(value: unknown): value is string {
    return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
}

export function isSafeAssetFilename(value: unknown): value is string {
    return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(value);
}

export function hasValidMarketplaceKey(value: unknown, expectedKey: string): boolean {
    // A sample or empty secret must never grant write access, even if configured.
    if (typeof value !== "string" || !expectedKey || expectedKey === "CHANGEME") return false;
    const expected = Buffer.from(expectedKey);
    const actual = Buffer.from(value);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function isValidPackageBody(value: unknown): value is PackageBody {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const body = value as Record<string, unknown>;
    const boundedString = (input: unknown, max: number) =>
        typeof input === "string" && input.trim().length > 0 && input.length <= max;
    const optionalAsset = (input: unknown) => input == null || input === "" || isSafeAssetFilename(input);

    return (
        isSafePackageName(body.uuid) &&
        boundedString(body.title, 200) &&
        boundedString(body.author, 120) &&
        boundedString(body.version, 100) &&
        boundedString(body.description, 5000) &&
        isSafeAssetFilename(body.image) &&
        isSafeAssetFilename(body.payload) &&
        optionalAsset(body.background_image) &&
        optionalAsset(body.background_video) &&
        Array.isArray(body.tags) &&
        body.tags.length <= 50 &&
        body.tags.every((tag: unknown) => boundedString(tag, 64)) &&
        (body.type === "theme" || body.type === "plugin-page" || body.type === "plugin-sw")
    );
}

export function catalogPage(value: unknown): number | null {
    if (value === undefined) return 1;
    // Only decimal integers are accepted: no arrays, fractions, exponents, or junk suffixes.
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
    const page = Number(value);
    return Number.isSafeInteger(page) && page <= 1_000_000 ? page : null;
}
