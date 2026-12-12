/**
 * Declarative network-request rule engine (spec-lite implementation of
 * `chrome.declarativeNetRequest` evaluation).
 *
 * Rule sources, per extension id:
 * - static rulesets declared in `declarative_net_request.rule_resources[]`
 *   in the manifest (loaded by the host from the extension files, with an
 *   enabled/disabled state per ruleset id), and
 * - dynamic and session rules supplied through the
 *   `updateDynamicRules` / `updateSessionRules` APIs.
 *
 * Supported actions: `block`, `redirect` (literal `url`,
 * `regexSubstitution`, or `extensionPath`), `allow`
 * (`allowAllRequests` also maps to allow; `upgradeScheme` maps to an
 * https redirect), and `modifyHeaders` (request/response header
 * operations; see {@link RequestRuleEngine.collectHeaderOps}).
 *
 * Supported conditions: `urlFilter` (with `*` wildcards, `|` start/end
 * anchors, and `^` separator matching), `regexFilter`, `resourceTypes` /
 * `excludedResourceTypes`, `initiatorDomains` / `excludedInitiatorDomains`
 * (plus the legacy `domains` / `excludedDomains`), `requestDomains` /
 * `excludedRequestDomains`, `tabIds` / `excludedTabIds`, and
 * `requestMethods` / `excludedRequestMethods`.
 *
 * Evaluation order: higher `priority` wins; ties break by action
 * (block > redirect > modifyHeaders > allow), then by load order.
 */

export type DnrRuleKind = "static" | "dynamic" | "session";
export type DnrActionType = "block" | "redirect" | "allow" | "modifyHeaders";

export interface DnrRedirect {
	url?: string;
	regexSubstitution?: string;
	extensionPath?: string;
	[key: string]: unknown;
}

export interface DnrHeaderOp {
	header: string;
	operation: string;
	value?: string;
}

export interface DnrAction {
	type: string;
	redirect?: DnrRedirect;
	requestHeaders?: DnrHeaderOp[];
	responseHeaders?: DnrHeaderOp[];
	[key: string]: unknown;
}

export interface DnrCondition {
	urlFilter?: string;
	regexFilter?: string;
	isUrlFilterCaseSensitive?: boolean;
	resourceTypes?: string[];
	excludedResourceTypes?: string[];
	initiatorDomains?: string[];
	excludedInitiatorDomains?: string[];
	requestDomains?: string[];
	excludedRequestDomains?: string[];
	domains?: string[];
	excludedDomains?: string[];
	tabIds?: number[];
	excludedTabIds?: number[];
	requestMethods?: string[];
	excludedRequestMethods?: string[];
	[key: string]: unknown;
}

export interface DnrRule {
	id: number;
	priority?: number;
	action: DnrAction;
	condition: DnrCondition;
	[key: string]: unknown;
}

export interface EvaluateInitiator {
	/** Initiator URL or origin (e.g. the requesting page). */
	initiator?: string;
	origin?: string;
	url?: string;
	/** Bare initiator hostname, when no URL is available. */
	initiatorDomain?: string;
	tabId?: number;
	method?: string;
	[key: string]: unknown;
}

export type EvaluateInitiatorInput = string | EvaluateInitiator | null | undefined;

export interface RuleEvaluation {
	action: DnrActionType;
	redirectUrl?: string;
	extId?: string;
	ruleId?: number;
	rulesetId?: string;
	kind?: DnrRuleKind;
	priority?: number;
	/** Sanitized header ops, populated only when the winner is `modifyHeaders`. */
	requestHeaders?: DnrHeaderOp[];
	responseHeaders?: DnrHeaderOp[];
}

export interface SwRuleSnapshot {
	extId: string;
	kind: DnrRuleKind;
	rulesetId?: string;
	rule: DnrRule;
}

export interface MatchedRule {
	extId: string;
	ruleId: number;
	rulesetId?: string;
	kind: DnrRuleKind;
	priority: number;
	action: DnrActionType;
	redirectUrl?: string;
	rule: DnrRule;
}

export interface EvaluateOptions {
	/** Restrict evaluation to these extension ids. */
	extIds?: Iterable<string>;
}

type EffectiveAction = DnrActionType | "upgradeScheme" | "modifyHeaders" | null;

interface CompiledRule {
	extId: string;
	kind: DnrRuleKind;
	rulesetId?: string;
	rule: DnrRule;
	id: number;
	priority: number;
	action: EffectiveAction;
	actionRank: number;
	urlFilterRe: RegExp | null;
	/** True when a urlFilter was present but failed to compile. */
	urlFilterInvalid: boolean;
	regexFilterRe: RegExp | null;
	regexFilterInvalid: boolean;
	seq: number;
}

interface ExtBuckets {
	static: CompiledRule[];
	dynamic: CompiledRule[];
	session: CompiledRule[];
	/** Known static ruleset ids -> enabled. Anonymous rulesets are always on. */
	rulesets: Map<string, boolean>;
}

const ACTION_RANK: Record<string, number> = {
	block: 5,
	redirect: 4,
	upgradeScheme: 4,
	modifyHeaders: 2,
	allow: 1
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
	try {
		return JSON.parse(JSON.stringify(value)) as T;
	} catch {
		return value;
	}
}

function toStringList(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value
			.filter((entry) => typeof entry === "string" && entry.length > 0)
			.map((entry) => String(entry));
	}
	return typeof value === "string" && value.length > 0 ? [value] : [];
}

function toNumberList(value: unknown): number[] {
	if (Array.isArray(value)) {
		return value
			.map((entry) => Number(entry))
			.filter((entry) => Number.isFinite(entry));
	}
	const numeric = Number(value);
	return Number.isFinite(numeric) && value !== undefined && value !== null && value !== ""
		? [numeric]
		: [];
}

function normalizeDomain(value: string): string {
	let domain = String(value ?? "").toLowerCase().trim();
	if (domain.startsWith("*.")) domain = domain.slice(2);
	while (domain.startsWith(".")) domain = domain.slice(1);
	while (domain.endsWith(".")) domain = domain.slice(0, -1);
	return domain;
}

function domainMatches(host: string, domains: readonly string[]): boolean {
	const target = normalizeDomain(host);
	if (!target) return false;
	return domains.some((raw) => {
		const domain = normalizeDomain(raw);
		if (!domain) return false;
		return target === domain || target.endsWith(`.${domain}`);
	});
}

/** Extracts the lowercase hostname from a URL, origin, or bare host. */
export function hostOf(value: unknown): string {
	if (typeof value !== "string") return "";
	const text = value.trim();
	if (!text) return "";
	try {
		const parsed = new URL(text);
		if (parsed.hostname) return parsed.hostname.toLowerCase();
	} catch {
		// fall through to the manual parse below
	}
	const withoutScheme = text.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
	const authority = withoutScheme.split(/[/?#]/)[0] ?? "";
	const at = authority.lastIndexOf("@");
	const hostPort = at === -1 ? authority : authority.slice(at + 1);
	if (hostPort.startsWith("[")) {
		const close = hostPort.indexOf("]");
		return close === -1 ? hostPort.toLowerCase() : hostPort.slice(1, close).toLowerCase();
	}
	return (hostPort.split(":")[0] ?? "").toLowerCase();
}

const RESOURCE_TYPE_ALIASES: Record<string, string> = {
	xhr: "xmlhttprequest",
	xmlhttprequest: "xmlhttprequest",
	mainframe: "main_frame",
	subframe: "sub_frame",
	cs_preport: "csp_report"
};

/** Normalizes a resource-type string (MV2 webRequest / DNR spellings). */
export function normalizeResourceType(value: unknown): string {
	if (typeof value !== "string") return "";
	const lowered = value.trim().toLowerCase();
	return RESOURCE_TYPE_ALIASES[lowered] ?? lowered;
}

const REGEX_SPECIALS = new Set([".", "+", "?", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);

/**
 * Compiles a DNR `urlFilter` to a RegExp.
 * `*` matches any run of characters, a leading/trailing `|` anchors to the
 * start/end of the URL, and `^` matches a separator character (anything
 * other than alphanumerics, `_`, `-`, `.`, `%`) or the end of the string.
 * Without anchors the filter is a substring search. Matching is
 * case-insensitive unless `caseSensitive` is set.
 */
export function compileUrlFilter(filter: string, caseSensitive = false): RegExp {
	let source = "";
	for (let i = 0; i < filter.length; i += 1) {
		const ch = filter.charAt(i);
		if (ch === "*") {
			source += ".*";
		} else if (ch === "|" && i === 0) {
			source += "^";
		} else if (ch === "|" && i === filter.length - 1) {
			source += "$";
		} else if (ch === "^") {
			source += "(?:[^0-9A-Za-z_\\-.%]|$)";
		} else if (REGEX_SPECIALS.has(ch)) {
			source += `\\${ch}`;
		} else {
			source += ch;
		}
	}
	return new RegExp(source, caseSensitive ? "" : "i");
}

/** Tests a URL against a DNR `urlFilter`. Never throws. */
export function matchUrlFilter(
	filter: unknown,
	url: unknown,
	caseSensitive = false
): boolean {
	try {
		if (
			typeof filter !== "string" ||
			filter.length === 0 ||
			typeof url !== "string" ||
			url.length === 0
		) {
			return false;
		}
		return compileUrlFilter(filter, caseSensitive).test(url);
	} catch {
		return false;
	}
}

function effectiveActionOf(rule: DnrRule): EffectiveAction {
	const raw = typeof rule.action?.type === "string" ? rule.action.type.toLowerCase() : "";
	if (raw === "block") return "block";
	if (raw === "redirect") return "redirect";
	if (raw === "allow" || raw === "allowallrequests") return "allow";
	if (raw === "upgradescheme") return "upgradeScheme";
	if (raw === "modifyheaders") return "modifyHeaders";
	return null;
}

const VALID_HEADER_OPERATIONS = new Set(["set", "append", "remove"]);
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_HEADER_VALUE_LENGTH = 4096;
const MAX_HEADER_OPS_PER_LIST = 200;

/**
 * Sanitizes raw header operations into fresh {@link DnrHeaderOp} clones.
 * An op is dropped when its header is not a non-empty string (after
 * trimming) of at most 128 chars, its operation (lowercased) is not one
 * of `set`/`append`/`remove`, or — for `set`/`append` — its value is not
 * a string of at most 4096 chars. `remove` ops ignore any value. At most
 * `limit` ops are returned.
 */
function sanitizeHeaderOps(value: unknown, limit: number = MAX_HEADER_OPS_PER_LIST): DnrHeaderOp[] {
	if (!Array.isArray(value) || limit <= 0) return [];
	const result: DnrHeaderOp[] = [];
	for (const entry of value) {
		if (result.length >= limit) break;
		if (!isRecord(entry)) continue;
		if (typeof entry.header !== "string") continue;
		const header = entry.header.trim();
		if (header.length === 0 || header.length > MAX_HEADER_NAME_LENGTH) continue;
		if (typeof entry.operation !== "string") continue;
		const operation = entry.operation.trim().toLowerCase();
		if (!VALID_HEADER_OPERATIONS.has(operation)) continue;
		if (operation === "remove") {
			result.push({ header, operation });
			continue;
		}
		if (typeof entry.value !== "string" || entry.value.length > MAX_HEADER_VALUE_LENGTH) continue;
		result.push({ header, operation, value: entry.value });
	}
	return result;
}

function substituteRegex(substitution: string, match: RegExpExecArray | string[]): string {
	return substitution
		.replace(/\\([0-9])/g, (_whole, digit: string) => {
			const group = match[Number(digit)];
			return group === undefined ? "" : String(group);
		})
		.replace(/\$([0-9])/g, (_whole, digit: string) => {
			const group = match[Number(digit)];
			return group === undefined ? "" : String(group);
		});
}

interface NormalizedRequest {
	url: string;
	requestHost: string;
	initiatorHost: string;
	tabId?: number;
	method?: string;
}

function normalizeRequest(
	url: unknown,
	initiator: EvaluateInitiatorInput
): NormalizedRequest {
	const text = typeof url === "string" ? url : String(url ?? "");
	let initiatorHost = "";
	let tabId: number | undefined;
	let method: string | undefined;
	if (typeof initiator === "string") {
		initiatorHost = hostOf(initiator);
	} else if (isRecord(initiator)) {
		const obj = initiator as EvaluateInitiator;
		initiatorHost =
			hostOf(obj.initiatorDomain) ||
			hostOf(obj.initiator) ||
			hostOf(obj.origin) ||
			hostOf(obj.url);
		if (typeof obj.tabId === "number" && Number.isFinite(obj.tabId)) tabId = obj.tabId;
		if (typeof obj.method === "string" && obj.method.length > 0) {
			method = obj.method.toUpperCase();
		}
	}
	return { url: text, requestHost: hostOf(text), initiatorHost, tabId, method };
}

export class RequestRuleEngine {
	private readonly byExt = new Map<string, ExtBuckets>();
	private seq = 0;

	private bucketFor(extId: string): ExtBuckets {
		let bucket = this.byExt.get(extId);
		if (!bucket) {
			bucket = { static: [], dynamic: [], session: [], rulesets: new Map() };
			this.byExt.set(extId, bucket);
		}
		return bucket;
	}

	private compile(extId: string, kind: DnrRuleKind, rulesetId: string | undefined, rawRule: unknown): CompiledRule | null {
		if (!isRecord(rawRule)) return null;
		const rule = clone(rawRule) as DnrRule;
		const id = Number(rule.id);
		if (!Number.isFinite(id)) return null;
		rule.id = id;
		const priority =
			typeof rule.priority === "number" && Number.isFinite(rule.priority)
				? rule.priority
				: 1;
		rule.priority = priority;
		if (!isRecord(rule.action)) rule.action = { type: "" };
		if (!isRecord(rule.condition)) rule.condition = {};

		const condition = rule.condition;
		let urlFilterRe: RegExp | null = null;
		let urlFilterInvalid = false;
		if (typeof condition.urlFilter === "string" && condition.urlFilter.length > 0) {
			try {
				urlFilterRe = compileUrlFilter(
					condition.urlFilter,
					condition.isUrlFilterCaseSensitive === true
				);
			} catch {
				urlFilterInvalid = true;
			}
		}
		let regexFilterRe: RegExp | null = null;
		let regexFilterInvalid = false;
		if (typeof condition.regexFilter === "string" && condition.regexFilter.length > 0) {
			try {
				regexFilterRe = new RegExp(condition.regexFilter);
			} catch {
				regexFilterInvalid = true;
			}
		}
		const action = effectiveActionOf(rule);
		this.seq += 1;
		return {
			extId,
			kind,
			rulesetId,
			rule,
			id,
			priority,
			action,
			actionRank: action === null ? 0 : (ACTION_RANK[action] ?? 0),
			urlFilterRe,
			urlFilterInvalid,
			regexFilterRe,
			regexFilterInvalid,
			seq: this.seq
		};
	}

	private compileAll(
		extId: string,
		kind: DnrRuleKind,
		rulesetId: string | undefined,
		rules: unknown
	): CompiledRule[] {
		if (!Array.isArray(rules)) return [];
		const compiled: CompiledRule[] = [];
		for (const raw of rules) {
			const entry = this.compile(extId, kind, rulesetId, raw);
			if (entry) compiled.push(entry);
		}
		return compiled;
	}

	/**
	 * Loads (or replaces) a static ruleset for an extension. Rulesets are
	 * keyed by `rulesetId` when given; without one they form an anonymous,
	 * always-enabled static set that a second load replaces.
	 */
	loadStatic(extId: string, rules: unknown, rulesetId?: string): void {
		if (!extId) return;
		const bucket = this.bucketFor(extId);
		const key = rulesetId ?? "";
		bucket.static = bucket.static.filter((entry) => (entry.rulesetId ?? "") !== key);
		bucket.static.push(...this.compileAll(extId, "static", rulesetId, rules));
		if (rulesetId && !bucket.rulesets.has(rulesetId)) {
			bucket.rulesets.set(rulesetId, true);
		}
	}

	/** Removes all static rulesets of an extension (dynamic/session stay). */
	clearStatic(extId: string): void {
		const bucket = this.byExt.get(extId);
		if (!bucket) return;
		bucket.static = [];
		bucket.rulesets.clear();
	}

	/** Removes every rule (static, dynamic, session) of an extension. */
	clearExtension(extId: string): void {
		this.byExt.delete(extId);
	}

	clearAll(): void {
		this.byExt.clear();
	}

	clear(): void {
		this.clearAll();
	}

	private applyRules(
		extId: string,
		kind: "dynamic" | "session",
		rulesOrOptions: unknown,
		mode?: string
	): void {
		if (!extId) return;
		const bucket = this.bucketFor(extId);
		let list = bucket[kind];

		const upsert = (incoming: CompiledRule[]): void => {
			const byId = new Map(list.map((entry) => [entry.id, entry]));
			for (const entry of incoming) byId.set(entry.id, entry);
			list = [...byId.values()];
		};
		const removeIds = (ids: Iterable<number>): void => {
			const drop = new Set(ids);
			list = list.filter((entry) => !drop.has(entry.id));
		};

		if (isRecord(rulesOrOptions) && !Array.isArray(rulesOrOptions)) {
			if (Array.isArray(rulesOrOptions.removeRuleIds)) {
				removeIds(toNumberList(rulesOrOptions.removeRuleIds));
			}
			if (Array.isArray(rulesOrOptions.addRules)) {
				upsert(this.compileAll(extId, kind, undefined, rulesOrOptions.addRules));
			}
			bucket[kind] = list;
			return;
		}

		const normalizedMode = String(mode ?? "add").toLowerCase();
		if (normalizedMode === "replace") {
			list = [];
			upsert(this.compileAll(extId, kind, undefined, rulesOrOptions));
		} else if (normalizedMode === "remove") {
			const ids = Array.isArray(rulesOrOptions)
				? rulesOrOptions.map((entry) =>
						typeof entry === "number"
							? entry
							: isRecord(entry)
								? Number(entry.id)
								: Number(entry)
					)
				: toNumberList(rulesOrOptions);
			removeIds(ids.filter((id) => Number.isFinite(id)));
		} else {
			// "add" (default): upsert by rule id.
			upsert(this.compileAll(extId, kind, undefined, rulesOrOptions));
		}
		bucket[kind] = list;
	}

	/**
	 * Applies dynamic-rule updates. Accepts either a rule array plus a
	 * mode ("add" | "remove" | "replace") or a Chrome-style options
	 * object `{ addRules, removeRuleIds }`.
	 */
	updateDynamic(extId: string, rules: unknown, mode?: string): void {
		this.applyRules(extId, "dynamic", rules, mode);
	}

	/** Session-rule counterpart of {@link updateDynamic}. */
	updateSession(extId: string, rules: unknown, mode?: string): void {
		this.applyRules(extId, "session", rules, mode);
	}

	/** Chrome-style `updateEnabledRulesets({ enableRulesetIds, disableRulesetIds })`. */
	updateEnabledRulesets(
		extId: string,
		enableIds: readonly string[] = [],
		disableIds: readonly string[] = []
	): void {
		this.setEnabledRulesets(extId, enableIds, disableIds);
	}

	/**
	 * Enables/disables static rulesets. Accepts id lists or the Chrome
	 * options-object form `{ enableRulesetIds, disableRulesetIds }`.
	 */
	setEnabledRulesets(
		extId: string,
		enableIdsOrOptions: readonly string[] | { enableRulesetIds?: unknown; disableRulesetIds?: unknown } = [],
		disableIds: readonly string[] = []
	): void {
		if (!extId) return;
		const bucket = this.bucketFor(extId);
		let enableIds: string[] = [];
		let disableList: string[] = [];
		if (Array.isArray(enableIdsOrOptions)) {
			enableIds = enableIdsOrOptions.map((id) => String(id));
			disableList = disableIds.map((id) => String(id));
		} else if (isRecord(enableIdsOrOptions)) {
			enableIds = toStringList(enableIdsOrOptions.enableRulesetIds);
			disableList = toStringList(enableIdsOrOptions.disableRulesetIds);
		}
		for (const id of enableIds) bucket.rulesets.set(id, true);
		for (const id of disableList) bucket.rulesets.set(id, false);
	}

	getEnabledRulesets(extId: string): string[] {
		const bucket = this.byExt.get(extId);
		if (!bucket) return [];
		return [...bucket.rulesets.entries()]
			.filter(([, enabled]) => enabled)
			.map(([id]) => id);
	}

	private rulesOf(extId: string, kind?: DnrRuleKind): CompiledRule[] {
		const collect = (id: string): CompiledRule[] => {
			const bucket = this.byExt.get(id);
			if (!bucket) return [];
			if (kind) return [...bucket[kind]];
			return [...bucket.static, ...bucket.dynamic, ...bucket.session];
		};
		if (extId) return collect(extId);
		const all: CompiledRule[] = [];
		for (const id of this.byExt.keys()) all.push(...collect(id));
		return all;
	}

	/**
	 * Returns cloned rules. With no arguments, every loaded rule; with an
	 * extension id, that extension's rules; with a kind as the second
	 * argument ("static" | "dynamic" | "session"), only that source.
	 */
	getRules(extId?: string, kind?: DnrRuleKind): DnrRule[] {
		return this.rulesOf(extId ?? "", kind)
			.sort((a, b) => a.id - b.id || a.seq - b.seq)
			.map((entry) => clone(entry.rule));
	}

	getStaticRules(extId: string): DnrRule[] {
		return this.getRules(extId, "static");
	}

	getDynamicRules(extId: string): DnrRule[] {
		return this.getRules(extId, "dynamic");
	}

	getSessionRules(extId: string): DnrRule[] {
		return this.getRules(extId, "session");
	}

	private redirectUrlFor(
		entry: CompiledRule,
		request: NormalizedRequest,
		regexMatch: RegExpExecArray | null
	): string | undefined {
		const redirect = entry.rule.action.redirect;
		if (entry.action === "upgradeScheme") {
			return request.url.replace(/^http:/i, "https:");
		}
		if (!isRecord(redirect)) return undefined;
		if (typeof redirect.url === "string" && redirect.url.length > 0) return redirect.url;
		if (typeof redirect.regexSubstitution === "string" && redirect.regexSubstitution.length > 0) {
			const match = regexMatch ?? [request.url];
			return substituteRegex(redirect.regexSubstitution, match);
		}
		if (typeof redirect.extensionPath === "string" && redirect.extensionPath.length > 0) {
			return `chrome-extension://${entry.extId}/${redirect.extensionPath.replace(/^\/+/, "")}`;
		}
		return undefined;
	}

	private matchEntry(
		entry: CompiledRule,
		request: NormalizedRequest,
		resourceType: string
	): { regexMatch: RegExpExecArray | null } | null {
		if (entry.action === null) return null;
		const condition = entry.rule.condition;

		if (entry.urlFilterInvalid || entry.regexFilterInvalid) return null;
		if (entry.urlFilterRe && !entry.urlFilterRe.test(request.url)) return null;

		let regexMatch: RegExpExecArray | null = null;
		if (entry.regexFilterRe) {
			regexMatch = entry.regexFilterRe.exec(request.url);
			if (!regexMatch) return null;
		}

		const type = normalizeResourceType(resourceType);
		const resourceTypes = toStringList(condition.resourceTypes).map(normalizeResourceType);
		if (resourceTypes.length > 0) {
			if (!type || !resourceTypes.includes(type)) return null;
		}
		const excludedTypes = toStringList(condition.excludedResourceTypes).map(
			normalizeResourceType
		);
		if (type && excludedTypes.includes(type)) return null;

		const initiatorDomains = [
			...toStringList(condition.initiatorDomains),
			...toStringList(condition.domains)
		];
		if (initiatorDomains.length > 0) {
			if (!request.initiatorHost || !domainMatches(request.initiatorHost, initiatorDomains)) {
				return null;
			}
		}
		const excludedInitiatorDomains = [
			...toStringList(condition.excludedInitiatorDomains),
			...toStringList(condition.excludedDomains)
		];
		if (
			request.initiatorHost &&
			excludedInitiatorDomains.length > 0 &&
			domainMatches(request.initiatorHost, excludedInitiatorDomains)
		) {
			return null;
		}

		const requestDomains = toStringList(condition.requestDomains);
		if (requestDomains.length > 0 && !domainMatches(request.requestHost, requestDomains)) {
			return null;
		}
		const excludedRequestDomains = toStringList(condition.excludedRequestDomains);
		if (
			excludedRequestDomains.length > 0 &&
			domainMatches(request.requestHost, excludedRequestDomains)
		) {
			return null;
		}

		// tabId conditions are ignored when the tab is unknown (-1 / unset).
		if (request.tabId !== undefined && request.tabId !== -1) {
			const tabIds = toNumberList(condition.tabIds);
			if (tabIds.length > 0 && !tabIds.includes(request.tabId)) return null;
			if (toNumberList(condition.excludedTabIds).includes(request.tabId)) return null;
		}

		if (request.method) {
			const methods = toStringList(condition.requestMethods).map((m) => m.toUpperCase());
			if (methods.length > 0 && !methods.includes(request.method)) return null;
			const excludedMethods = toStringList(condition.excludedRequestMethods).map((m) =>
				m.toUpperCase()
			);
			if (excludedMethods.includes(request.method)) return null;
		}

		return { regexMatch };
	}

	/**
	 * Every rule matching the request, best first (priority, then action
	 * rank block > redirect > modifyHeaders > allow, then load order).
	 */
	matches(
		url: string,
		resourceType?: string,
		initiator?: EvaluateInitiatorInput,
		options?: EvaluateOptions
	): MatchedRule[] {
		const request = normalizeRequest(url, initiator);
		const type = typeof resourceType === "string" ? resourceType : "";
		const extFilter = options?.extIds ? new Set(options.extIds) : null;
		const hits: Array<{ entry: CompiledRule; regexMatch: RegExpExecArray | null }> = [];

		for (const [extId, bucket] of this.byExt.entries()) {
			if (extFilter && !extFilter.has(extId)) continue;
			const candidates: CompiledRule[] = [];
			for (const entry of bucket.static) {
				if (entry.rulesetId && bucket.rulesets.get(entry.rulesetId) === false) continue;
				candidates.push(entry);
			}
			candidates.push(...bucket.dynamic, ...bucket.session);
			for (const entry of candidates) {
				const matched = this.matchEntry(entry, request, type);
				if (matched) hits.push({ entry, regexMatch: matched.regexMatch });
			}
		}

		hits.sort(
			(a, b) =>
				b.entry.priority - a.entry.priority ||
				b.entry.actionRank - a.entry.actionRank ||
				a.entry.seq - b.entry.seq
		);

		return hits.map(({ entry, regexMatch }) => {
			const action = entry.action === "upgradeScheme" ? "redirect" : (entry.action as DnrActionType);
			const redirectUrl =
				action === "redirect" ? this.redirectUrlFor(entry, request, regexMatch) : undefined;
			const matched: MatchedRule = {
				extId: entry.extId,
				ruleId: entry.id,
				kind: entry.kind,
				priority: entry.priority,
				action,
				rule: clone(entry.rule)
			};
			if (entry.rulesetId) matched.rulesetId = entry.rulesetId;
			if (redirectUrl !== undefined) matched.redirectUrl = redirectUrl;
			return matched;
		});
	}

	/**
	 * Evaluates the winning rule for a request, or null when no rule
	 * matches. `initiator` may be an initiator URL/origin string or an
	 * object carrying initiator/tabId/method details.
	 */
	evaluate(
		url: string,
		resourceType?: string,
		initiator?: EvaluateInitiatorInput,
		options?: EvaluateOptions
	): RuleEvaluation | null {
		const [best] = this.matches(url, resourceType, initiator, options);
		if (!best) return null;
		const evaluation: RuleEvaluation = {
			action: best.action,
			extId: best.extId,
			ruleId: best.ruleId,
			kind: best.kind,
			priority: best.priority
		};
		if (best.rulesetId) evaluation.rulesetId = best.rulesetId;
		if (best.redirectUrl !== undefined) evaluation.redirectUrl = best.redirectUrl;
		if (best.action === "modifyHeaders") {
			evaluation.requestHeaders = sanitizeHeaderOps(best.rule.action?.requestHeaders);
			evaluation.responseHeaders = sanitizeHeaderOps(best.rule.action?.responseHeaders);
		}
		return evaluation;
	}

	/**
	 * Collects header operations from ALL matching `modifyHeaders` rules,
	 * in {@link matches} order (priority descending, then action rank,
	 * then load order). Each op is sanitized (see `sanitizeHeaderOps`):
	 * trimmed non-empty header of at most 128 chars, lowercased
	 * `set`/`append`/`remove` operation, string value of at most 4096
	 * chars for `set`/`append` (`remove` ignores value); at most 200 ops
	 * per list.
	 *
	 * Chrome semantics: header modification only applies when the overall
	 * winning action (`matches()[0]`) is `modifyHeaders`. If a
	 * higher-priority (or higher-ranked at equal priority) block, redirect,
	 * or allow rule outranks the modifyHeaders rules, both lists are empty.
	 */
	collectHeaderOps(
		url: string,
		resourceType?: string,
		initiator?: EvaluateInitiatorInput,
		options?: EvaluateOptions
	): { requestHeaders: DnrHeaderOp[]; responseHeaders: DnrHeaderOp[] } {
		const matched = this.matches(url, resourceType, initiator, options);
		if (matched.length === 0 || matched[0].action !== "modifyHeaders") {
			return { requestHeaders: [], responseHeaders: [] };
		}
		const requestHeaders: DnrHeaderOp[] = [];
		const responseHeaders: DnrHeaderOp[] = [];
		for (const entry of matched) {
			if (entry.action !== "modifyHeaders") continue;
			if (requestHeaders.length < MAX_HEADER_OPS_PER_LIST) {
				requestHeaders.push(
					...sanitizeHeaderOps(
						entry.rule.action?.requestHeaders,
						MAX_HEADER_OPS_PER_LIST - requestHeaders.length
					)
				);
			}
			if (responseHeaders.length < MAX_HEADER_OPS_PER_LIST) {
				responseHeaders.push(
					...sanitizeHeaderOps(
						entry.rule.action?.responseHeaders,
						MAX_HEADER_OPS_PER_LIST - responseHeaders.length
					)
				);
			}
		}
		return { requestHeaders, responseHeaders };
	}

	/**
	 * Returns cloned rules for ENABLED rules only, for feeding the
	 * service-worker copy (`public/sw.js`) so subresource requests can be
	 * evaluated in the SW. Static rules whose ruleset is disabled
	 * (`bucket.rulesets.get(id) === false`) are excluded; anonymous static
	 * rules (no rulesetId) and all dynamic/session rules are included.
	 * Order is by extension insertion, then load order (`seq`).
	 */
	snapshotRulesForSw(): Array<{ extId: string; kind: DnrRuleKind; rulesetId?: string; rule: DnrRule }> {
		const snapshot: Array<{ extId: string; kind: DnrRuleKind; rulesetId?: string; rule: DnrRule }> = [];
		for (const [extId, bucket] of this.byExt.entries()) {
			const entries: CompiledRule[] = [];
			for (const entry of bucket.static) {
				if (entry.rulesetId && bucket.rulesets.get(entry.rulesetId) === false) continue;
				entries.push(entry);
			}
			entries.push(...bucket.dynamic, ...bucket.session);
			entries.sort((a, b) => a.seq - b.seq);
			for (const entry of entries) {
				const item: { extId: string; kind: DnrRuleKind; rulesetId?: string; rule: DnrRule } = {
					extId,
					kind: entry.kind,
					rule: clone(entry.rule)
				};
				if (entry.rulesetId) item.rulesetId = entry.rulesetId;
				snapshot.push(item);
			}
		}
		return snapshot;
	}
}

export default RequestRuleEngine;
