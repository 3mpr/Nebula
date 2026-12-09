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
}

/** The browser action (toolbar button) declaration. */
export interface ExtensionAction {
  default_popup?: string;
  default_title?: string;
  default_icon?: string | Record<string, string>;
}

/** A Manifest V2 or V3 extension manifest. */
export interface ExtensionManifest {
  manifest_version: 2 | 3;
  name: string;
  version: string;
  description?: string;
  permissions?: string[];
  host_permissions?: string[];
  background?: {
    service_worker?: string;
    type?: string;
    scripts?: string[];
    persistent?: boolean;
  };
  action?: ExtensionAction;
  browser_action?: ExtensionAction;
  page_action?: ExtensionAction;
  sandbox?: { pages: string[] };
  content_security_policy?:
    | string
    | { extension_pages?: string; sandbox?: string; script_src?: string };
  content_scripts?: ContentScriptSpec[];
  options_page?: string;
  options_ui?: { page: string; open_in_tab?: boolean };
  icons?: Record<string, string>;
  web_accessible_resources?: Array<{ resources: string[]; matches: string[] }> | string[];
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
}

/** Supported `chrome.storage` areas. */
export type StorageAreaName = 'local' | 'session' | 'sync';
