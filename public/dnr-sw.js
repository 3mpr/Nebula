/**
 * Service-worker-side declarativeNetRequest evaluator (plain JS).
 *
 * Loaded from public/sw.js via `importScripts('./dnr-sw.js')` — the SW cannot
 * import TS modules, so this file has no imports/exports and attaches its API
 * to `globalThis.SF_DNR`. Matching semantics intentionally mirror
 * src/utils/extensions/requestRules.ts: `urlFilter` (`*` wildcard, leading/
 * trailing `|` anchors, `^` separator = non-[0-9A-Za-z_\-.%] or end,
 * case-insensitive unless `isUrlFilterCaseSensitive`), `regexFilter` partial
 * RegExp test, resource-type / initiator-domain / request-domain / tabId /
 * request-method conditions (tabId conditions ignored when the request tab
 * is unknown, -1 or unset), and domain suffix matching on a dot boundary.
 *
 * Snapshot format (from the host; only enabled rules are sent):
 *   { version: 1, rules: [{ extId, kind: "static"|"dynamic"|"session",
 *     rulesetId?, rule: { id, priority?, action, condition } }] }
 *
 * Precedence: priority desc, then action rank (block 5, redirect 4,
 * upgradeScheme 4, modifyHeaders 2, allow 1), then load order. When the
 * winner is modifyHeaders, header ops are collected from every matching
 * modifyHeaders rule (priority desc); block/redirect/allow winners carry no
 * header ops.
 */
(function (global) {
	'use strict';

	var MAX_RULES = 50000;
	var MAX_HEADER_OPS = 200;

	var ACTION_RANK = {
		block: 5,
		redirect: 4,
		upgradeScheme: 4,
		modifyHeaders: 2,
		allow: 1
	};

	var RESOURCE_TYPE_ALIASES = {
		xhr: 'xmlhttprequest',
		xmlhttprequest: 'xmlhttprequest',
		mainframe: 'main_frame',
		subframe: 'sub_frame',
		cs_preport: 'csp_report'
	};

	function isRecord(value) {
		return value !== null && typeof value === 'object' && !Array.isArray(value);
	}

	function toStringList(value) {
		if (Array.isArray(value)) {
			var out = [];
			for (var i = 0; i < value.length; i += 1) {
				if (typeof value[i] === 'string' && value[i].length > 0) out.push(value[i]);
			}
			return out;
		}
		return typeof value === 'string' && value.length > 0 ? [value] : [];
	}

	function toNumberList(value) {
		var out = [];
		if (Array.isArray(value)) {
			for (var i = 0; i < value.length; i += 1) {
				var numeric = Number(value[i]);
				if (Number.isFinite(numeric)) out.push(numeric);
			}
			return out;
		}
		var single = Number(value);
		if (
			value !== undefined &&
			value !== null &&
			value !== '' &&
			Number.isFinite(single)
		) {
			out.push(single);
		}
		return out;
	}

	function normalizeDomain(value) {
		var domain = String(value === null || value === undefined ? '' : value)
			.toLowerCase()
			.trim();
		if (domain.slice(0, 2) === '*.') domain = domain.slice(2);
		while (domain.charAt(0) === '.') domain = domain.slice(1);
		while (domain.charAt(domain.length - 1) === '.') domain = domain.slice(0, -1);
		return domain;
	}

	function normalizedDomainList(values) {
		var out = [];
		for (var i = 0; i < values.length; i += 1) {
			var domain = normalizeDomain(values[i]);
			if (domain) out.push(domain);
		}
		return out;
	}

	/** `domains` must already be normalized (see normalizedDomainList). */
	function domainMatches(host, domains) {
		var target = normalizeDomain(host);
		if (!target) return false;
		for (var i = 0; i < domains.length; i += 1) {
			var domain = domains[i];
			if (!domain) continue;
			if (target === domain || target.slice(-(domain.length + 1)) === '.' + domain) {
				return true;
			}
		}
		return false;
	}

	/** Extracts the lowercase hostname from a URL, origin, or bare host. */
	function hostOf(value) {
		if (typeof value !== 'string') return '';
		var text = value.trim();
		if (!text) return '';
		try {
			var parsed = new URL(text);
			if (parsed.hostname) return parsed.hostname.toLowerCase();
		} catch (error) {
			// Fall through to the manual parse below.
		}
		var withoutScheme = text.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
		var authority = withoutScheme.split(/[/?#]/)[0] || '';
		var at = authority.lastIndexOf('@');
		var hostPort = at === -1 ? authority : authority.slice(at + 1);
		if (hostPort.charAt(0) === '[') {
			var close = hostPort.indexOf(']');
			return close === -1
				? hostPort.toLowerCase()
				: hostPort.slice(1, close).toLowerCase();
		}
		return (hostPort.split(':')[0] || '').toLowerCase();
	}

	function normalizeResourceType(value) {
		if (typeof value !== 'string') return '';
		var lowered = value.trim().toLowerCase();
		return Object.prototype.hasOwnProperty.call(RESOURCE_TYPE_ALIASES, lowered)
			? RESOURCE_TYPE_ALIASES[lowered]
			: lowered;
	}

	var REGEX_SPECIALS = '.+?${}()|[]\\';

	/**
	 * Compiles a DNR `urlFilter` to a RegExp (same rules as requestRules.ts):
	 * `*` matches any run, leading/trailing `|` anchors start/end, `^` matches
	 * a separator or end of string; case-insensitive unless caseSensitive.
	 */
	function compileUrlFilter(filter, caseSensitive) {
		var source = '';
		for (var i = 0; i < filter.length; i += 1) {
			var ch = filter.charAt(i);
			if (ch === '*') {
				source += '.*';
			} else if (ch === '|' && i === 0) {
				source += '^';
			} else if (ch === '|' && i === filter.length - 1) {
				source += '$';
			} else if (ch === '^') {
				source += '(?:[^0-9A-Za-z_\\-.%]|$)';
			} else if (REGEX_SPECIALS.indexOf(ch) !== -1) {
				source += '\\' + ch;
			} else {
				source += ch;
			}
		}
		return new RegExp(source, caseSensitive ? '' : 'i');
	}

	function substituteRegex(substitution, match) {
		return substitution
			.replace(/\\([0-9])/g, function (_whole, digit) {
				var group = match[Number(digit)];
				return group === undefined ? '' : String(group);
			})
			.replace(/\$([0-9])/g, function (_whole, digit) {
				var group = match[Number(digit)];
				return group === undefined ? '' : String(group);
			});
	}

	function normalizeHeaderOps(list) {
		var out = [];
		if (!Array.isArray(list)) return out;
		for (var i = 0; i < list.length; i += 1) {
			var entry = list[i];
			if (!isRecord(entry)) continue;
			var header = typeof entry.header === 'string' ? entry.header.trim() : '';
			if (!header) continue;
			var operation =
				typeof entry.operation === 'string'
					? entry.operation.trim().toLowerCase()
					: '';
			if (operation !== 'set' && operation !== 'append' && operation !== 'remove') {
				continue;
			}
			var op = { header: header, operation: operation };
			if (typeof entry.value === 'string') {
				op.value = entry.value;
			} else if (operation !== 'remove') {
				op.value =
					entry.value === null || entry.value === undefined
						? ''
						: String(entry.value);
			}
			out.push(op);
		}
		return out;
	}

	function cloneHeaderOps(ops) {
		var out = [];
		for (var i = 0; i < ops.length; i += 1) {
			var op = { header: ops[i].header, operation: ops[i].operation };
			if (Object.prototype.hasOwnProperty.call(ops[i], 'value')) op.value = ops[i].value;
			out.push(op);
		}
		return out;
	}

	/** Effective action, or null for unsupported/unknown action types. */
	function effectiveActionOf(rawType) {
		var raw = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
		if (raw === 'block') return 'block';
		if (raw === 'redirect') return 'redirect';
		if (raw === 'allow' || raw === 'allowallrequests') return 'allow';
		if (raw === 'upgradescheme') return 'upgradeScheme';
		if (raw === 'modifyheaders') return 'modifyHeaders';
		return null;
	}

	/** Action name used in verdicts/matched entries (allowAllRequests -> allow,
	 *  upgradeScheme -> redirect, mirroring requestRules.ts). */
	function verdictActionOf(effective) {
		return effective === 'upgradeScheme' ? 'redirect' : effective;
	}

	function compile(snapshot) {
		var rules = [];
		try {
			if (!isRecord(snapshot) || !Array.isArray(snapshot.rules)) {
				return { rules: rules };
			}
			for (var index = 0; index < snapshot.rules.length; index += 1) {
				if (rules.length >= MAX_RULES) break;
				try {
					var entry = snapshot.rules[index];
					if (!isRecord(entry)) continue;
					var extId = typeof entry.extId === 'string' ? entry.extId : '';
					if (!extId) continue;
					var rawRule = entry.rule;
					if (!isRecord(rawRule)) continue;
					if (
						rawRule.id === null ||
						rawRule.id === undefined ||
						rawRule.id === '' ||
						typeof rawRule.id === 'boolean' ||
						typeof rawRule.id === 'object'
					) {
						continue;
					}
					var id = Number(rawRule.id);
					if (!Number.isFinite(id)) continue;
					if (!isRecord(rawRule.action)) continue;
					var action = effectiveActionOf(rawRule.action.type);
					if (!action) continue;

					var priority = 1;
					if (typeof rawRule.priority === 'number' && Number.isFinite(rawRule.priority)) {
						priority = rawRule.priority;
					} else if (
						typeof rawRule.priority === 'string' &&
						rawRule.priority.trim() !== '' &&
						Number.isFinite(Number(rawRule.priority))
					) {
						priority = Number(rawRule.priority);
					}

					var condition = isRecord(rawRule.condition) ? rawRule.condition : {};

					var urlFilterRe = null;
					if (typeof condition.urlFilter === 'string' && condition.urlFilter.length > 0) {
						try {
							urlFilterRe = compileUrlFilter(
								condition.urlFilter,
								condition.isUrlFilterCaseSensitive === true
							);
						} catch (error) {
							continue;
						}
					}
					var regexFilterRe = null;
					if (
						typeof condition.regexFilter === 'string' &&
						condition.regexFilter.length > 0
					) {
						try {
							regexFilterRe = new RegExp(condition.regexFilter);
						} catch (error) {
							continue;
						}
					}

					var kind =
						entry.kind === 'static' ||
						entry.kind === 'dynamic' ||
						entry.kind === 'session'
							? entry.kind
							: 'static';
					var rulesetId =
						typeof entry.rulesetId === 'string' && entry.rulesetId.length > 0
							? entry.rulesetId
							: undefined;

					var rawRedirect = isRecord(rawRule.action.redirect)
						? rawRule.action.redirect
						: {};
					var redirect = {};
					if (typeof rawRedirect.url === 'string') redirect.url = rawRedirect.url;
					if (typeof rawRedirect.regexSubstitution === 'string') {
						redirect.regexSubstitution = rawRedirect.regexSubstitution;
					}
					if (typeof rawRedirect.extensionPath === 'string') {
						redirect.extensionPath = rawRedirect.extensionPath;
					}

					rules.push({
						extId: extId,
						kind: kind,
						rulesetId: rulesetId,
						id: id,
						priority: priority,
						action: action,
						actionRank: ACTION_RANK[action] || 0,
						seq: rules.length,
						redirect: redirect,
						requestHeaderOps:
							action === 'modifyHeaders'
								? normalizeHeaderOps(rawRule.action.requestHeaders)
								: [],
						responseHeaderOps:
							action === 'modifyHeaders'
								? normalizeHeaderOps(rawRule.action.responseHeaders)
								: [],
						urlFilterRe: urlFilterRe,
						regexFilterRe: regexFilterRe,
						resourceTypes: toStringList(condition.resourceTypes).map(
							normalizeResourceType
						),
						excludedResourceTypes: toStringList(
							condition.excludedResourceTypes
						).map(normalizeResourceType),
						initiatorDomains: normalizedDomainList(
							toStringList(condition.initiatorDomains).concat(
								toStringList(condition.domains)
							)
						),
						excludedInitiatorDomains: normalizedDomainList(
							toStringList(condition.excludedInitiatorDomains).concat(
								toStringList(condition.excludedDomains)
							)
						),
						requestDomains: normalizedDomainList(
							toStringList(condition.requestDomains)
						),
						excludedRequestDomains: normalizedDomainList(
							toStringList(condition.excludedRequestDomains)
						),
						tabIds: toNumberList(condition.tabIds),
						excludedTabIds: toNumberList(condition.excludedTabIds),
						requestMethods: toStringList(condition.requestMethods).map(
							function (method) {
								return method.toUpperCase();
							}
						),
						excludedRequestMethods: toStringList(
							condition.excludedRequestMethods
						).map(function (method) {
							return method.toUpperCase();
						})
					});
				} catch (error) {
					// A malformed entry (e.g. throwing getter) never aborts compile.
					continue;
				}
			}
		} catch (error) {
			// compile() never throws; return whatever was compiled so far.
		}
		return { rules: rules };
	}

	function redirectUrlFor(rule, requestUrl, regexMatch) {
		if (rule.action === 'upgradeScheme') {
			return requestUrl.replace(/^http:/i, 'https:');
		}
		var redirect = rule.redirect || {};
		if (typeof redirect.url === 'string' && redirect.url.length > 0) return redirect.url;
		if (
			typeof redirect.regexSubstitution === 'string' &&
			redirect.regexSubstitution.length > 0
		) {
			return substituteRegex(
				redirect.regexSubstitution,
				regexMatch || [requestUrl]
			);
		}
		if (typeof redirect.extensionPath === 'string' && redirect.extensionPath.length > 0) {
			return (
				'chrome-extension://' +
				rule.extId +
				'/' +
				redirect.extensionPath.replace(/^\/+/, '')
			);
		}
		return undefined;
	}

	function normalizeRequest(request) {
		var req = isRecord(request) ? request : {};
		var url =
			typeof req.url === 'string'
				? req.url
				: req.url === null || req.url === undefined
					? ''
					: String(req.url);
		var initiatorHost = '';
		var tabId = undefined;
		var method = undefined;
		var initiator = req.initiator;
		if (typeof initiator === 'string') {
			initiatorHost = hostOf(initiator);
		} else if (isRecord(initiator)) {
			initiatorHost =
				hostOf(initiator.initiatorDomain) ||
				hostOf(initiator.initiator) ||
				hostOf(initiator.origin) ||
				hostOf(initiator.url);
			if (typeof initiator.tabId === 'number' && Number.isFinite(initiator.tabId)) {
				tabId = initiator.tabId;
			}
			if (typeof initiator.method === 'string' && initiator.method.length > 0) {
				method = initiator.method.toUpperCase();
			}
		}
		if (!initiatorHost) {
			initiatorHost =
				hostOf(req.initiatorDomain) || hostOf(req.origin) || initiatorHost;
		}
		if (typeof req.tabId === 'number' && Number.isFinite(req.tabId)) tabId = req.tabId;
		if (typeof req.method === 'string' && req.method.length > 0) {
			method = req.method.toUpperCase();
		}
		return {
			url: url,
			requestHost: hostOf(url),
			initiatorHost: initiatorHost,
			tabId: tabId,
			method: method,
			resourceType: normalizeResourceType(req.resourceType)
		};
	}

	/** Returns { regexMatch } on a match, null otherwise. */
	function matchRule(rule, request) {
		if (rule.urlFilterRe && !rule.urlFilterRe.test(request.url)) return null;

		var regexMatch = null;
		if (rule.regexFilterRe) {
			regexMatch = rule.regexFilterRe.exec(request.url);
			if (!regexMatch) return null;
		}

		var type = request.resourceType;
		if (rule.resourceTypes.length > 0) {
			if (!type || rule.resourceTypes.indexOf(type) === -1) return null;
		}
		if (type && rule.excludedResourceTypes.indexOf(type) !== -1) return null;

		if (rule.initiatorDomains.length > 0) {
			if (
				!request.initiatorHost ||
				!domainMatches(request.initiatorHost, rule.initiatorDomains)
			) {
				return null;
			}
		}
		if (
			request.initiatorHost &&
			rule.excludedInitiatorDomains.length > 0 &&
			domainMatches(request.initiatorHost, rule.excludedInitiatorDomains)
		) {
			return null;
		}

		if (
			rule.requestDomains.length > 0 &&
			!domainMatches(request.requestHost, rule.requestDomains)
		) {
			return null;
		}
		if (
			rule.excludedRequestDomains.length > 0 &&
			domainMatches(request.requestHost, rule.excludedRequestDomains)
		) {
			return null;
		}

		// tabId conditions are ignored when the tab is unknown (-1 / unset).
		if (request.tabId !== undefined && request.tabId !== -1) {
			if (rule.tabIds.length > 0 && rule.tabIds.indexOf(request.tabId) === -1) {
				return null;
			}
			if (rule.excludedTabIds.indexOf(request.tabId) !== -1) return null;
		}

		if (request.method) {
			if (
				rule.requestMethods.length > 0 &&
				rule.requestMethods.indexOf(request.method) === -1
			) {
				return null;
			}
			if (rule.excludedRequestMethods.indexOf(request.method) !== -1) return null;
		}

		return { regexMatch: regexMatch };
	}

	function evaluate(engine, request) {
		var rules = engine && Array.isArray(engine.rules) ? engine.rules : [];
		var normalized = normalizeRequest(request);
		var hits = [];
		for (var i = 0; i < rules.length; i += 1) {
			var rule = rules[i];
			if (!isRecord(rule) || !rule.action) continue;
			var matched = null;
			try {
				matched = matchRule(rule, normalized);
			} catch (error) {
				continue;
			}
			if (matched) hits.push({ rule: rule, regexMatch: matched.regexMatch });
		}

		hits.sort(function (a, b) {
			return (
				b.rule.priority - a.rule.priority ||
				b.rule.actionRank - a.rule.actionRank ||
				a.rule.seq - b.rule.seq
			);
		});

		var matchedList = hits.map(function (hit) {
			return {
				extId: hit.rule.extId,
				ruleId: hit.rule.id,
				priority: hit.rule.priority,
				action: verdictActionOf(hit.rule.action),
				kind: hit.rule.kind
			};
		});

		if (hits.length === 0) {
			return {
				action: null,
				requestHeaderOps: [],
				responseHeaderOps: [],
				matched: []
			};
		}

		var winner = hits[0];
		var verdictAction = verdictActionOf(winner.rule.action);

		if (winner.rule.action === 'modifyHeaders') {
			var requestHeaderOps = [];
			var responseHeaderOps = [];
			for (var j = 0; j < hits.length; j += 1) {
				if (hits[j].rule.action !== 'modifyHeaders') continue;
				requestHeaderOps = requestHeaderOps.concat(
					cloneHeaderOps(hits[j].rule.requestHeaderOps || [])
				);
				responseHeaderOps = responseHeaderOps.concat(
					cloneHeaderOps(hits[j].rule.responseHeaderOps || [])
				);
			}
			return {
				action: 'modifyHeaders',
				requestHeaderOps: requestHeaderOps,
				responseHeaderOps: responseHeaderOps,
				matched: matchedList
			};
		}

		var verdict = {
			action: verdictAction,
			requestHeaderOps: [],
			responseHeaderOps: [],
			matched: matchedList
		};
		if (verdictAction === 'redirect') {
			var redirectUrl = redirectUrlFor(
				winner.rule,
				normalized.url,
				winner.regexMatch
			);
			if (redirectUrl !== undefined) verdict.redirectUrl = redirectUrl;
		}
		return verdict;
	}

	/**
	 * Applies header ops to a `[name, value][]` list, returning a new list.
	 * `set` replaces every same-name header (case-insensitive) with one entry,
	 * `append` adds an entry, `remove` deletes same-name entries. Ops with an
	 * empty header name (and unknown operations) are ignored; at most the
	 * first 200 ops are processed.
	 */
	function applyHeaderOps(headers, ops) {
		var out = [];
		if (Array.isArray(headers)) {
			for (var i = 0; i < headers.length; i += 1) {
				if (Array.isArray(headers[i])) out.push(headers[i].slice());
			}
		}
		var list = Array.isArray(ops) ? ops.slice(0, MAX_HEADER_OPS) : [];
		for (var j = 0; j < list.length; j += 1) {
			var op = list[j];
			if (!isRecord(op)) continue;
			var header = typeof op.header === 'string' ? op.header.trim() : '';
			if (!header) continue;
			var operation =
				typeof op.operation === 'string' ? op.operation.trim().toLowerCase() : '';
			if (operation !== 'set' && operation !== 'append' && operation !== 'remove') {
				continue;
			}
			var value =
				typeof op.value === 'string'
					? op.value
					: op.value === null || op.value === undefined
						? ''
						: String(op.value);
			var lowered = header.toLowerCase();
			var sameName = function (entry) {
				return (
					typeof entry[0] === 'string' &&
					entry[0].trim().toLowerCase() === lowered
				);
			};
			if (operation === 'remove') {
				out = out.filter(function (entry) {
					return !sameName(entry);
				});
			} else if (operation === 'append') {
				out.push([header, value]);
			} else {
				// set: keep the first same-name slot, drop the rest.
				var replaced = false;
				var next = [];
				for (var k = 0; k < out.length; k += 1) {
					if (sameName(out[k])) {
						if (!replaced) {
							next.push([header, value]);
							replaced = true;
						}
					} else {
						next.push(out[k]);
					}
				}
				if (!replaced) next.push([header, value]);
				out = next;
			}
		}
		return out;
	}

	/**
	 * Parses an absolute URL into { origin, protocol, host, pathname, search }.
	 * Uses the native URL constructor when available (the SW); falls back to a
	 * manual parse in runtimes without a global URL (e.g. a bare vm context).
	 * Returns null for unparseable input.
	 */
	function parseAbsoluteUrl(urlString) {
		if (typeof URL === 'function') {
			try {
				var parsed = new URL(urlString);
				return {
					origin: parsed.origin,
					protocol: parsed.protocol,
					host: parsed.host,
					pathname: parsed.pathname || '',
					search: parsed.search || ''
				};
			} catch (error) {
				return null;
			}
		}
		var text = String(urlString).replace(/[\t\r\n]/g, '').trim();
		var authorityMatch =
			/^(?:([a-zA-Z][a-zA-Z0-9+.-]*):)?\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(?:#[\s\S]*)?$/.exec(
				text
			);
		if (authorityMatch) {
			var protocol = authorityMatch[1]
				? authorityMatch[1].toLowerCase() + ':'
				: 'https:';
			var authority = authorityMatch[2] || '';
			var at = authority.lastIndexOf('@');
			var host = at === -1 ? authority : authority.slice(at + 1);
			return {
				origin: protocol + '//' + host,
				protocol: protocol,
				host: host,
				pathname: authorityMatch[3] || '/',
				search: authorityMatch[4] || ''
			};
		}
		var schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):([^?#]*)(\?[^#]*)?(?:#[\s\S]*)?$/.exec(
			text
		);
		if (schemeMatch) {
			return {
				origin: 'null',
				protocol: schemeMatch[1].toLowerCase() + ':',
				host: '',
				pathname: schemeMatch[2] || '',
				search: schemeMatch[3] || ''
			};
		}
		return null;
	}

	// Nebula's Scramjet codec is RFC 4648 Base32 (no padding) of the UTF-8
	// target URL — see Loader.astro. The legacy encodeURIComponent segment
	// format is still accepted as a fallback. Scramjet $QP params appended
	// after the codec segment are stripped (real form params outside the
	// segment are preserved).
	var BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	var SCRAMJET_QP_PARAMS = {
		$rfp: 1, $rfs: 1, $module: 1, $tf: 1, $pf: 1, $iframe: 1, $mode: 1,
		$cred: 1, $dest: 1, $io: 1, $fs: 1, $csr: 1, $fakedataurl: 1
	};

	// Dependency-free UTF-8 codecs (TextEncoder/TextDecoder are not
	// present in every SW-like realm used to test this file).
	function utf8EncodeBytes(text) {
		var bytes = [];
		for (var ch of String(text)) {
			var cp = ch.codePointAt(0);
			if (cp < 0x80) bytes.push(cp);
			else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
			else if (cp < 0x10000) {
				bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
			} else {
				bytes.push(
					0xf0 | (cp >> 18),
					0x80 | ((cp >> 12) & 0x3f),
					0x80 | ((cp >> 6) & 0x3f),
					0x80 | (cp & 0x3f)
				);
			}
		}
		return bytes;
	}

	function utf8DecodeBytes(bytes) {
		var out = '';
		var i = 0;
		while (i < bytes.length) {
			var b0 = bytes[i];
			var cp;
			var extra;
			if (b0 < 0x80) { cp = b0; extra = 0; }
			else if (b0 >= 0xc2 && b0 <= 0xdf) { cp = b0 & 0x1f; extra = 1; }
			else if (b0 >= 0xe0 && b0 <= 0xef) { cp = b0 & 0x0f; extra = 2; }
			else if (b0 >= 0xf0 && b0 <= 0xf4) { cp = b0 & 0x07; extra = 3; }
			else throw new Error('invalid utf-8');
			if (i + extra >= bytes.length) throw new Error('invalid utf-8');
			for (var j = 1; j <= extra; j++) {
				var bx = bytes[i + j];
				if ((bx & 0xc0) !== 0x80) throw new Error('invalid utf-8');
				cp = (cp << 6) | (bx & 0x3f);
			}
			out += String.fromCodePoint(cp);
			i += extra + 1;
		}
		return out;
	}

	function base32Encode(text) {
		var bytes = utf8EncodeBytes(text);
		var bits = 0;
		var value = 0;
		var out = '';
		for (var i = 0; i < bytes.length; i++) {
			value = (value << 8) | bytes[i];
			bits += 8;
			while (bits >= 5) {
				out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
				bits -= 5;
				if (bits < 32) value &= (1 << bits) - 1;
			}
		}
		if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
		return out;
	}

	function base32Decode(segment) {
		if (typeof segment !== 'string') return null;
		var clean = segment.trim().toUpperCase().replace(/=+$/, '');
		if (!clean) return null;
		var bits = 0;
		var value = 0;
		var bytes = [];
		for (var i = 0; i < clean.length; i++) {
			var idx = BASE32_ALPHABET.indexOf(clean.charAt(i));
			if (idx === -1) return null;
			value = (value << 5) | idx;
			bits += 5;
			while (bits >= 8) {
				bits -= 8;
				bytes.push((value >>> bits) & 0xff);
			}
		}
		try {
			return utf8DecodeBytes(bytes);
		} catch (error) {
			return null;
		}
	}

	function stripScramjetQpParams(search) {
		if (!search || search === '?') return '';
		try {
			var raw = search.charAt(0) === '?' ? search.slice(1) : search;
			var kept = [];
			for (var part of raw.split('&')) {
				if (!part) continue;
				var key = part.split('=')[0];
				try { key = decodeURIComponent(key.replace(/\+/g, ' ')); } catch {}
				if (!SCRAMJET_QP_PARAMS[key]) kept.push(part);
			}
			return kept.length ? '?' + kept.join('&') : '';
		} catch (error) {
			return '';
		}
	}

	function appendOuterSearch(target, search) {
		var extra = stripScramjetQpParams(search);
		if (!extra) return target;
		return target + (target.indexOf('?') === -1 ? extra : '&' + extra.slice(1));
	}

	/**
	 * Decodes a proxied URL back to the real target URL. Production format
	 * is the Base32 codec segment (target incl. query); the legacy
	 * encodeURIComponent segment is accepted as fallback. Falls back to
	 * decoding the whole pathname and extracting from the first http(s)://
	 * occurrence. Returns null when no http(s) URL can be recovered;
	 * never throws.
	 */
	function decodeProxiedUrl(urlString) {
		try {
			if (typeof urlString !== 'string' || !urlString) return null;
			var parsed = parseAbsoluteUrl(urlString);
			if (!parsed) return null;
			var pathname = parsed.pathname || '';
			var segment = pathname.slice(pathname.lastIndexOf('/') + 1);
			if (segment) {
				var decodedB32 = base32Decode(segment);
				if (decodedB32 && /^https?:\/\//i.test(decodedB32)) {
					return appendOuterSearch(decodedB32, parsed.search);
				}
				try {
					var decoded = decodeURIComponent(segment);
					if (/^https?:\/\//i.test(decoded)) {
						return decoded + stripScramjetQpParams(parsed.search);
					}
				} catch (error) {
					// Malformed escape in the segment: try the whole pathname.
				}
			}
			try {
				var whole = decodeURIComponent(pathname);
				var loweredWhole = whole.toLowerCase();
				var httpIndex = loweredWhole.indexOf('http://');
				var httpsIndex = loweredWhole.indexOf('https://');
				var start;
				if (httpIndex === -1) start = httpsIndex;
				else if (httpsIndex === -1) start = httpIndex;
				else start = Math.min(httpIndex, httpsIndex);
				if (start >= 0) return whole.slice(start) + stripScramjetQpParams(parsed.search);
			} catch (error) {
				// Malformed escape in the pathname.
			}
			return null;
		} catch (error) {
			return null;
		}
	}

	/**
	 * URL href up to and including the `/` before the last pathname segment,
	 * for rebuilding proxied redirect URLs with proxiedUrlFor(). Null when the
	 * input is not a parseable URL string.
	 */
	function framePrefixOf(urlString) {
		try {
			if (typeof urlString !== 'string' || !urlString) return null;
			var parsed = parseAbsoluteUrl(urlString);
			if (!parsed) return null;
			var pathname = parsed.pathname || '';
			var slash = pathname.lastIndexOf('/');
			if (slash === -1) return null;
			var prefixPath = pathname.slice(0, slash + 1);
			if (parsed.origin && parsed.origin !== 'null') {
				return parsed.origin + prefixPath;
			}
			if (parsed.host) return parsed.protocol + '//' + parsed.host + prefixPath;
			return prefixPath;
		} catch (error) {
			return null;
		}
	}

	function proxiedUrlFor(framePrefixUrl, realTargetUrl) {
		var prefix =
			typeof framePrefixUrl === 'string'
				? framePrefixUrl
				: framePrefixUrl === null || framePrefixUrl === undefined
					? ''
					: String(framePrefixUrl);
		var target =
			typeof realTargetUrl === 'string'
				? realTargetUrl
				: realTargetUrl === null || realTargetUrl === undefined
					? ''
					: String(realTargetUrl);
		try {
			// Production codec is Base32 (see Loader.astro); an
			// encodeURIComponent segment would decode to garbage
			// inside Scramjet frames.
			return prefix + base32Encode(target);
		} catch (error) {
			return prefix + target;
		}
	}

	/**
	 * Maps a SW Request's destination/mode to a Chrome DNR resource type.
	 *
	 * fetch()/XHR conflation: in a service worker, `fetch()` calls and
	 * XMLHttpRequests are indistinguishable — both surface with destination ""
	 * (an explicit "fetch" destination is also seen from some harnesses).
	 * Chrome distinguishes them in-page, but the SW cannot, so both map to
	 * "xmlhttprequest"; destination-less loads are treated the same way.
	 */
	function resourceTypeFromDestination(destination, mode) {
		var dest =
			typeof destination === 'string' ? destination.trim().toLowerCase() : '';
		var requestMode = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
		if (requestMode === 'navigate' || dest === 'document') return 'main_frame';
		switch (dest) {
			case 'iframe':
				return 'sub_frame';
			case 'script':
				return 'script';
			case 'image':
				return 'image';
			case 'style':
				return 'stylesheet';
			case 'font':
				return 'font';
			case 'audio':
			case 'video':
				return 'media';
			case 'fetch':
			case '':
				return 'xmlhttprequest';
			default:
				return 'other';
		}
	}

	global.SF_DNR = {
		compile: compile,
		evaluate: evaluate,
		applyHeaderOps: applyHeaderOps,
		decodeProxiedUrl: decodeProxiedUrl,
		framePrefixOf: framePrefixOf,
		proxiedUrlFor: proxiedUrlFor,
		resourceTypeFromDestination: resourceTypeFromDestination
	};
})(globalThis);
