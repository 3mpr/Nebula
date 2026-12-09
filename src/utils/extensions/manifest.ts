import { ExtensionError } from './errors';
import type { ContentScriptSpec, ExtensionAction, ExtensionManifest } from './types';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(message: string): ExtensionError {
  return new ExtensionError('invalid-manifest', message);
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw invalid(`"${field}" must be an array of strings.`);
  }
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw invalid(`"${field}" must be an array of strings.`);
    }
  }
  return [...value];
}

function requiredStringArray(
  value: unknown,
  field: string,
  nonEmpty: boolean
): string[] {
  if (value === undefined) {
    throw invalid(`"${field}" is required and must be an array of strings.`);
  }
  const arr = optionalStringArray(value, field);
  if (arr === undefined) {
    throw invalid(`"${field}" is required and must be an array of strings.`);
  }
  if (nonEmpty && arr.length === 0) {
    throw invalid(`"${field}" must be a non-empty array of strings.`);
  }
  return arr;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw invalid(`"${field}" must be a string.`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw invalid(`"${field}" must be a boolean.`);
  }
  return value;
}

function normalizeContentScripts(value: unknown): ContentScriptSpec[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw invalid('"content_scripts" must be an array.');
  }
  return value.map((entry, i) => {
    const field = `content_scripts[${i}]`;
    if (!isPlainObject(entry)) {
      throw invalid(`"${field}" must be an object.`);
    }
    const cs: ContentScriptSpec = {
      matches: requiredStringArray(entry.matches, `${field}.matches`, true)
    };
    const excludeMatches = optionalStringArray(entry.exclude_matches, `${field}.exclude_matches`);
    if (excludeMatches !== undefined) cs.exclude_matches = excludeMatches;
    const js = optionalStringArray(entry.js, `${field}.js`);
    const css = optionalStringArray(entry.css, `${field}.css`);
    const hasJs = js !== undefined && js.length > 0;
    const hasCss = css !== undefined && css.length > 0;
    if (!hasJs && !hasCss) {
      throw invalid(`"${field}" must specify at least one of "js" or "css" as a non-empty array.`);
    }
    if (js !== undefined) cs.js = js;
    if (css !== undefined) cs.css = css;
    const includeGlobs = optionalStringArray(entry.include_globs, `${field}.include_globs`);
    if (includeGlobs !== undefined) cs.include_globs = includeGlobs;
    const excludeGlobs = optionalStringArray(entry.exclude_globs, `${field}.exclude_globs`);
    if (excludeGlobs !== undefined) cs.exclude_globs = excludeGlobs;
    const matchAboutBlank = optionalBoolean(entry.match_about_blank, `${field}.match_about_blank`);
    if (matchAboutBlank !== undefined) cs.match_about_blank = matchAboutBlank;
    const runAt = optionalString(entry.run_at, `${field}.run_at`);
    if (runAt !== undefined) cs.run_at = runAt;
    const allFrames = optionalBoolean(entry.all_frames, `${field}.all_frames`);
    if (allFrames !== undefined) cs.all_frames = allFrames;
    const world = optionalString(entry.world, `${field}.world`);
    if (world !== undefined) cs.world = world;
    return cs;
  });
}

type WebAccessibleResourceObject = { resources: string[]; matches: string[]; use_dynamic_url?: boolean };

function normalizeWebAccessibleResources(
  value: unknown,
  isMV2 = false
): ExtensionManifest['web_accessible_resources'] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw invalid('"web_accessible_resources" must be an array.');
  }
  const normalized: Array<string | WebAccessibleResourceObject> = value.map((entry, i) => {
    const field = `web_accessible_resources[${i}]`;
    // Legacy (MV2-style) string form, still seen in migrated MV3 manifests.
    if (typeof entry === 'string') return entry;
    if (!isPlainObject(entry)) {
      throw invalid(`"${field}" must be a string or an object with "resources" and "matches".`);
    }
    const resources = requiredStringArray(entry.resources, `${field}.resources`, true);
    const matches =
      entry.matches === undefined
        ? []
        : optionalStringArray(entry.matches, `${field}.matches`) ?? [];
    const obj: WebAccessibleResourceObject = { resources, matches };
    const useDynamicUrl = optionalBoolean(entry.use_dynamic_url, `${field}.use_dynamic_url`);
    if (useDynamicUrl !== undefined) obj.use_dynamic_url = useDynamicUrl;
    return obj;
  });
  if (isMV2) {
    const strings = normalized.filter((entry): entry is string => typeof entry === 'string');
    if (strings.length > 0) {
      if (strings.length === normalized.length) {
        return [{ resources: [...strings], matches: ['<all_urls>'] }];
      }
      // Mixed legacy/MV3 form: group the legacy strings into a single
      // MV3-style entry (at the position of the first string); object
      // entries are left unchanged.
      const grouped: WebAccessibleResourceObject = {
        resources: [...strings],
        matches: ['<all_urls>']
      };
      const mixed: Array<string | WebAccessibleResourceObject> = [];
      let groupedInserted = false;
      for (const entry of normalized) {
        if (typeof entry === 'string') {
          if (!groupedInserted) {
            mixed.push(grouped);
            groupedInserted = true;
          }
        } else {
          mixed.push(entry);
        }
      }
      return mixed as ExtensionManifest['web_accessible_resources'];
    }
  }
  return normalized as ExtensionManifest['web_accessible_resources'];
}

function normalizeBackground(
  value: unknown,
  isMV2 = false
): ExtensionManifest['background'] {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw invalid('"background" must be an object.');
  }
  const serviceWorker = optionalString(value.service_worker, 'background.service_worker');
  const type = optionalString(value.type, 'background.type');
  const scripts =
    value.scripts === undefined
      ? undefined
      : optionalStringArray(value.scripts, 'background.scripts');
  const persistent = optionalBoolean(value.persistent, 'background.persistent');
  if (isMV2 && serviceWorker === undefined && !(scripts !== undefined && scripts.length > 0)) {
    throw invalid(
      '"background" must specify "service_worker" or "scripts" (Manifest V2 background scripts or a Manifest V3 service worker).'
    );
  }
  const background: Record<string, unknown> = { ...value };
  if (serviceWorker === undefined) delete background.service_worker;
  else background.service_worker = serviceWorker;
  if (type === undefined) delete background.type;
  else background.type = type;
  if (scripts === undefined) delete background.scripts;
  else background.scripts = scripts;
  if (persistent === undefined) delete background.persistent;
  else background.persistent = persistent;
  return background as ExtensionManifest['background'];
}

function normalizeAction(value: unknown, field = 'action'): ExtensionAction | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw invalid(`"${field}" must be an object.`);
  }
  const defaultPopup = optionalString(value.default_popup, `${field}.default_popup`);
  const defaultTitle = optionalString(value.default_title, `${field}.default_title`);
  let defaultIcon: string | Record<string, string> | undefined;
  if (value.default_icon !== undefined) {
    if (typeof value.default_icon === 'string') {
      defaultIcon = value.default_icon;
    } else if (isPlainObject(value.default_icon)) {
      const icon: Record<string, string> = {};
      for (const [size, path] of Object.entries(value.default_icon)) {
        if (typeof path !== 'string') {
          throw invalid(`"${field}.default_icon" must be a string or an object of strings.`);
        }
        icon[size] = path;
      }
      defaultIcon = icon;
    } else {
      throw invalid(`"${field}.default_icon" must be a string or an object of strings.`);
    }
  }
  const action: Record<string, unknown> = { ...value };
  if (defaultPopup === undefined) delete action.default_popup;
  else action.default_popup = defaultPopup;
  if (defaultTitle === undefined) delete action.default_title;
  else action.default_title = defaultTitle;
  if (defaultIcon === undefined) delete action.default_icon;
  else action.default_icon = defaultIcon;
  return action as ExtensionAction;
}

function normalizeIcons(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw invalid('"icons" must be an object mapping sizes to paths.');
  }
  const icons: Record<string, string> = {};
  for (const [size, path] of Object.entries(value)) {
    if (typeof path !== 'string') {
      throw invalid('"icons" must be an object mapping sizes to paths.');
    }
    icons[size] = path;
  }
  return icons;
}

function normalizeOptionsUi(
  value: unknown
): ExtensionManifest['options_ui'] {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw invalid('"options_ui" must be an object.');
  }
  const page = optionalString(value.page, 'options_ui.page');
  if (page === undefined) {
    throw invalid('"options_ui.page" is required and must be a string.');
  }
  const openInTab = optionalBoolean(value.open_in_tab, 'options_ui.open_in_tab');
  const optionsUi: Record<string, unknown> = { ...value, page };
  if (openInTab === undefined) delete optionsUi.open_in_tab;
  else optionsUi.open_in_tab = openInTab;
  return optionsUi as ExtensionManifest['options_ui'];
}

/**
 * Parse and validate a `manifest.json` document.
 *
 * Manifest V2 and V3 are supported: a `manifest_version` other than `2`
 * or `3` (including a missing value) throws `mv2-unsupported`. MV2-only
 * keys still throw `mv2-unsupported` in an MV3 manifest. Malformed JSON,
 * a non-object document, or missing/invalid required fields throw
 * `invalid-manifest`. Optional array fields normalize to `undefined` when
 * absent (never to non-array values); other unknown top-level fields are
 * preserved untouched. MV2 manifests are normalized toward the MV3 shape:
 * `browser_action`/`page_action` populate `action`, host patterns move
 * from `permissions` to `host_permissions`, and string
 * `web_accessible_resources` become MV3 objects scoped to `<all_urls>`.
 */
export function parseExtensionManifest(text: string): ExtensionManifest {
  if (typeof text !== 'string') {
    throw invalid('Manifest must be a JSON string.');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw invalid(`Manifest is not valid JSON: ${detail}`);
  }
  if (!isPlainObject(raw)) {
    throw invalid('Manifest must be a JSON object.');
  }
  if (raw.manifest_version !== 2 && raw.manifest_version !== 3) {
    const seen =
      raw.manifest_version === undefined
        ? 'missing'
        : JSON.stringify(raw.manifest_version) ?? String(raw.manifest_version);
    throw new ExtensionError(
      'mv2-unsupported',
      `Unsupported manifest_version ${seen}: only Manifest V2 and V3 extensions are supported.`
    );
  }
  const isMV2 = raw.manifest_version === 2;
  const isMV3 = raw.manifest_version === 3;
  // MV2-only keys are rejected alongside manifest_version 3 (they are
  // legitimate, and normalized below, in a Manifest V2 manifest).
  if (isMV3) {
    const mv2TopLevel: Array<[string, string]> = [
      ['browser_action', 'Rename "browser_action" to "action" in manifest.json.'],
      ['page_action', 'Rename "page_action" to "action". Page actions were merged into "action" in Manifest V3.'],
    ];
    for (const [key, action] of mv2TopLevel) {
      if (key in raw) {
        throw new ExtensionError(
          'mv2-unsupported',
          `Manifest V2 key "${key}" is not supported in Manifest V3. ${action}`
        );
      }
    }
    if (isPlainObject(raw.background)) {
      for (const key of ['scripts', 'page', 'persistent'] as const) {
        if (key in raw.background) {
          throw new ExtensionError(
            'mv2-unsupported',
            `Manifest V2 key "background.${key}" is not supported in Manifest V3. Background code now runs in a service worker: move it to "background.service_worker".`
          );
        }
      }
    }
  }
  if (typeof raw.name !== 'string' || raw.name.trim() === '') {
    throw invalid('Manifest "name" is required and must be a non-empty string.');
  }
  if (typeof raw.version !== 'string' || raw.version.trim() === '') {
    throw invalid('Manifest "version" is required and must be a non-empty string.');
  }

  const result: Record<string, unknown> = { ...raw };
  const setOrDelete = (key: string, v: unknown): void => {
    if (v === undefined) delete result[key];
    else result[key] = v;
  };

  setOrDelete('description', optionalString(raw.description, 'description'));
  let permissions = optionalStringArray(raw.permissions, 'permissions');
  let hostPermissions = optionalStringArray(raw.host_permissions, 'host_permissions');
  if (isMV2 && permissions !== undefined) {
    // In Manifest V2 host patterns lived in `permissions`; move them to
    // `host_permissions` (deduped against any already declared there).
    const isHostEntry = (entry: string): boolean =>
      entry === '<all_urls>' || entry.includes('://');
    const moved = permissions.filter(isHostEntry);
    if (moved.length > 0) {
      permissions = permissions.filter((entry) => !isHostEntry(entry));
      const merged: string[] = [];
      for (const entry of [...(hostPermissions ?? []), ...moved]) {
        if (!merged.includes(entry)) merged.push(entry);
      }
      hostPermissions = merged;
    }
  }
  setOrDelete('permissions', permissions);
  setOrDelete(
    'optional_permissions',
    optionalStringArray(raw.optional_permissions, 'optional_permissions')
  );
  setOrDelete('host_permissions', hostPermissions);
  setOrDelete(
    'optional_host_permissions',
    optionalStringArray(raw.optional_host_permissions, 'optional_host_permissions')
  );
  setOrDelete('background', normalizeBackground(raw.background, isMV2));
  if (isMV2) {
    // Keep the original MV2 keys (validated/normalized like `action`)
    // and derive `action` as action ?? browser_action ?? page_action.
    setOrDelete('browser_action', normalizeAction(raw.browser_action, 'browser_action'));
    setOrDelete('page_action', normalizeAction(raw.page_action, 'page_action'));
    const actionSource = raw.action ?? raw.browser_action ?? raw.page_action;
    const actionField =
      raw.action !== undefined && raw.action !== null
        ? 'action'
        : raw.browser_action !== undefined && raw.browser_action !== null
          ? 'browser_action'
          : 'page_action';
    setOrDelete('action', normalizeAction(actionSource, actionField));
  } else {
    setOrDelete('action', normalizeAction(raw.action));
  }
  setOrDelete('content_scripts', normalizeContentScripts(raw.content_scripts));
  setOrDelete(
    'web_accessible_resources',
    normalizeWebAccessibleResources(raw.web_accessible_resources, isMV2)
  );
  setOrDelete('options_page', optionalString(raw.options_page, 'options_page'));
  setOrDelete('options_ui', normalizeOptionsUi(raw.options_ui));
  setOrDelete('icons', normalizeIcons(raw.icons));
  if (raw.commands !== undefined) {
    if (!isPlainObject(raw.commands)) {
      throw invalid('"commands" must be an object.');
    }
    result.commands = raw.commands;
  }

  return result as unknown as ExtensionManifest;
}

// Permissions recognized by Chrome / MV3 extensions. Anything else is
// reported as a soft warning rather than rejected, since the platform keeps
// adding permissions and extensions may request site/vendor-specific ones.
const KNOWN_PERMISSIONS = new Set<string>([
  'activeTab',
  'alarms',
  'audioCapture',
  'autofill',
  'background',
  'bookmarks',
  'browserSettings',
  'browsingData',
  'capturedTabs',
  'certificateProvider',
  'clipboardRead',
  'clipboardWrite',
  'contentSettings',
  'contextMenus',
  'cookies',
  'debugger',
  'declarativeContent',
  'declarativeNetRequest',
  'declarativeNetRequestFeedback',
  'declarativeNetRequestWithHostAccess',
  'desktopCapture',
  'documentScan',
  'downloads',
  'enterprise.deviceAttributes',
  'enterprise.hardwarePlatform',
  'enterprise.networkingAttributes',
  'enterprise.platformKeys',
  'favicon',
  'fileBrowserHandler',
  'fileSystemProvider',
  'fontSettings',
  'gcm',
  'geolocation',
  'history',
  'identity',
  'idle',
  'languageModel',
  'management',
  'menus',
  'nativeMessaging',
  'notifications',
  'offscreen',
  'pageCapture',
  'permissions',
  'power',
  'printerProvider',
  'privacy',
  'proxy',
  'scripting',
  'search',
  'sessions',
  'sidePanel',
  'storage',
  'system.cpu',
  'system.display',
  'system.memory',
  'system.storage',
  'tabCapture',
  'tabGroups',
  'tabs',
  'theme',
  'topSites',
  'tts',
  'ttsEngine',
  'unlimitedStorage',
  'videoCapture',
  'webAuthentication',
  'webNavigation',
  'webRequest',
  'webRequestAuthProvider',
  'webRequestBlocking',
  'windows'
]);

function looksLikeHostPattern(permission: string): boolean {
  return (
    permission === '<all_urls>' ||
    /^(?:\*|[a-z][a-z0-9+.-]*):\/\//i.test(permission) ||
    permission.startsWith('*.')
  );
}

function stringArrayOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * Soft, non-fatal issues with an already-parsed manifest: unknown
 * permissions, host patterns placed in `permissions` instead of
 * `host_permissions`, and a missing `host_permissions` declaration.
 */
export function manifestWarnings(m: ExtensionManifest): string[] {
  const warnings: string[] = [];
  if (!isPlainObject(m)) {
    return ['Manifest is missing or is not an object.'];
  }
  const seen = new Set<string>();
  const permissions = [
    ...stringArrayOf(m.permissions),
    ...stringArrayOf((m as Record<string, unknown>).optional_permissions)
  ];
  // Host patterns in `permissions` are only a problem in Manifest V3;
  // Manifest V2 legitimately declares them there.
  const isMV3 = (m as Record<string, unknown>).manifest_version === 3;
  for (const permission of permissions) {
    if (seen.has(permission)) continue;
    seen.add(permission);
    if (looksLikeHostPattern(permission)) {
      if (isMV3) {
        warnings.push(
          `Permission "${permission}" looks like a host permission; move it to "host_permissions" (Manifest V3).`
        );
      }
    } else if (!KNOWN_PERMISSIONS.has(permission)) {
      warnings.push(`Unknown permission: "${permission}".`);
    }
  }
  if (stringArrayOf(m.host_permissions).length === 0) {
    warnings.push(
      'No "host_permissions" declared; the extension will not have host access to any sites.'
    );
  }
  return warnings;
}

/**
 * Human-readable name for a manifest. A localized `__MSG_<key>__` name is
 * stripped to its raw key when no message catalog is supplied (or the key
 * is unresolved in it); any other name is returned unchanged.
 */
export function extensionDisplayName(
  m: ExtensionManifest,
  messages?: Record<string, unknown>
): string {
  const name = isPlainObject(m) ? (m as Record<string, unknown>).name : undefined;
  if (typeof name !== 'string' || name.trim() === '') return '';
  const trimmed = name.trim();
  const match = /^__MSG_(.+)__$/.exec(trimmed);
  if (match) {
    const key = match[1];
    if (messages && typeof messages === 'object') {
      const resolved = messages[key];
      if (typeof resolved === 'string') return resolved;
      if (isPlainObject(resolved) && typeof resolved.message === 'string') {
        return resolved.message;
      }
    }
    return key;
  }
  if (trimmed.startsWith('__MSG_')) {
    let key = trimmed.slice('__MSG_'.length);
    if (key.endsWith('__')) key = key.slice(0, -2);
    return key === '' ? trimmed : key;
  }
  return name;
}
