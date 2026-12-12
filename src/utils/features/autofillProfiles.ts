/**
 * Chrome-style ADDRESS autofill profiles — inspired by Chrome's address
 * autofill, deliberately NOT a credential/payment wallet.
 *
 * This module stores contact/address fields ONLY. It has NO passwords and
 * NO payment cards: no passwords, card numbers, CVV/CVC, expiry dates,
 * SSNs, tokens, or other secrets are stored, parsed, or mapped. Secret-ish
 * input keys are actively rejected — `parseAutofillProfiles`,
 * `createAutofillProfile`, and `autocompleteFieldMap` skip/refuse rows
 * containing them, while `updateAutofillProfile` ignores forbidden patch
 * keys so a legitimate edit is not lost (see `isForbiddenAutofillKey`).
 *
 * Pure TypeScript: no DOM, no Astro, no URL fields. Every entry point is a
 * whitelist sanitizer over `unknown`; unknown keys (including `url`) never
 * survive. Deterministic when callers inject `now`/`id` (tests always do);
 * defaults fall back to `Date.now()` and a counter-based id.
 *
 * Decisions:
 * - Forbidden-key scan is deep (any nested object/array in a row, cycle-safe,
 *   depth-bounded), not top-level only. Matching is case-insensitive and
 *   ignores `-`/`_`/`.`/space separators, so `PASSWORD`, `Cc-Number`, and
 *   `cc_number` all match.
 * - Text fields (label/fullName/street/city/region) are truncated to their
 *   caps. Email/phone/postalCode/country are validated instead: over-cap or
 *   malformed values are omitted, never truncated into a different value.
 * - Country is a 2-letter alpha code only: trimmed, uppercased, kept iff
 *   `/^[A-Z]{2}$/`; 3-letter codes and full country names are rejected
 *   (field omitted).
 * - `createAutofillProfile` returns `null` for a secret-bearing input or a
 *   missing/invalid label. `updateAutofillProfile` cannot change `id` or
 *   `createdAt`; `null`/empty patch values clear optional fields, while
 *   invalid non-empty values keep the existing field.
 */
export interface AutofillProfile {
    id: string;
    label: string;
    fullName?: string;
    email?: string;
    phone?: string;
    street?: string;
    city?: string;
    region?: string;
    postalCode?: string;
    country?: string;
    createdAt: number;
    updatedAt: number;
}

/**
 * Caller-supplied fields for create/patch. Typed as `unknown` per field so
 * runtime values are always re-sanitized; `label` is required at runtime
 * (create returns `null` without a usable one). Extra runtime keys are
 * stripped, and secret-ish keys are rejected/ignored per the header note.
 */
export interface AutofillProfileInput {
    label?: unknown;
    fullName?: unknown;
    email?: unknown;
    phone?: unknown;
    street?: unknown;
    city?: unknown;
    region?: unknown;
    postalCode?: unknown;
    country?: unknown;
}

export type AutofillProfilePatch = AutofillProfileInput;

export const MAX_AUTOFILL_PROFILES = 20;

export const AUTOFILL_LIMITS = {
    id: 128,
    label: 64,
    fullName: 64,
    email: 254,
    phone: 24,
    street: 120,
    city: 64,
    region: 64,
    postalCode: 16,
    country: 2,
} as const;

const FORBIDDEN_EXACT_KEYS = new Set([
    "password", "passwords", "passwd", "pass", "pwd", "pw", "passphrase",
    "card", "cards", "cc", "cardnumber", "ccnumber", "creditcard",
    "creditcardnumber", "debitcard", "debitcardnumber", "paymentcard",
    "cardholder", "cardholdername", "billingcard",
    "cvv", "cvc", "cvv2", "cvc2", "pin",
    "ssn", "socialsecurity", "socialsecuritynumber",
    "secret", "secrets", "token", "accesstoken", "authtoken",
    "refreshtoken", "apikey", "privatekey", "otp",
    "securitycode", "expirationdate", "expiry", "expirymonth",
    "expiryyear", "expmonth", "expyear",
    "bankaccount", "accountnumber", "routingnumber", "iban",
]);

// Substrings are only used for long, unambiguous fragments — never "pin" or
// "card" alone, so legitimate keys like `shippingCity` cannot false-positive.
const FORBIDDEN_KEY_SUBSTRINGS = [
    "password", "passwd", "passphrase", "creditcard", "cardnumber",
    "ccnumber", "paymentcard", "socialsecurity", "securitycode",
];

const MAX_FORBIDDEN_SCAN_DEPTH = 6;

export function isForbiddenAutofillKey(key: string): boolean {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!normalized) return false;
    if (FORBIDDEN_EXACT_KEYS.has(normalized)) return true;
    return FORBIDDEN_KEY_SUBSTRINGS.some((fragment) => normalized.includes(fragment));
}

function hasForbiddenAutofillKey(value: unknown, depth = 0, seen = new Set<object>()): boolean {
    if (depth > MAX_FORBIDDEN_SCAN_DEPTH || value === null || typeof value !== "object") return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
        return value.some((entry) => hasForbiddenAutofillKey(entry, depth + 1, seen));
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (isForbiddenAutofillKey(key)) return true;
        if (hasForbiddenAutofillKey(entry, depth + 1, seen)) return true;
    }
    return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key);
}

function cleanText(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength)
        .trimEnd();
    return cleaned || undefined;
}

function sanitizeId(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
        .replace(/\s+/g, "")
        .trim()
        .slice(0, AUTOFILL_LIMITS.id)
        .trim();
    return cleaned || undefined;
}

const EMAIL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

function sanitizeEmail(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value.trim().toLowerCase();
    if (!cleaned || cleaned.length > AUTOFILL_LIMITS.email) return undefined;
    return EMAIL_PATTERN.test(cleaned) ? cleaned : undefined;
}

// Allowed characters are digits plus `+ ( ) . -` and space; the `+` may only
// lead, and at least three digits must be present.
const PHONE_PATTERN = /^\+?[0-9().\- ]+$/;

function sanitizePhone(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned || cleaned.length > AUTOFILL_LIMITS.phone) return undefined;
    if (!PHONE_PATTERN.test(cleaned)) return undefined;
    if (cleaned.replace(/\D/g, "").length < 3) return undefined;
    return cleaned;
}

function sanitizePostalCode(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned || cleaned.length > AUTOFILL_LIMITS.postalCode) return undefined;
    if (!/^[A-Za-z0-9][A-Za-z0-9 \-]*[A-Za-z0-9]$/.test(cleaned)) return undefined;
    if (cleaned.replace(/[^A-Za-z0-9]/g, "").length < 2) return undefined;
    return cleaned;
}

function sanitizeCountry(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value.trim().toUpperCase();
    return /^[A-Z]{2}$/.test(cleaned) ? cleaned : undefined;
}

function timestampOrZero(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : 0;
}

function resolveNow(now?: number): number {
    return typeof now === "number" && Number.isFinite(now) && now >= 0
        ? Math.floor(now)
        : Date.now();
}

let generatedIdCounter = 0;

function generateAutofillId(now: number): string {
    generatedIdCounter += 1;
    return `autofill-${now.toString(36)}-${generatedIdCounter}`;
}

const OPTIONAL_SANITIZERS = {
    fullName: (value: unknown) => cleanText(value, AUTOFILL_LIMITS.fullName),
    email: sanitizeEmail,
    phone: sanitizePhone,
    street: (value: unknown) => cleanText(value, AUTOFILL_LIMITS.street),
    city: (value: unknown) => cleanText(value, AUTOFILL_LIMITS.city),
    region: (value: unknown) => cleanText(value, AUTOFILL_LIMITS.region),
    postalCode: sanitizePostalCode,
    country: sanitizeCountry,
} as const;

type OptionalAutofillField = keyof typeof OPTIONAL_SANITIZERS;

const OPTIONAL_FIELDS = Object.keys(OPTIONAL_SANITIZERS) as OptionalAutofillField[];

/** Whitelist-rebuild one row. Returns `null` without a usable id/label. */
function sanitizeProfileRecord(record: Record<string, unknown>): AutofillProfile | null {
    const id = sanitizeId(record.id);
    const label = cleanText(record.label, AUTOFILL_LIMITS.label);
    if (!id || !label) return null;
    const createdAt = timestampOrZero(record.createdAt);
    const updatedAt = Math.max(timestampOrZero(record.updatedAt), createdAt);
    const fullName = OPTIONAL_SANITIZERS.fullName(record.fullName);
    const email = OPTIONAL_SANITIZERS.email(record.email);
    const phone = OPTIONAL_SANITIZERS.phone(record.phone);
    const street = OPTIONAL_SANITIZERS.street(record.street);
    const city = OPTIONAL_SANITIZERS.city(record.city);
    const region = OPTIONAL_SANITIZERS.region(record.region);
    const postalCode = OPTIONAL_SANITIZERS.postalCode(record.postalCode);
    const country = OPTIONAL_SANITIZERS.country(record.country);
    return {
        id,
        label,
        ...(fullName !== undefined ? { fullName } : {}),
        ...(email !== undefined ? { email } : {}),
        ...(phone !== undefined ? { phone } : {}),
        ...(street !== undefined ? { street } : {}),
        ...(city !== undefined ? { city } : {}),
        ...(region !== undefined ? { region } : {}),
        ...(postalCode !== undefined ? { postalCode } : {}),
        ...(country !== undefined ? { country } : {}),
        createdAt,
        updatedAt,
    };
}

/**
 * Sanitize untrusted stored data. Rows containing a forbidden secret-ish key
 * at any nesting depth are skipped entirely, unknown keys are stripped,
 * duplicate ids keep the first row, and at most
 * {@link MAX_AUTOFILL_PROFILES} profiles are returned.
 */
export function parseAutofillProfiles(raw: unknown): AutofillProfile[] {
    if (!Array.isArray(raw)) return [];
    const seenIds = new Set<string>();
    const profiles: AutofillProfile[] = [];
    for (const row of raw) {
        if (profiles.length >= MAX_AUTOFILL_PROFILES) break;
        if (!isRecord(row)) continue;
        if (hasForbiddenAutofillKey(row)) continue;
        const profile = sanitizeProfileRecord(row);
        if (!profile || seenIds.has(profile.id)) continue;
        seenIds.add(profile.id);
        profiles.push(profile);
    }
    return profiles;
}

/**
 * Create a profile from caller input. Returns `null` when the input carries
 * a forbidden secret-ish key (any depth) or has no usable label. Unknown
 * non-secret keys are stripped; invalid optional fields are omitted.
 */
export function createAutofillProfile(
    input: AutofillProfileInput,
    now?: number,
    id?: string,
): AutofillProfile | null {
    if (!isRecord(input)) return null;
    if (hasForbiddenAutofillKey(input)) return null;
    const resolvedNow = resolveNow(now);
    const profileId = sanitizeId(id) ?? generateAutofillId(resolvedNow);
    const record = input as Record<string, unknown>;
    return sanitizeProfileRecord({
        ...record,
        id: profileId,
        createdAt: resolvedNow,
        updatedAt: resolvedNow,
    });
}

/**
 * Apply a patch to an existing profile, returning a new object (inputs are
 * never mutated). Forbidden patch keys are ignored — only whitelisted
 * fields are read — so secrets can never be smuggled in through a patch.
 * `id`/`createdAt` are immutable; `null`/empty values clear optional
 * fields; invalid non-empty values keep the existing field. A base profile
 * carrying forbidden keys, or lacking a usable id/label, yields `null`.
 */
export function updateAutofillProfile(
    profile: AutofillProfile,
    patch: AutofillProfilePatch,
    now?: number,
): AutofillProfile | null {
    if (!isRecord(profile)) return null;
    // Secrets in the stored row poison it, exactly as in parse/create.
    if (hasForbiddenAutofillKey(profile)) return null;
    const base = sanitizeProfileRecord(profile as unknown as Record<string, unknown>);
    if (!base) return null;
    const result: AutofillProfile = { ...base };
    if (isRecord(patch)) {
        const patchRecord = patch as Record<string, unknown>;
        if (hasOwn(patchRecord, "label") && patchRecord.label !== undefined && patchRecord.label !== null) {
            const cleanedLabel = cleanText(patchRecord.label, AUTOFILL_LIMITS.label);
            if (cleanedLabel !== undefined) result.label = cleanedLabel;
        }
        for (const field of OPTIONAL_FIELDS) {
            if (!hasOwn(patchRecord, field)) continue;
            const rawValue = patchRecord[field];
            if (rawValue === undefined) continue;
            const target = result as unknown as Record<string, unknown>;
            if (rawValue === null || (typeof rawValue === "string" && rawValue.trim() === "")) {
                delete target[field];
                continue;
            }
            const cleaned = OPTIONAL_SANITIZERS[field](rawValue);
            if (cleaned !== undefined) target[field] = cleaned;
        }
    }
    result.updatedAt = Math.max(resolveNow(now), base.createdAt);
    return result;
}

/**
 * Map a profile to HTML `autocomplete` tokens. Only whitelisted, sanitized
 * address fields are emitted; a secret-bearing or unusable profile maps to
 * `{}` so secrets can never leak through autofill attributes.
 */
export function autocompleteFieldMap(profile: AutofillProfile): Record<string, string> {
    if (!isRecord(profile) || hasForbiddenAutofillKey(profile)) return {};
    const clean = sanitizeProfileRecord(profile as unknown as Record<string, unknown>);
    if (!clean) return {};
    const map: Record<string, string> = {};
    if (clean.fullName !== undefined) map.name = clean.fullName;
    if (clean.email !== undefined) map.email = clean.email;
    if (clean.phone !== undefined) map.tel = clean.phone;
    if (clean.street !== undefined) map["street-address"] = clean.street;
    if (clean.city !== undefined) map["address-level2"] = clean.city;
    if (clean.region !== undefined) map["address-level1"] = clean.region;
    if (clean.postalCode !== undefined) map["postal-code"] = clean.postalCode;
    if (clean.country !== undefined) map.country = clean.country;
    return map;
}

/**
 * Case-insensitive substring search over label, full name, email, and city.
 * Input is sanitized first (secret-bearing rows excluded); an empty query
 * returns every sanitized profile.
 */
export function searchAutofillProfiles(
    profiles: readonly AutofillProfile[],
    query: string,
): AutofillProfile[] {
    const clean = parseAutofillProfiles(profiles);
    const needle = typeof query === "string"
        ? query.replace(/\s+/g, " ").trim().toLowerCase()
        : "";
    if (!needle) return clean;
    return clean.filter((profile) => {
        const haystacks = [profile.label, profile.fullName, profile.email, profile.city];
        return haystacks.some((value) => value !== undefined && value.toLowerCase().includes(needle));
    });
}

/** Serialize sanitized profiles to JSON; pair with `parseAutofillProfiles`. */
export function serializeAutofillProfiles(profiles: readonly AutofillProfile[]): string {
    return JSON.stringify(parseAutofillProfiles(profiles));
}
