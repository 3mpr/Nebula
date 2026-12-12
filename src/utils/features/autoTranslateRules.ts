// Per-site / per-language auto-translate rules, modelled on Chrome's
// "always translate / never translate this site" controls from the manual
// Translate page. Pure and deterministic: no DOM, no storage, no clock
// (callers supply timestamps), so the same inputs always decide the same way.

export type TranslateRuleMode = "always" | "never" | "ask";

export interface TranslateRule {
	id: string;
	hostSuffix: string;
	mode: TranslateRuleMode;
	targetLang?: string | null;
	createdAt: number;
}

export interface TranslatePrefs {
	preferredLangs: string[];
	autoTranslate: boolean;
	uiLang?: string;
}

export interface TranslateDecisionInput {
	url: string;
	detectedLang?: string | null;
	uiLang?: string;
}

export type TranslateReason =
	| "site-never"
	| "site-always"
	| "already-preferred"
	| "auto-disabled"
	| "ask-site"
	| "default"
	| "invalid-url";

export interface TranslateDecision {
	translate: boolean;
	targetLang: string | null;
	reason: TranslateReason;
}

export interface TranslateRuleInput {
	hostSuffix: string;
	mode: TranslateRuleMode;
	targetLang?: string | null;
	id?: string;
	createdAt?: number;
}

const MAX_RULES = 100;
const MAX_PREFERRED_LANGS = 8;
const LANG_PATTERN = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/;
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Normalize a language tag to its primary subtag: lowercase, region (and any
 * further subtags) cut off, so "en-US" / "EN_us" -> "en", "zh-Hans-CN" -> "zh".
 * Returns null for anything that is not a plausible tag.
 */
export function normalizeLang(tag: unknown): string | null {
	if (typeof tag !== "string") return null;
	const cleaned = tag.trim().toLowerCase().replace(/_/g, "-");
	if (!LANG_PATTERN.test(cleaned)) return null;
	return cleaned.split("-")[0] ?? null;
}

/**
 * Sanitize a host suffix usable for rule matching. Strips scheme, path,
 * query/fragment, credentials, port, a leading "*." wildcard and leading /
 * trailing dots, then lowercases. Returns null for invalid hosts (spaces,
 * empty labels, bad characters, over-long names, bare IPv6 literals, ...).
 */
export function normalizeHostSuffix(value: unknown): string | null {
	if (typeof value !== "string") return null;
	let host = value.trim().toLowerCase();
	if (!host || /\s/.test(host)) return null;

	const schemeEnd = host.indexOf("://");
	if (schemeEnd >= 0) host = host.slice(schemeEnd + 3);
	if (host.startsWith("//")) host = host.slice(2);

	const pathStart = host.search(/[/?#]/);
	if (pathStart >= 0) host = host.slice(0, pathStart);

	const at = host.lastIndexOf("@");
	if (at >= 0) host = host.slice(at + 1);

	if (host.startsWith("[")) {
		const close = host.indexOf("]");
		if (close < 0) return null;
		host = host.slice(1, close);
	} else {
		const colon = host.indexOf(":");
		if (colon >= 0) {
			if (host.indexOf(":", colon + 1) >= 0) return null;
			host = host.slice(0, colon);
		}
	}

	while (host.startsWith("*.") || host.startsWith(".")) {
		host = host.startsWith("*.") ? host.slice(2) : host.slice(1);
	}
	while (host.endsWith(".")) host = host.slice(0, -1);

	if (!host || host.length > 253) return null;
	const labels = host.split(".");
	for (const label of labels) {
		if (label.length < 1 || label.length > 63 || !LABEL_PATTERN.test(label)) return null;
	}
	return host;
}

export const sanitizeHostSuffix = normalizeHostSuffix;

/** Hostname of an absolute http(s) URL, or null for anything else. */
export function hostnameFromUrl(url: unknown): string | null {
	if (typeof url !== "string" || !url.trim()) return null;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		const host = parsed.hostname.toLowerCase().replace(/^\.+|\.+$/g, "");
		return host || null;
	} catch {
		return null;
	}
}

export const hostFromUrl = hostnameFromUrl;

/** True when `host` equals `hostSuffix` or is a subdomain of it. */
export function hostSuffixMatches(host: unknown, hostSuffix: unknown): boolean {
	const normalizedHost = normalizeHostSuffix(host);
	const suffix = normalizeHostSuffix(hostSuffix);
	if (!normalizedHost || !suffix) return false;
	return normalizedHost === suffix || normalizedHost.endsWith(`.${suffix}`);
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (Array.isArray(value) || value === null || typeof value !== "object") return null;
	return value as Record<string, unknown>;
}

function asRecordOrJson(value: unknown): Record<string, unknown> | null {
	const direct = asRecord(value);
	if (direct) return direct;
	if (typeof value === "string" && value.trim()) {
		try {
			return asRecord(JSON.parse(value));
		} catch {
			return null;
		}
	}
	return null;
}

function asArrayOrJson(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (typeof value === "string" && value.trim()) {
		try {
			const parsed: unknown = JSON.parse(value);
			if (Array.isArray(parsed)) return parsed;
		} catch {
			return [];
		}
	}
	return [];
}

function validMode(value: unknown): TranslateRuleMode | null {
	return value === "always" || value === "never" || value === "ask" ? value : null;
}

function cleanId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, 128) : undefined;
}

function finiteTimestamp(value: unknown): number | undefined {
	const num =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim() !== ""
				? Number(value)
				: Number.NaN;
	return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
}

function sanitizeLangList(value: unknown, cap: number): string[] {
	const items = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
	const out: string[] = [];
	for (const item of items) {
		const lang = normalizeLang(item);
		if (lang && !out.includes(lang)) out.push(lang);
		if (out.length >= cap) break;
	}
	return out;
}

/**
 * Sanitize untrusted (stored / imported) rules: host suffixes are normalized,
 * rules with an invalid host or a mode outside the whitelist are dropped,
 * target languages are normalized, host suffixes are deduped (first wins),
 * and the result is capped at 100 rules. Deterministic: a missing id becomes
 * `rule-<hostSuffix>` (suffixed if taken) and a missing/invalid createdAt
 * becomes 0.
 */
export function parseTranslateRules(raw: unknown): TranslateRule[] {
	const out: TranslateRule[] = [];
	const seenHosts = new Set<string>();
	const seenIds = new Set<string>();

	for (const item of asArrayOrJson(raw)) {
		const record = asRecord(item);
		if (!record) continue;
		const hostSuffix = normalizeHostSuffix(
			record.hostSuffix ?? record.host ?? record.domain ?? record.hostname,
		);
		if (!hostSuffix || seenHosts.has(hostSuffix)) continue;
		const mode = validMode(record.mode);
		if (!mode) continue;

		let id = cleanId(record.id) ?? `rule-${hostSuffix}`;
		if (seenIds.has(id)) {
			let suffix = 2;
			while (seenIds.has(`${id}-${suffix}`)) suffix += 1;
			id = `${id}-${suffix}`;
		}

		seenHosts.add(hostSuffix);
		seenIds.add(id);
		out.push({
			id,
			hostSuffix,
			mode,
			targetLang: normalizeLang(record.targetLang),
			createdAt: finiteTimestamp(record.createdAt) ?? 0,
		});
		if (out.length >= MAX_RULES) break;
	}
	return out;
}

/**
 * Sanitize untrusted translate preferences: preferred languages are
 * normalized (region cut), deduped and capped at 8; autoTranslate is kept
 * only when it is the literal boolean true; uiLang is normalized when valid.
 */
export function parseTranslatePrefs(raw: unknown): TranslatePrefs {
	const record = asRecordOrJson(raw) ?? {};
	const preferredLangs = sanitizeLangList(
		record.preferredLangs ?? record.preferredLang ?? record.languages ?? record.langs,
		MAX_PREFERRED_LANGS,
	);
	const prefs: TranslatePrefs = {
		preferredLangs,
		autoTranslate: record.autoTranslate === true,
	};
	const uiLang = normalizeLang(record.uiLang);
	if (uiLang) prefs.uiLang = uiLang;
	return prefs;
}

/**
 * The rule governing `urlOrHost`, if any. The longest matching host suffix
 * wins (so a subdomain "never" beats a parent-domain "always"); ties (which
 * cannot occur after dedupe) keep the first rule.
 */
export function findMatchingRule(
	rules: readonly TranslateRule[],
	urlOrHost: unknown,
): TranslateRule | null {
	const host =
		hostnameFromUrl(urlOrHost) ??
		(typeof urlOrHost === "string" ? normalizeHostSuffix(urlOrHost) : null);
	if (!host) return null;
	let best: TranslateRule | null = null;
	for (const rule of parseTranslateRules(rules)) {
		if (!hostSuffixMatches(host, rule.hostSuffix)) continue;
		if (!best || rule.hostSuffix.length > best.hostSuffix.length) best = rule;
	}
	return best;
}

interface NormalizedPrefs {
	preferredLangs: string[];
	autoTranslate: boolean;
	uiLangs: string[];
}

function normalizePrefsForDecision(prefs: unknown, inputUiLang: unknown): NormalizedPrefs {
	const parsed = parseTranslatePrefs(prefs);
	const uiLangs: string[] = [];
	for (const candidate of [normalizeLang(inputUiLang), parsed.uiLang]) {
		if (candidate && !uiLangs.includes(candidate)) uiLangs.push(candidate);
	}
	return {
		preferredLangs: parsed.preferredLangs,
		autoTranslate: parsed.autoTranslate,
		uiLangs,
	};
}

/**
 * Decide whether a page should be auto-translated.
 *
 * Order: invalid / non-http(s) URL -> longest-suffix site rule
 * ("never" blocks, "ask" defers to a prompt, "always" translates unless the
 * page is already in the rule's target / a preferred / UI language) ->
 * otherwise the global prefs (autoTranslate off blocks, already-preferred
 * blocks, else translate into the first preferred language, default "en").
 *
 * Invariant: `translate === false` always carries `targetLang: null`;
 * `translate === true` always carries a concrete target language.
 */
export function decideTranslate(
	input: TranslateDecisionInput,
	rules: readonly TranslateRule[],
	prefs: TranslatePrefs,
): TranslateDecision {
	const record = asRecord(input);
	const host = hostnameFromUrl(record?.url);
	if (!host) return { translate: false, targetLang: null, reason: "invalid-url" };

	const detected = normalizeLang(record?.detectedLang);
	const normalized = normalizePrefsForDecision(prefs, record?.uiLang);
	const matching = findMatchingRule(rules, host);

	if (matching) {
		if (matching.mode === "never") {
			return { translate: false, targetLang: null, reason: "site-never" };
		}
		if (matching.mode === "ask") {
			return { translate: false, targetLang: null, reason: "ask-site" };
		}
		const explicitTarget = matching.targetLang ?? null;
		const target = explicitTarget ?? normalized.preferredLangs[0] ?? "en";
		const alreadyByPreference =
			explicitTarget === null &&
			detected !== null &&
			(normalized.preferredLangs.includes(detected) || normalized.uiLangs.includes(detected));
		if (detected !== null && (detected === target || alreadyByPreference)) {
			return { translate: false, targetLang: null, reason: "already-preferred" };
		}
		return { translate: true, targetLang: target, reason: "site-always" };
	}

	if (!normalized.autoTranslate) {
		return { translate: false, targetLang: null, reason: "auto-disabled" };
	}
	if (
		detected !== null &&
		(normalized.preferredLangs.includes(detected) || normalized.uiLangs.includes(detected))
	) {
		return { translate: false, targetLang: null, reason: "already-preferred" };
	}
	return {
		translate: true,
		targetLang: normalized.preferredLangs[0] ?? "en",
		reason: "default",
	};
}

/** Boolean convenience wrapper over {@link decideTranslate}. */
export function shouldTranslate(
	input: TranslateDecisionInput,
	rules: readonly TranslateRule[],
	prefs: TranslatePrefs,
): boolean {
	return decideTranslate(input, rules, prefs).translate;
}

/**
 * Return a new rule list with `ruleInput` added, or replacing in place the
 * existing rule with the same (normalized) host suffix. The input list is
 * never mutated. `now` supplies the createdAt timestamp and `id` the rule
 * id; both default to the rule input's own fields, then to a deterministic
 * `rule-<hostSuffix>` id / createdAt 0. Invalid host or mode leaves the
 * (sanitized) list unchanged, as does appending beyond the 100-rule cap.
 */
export function addOrReplaceRule(
	rules: readonly TranslateRule[],
	ruleInput: TranslateRuleInput,
	now?: number,
	id?: string,
): TranslateRule[] {
	const existing = parseTranslateRules(rules);
	const record = asRecord(ruleInput);
	if (!record) return existing;

	const hostSuffix = normalizeHostSuffix(
		record.hostSuffix ?? record.host ?? record.domain ?? record.hostname,
	);
	const mode = validMode(record.mode);
	if (!hostSuffix || !mode) return existing;

	const targetLang = normalizeLang(record.targetLang);
	const createdAt = finiteTimestamp(now) ?? finiteTimestamp(record.createdAt) ?? 0;
	const existingIndex = existing.findIndex((rule) => rule.hostSuffix === hostSuffix);

	let ruleId =
		cleanId(id) ??
		cleanId(record.id) ??
		(existingIndex >= 0 ? existing[existingIndex].id : `rule-${hostSuffix}`);
	if (existing.some((rule, index) => index !== existingIndex && rule.id === ruleId)) {
		const base = ruleId;
		let suffix = 2;
		while (existing.some((rule, index) => index !== existingIndex && rule.id === `${base}-${suffix}`)) {
			suffix += 1;
		}
		ruleId = `${base}-${suffix}`;
	}

	const rule: TranslateRule = { id: ruleId, hostSuffix, mode, targetLang, createdAt };
	if (existingIndex >= 0) {
		const next = [...existing];
		next[existingIndex] = rule;
		return next;
	}
	if (existing.length >= MAX_RULES) return existing;
	return [...existing, rule];
}
