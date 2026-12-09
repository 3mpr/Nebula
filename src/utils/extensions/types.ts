// Type definitions for browser extensions (Manifest V2 and V3).

/** A content script declaration in `manifest.json`. */
export interface ContentScriptSpec {
	matches: string[];
	exclude_matches?: string[];
	js?: string[];
	css?: string[];
	run_at?: string;
	all_frames?: boolean;
	world?: string;
	include_globs?: string[];
	exclude_globs?: string[];
	match_about_blank?: boolean;
	match_origin_as_fallback?: boolean;
	[key: string]: unknown;
}

/** The browser action (toolbar button) declaration. */
export interface ExtensionAction {
	default_popup?: string;
	default_title?: string;
	default_icon?: string | Record<string, string>;
	[key: string]: unknown;
}

/**
 * A normalized Manifest V3 `web_accessible_resources` entry. Exactly one
 * of `matches` / `extension_ids` is a non-empty list.
 */
export interface NormalizedWarEntry {
	resources: string[];
	matches?: string[];
	extension_ids?: string[];
	use_dynamic_url?: boolean;
}

/** A Manifest V2 or V3 extension manifest. */
export interface ExtensionManifest {
	manifest_version: 2 | 3;
	name: string;
	version: string;
	description?: string;
	default_locale?: string;
	update_url?: string;
	key?: string;
	minimum_chrome_version?: string;
	devtools_page?: string;
	homepage_url?: string;
	short_name?: string;
	incognito?: string;
	permissions?: string[];
	host_permissions?: string[];
	optional_permissions?: string[];
	optional_host_permissions?: string[];
	background?: {
		service_worker?: string;
		type?: string;
		scripts?: string[];
		page?: string;
		persistent?: boolean;
		[key: string]: unknown;
	};
	action?: ExtensionAction;
	browser_action?: ExtensionAction;
	page_action?: ExtensionAction;
	sandbox?: { pages?: string[]; content_security_policy?: string; [key: string]: unknown };
	omnibox?: { keyword: string; [key: string]: unknown };
	side_panel?: { default_path: string; [key: string]: unknown };
	content_security_policy?:
		| string
		| { extension_pages?: string; sandbox?: string; script_src?: string };
	content_scripts?: ContentScriptSpec[];
	options_page?: string;
	options_ui?: { page: string; open_in_tab?: boolean };
	icons?: Record<string, string>;
	web_accessible_resources?: Array<NormalizedWarEntry | string>;
	commands?: Record<string, unknown>;
	[key: string]: unknown;
}

/** An extension installed in Nebula, with its parsed manifest. */
export interface InstalledExtension {
	id: string;
	name: string;
	version: string;
	description: string;
	manifest: ExtensionManifest;
	manifestVersion: 2 | 3;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
	lastError?: { message: string; at: number } | null;
	lifecycleVersion?: string;
	grantedPermissions?: string[];
	grantedHostPatterns?: string[];
}

/** Supported `chrome.storage` areas. */
export type StorageAreaName = 'local' | 'session' | 'sync';
