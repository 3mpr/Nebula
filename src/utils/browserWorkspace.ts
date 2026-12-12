import type { Controller, Frame } from "@mercuryworkshop/scramjet-controller";
import { defaultStore } from "./storage";
import { SearchEngines, SettingsVals } from "./values";
import { ensureControllerWorkerRouteReady, waitForProxyController } from "./proxyContext-ready";
import {
    BOOKMARKS_BAR_FOLDER, MAX_BOOKMARKS, MAX_HISTORY, MAX_READING_LIST, MAX_TABS, OTHER_BOOKMARKS_FOLDER,
    bookmarkFolder, bookmarkFolderNames, readBrowserData, readingPages, resolveAddress, sanitizeBookmarkFolder,
    savedPages, webUrl,
    type BrowserData, type ReadingPage, type SavedPage,
} from "./browserData";
import { spaceGamesUrl } from "./space-origin";
import {
    buildLensPrompt,
    captureLensSelection,
    captureScreenRegion,
    captureTabImage,
    findLensElementAtPoint,
    LENS_PRESETS,
    type LensCaptureResult,
    type LensRect,
} from "./tabCapture";
import { browserLinkDestination } from "./browserLink";
import { isDestructiveText, isSensitiveField, registerAgentExecutor } from "./agentTools";
import {
    movePaletteSelection, rankPaletteItems, sanitizePaletteItems,
    type PaletteItem, type RankedPaletteItem,
} from "./features/commandPalette";
import { mergeWithBuiltIns, parseSearchEngines, resolveKeywordSearch, type SearchEngineShortcut } from "./features/customSearchEngines";
import { sanitizeMemorySaverOptions, selectDiscardCandidates } from "./features/memorySaver";
import {
    createNote as createToolkitNote, parseNotes, serializeNotes, sortNotes, togglePinned as toggleNotePinned,
    type BrowserNote,
} from "./features/notes";
import {
    addToCollection, createCollection, deleteCollection, parseCollections, serializeCollections, type Collection,
} from "./features/collections";
import {
    createSnapshot, deleteSnapshot, parseSessionSnapshots, restorePlan, serializeSessionSnapshots, type SessionSnapshot,
} from "./features/sessionSnapshots";
import {
    collapseTabsToList, exportListAsText, parseOneTabLists, restorePages, serializeOneTabLists, type OneTabList,
} from "./features/oneTab";
import {
    createDownload as createFeatureDownload, formatBytes, parseDownloads, sanitizeFilename,
    transitionDownload as transitionFeatureDownload, uniqueFilename,
    type DownloadItem as FeatureDownloadItem,
} from "./features/downloadManager";
import { groupViewEntries, parseViewEntries } from "./features/firefoxView";
import {
    assignTab as assignTabWorkspace, createWorkspace, parseWorkspaceState, resolveWorkspaceForUrl, serializeWorkspaces,
    type WorkspaceState,
} from "./features/workspaces";
import {
    containerForUrl, ensureDefaultContainer, parseContainerState, serializeContainerState, type ContainerState,
} from "./features/containers";
import {
    createProfile, parseProfiles, serializeProfiles, type BrowserProfile,
} from "./features/profiles";
import {
    getPermission, parseSitePermissionSets, serializeSitePermissionSets, setPermission,
    PERMISSIONS, type PermissionName, type SitePermissionSet,
} from "./features/sitePermissions";
import {
    countWords, parseReadingProgressList, recordProgress as recordReadingProgress, resumeEntryFor,
    estimateReadingMinutes, minutesLeft, serializeReadingProgress, upsertProgress,
    type ReadingProgress,
} from "./features/readingProgress";
import { analyzePrivacy, summarizePrivacy } from "./features/privacyReport";
import { parseTranslatePrefs, parseTranslateRules, decideTranslate, addOrReplaceRule, type TranslatePrefs, type TranslateRule } from "./features/autoTranslateRules";
import {
    createAutofillProfile, parseAutofillProfiles, serializeAutofillProfiles, autocompleteFieldMap, type AutofillProfile,
} from "./features/autofillProfiles";
import { DEFAULT_GESTURES, parseGestureBindings, resolveGesture, type GestureBinding, type GesturePoint } from "./features/mouseGestures";
import { computeTiling, type TilingLayout } from "./features/tilingLayouts";
import { canEndTask, sanitizeTaskRows, sortTaskRows, summarizeTasks, formatMemoryMb } from "./features/taskManager";
import {
    elementPathSegment, filterNetworkEntries, flattenDomTree, formatDevDuration,
    parseConsoleEntries, parseNetworkEntries, parseStyleText, searchElementSnapshots,
    serializeConsoleValue, summarizeNetwork,
    type DevConsoleEntry, type DevConsoleLevel, type DevElementSnapshot, type DevNetworkEntry,
} from "./features/devtools";
import type { CdpTargetAdapter } from "./extensions/cdp";
import {
    assembleTabMediaStream,
    type AssembleEnv,
} from "./extensions/mediaCapture";
import {
    parseNativeHostRegistry, serializeNativeHostRegistry, type NativeHostRegistration,
} from "./extensions/nativeMessaging";
import { installStorageAccessShim, StorageAccessGrants } from "./extensions/partitionedCookies";
// Permissions delegation for proxied-tab iframes: media features pinned
// to 'self' (the proxied document's real origin is this host origin),
// camera/mic/geolocation left to the browser prompt, plus clipboard.
// (Plain string, mirroring siteCompat/streamingMedia's computed value
// for {camera/microphone/geolocation: "ask"} plus clipboard grants.)
const VIRTUAL_TAB_ALLOW =
    "encrypted-media 'self'; autoplay 'self'; fullscreen 'self'; picture-in-picture 'self'; camera 'self'; microphone 'self'; geolocation 'self'; clipboard-read 'self'; clipboard-write 'self'; display-capture 'self'";
import { streamingIframeAllow } from "./siteCompat/streamingMedia";
import { SPACE_ORIGIN } from "astro:env/client";

type TabGroupColor = "blue" | "cyan" | "purple" | "green" | "yellow" | "red";

interface BrowserTab {
    id: string;
    extId?: number;
    url: string;
    title: string;
    frame?: Frame;
    iframe?: HTMLIFrameElement;
    frameLoadHandler?: EventListener;
    panel?: HTMLElement;
    panelKind?: "ai" | "connection";
    attempt: number;
    faviconUrl?: string;
    thumbnailUrl?: string;
    thumbnailKey?: string;
    loading?: boolean;
    failed?: boolean;
    pinned?: boolean;
    muted?: boolean;
    audible?: boolean;
    zoom?: number;
    zoomSeeded?: boolean;
    navStack?: string[];
    navIndex?: number;
    readerAvailable?: boolean;
    ephemeral?: boolean;
    readingMinutes?: number;
    isReader?: boolean;
    groupColor?: TabGroupColor;
    groupName?: string;
    muteObserver?: MutationObserver;
    loadTimeout?: number;
    discarded?: boolean;
    lastActivatedAt?: number;
    blobUrl?: string;
    sfRoute?: string;
    swRetries?: number;
    agentRefs?: Map<number, Element>;
    agentFingerprints?: Map<number, string>;
    // Toolkit assignments (containers/workspaces/profiles feature modules).
    containerId?: string;
    workspaceId?: string;
    profileId?: string;
    openerTabId?: string;
}

const VERTICAL_TABS_KEY = "superfission-vertical-tabs";
const TAB_GROUPS_COLLAPSED_KEY = "superfission-collapsed-tab-groups";
const MAX_CLOSED_TABS = 15;
const PROXY_FRAME_LOAD_TIMEOUT_MS = 30_000;
const TAB_LONG_PRESS_MS = 450;
const TAB_LONG_PRESS_TOLERANCE_PX = 10;
const ZOOM_LEVELS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200] as const;
const TAB_GROUP_COLORS = new Set<TabGroupColor>(["blue", "cyan", "purple", "green", "yellow", "red"]);
const MEDIA_PREV_MUTED = new WeakMap<HTMLMediaElement, boolean>();

interface OmniboxSuggestion {
    kind: "tab" | "bookmark" | "history" | "sf" | "shortcut" | "search";
    label: string;
    sub: string;
    value: string;
    tabId?: string;
}

interface ClosedTabEntry {
    id: string;
    url: string;
    title: string;
    pinned?: boolean;
    muted?: boolean;
    groupColor?: TabGroupColor;
    groupName?: string;
    zoom?: number;
    closedAt?: number;
}

interface DownloadItem {
    id: string;
    filename: string;
    url: string;
    visitedAt: number;
}

type AgentExecutorResult = { tabId?: string | number; url?: string; title?: string; host?: string; target?: string; requiresApproval?: boolean; output?: unknown; error?: string };
type AgentExecutor = (call: { id: string; name: string; args: Record<string, unknown> }, phase: 'describe' | 'execute') => Promise<AgentExecutorResult>;

// Binding recorded at describe time so the approval the user saw is the
// action that executes: same tab, same origin, same element fingerprint.
interface AgentDescribeBinding {
    tabKey: string;
    origin: string;
    fingerprint?: string;
}

// Extension host is loaded lazily (see startExtensionHost) so importing this
// module never pulls in the MV3 runtime. These local shapes mirror the
// host's public surface without a static import.
interface ChromeTabLike {
    id: number;
    windowId: number;
    index: number;
    url: string;
    title: string;
    active: boolean;
    selected: boolean;
    pinned: boolean;
    mutedInfo?: { muted: boolean };
    groupId: number;
    discarded: boolean;
    status: string;
}

type ExtensionFrameInfo = {
    window: Window | null;
    document: Document | null;
    url: string;
    frameWindow?: Window | null;
    frameDocument?: Document | null;
};

interface ExtensionTabQueryInfo {
    id?: number | string;
    active?: boolean;
    currentWindow?: boolean;
    windowId?: number;
    index?: number;
    status?: string;
    title?: string;
    url?: string | string[];
    [key: string]: unknown;
}

interface ExtensionTabCreateProps {
    url?: string;
    active?: boolean;
    index?: number;
    windowId?: number;
    pinned?: boolean;
    discarded?: boolean;
    [key: string]: unknown;
}

interface ChromeTabGroupLike {
    id: number;
    windowId: number;
    title: string;
    color: string;
    collapsed: boolean;
}

interface ExtensionTabGroupQueryInfo {
    windowId?: number;
    color?: string;
    collapsed?: boolean;
    title?: string;
}

interface ExtensionTabGroupUpdateProps {
    title?: string;
    color?: string;
    collapsed?: boolean;
}

interface ExtensionTabGroupMoveProps {
    index?: number;
    windowId?: number;
}

interface ExtensionTabUpdateProps {
    url?: string;
    active?: boolean;
    pinned?: boolean;
    groupId?: number;
    discarded?: boolean;
    [key: string]: unknown;
}

interface ExtensionHostLike {
    start(): Promise<void>;
    dispose(): void;
    handleExtMessage?(
        msg: unknown,
        reply: (response: unknown) => void,
        sourceDocument?: Document | null,
        opts?: {
            senderHint?: { tabId?: number; url?: string; frameId?: number };
            fallbackExtId?: string;
            fromRegisteredFrame?: boolean;
        }
    ): Promise<void>;
    applyContentScripts(tab: {
        url: string;
        frameWindow?: Window | null;
        frameDocument?: Document | null;
        subFrames?: ExtensionFrameInfo[];
    }): Promise<void>;
    executeInTab?(tabId: number, code: string, frameId?: number, world?: string): Promise<unknown>;
    handleLiveWebRequest?(input: any, eventName: string): Promise<any>;
    fireWebRequestEvent?(eventName: string, input: any): void;
    syncNetworkToServiceWorker?(): void;
    insertCssInTab?(tabId: number, css: string[], frameId?: number, origin?: string): Promise<void>;
    removeCssInTab?(tabId: number, css: string[], frameId?: number): Promise<void>;
    registerExtFrame?(extId: string, win: Window, kind: "tab" | "popup" | "options" | "sidePanel", tabId?: number): void;
    unregisterExtFrame?(win: Window): void;
    extensionSidePanelFor?(extId: string, tabId?: number): { path?: string | null; enabled?: boolean } | null;
    extensionSidePanelOpenOnActionClick?(extId: string): boolean;
    broadcastTabsEvent?(payload: Record<string, unknown>): void;
    broadcastTabGroupsEvent?(payload: Record<string, unknown>): void;
    dispatchActionClicked?(extId: string, tabInfo?: ChromeTabLike): Promise<boolean> | void;
    extensionActionPopupFor?(extId: string, tabId?: number): string | undefined | null;
    reload?(extId?: string): Promise<void>;
    // Optional host contracts (feature-detected; the parallel host agent may
    // provide these named either way):
    dispatchCommand?(extId: string, name: string, tabInfo?: ChromeTabLike): Promise<unknown> | void;
    extensionCommands?(): unknown;
    listExtensionCommands?(): unknown;
    omniboxKeywords?(): unknown;
    listOmniboxKeywords?(): unknown;
    dispatchOmniboxEntered?(keyword: string, rest: string, tabInfo?: ChromeTabLike): Promise<unknown> | void;
    dispatchOmnibox?(extId: string, eventName: string, text?: string, disposition?: string): Promise<unknown> | void;
    // Workspace surfaces (rows 10/12/15/16): feature-detected optional
    // contracts the parallel host agent may provide under these names.
    getContextMenus?(extId?: string): unknown;
    dispatchContextMenuClicked?(extId: string, info: Record<string, unknown>, tabInfo?: ChromeTabLike): Promise<unknown> | void;
    broadcastWebNavigationEvent?(details: Record<string, unknown>): void;
    dispatchNotificationClicked?(extId: string, eventName: string, notificationId?: string): Promise<unknown> | void;
    actionStateFor?(extId: string, tabId?: number): unknown;
    evaluateDeclarativeContent?(tab: ChromeTabLike): Promise<unknown> | void;
}

// Internal Superfission addresses: sf://ai, sf://games, sf://catalog, …
// Keys are canonical route keys under /<locale>/ ("" is the locale home).
const SF_ROUTES: Record<string, string> = {
    "": "", home: "", ai: "ai", games: "games", catalog: "catalog", extensions: "extensions",
    settings: "settings/appearance", appearance: "settings/appearance",
    connection: "settings/pr", proxy: "settings/pr", tab: "settings/tab",
    misc: "settings/misc", credits: "settings/credits", browser: "browser",
    downloads: "downloads", history: "history", bookmarks: "bookmarks", shortcuts: "shortcuts",
};
const SF_CANONICAL_ROUTES = new Set(Object.values(SF_ROUTES));
const SF_TITLES: Record<string, string> = {
    "": "Superfission home", ai: "AI chat", games: "Games", catalog: "Catalog", extensions: "Extensions",
    "settings/appearance": "Appearance", "settings/pr": "Connection settings",
    "settings/tab": "Tab settings", "settings/misc": "Miscellaneous",
    "settings/credits": "Credits", browser: "Browser", downloads: "Downloads",
    history: "History", bookmarks: "Bookmarks", shortcuts: "Keyboard shortcuts",
};
const SF_OMNIBOX_PAGES: Array<{ value: string; title: string }> = [
    { value: "sf://ai", title: "AI chat" },
    { value: "sf://games", title: "Games" },
    { value: "sf://extensions", title: "Extensions" },
    { value: "sf://catalog", title: "Catalog" },
    { value: "sf://connection", title: "Connection settings" },
    { value: "sf://settings", title: "Appearance & Tab Layout" },
    { value: "sf://tab", title: "Tab cloak settings" },
    { value: "sf://misc", title: "Miscellaneous settings" },
    { value: "sf://credits", title: "Credits" },
    { value: "sf://downloads", title: "Downloads" },
    { value: "sf://history", title: "History" },
    { value: "sf://bookmarks", title: "Bookmarks" },
    { value: "sf://shortcuts", title: "Keyboard shortcuts" },
];

const GLOBE_PATH = "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3a18 18 0 0 1 0 18 18 18 0 0 1 0-18Z";
const COMPASS_PATH = "M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM8 16l3-7 5-1-3 7-5 1Z";
const LOCK_PATH = "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5zM12 15.5v2";
const RELOAD_PATH = "M20 7v5h-5M19 12a7 7 0 1 0-2 5M20 12l-3-5";
const ALERT_PATH = "M12 4 2.5 20h19ZM12 10v4m0 3h.01";
const MUTE_PATH = "M11 5 6 9H2v6h4l5 4V5Zm4.5 4.5 5 5m0-5-5 5";
const SPEAKER_PATH = "M11 5 6 9H2v6h4l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9.5 9.5 0 0 1 0 13";
const SITE_GLYPHS: Array<[string, string]> = [
    ["youtube.com", "M4 6.8A1.8 1.8 0 0 1 5.8 5h12.4A1.8 1.8 0 0 1 20 6.8v10.4a1.8 1.8 0 0 1-1.8 1.8H5.8A1.8 1.8 0 0 1 4 17.2Zm6 3v4.4L14.5 12z"],
    ["google.", "M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm4.9 12.3L21 21"],
    ["wikipedia.org", "M4 5.5A1.5 1.5 0 0 1 5.5 4H20v15H5.5A1.5 1.5 0 0 1 4 20.5Zm0 0v15M8 8.5h8M8 12h8"],
    ["reddit.com", "M12 8a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm-3.2 5.8h.01M15.2 13.8h.01M12 8l1.4-3.6L17 5.2"],
    ["github.com", "m8 7-4.5 5L8 17m8-10 4.5 5L16 17"],
    ["chatgpt.com", "M4 5h16v10.5H10L4.5 20v-4.5H4zM8 9.5h8M8 12.5h5"],
];

const STORAGE_KEY = "browserWorkspace";
const HOST_ZOOM_KEY = "browserWorkspaceZoom";
const CUSTOM_SHORTCUTS_KEY = "superfission-custom-shortcuts";
const TOOLKIT_NOTES_KEY = "superfission-toolkit-notes";
const TOOLKIT_COLLECTIONS_KEY = "superfission-toolkit-collections";
const TOOLKIT_SNAPSHOTS_KEY = "superfission-toolkit-snapshots";
const TOOLKIT_ONETAB_KEY = "superfission-toolkit-onetab";
const TOOLKIT_DOWNLOADS_KEY = "superfission-toolkit-downloads";
const TOOLKIT_PERMISSIONS_KEY = "superfission-toolkit-site-permissions";
const TOOLKIT_WORKSPACES_KEY = "superfission-toolkit-workspaces";
const TOOLKIT_CONTAINERS_KEY = "superfission-toolkit-containers";
const TOOLKIT_PROFILES_KEY = "superfission-toolkit-profiles";
const TOOLKIT_ACTIVE_PROFILE_KEY = "superfission-toolkit-active-profile";
const TOOLKIT_SEARCH_ENGINES_KEY = "superfission-toolkit-search-engines";
const TOOLKIT_AUTOFILL_KEY = "superfission-toolkit-autofill";
const TOOLKIT_TRANSLATE_RULES_KEY = "superfission-toolkit-translate-rules";
const TOOLKIT_TRANSLATE_PREFS_KEY = "superfission-toolkit-translate-prefs";
const TOOLKIT_READING_PROGRESS_KEY = "superfission-toolkit-reading-progress";
const TOOLKIT_GESTURES_KEY = "superfission-toolkit-gestures";
const TOOLKIT_GESTURES_ENABLED_KEY = "superfission-toolkit-gestures-enabled";
const TOOLKIT_NATIVE_HOSTS_KEY = "superfission-toolkit-native-hosts";
const STORAGE_ACCESS_GRANTS_KEY = "superfission-storage-access-grants";
const READING_LIST_KEY = "superfission-reading-list";
const AUTO_DISCARD_KEY = "superfission-auto-discard";
const CLOSED_TABS_KEY = "superfission-closed-tabs";
const SPLIT_RATIO_KEY = "superfission-split-ratio";
const SPLIT_MIN_RATIO = 0.2;
const SPLIT_MAX_RATIO = 0.8;
const MAX_HOST_ZOOM = 100;
const DEFAULT_SHORTCUTS = [
    { title: "Google", url: "https://www.google.com/" },
    { title: "YouTube", url: "https://www.youtube.com/" },
    { title: "Wikipedia", url: "https://www.wikipedia.org/" },
    { title: "Reddit", url: "https://www.reddit.com/" },
    { title: "GitHub", url: "https://github.com/" },
    { title: "ChatGPT", url: "https://chatgpt.com/" },
];
const REQUIRED_ELEMENTS = [
    "[data-tabs]", "[data-address-form]", "[data-address]", '[data-action="bookmark"]',
    '[data-action="bookmarks"]', '[data-action="history"]', "[data-status]", "[data-network]",
    "[data-restore]", "[data-library]", "[data-library-title]", "[data-filter]",
    "[data-save-visits]", "[data-import]", "[data-library-items]", "[data-stage]", "[data-empty]", "[data-load-error]",
    "[data-newtab-form]", "[data-newtab-address]", "[data-bookmarks-bar]", "[data-shortcuts]",
    "[data-site-icon]", "[data-bookmark-folder]", "[data-library-folder]",
];

// Agent navigation refuses private/loopback/link-local and .local hosts so
// a page-injected instruction cannot steer the tab at the user's router,
// NAS, or other LAN services.
function isPrivateAgentHost(hostname: string): boolean {
    const host = hostname.trim().toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
        const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
        return a === 10 || a === 127 || a === 0
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 169 && b === 254)
            || a >= 224;
    }
    if (host.includes(":")) {
        const v6 = host.toLowerCase();
        return v6 === "::1" || v6 === "::" || v6.startsWith("fe80:") || v6.startsWith("fc") || v6.startsWith("fd");
    }
    return false;
}

export function defineBrowserWorkspace(): void {
    if (customElements.get("nebula-browser")) return;

    class BrowserWorkspace extends HTMLElement {
        private tabs: BrowserTab[] = [];
        private activeId = "";
        private data: BrowserData = readBrowserData(null);
        private restorable: SavedPage[] = [];
        private library: "bookmarks" | "history" | "downloads" | "reading" = "bookmarks";
        private readingList: ReadingPage[] = [];
        private downloads: DownloadItem[] = [];
        private lastProxiedDownload?: { key: string; at: number };
        private findOpen = false;
        private findCaseSensitive = false;
        private findMatches: Range[] = [];
        private findIndex = -1;
        private findDoc?: Document;
        private omniboxItems: OmniboxSuggestion[] = [];
        private omniboxIndex = -1;
        private omniboxRemoteTimer?: ReturnType<typeof setTimeout>;
        private omniboxRemoteGeneration = 0;
        private tabSearchOpen = false;
        private tabSearchIndex = -1;
        private bookmarkPopUrl = "";
        private libraryFolder = "";
        private tabPreviewTimer?: ReturnType<typeof setTimeout>;
        private tabPreviewTabId = "";
        private tabPreviewGroupKey = "";
        private tabLongPressTimer?: ReturnType<typeof setTimeout>;
        private tabLongPressPointerId?: number;
        private tabLongPressTabId = "";
        private tabLongPressStart = { x: 0, y: 0 };
        private tabLongPressSuppressedTabId = "";
        private siteInfoOpen = false;
        private mediaSessionsOpen = false;
        private events?: AbortController;
        private interval?: ReturnType<typeof setInterval>;
        private pendingPersist?: string;
        private hostZoom?: Map<string, number>;
        private hostZoomLoad?: Promise<Map<string, number>>;
        private pendingHostZoom?: string;
        private persistingHostZoom = false;
        private persisting = false;
        private aiSourceMoved = false;
        private aiPanelElement?: HTMLElement;
        private connectionSourceMoved = false;
        private lensDocked = false;
        private lensActive = false;
        private lensDragging = false;
        private lensPointerId: number | null = null;
        private lensStart = { x: 0, y: 0 };
        private lensSelection?: { rect: LensRect; capture: LensCaptureResult };
        private verticalTabs = false;
        private verticalRailCollapsed = false;
        private closedTabs: ClosedTabEntry[] = [];
        private cloakActive = false;
        private cloakSavedTitle = "";
        private cloakSavedIconHref: string | null = null;
        private cloakCreatedIcon = false;
        private autoDiscardMinutes: number | null = null;
        private splitSecondaryId = "";
        private splitRatio = 0.5;
        private splitDragging = false;
        private splitPointerId: number | null = null;
        private collapsedTabGroups = new Set<string>();
        private tabGroupIds = new Map<string, number>();
        private nextTabGroupId = 1;
        private groupMenuKey = "";
        private shortcutsPopOpen = false;
        private customShortcuts: Array<{ title: string; url: string }> = [];
        private frameKeyboardDocs = new WeakSet<Document>();
        private frameContextDocs = new WeakSet<Document>();
        private faviconCache = new Map<string, string>();
        private faviconPending = new Map<string, Promise<string | null>>();
        private faviconFailed = new Set<string>();
        private thumbnailPending = new Set<string>();
        private pageMenuTarget?: { tabId: string; linkUrl: string | null; imageUrl: string | null; linkProxyUrl: string | null; imageProxyUrl: string | null; downloadName?: string; selectionText?: string };
        private tabMenuTargetId = "";
        private draggingTabId = "";
        private extensionHost?: ExtensionHostLike;
        private extensionPopup?: HTMLElement;
        private extensionPopupExtId = "";
        private extensionPopupGeneration = 0;
        private extensionPopupAbort?: AbortController;
        private nextExtTabId = 1;
        private extensionHostReady = false;
        private pendingExtensionTabs = new Set<BrowserTab>();
        // Popup/embedded-options windows (srcdoc, origin "null") routed by
        // workspace-local registration before the tab-frame check.
        private popupFrames = new Map<Window, string>();
        private extensionSidePanel?: HTMLElement;
        private extensionSidePanelExtId = "";
        private extensionSidePanelTabId?: number;
        private extensionSidePanelPath = "";
        private extensionSidePanelGeneration = 0;
        private sidePanelFrames = new Map<Window, string>();
        // chrome.tabs.sendMessage: envelopes posted into tab frames whose
        // content-script replies are correlated here before host routing.
        private paletteOpen = false;
        private paletteIndex = -1;
        private paletteRanked: RankedPaletteItem[] = [];
        private toolkitOpen = false;
        private toolkitNotes: BrowserNote[] = [];
        private toolkitCollections: Collection[] = [];
        private toolkitSnapshots: SessionSnapshot[] = [];
        private toolkitOneTabLists: OneTabList[] = [];
        private toolkitDownloads: FeatureDownloadItem[] = [];
        private toolkitPermissions: SitePermissionSet[] = [];
        private toolkitWorkspaces: WorkspaceState = parseWorkspaceState(null);
        private toolkitContainers: ContainerState = parseContainerState(null);
        private toolkitProfiles: BrowserProfile[] = [];
        private toolkitActiveProfileId = "";
        private toolkitSearchEngines: SearchEngineShortcut[] = [];
        private toolkitAutofill: AutofillProfile[] = [];
        private toolkitTranslateRules: TranslateRule[] = [];
        private toolkitTranslatePrefs: TranslatePrefs = parseTranslatePrefs(null);
        private toolkitReadingProgress: ReadingProgress[] = [];
        private toolkitGestureBindings: GestureBinding[] = [];
        private gesturesEnabled = false;
        private gesturePoints: GesturePoint[] | null = null;
        private gestureSuppressContextMenuAt = 0;
        private tilingLayout: TilingLayout | null = null;
        private devtoolsOpen = false;
        private devtoolsTabKind: "console" | "elements" | "network" = "console";
        private devtoolsPickerActive = false;
        private devtoolsPageLogs: DevConsoleEntry[] = [];
        private devtoolsLocalLogs: DevConsoleEntry[] = [];
        private devtoolsConsoleHistory: string[] = [];
        private devtoolsConsoleHistoryIndex = -1;
        private devtoolsNetworkEntries: DevNetworkEntry[] = [];
        private devtoolsSnapshots: DevElementSnapshot[] = [];
        private devtoolsElements: Element[] = [];
        private devtoolsSelectedElement: Element | null = null;
        private devtoolsSelectedIndex = -1;
        private devtoolsSelectedNetworkIndex = -1;
        private pendingTabMessages = new Map<string, { resolve: (value: unknown) => void; reject: (err: Error) => void; sourceWin: Window; timer: ReturnType<typeof setTimeout> }>();
        private tabMessageCounter = 0;
        private extensionNames = new Map<string, string>();
        private matchPatternFn?: (pattern: string, url: string) => boolean;
        private scriptingModuleCache?: typeof import("./extensions/scripting");
        private isolatedWorldModuleCache?: typeof import("./extensions/isolatedWorld");
        private toolkitNativeHosts: NativeHostRegistration[] = [];
        private storageAccessGrants = new StorageAccessGrants();
        private mediaStreamStops: Array<() => void> = [];
        private cdpNodeMaps = new Map<string, { ids: WeakMap<object, number>; byId: Map<number, unknown>; next: number }>();
        private agentDescribes = new Map<string, AgentDescribeBinding>();

        private element<T extends HTMLElement>(selector: string): T {
            return this.querySelector<T>(selector)!;
        }

        private isJapanese(): boolean {
            const declared = this.dataset.lang || this.querySelector<HTMLElement>("[data-lang]")?.dataset.lang;
            if (declared === "jp") return true;
            if (declared === "en_US") return false;
            return /(?:^|\/)jp(?:\/|$)/.test(window.location.pathname)
                || (document.documentElement?.lang || "").toLowerCase().startsWith("ja");
        }

        connectedCallback(): void {
            if (!this.isConnected || this.events) return;
            this.events = new AbortController();
            void this.start(this.events.signal);
        }

        disconnectedCallback(): void {
            this.events?.abort();
            this.events = undefined;
            clearInterval(this.interval);
            this.interval = undefined;
            try {
                this.extensionHost?.dispose();
            } catch {
                // Extension shutdown is best-effort; tabs are disposed below regardless.
            }
            this.extensionHost = undefined;
            this.extensionHostReady = false;
            this.pendingExtensionTabs.clear();
            for (const blobUrl of this.faviconCache.values()) {
                try { URL.revokeObjectURL(blobUrl); } catch {}
            }
            this.faviconCache.clear();
            this.faviconPending.clear();
            this.faviconFailed.clear();
            this.cancelLens();
            this.closeTabContextMenu();
            this.closePageContextMenu();
            this.cancelTabLongPress(true);
            this.hideTabPreview();
            this.closeBookmarkPopover(false);
            this.closeMediaSessions();
            this.closeGroupContextMenu();
            this.closeShortcutsPopover();
            this.closeCommandPalette();
            this.closeToolkit();
            this.closeDevTools();
            this.closeFindBar();
            this.closeTabSearch();
            this.closeSiteInfo();
            this.hideOmniboxSuggestions();
            this.lensDocked = false;
            try {
                this.closeExtensionPopup();
            } catch {
                // Popup teardown is best-effort; tabs are disposed below regardless.
            }
            try {
                this.closeExtensionSidePanel();
            } catch {}
            for (const tab of this.tabs) this.dispose(tab);
            try { this.aiPanelElement?.remove(); } catch {}
            this.aiPanelElement = undefined;
            this.tabs = [];
            this.activeId = "";
        }

        private current(signal: AbortSignal): boolean {
            return this.isConnected && this.events?.signal === signal && !signal.aborted;
        }

        private waitForElements(signal: AbortSignal): Promise<boolean> {
            const complete = () => REQUIRED_ELEMENTS.every((selector) => this.querySelector(selector));
            if (!this.current(signal)) return Promise.resolve(false);
            if (complete()) return Promise.resolve(true);
            // A defined custom element can connect before the parser (or a
            // client-side navigation) has inserted its light-DOM children.
            return new Promise((resolve) => {
                const finish = (ready: boolean) => {
                    observer.disconnect();
                    signal.removeEventListener("abort", abort);
                    resolve(ready);
                };
                const observer = new MutationObserver(() => {
                    if (complete()) finish(true);
                });
                const abort = () => finish(false);
                observer.observe(this, { childList: true, subtree: true });
                signal.addEventListener("abort", abort, { once: true });
            });
        }

        private async start(signal: AbortSignal): Promise<void> {
            let data = readBrowserData(null);
            let storageUnavailable = false;
            try {
                data = readBrowserData(await defaultStore.getVal(STORAGE_KEY));
            } catch {
                storageUnavailable = true;
            }
            if (!await this.waitForElements(signal) || !this.current(signal)) return;
            this.data = data;
            if (storageUnavailable) this.status2("Device storage is unavailable. This workspace can still browse without saving.", "デバイスストレージを利用できません。保存なしでブラウジングできます。");
            this.restorable = [...this.data.session];
            if (this.data.saveVisits) this.loadClosedTabs();
            this.element("[data-restore]").hidden = this.restorable.length === 0;
            this.element<HTMLInputElement>("[data-save-visits]").checked = this.data.saveVisits;
            try {
                const rawAutoDiscard = localStorage.getItem(AUTO_DISCARD_KEY);
                if (rawAutoDiscard !== null) {
                    const parsedMinutes = Number(rawAutoDiscard);
                    this.autoDiscardMinutes = Number.isFinite(parsedMinutes) && parsedMinutes >= 0 ? parsedMinutes : 30;
                }
            } catch {}
            const autoDiscardInput = this.querySelector<HTMLInputElement>("[data-auto-discard]");
            if (autoDiscardInput) autoDiscardInput.checked = this.autoDiscardMinutes !== null;
            try {
                this.verticalTabs = localStorage.getItem(VERTICAL_TABS_KEY) === "1";
            } catch {
                this.verticalTabs = false;
            }
            try {
                const raw = localStorage.getItem(TAB_GROUPS_COLLAPSED_KEY);
                const parsed: unknown = raw ? JSON.parse(raw) : [];
                if (Array.isArray(parsed)) {
                    this.collapsedTabGroups = new Set(parsed.filter((value): value is string => typeof value === "string"));
                }
            } catch {
                this.collapsedTabGroups = new Set();
            }
            try {
                const rawShortcuts = localStorage.getItem(CUSTOM_SHORTCUTS_KEY);
                const parsedShortcuts: unknown = rawShortcuts ? JSON.parse(rawShortcuts) : [];
                if (Array.isArray(parsedShortcuts)) {
                    const seenShortcuts = new Set<string>();
                    for (const entry of parsedShortcuts) {
                        if (!entry || typeof entry !== "object") continue;
                        const record = entry as { title?: unknown; url?: unknown };
                        const url = webUrl(record.url);
                        if (!url || seenShortcuts.has(url)) continue;
                        seenShortcuts.add(url);
                        this.customShortcuts.push({
                            title: typeof record.title === "string" ? record.title.slice(0, 40) : new URL(url).hostname,
                            url,
                        });
                        if (this.customShortcuts.length >= 24) break;
                    }
                }
            } catch {
                this.customShortcuts = [];
            }
            try {
                const rawReading = localStorage.getItem(READING_LIST_KEY);
                this.readingList = readingPages(rawReading ? JSON.parse(rawReading) : []);
            } catch {
                this.readingList = [];
            }
            this.updateReadingListBadge();
            this.loadToolkitStores();
            try {
                const rawRatio = Number(localStorage.getItem(SPLIT_RATIO_KEY));
                if (Number.isFinite(rawRatio) && rawRatio > 0) this.splitRatio = this.clampSplitRatio(rawRatio);
            } catch {}
            this.applyVerticalTabs(this.verticalTabs, false);
            this.newTab();
            this.renderSavedPages();
            this.addEventListener("click", (event) => this.handleClick(event), { signal });
            // Superfission is the browser: links anywhere inside the
            // workspace (AI panel partner CTA, extension popups, …) open a
            // new workspace tab instead of escaping to a real browser tab.
            // Capture phase + stopPropagation keep Astro's router and the
            // anchor's own target=_blank from firing.
            this.addEventListener("click", (event) => this.handleLinkClick(event), { signal, capture: true });
            // Native in-workspace panels (e.g. Connection Settings) request
            // other internal sf:// tabs through a bubbling custom event.
            this.addEventListener("sf:open-internal", (event) => {
                const sf = (event as CustomEvent<{ sf?: unknown }>).detail?.sf;
                if (typeof sf === "string" && sf.trim()) {
                    void this.navigate(`sf://${sf.trim()}`);
                }
            }, { signal });
            // Embedded first-party pages post external-link clicks here
            // (see browserLinks.ts); open them as workspace tabs.
            window.addEventListener("message", (event) => {
                try {
                    const data = event.data as { type?: unknown; url?: unknown; extId?: unknown } | null;
                    if (event.origin !== window.location.origin) return;
                    if (!data || typeof data.type !== "string") return;
                    if (data.type === "superfission-open-tab") {
                        if (typeof data.url !== "string") return;
                        const dest = data.url.trim();
                        if (!dest || dest.length > 8192) return;
                        this.openWorkspaceTab(dest.startsWith("/") && !dest.startsWith("//") ? this.resolveAppDestination(dest) : dest);
                        return;
                    }
                    if (data.type === "superfission-ext-reload") {
                        // The extensions page posts this instead of reloading
                        // the top-level document (which would discard every
                        // workspace tab).
                        const extId = typeof data.extId === "string" && data.extId ? data.extId : undefined;
                        void this.handleExtReloadMessage(extId);
                        return;
                    }
                    if (data.type === "superfission-vertical-tabs") {
                        this.applyVerticalTabs(Boolean((data as { enabled?: unknown }).enabled), true);
                        return;
                    }
                    if (data.type === "superfission-connection-updated") {
                        // Embedded settings/pr saved Wisp server or transport:
                        // hot-swap the live proxy transport without reloading.
                        void import("./liveConnection")
                            .then((mod) => mod.applyLiveProxyConnection(window))
                            .then((live) => {
                                if (live.applied) {
                                    this.status(`Connection updated (${live.transportType} via ${live.wispUrl}).`);
                                }
                            })
                            .catch(() => {});
                        return;
                    }
                    if (data.type === "superfission-download") {
                        // Genuine broadcasts come from the service worker, never
                        // from a tab frame window (page scripts are same-origin
                        // through the proxy and could otherwise spoof entries).
                        if (this.tabBySourceWindow(event.source as Window | null)) return;
                        const proxiedUrl = (data as { proxiedUrl?: unknown }).proxiedUrl;
                        if (typeof proxiedUrl !== "string" || proxiedUrl.length > 8192) return;
                        const filenameHint = (data as { filename?: unknown }).filename;
                        this.handleProxiedDownload(proxiedUrl, typeof filenameHint === "string" ? filenameHint : null);
                        return;
                    }
                    if (data.type === "superfission-navigate-frame") {
                        if (typeof data.url !== "string") return;
                        const dest = data.url.trim();
                        if (!dest || dest.length > 8192) return;
                        const owner = this.tabBySourceWindow(event.source as Window | null) ?? this.active();
                        if (owner) {
                            void this.navigate(
                                dest.startsWith("/") && !dest.startsWith("//") ? this.resolveAppDestination(dest) : dest,
                                owner,
                                { inPlace: true },
                            );
                        }
                        return;
                    }
                } catch {
                    // Workspace message routing is best-effort.
                }
            }, { signal });
            this.element("[data-address-form]").addEventListener("submit", (event) => {
                event.preventDefault();
                if (this.omniboxIndex >= 0 && this.omniboxItems[this.omniboxIndex]) {
                    this.activateOmniboxSuggestion(this.omniboxItems[this.omniboxIndex]);
                    return;
                }
                this.hideOmniboxSuggestions();
                const rawAddress = this.element<HTMLInputElement>("[data-address]").value;
                if (!rawAddress.trim()) return;
                void this.navigate(rawAddress);
            }, { signal });
            const addressInput = this.element<HTMLInputElement>("[data-address]");
            addressInput.addEventListener("focus", () => {
                if (!addressInput.value.trim()) this.renderOmniboxSuggestions(addressInput.value);
            }, { signal });
            addressInput.addEventListener("input", () => this.renderOmniboxSuggestions(addressInput.value), { signal });
            addressInput.addEventListener("keydown", (event) => {
                if (!this.omniboxItems.length) return;
                if (event.key === "ArrowDown") {
                    event.preventDefault();
                    this.omniboxIndex = (this.omniboxIndex + 1) % this.omniboxItems.length;
                    this.highlightOmniboxSelection();
                } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    this.omniboxIndex = this.omniboxIndex <= 0
                        ? this.omniboxItems.length - 1
                        : this.omniboxIndex - 1;
                    this.highlightOmniboxSelection();
                } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    this.hideOmniboxSuggestions();
                }
            }, { signal });
            addressInput.addEventListener("blur", () => {
                setTimeout(() => {
                    if (document.activeElement !== addressInput) this.hideOmniboxSuggestions();
                }, 120);
            }, { signal });
            this.querySelector<HTMLElement>("[data-omnibox-list]")?.addEventListener("mousedown", (event) => {
                const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-omnibox-index]");
                if (!btn) return;
                event.preventDefault();
                const idx = Number(btn.dataset.omniboxIndex);
                if (Number.isInteger(idx) && this.omniboxItems[idx]) {
                    this.activateOmniboxSuggestion(this.omniboxItems[idx]);
                }
            }, { signal });
            const findInput = this.querySelector<HTMLInputElement>("[data-find-input]");
            findInput?.addEventListener("input", () => this.runFindInPage(findInput.value), { signal });
            findInput?.addEventListener("keydown", (event) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    this.stepFind(event.shiftKey ? -1 : 1);
                } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    this.closeFindBar();
                }
            }, { signal });
            this.querySelector<HTMLFormElement>("[data-bookmark-form]")?.addEventListener("submit", (event) => {
                event.preventDefault();
                this.saveBookmarkPopover();
            }, { signal });
            const paletteInput = this.querySelector<HTMLInputElement>("[data-command-input]");
            paletteInput?.addEventListener("input", () => this.renderCommandPalette(paletteInput.value), { signal });
            paletteInput?.addEventListener("keydown", (event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    this.paletteIndex = movePaletteSelection(this.paletteIndex, event.key === "ArrowDown" ? 1 : -1, this.paletteRanked.length);
                    this.renderCommandPalette(paletteInput.value, { keepQuery: true });
                } else if (event.key === "Enter") {
                    event.preventDefault();
                    const ranked = this.paletteRanked[this.paletteIndex] ?? this.paletteRanked[0];
                    if (ranked) this.executePaletteItem(ranked.item);
                } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    this.closeCommandPalette();
                }
            }, { signal });
            this.querySelector<HTMLElement>("[data-toolkit]")?.addEventListener("submit", (event) => {
                this.handleToolkitFormSubmit(event as SubmitEvent);
            }, { signal });
            this.querySelector<HTMLElement>("[data-devtools]")?.addEventListener("submit", (event) => {
                this.handleDevtoolsFormSubmit(event as SubmitEvent);
            }, { signal });
            const devtoolsConsoleInput = this.querySelector<HTMLInputElement>("[data-devtools-console-input]");
            devtoolsConsoleInput?.addEventListener("keydown", (event) => {
                if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    if (!this.devtoolsConsoleHistory.length) return;
                    event.preventDefault();
                    const delta = event.key === "ArrowUp" ? 1 : -1;
                    const next = Math.min(
                        this.devtoolsConsoleHistory.length - 1,
                        Math.max(-1, (this.devtoolsConsoleHistoryIndex < 0 ? -1 : this.devtoolsConsoleHistoryIndex) + delta),
                    );
                    this.devtoolsConsoleHistoryIndex = next;
                    devtoolsConsoleInput.value = next >= 0 ? (this.devtoolsConsoleHistory[next] ?? "") : "";
                }
            }, { signal });
            this.querySelector<HTMLInputElement>("[data-devtools-element-search]")?.addEventListener("input", () => {
                this.renderDevtoolsElements();
            }, { signal });
            this.querySelector<HTMLInputElement>("[data-devtools-network-filter]")?.addEventListener("input", () => {
                this.renderDevtoolsNetwork();
            }, { signal });
            const stageEl = this.querySelector<HTMLElement>("[data-stage]");
            stageEl?.addEventListener("pointerdown", (event) => {
                if (!this.gesturesEnabled || event.button !== 2) return;
                this.gesturePoints = [{ x: event.clientX, y: event.clientY }];
            }, { signal });
            stageEl?.addEventListener("pointermove", (event) => {
                if (this.gesturePoints && event.buttons === 2) this.gesturePoints.push({ x: event.clientX, y: event.clientY });
            }, { signal });
            stageEl?.addEventListener("pointerup", (event) => {
                if (!this.gesturePoints || event.button !== 2) return;
                const points = this.gesturePoints;
                this.gesturePoints = null;
                const resolved = resolveGesture(points, this.toolkitGestureBindings);
                if (resolved.sequence) {
                    this.gestureSuppressContextMenuAt = Date.now();
                    this.executeGestureAction(resolved.binding?.action ?? "", resolved.sequence);
                }
            }, { signal });
            stageEl?.addEventListener("contextmenu", (event) => {
                if (Date.now() - this.gestureSuppressContextMenuAt < 800) event.preventDefault();
            }, { signal, capture: true });
            this.querySelector<HTMLFormElement>("[data-folder-form]")?.addEventListener("submit", (event) => {
                event.preventDefault();
                const input = this.querySelector<HTMLInputElement>("[data-folder-rename-input]");
                this.renameActiveFolder(input?.value ?? "");
                const form = event.target as HTMLFormElement;
                form.hidden = true;
            }, { signal });
            const groupNameInput = this.querySelector<HTMLInputElement>("[data-tab-group-name]");
            groupNameInput?.addEventListener("keydown", (event) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    const targetId = this.tabMenuTargetId;
                    const value = groupNameInput.value;
                    this.closeTabContextMenu();
                    if (targetId) this.renameTabGroup(targetId, value);
                }
                // Escape falls through to the workspace handler, which
                // closes the tab context menu first.
            }, { signal });
            this.querySelector<HTMLSelectElement>("[data-bookmark-folder]")?.addEventListener("change", (event) => {
                const select = event.target as HTMLSelectElement;
                const newInput = this.querySelector<HTMLInputElement>("[data-bookmark-folder-new]");
                if (newInput) {
                    newInput.hidden = select.value !== "__new__";
                    if (!newInput.hidden) {
                        newInput.value = "";
                        newInput.focus();
                    }
                }
            }, { signal });
            this.querySelector<HTMLSelectElement>("[data-library-folder]")?.addEventListener("change", (event) => {
                this.libraryFolder = (event.target as HTMLSelectElement).value;
                this.renderLibrary();
            }, { signal });
            const tabSearchInput = this.querySelector<HTMLInputElement>("[data-tab-search-input]");
            tabSearchInput?.addEventListener("input", () => this.renderTabSearch(), { signal });
            tabSearchInput?.addEventListener("keydown", (event) => {
                const rows = Array.from(this.querySelectorAll<HTMLButtonElement>("[data-tab-search-list] [data-tab-search-index]"));
                if (event.key === "ArrowDown" && rows.length) {
                    event.preventDefault();
                    this.tabSearchIndex = (this.tabSearchIndex + 1) % rows.length;
                    this.highlightTabSearchSelection();
                } else if (event.key === "ArrowUp" && rows.length) {
                    event.preventDefault();
                    this.tabSearchIndex = this.tabSearchIndex <= 0 ? rows.length - 1 : this.tabSearchIndex - 1;
                    this.highlightTabSearchSelection();
                } else if (event.key === "Enter") {
                    event.preventDefault();
                    const target = rows[Math.max(0, this.tabSearchIndex)]
                        ?? this.querySelector<HTMLButtonElement>("[data-tab-search-list] button[data-action]");
                    target?.click();
                } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    this.closeTabSearch();
                }
            }, { signal });
            this.querySelector<HTMLElement>("[data-media-list]")?.addEventListener("input", (event) => {
                const slider = event.target as HTMLInputElement;
                const tabId = slider.dataset.id;
                const mediaIndex = Number(slider.dataset.mediaIndex);
                if (!tabId || !Number.isInteger(mediaIndex)) return;
                const mediaTab = this.tabs.find((item) => item.id === tabId);
                try {
                    const elements = Array.from(mediaTab?.iframe?.contentDocument?.querySelectorAll<HTMLMediaElement>("audio, video") ?? []);
                    const media = elements[mediaIndex];
                    if (!media) return;
                    if (slider.dataset.mediaSeek !== undefined) {
                        const value = Number(slider.value);
                        if (Number.isFinite(value)) media.currentTime = value;
                    } else if (slider.dataset.mediaVolume !== undefined) {
                        const value = Number(slider.value);
                        if (Number.isFinite(value)) media.volume = Math.max(0, Math.min(1, value));
                    }
                } catch {}
            }, { signal });
            this.querySelector<HTMLFormElement>("[data-shortcut-form]")?.addEventListener("submit", (event) => {
                event.preventDefault();
                const form = event.target as HTMLFormElement;
                const urlInput = form.querySelector<HTMLInputElement>("[data-shortcut-url]");
                const nameInput = form.querySelector<HTMLInputElement>("[data-shortcut-name]");
                this.addCustomShortcut(nameInput?.value ?? "", urlInput?.value ?? "");
                if (urlInput) urlInput.value = "";
                if (nameInput) nameInput.value = "";
            }, { signal });
            this.element("[data-newtab-form]").addEventListener("submit", (event) => {
                event.preventDefault();
                void this.navigate(this.element<HTMLInputElement>("[data-newtab-address]").value);
            }, { signal });
            const lensOverlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            if (lensOverlay) {
                lensOverlay.addEventListener("pointerdown", (event) => this.handleLensPointerDown(event), { signal });
                lensOverlay.addEventListener("pointermove", (event) => this.handleLensPointerMove(event), { signal });
                lensOverlay.addEventListener("pointerup", (event) => this.handleLensPointerUp(event), { signal });
                lensOverlay.addEventListener("pointercancel", () => {
                    this.lensDragging = false;
                    this.lensPointerId = null;
                }, { signal });
            }
            const splitDivider = this.querySelector<HTMLElement>("[data-split-divider]");
            if (splitDivider) {
                splitDivider.addEventListener("pointerdown", (event) => {
                    const pointer = event as PointerEvent;
                    if (pointer.button !== 0 || pointer.isPrimary === false) return;
                    if ((pointer.target as HTMLElement | null)?.closest?.('[data-action="close-split"]')) return;
                    pointer.preventDefault();
                    this.splitDragging = true;
                    this.splitPointerId = pointer.pointerId;
                    try { splitDivider.setPointerCapture?.(pointer.pointerId); } catch {}
                    splitDivider.classList.add("is-dragging");
                }, { signal });
                splitDivider.addEventListener("pointermove", (event) => {
                    const pointer = event as PointerEvent;
                    if (!this.splitDragging || this.splitPointerId !== pointer.pointerId) return;
                    const sBox = this.element("[data-stage]").getBoundingClientRect();
                    if (sBox.width <= 0) return;
                    this.splitRatio = this.clampSplitRatio((pointer.clientX - sBox.left) / sBox.width);
                    this.applySplitLayout();
                }, { signal });
                const endSplitDrag = (event: Event) => {
                    if (this.splitPointerId !== (event as PointerEvent).pointerId) return;
                    this.splitDragging = false;
                    this.splitPointerId = null;
                    splitDivider.classList.remove("is-dragging");
                    this.saveSplitRatio();
                };
                splitDivider.addEventListener("pointerup", endSplitDrag, { signal });
                splitDivider.addEventListener("pointercancel", endSplitDrag, { signal });
                splitDivider.addEventListener("keydown", (event) => {
                    const keyEvent = event as KeyboardEvent;
                    if (keyEvent.key !== "ArrowLeft" && keyEvent.key !== "ArrowRight") return;
                    keyEvent.preventDefault();
                    this.splitRatio = this.clampSplitRatio(this.splitRatio + (keyEvent.key === "ArrowRight" ? 0.02 : -0.02));
                    this.applySplitLayout();
                    this.saveSplitRatio();
                }, { signal });
            }
            this.querySelector<HTMLFormElement>("[data-lens-form]")?.addEventListener("submit", (event) => {
                event.preventDefault();
                const input = this.querySelector<HTMLInputElement>("[data-lens-prompt]");
                void this.submitLensToAi(input?.value ?? "");
            }, { signal });
            window.addEventListener("keydown", (event) => this.handleWorkspaceKeydown(event), { signal });
            this.element("[data-filter]").addEventListener("input", () => this.renderLibrary(), { signal });
            this.element<HTMLInputElement>("[data-save-visits]").addEventListener("change", (event) => {
                this.data.saveVisits = (event.target as HTMLInputElement).checked;
                if (!this.data.saveVisits) {
                    this.data.history = [];
                    this.data.session = [];
                    this.restorable = [];
                    this.closedTabs = [];
                    try { localStorage.removeItem(CLOSED_TABS_KEY); } catch {}
                    this.element("[data-restore]").hidden = true;
                }
                this.persist();
                this.renderLibrary();
                this.status2(
                    this.data.saveVisits ? "History and session saving enabled on this device." : "Saved history and sessions removed. New visits will not be saved.",
                    this.data.saveVisits ? "このデバイスで履歴とセッションの保存を有効にしました。" : "保存された履歴とセッションを削除しました。新しい訪問は保存されません。");
            }, { signal });
            this.querySelector<HTMLInputElement>("[data-auto-discard]")?.addEventListener("change", (event) => {
                const enabled = (event.target as HTMLInputElement).checked;
                const jp = this.isJapanese();
                if (enabled) {
                    if (this.autoDiscardMinutes === null) this.autoDiscardMinutes = 30;
                    try { localStorage.setItem(AUTO_DISCARD_KEY, String(this.autoDiscardMinutes)); } catch {}
                    this.status(jp ? "操作のないタブを自動で破棄します。" : "Inactive tabs will be discarded automatically.");
                    this.sweepAutoDiscard();
                } else {
                    this.autoDiscardMinutes = null;
                    try { localStorage.removeItem(AUTO_DISCARD_KEY); } catch {}
                    this.status(jp ? "タブの自動破棄をオフにしました。" : "Automatic tab discarding is off.");
                }
            }, { signal });
            this.element<HTMLInputElement>("[data-import]").addEventListener("change", (event) => {
                void this.importBookmarks(event.target as HTMLInputElement);
            }, { signal });
            const tabsContainer = this.element("[data-tabs]");
            tabsContainer.addEventListener("keydown", (event) => this.tabKeys(event as KeyboardEvent), { signal });
            tabsContainer.addEventListener("pointerdown", (event) => {
                const pointer = event as PointerEvent;
                if (pointer.pointerType === "mouse" || pointer.isPrimary === false || pointer.button !== 0) return;
                const target = event.target as HTMLElement | null;
                if (!target?.closest || target.closest('[data-action="close-tab"],[data-action="toggle-mute-tab"]')) return;
                const tabEl = target.closest<HTMLElement>(".workspace-tab");
                const tabId = tabEl?.dataset.id;
                if (!tabId) return;
                this.cancelTabLongPress(true);
                this.tabLongPressPointerId = pointer.pointerId;
                this.tabLongPressTabId = tabId;
                this.tabLongPressStart = { x: pointer.clientX, y: pointer.clientY };
                this.tabLongPressTimer = setTimeout(() => {
                    this.tabLongPressTimer = undefined;
                    const pendingId = this.tabLongPressTabId;
                    const startX = this.tabLongPressStart.x;
                    const startY = this.tabLongPressStart.y;
                    this.tabLongPressPointerId = undefined;
                    this.tabLongPressTabId = "";
                    if (!this.isConnected || !pendingId || !this.tabs.some((tab) => tab.id === pendingId)) return;
                    this.draggingTabId = "";
                    for (const el of Array.from(tabsContainer.querySelectorAll(".is-drop-target"))) el.classList.remove("is-drop-target");
                    this.tabLongPressSuppressedTabId = pendingId;
                    try { (navigator as Navigator & { vibrate?: (pattern: number) => boolean }).vibrate?.(10); } catch {}
                    this.openTabContextMenu(pendingId, startX, startY);
                }, TAB_LONG_PRESS_MS);
            }, { signal });
            window.addEventListener("pointermove", (event) => {
                const pointer = event as PointerEvent;
                if (this.tabLongPressPointerId === undefined || pointer.pointerId !== this.tabLongPressPointerId) return;
                const dx = pointer.clientX - this.tabLongPressStart.x;
                const dy = pointer.clientY - this.tabLongPressStart.y;
                if (Math.hypot(dx, dy) > TAB_LONG_PRESS_TOLERANCE_PX) this.cancelTabLongPress();
            }, { signal });
            window.addEventListener("pointerup", (event) => {
                const pointer = event as PointerEvent;
                if (this.tabLongPressPointerId !== undefined && pointer.pointerId === this.tabLongPressPointerId) {
                    this.cancelTabLongPress();
                }
            }, { signal });
            window.addEventListener("pointercancel", () => this.cancelTabLongPress(true), { signal });
            tabsContainer.addEventListener("click", (event) => {
                if (!this.tabLongPressSuppressedTabId) return;
                const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab");
                if (tabEl?.dataset.id !== this.tabLongPressSuppressedTabId) return;
                this.tabLongPressSuppressedTabId = "";
                event.preventDefault();
                event.stopPropagation();
            }, { signal, capture: true });
            tabsContainer.addEventListener("pointerover", (event) => {
                const pointer = event as PointerEvent;
                if (pointer.pointerType && pointer.pointerType !== "mouse") return;
                const chipEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab-group-chip");
                if (chipEl?.dataset.groupKey) {
                    if (chipEl.dataset.groupKey !== this.tabPreviewGroupKey) this.scheduleGroupPreview(chipEl.dataset.groupKey);
                    return;
                }
                const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab");
                const tabId = tabEl?.dataset.id;
                if (!tabId || tabId === this.tabPreviewTabId) return;
                this.scheduleTabPreview(tabId);
            }, { signal });
            tabsContainer.addEventListener("pointerout", (event) => {
                const chipEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab-group-chip");
                if (chipEl?.dataset.groupKey && chipEl.dataset.groupKey === this.tabPreviewGroupKey) {
                    const related = (event as PointerEvent).relatedTarget as HTMLElement | null;
                    if (related && chipEl.contains(related)) return;
                    this.hideTabPreview();
                    return;
                }
                const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab");
                if (!tabEl || tabEl.dataset.id !== this.tabPreviewTabId) return;
                const related = (event as PointerEvent).relatedTarget as HTMLElement | null;
                if (related && tabEl.contains(related)) return;
                this.hideTabPreview();
            }, { signal });
            tabsContainer.addEventListener("scroll", () => this.hideTabPreview(), { signal });
            tabsContainer.addEventListener("wheel", (event) => {
                const wheel = event as WheelEvent;
                this.hideTabPreview();
                if (this.verticalTabs && window.matchMedia?.("(min-width: 641px)").matches) return;
                if (Math.abs(wheel.deltaY) <= Math.abs(wheel.deltaX)) return;
                if (tabsContainer.scrollWidth <= tabsContainer.clientWidth) return;
                wheel.preventDefault();
                tabsContainer.scrollLeft += wheel.deltaY;
            }, { signal, passive: false });
            tabsContainer.addEventListener("contextmenu", (event) => {
                const chipEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab-group-chip");
                if (chipEl?.dataset.groupKey) {
                    event.preventDefault();
                    this.hideTabPreview();
                    this.openGroupContextMenu(chipEl.dataset.groupKey, (event as MouseEvent).clientX, (event as MouseEvent).clientY);
                    return;
                }
                const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab");
                const tabId = tabEl?.dataset.id;
                if (!tabId) return;
                event.preventDefault();
                // Native long-press contextmenu (Android) converges with our
                // timer path: whichever fires first opens the one menu.
                if (this.tabLongPressSuppressedTabId === tabId) return;
                if (this.tabLongPressTabId === tabId) this.cancelTabLongPress();
                this.hideTabPreview();
                this.openTabContextMenu(tabId, (event as MouseEvent).clientX, (event as MouseEvent).clientY);
            }, { signal });
            tabsContainer.addEventListener("auxclick", (event) => {
                if ((event as MouseEvent).button !== 1) return;
                const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab");
                const tabId = tabEl?.dataset.id;
                if (!tabId) return;
                const found = this.tabs.find((item) => item.id === tabId);
                if (!found || found.pinned) return;
                event.preventDefault();
                this.closeTabById(tabId);
            }, { signal });
            tabsContainer.addEventListener("dragstart", (event) => {
                this.cancelTabLongPress();
                this.hideTabPreview();
                const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab");
                const tabId = tabEl?.dataset.id;
                if (!tabId) return;
                this.draggingTabId = tabId;
                try {
                    (event as DragEvent).dataTransfer?.setData("text/plain", tabId);
                    if ((event as DragEvent).dataTransfer) (event as DragEvent).dataTransfer!.effectAllowed = "move";
                } catch {}
            }, { signal });
            tabsContainer.addEventListener("dragover", (event) => {
                if (!this.draggingTabId) return;
                const chipEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab-group-chip");
                if (chipEl?.dataset.groupKey) {
                    const dragged = this.tabs.find((tab) => tab.id === this.draggingTabId);
                    if (dragged && !dragged.pinned && this.tabGroupKey(dragged) !== chipEl.dataset.groupKey) {
                        event.preventDefault();
                        for (const el of Array.from(tabsContainer.querySelectorAll(".is-drop-target"))) el.classList.remove("is-drop-target");
                        chipEl.classList.add("is-drop-target");
                    }
                    return;
                }
                const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab");
                if (!tabEl || tabEl.dataset.id === this.draggingTabId) return;
                event.preventDefault();
                for (const el of Array.from(tabsContainer.querySelectorAll(".is-drop-target"))) el.classList.remove("is-drop-target");
                tabEl.classList.add("is-drop-target");
            }, { signal });
            tabsContainer.addEventListener("dragleave", (event) => {
                const target = event.target as HTMLElement | null;
                target?.closest<HTMLElement>(".workspace-tab")?.classList.remove("is-drop-target");
                target?.closest<HTMLElement>(".workspace-tab-group-chip")?.classList.remove("is-drop-target");
            }, { signal });
            tabsContainer.addEventListener("drop", (event) => {
                if (!this.draggingTabId) return;
                const sourceId = this.draggingTabId;
                const chipEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab-group-chip");
                event.preventDefault();
                for (const el of Array.from(tabsContainer.querySelectorAll(".is-drop-target"))) el.classList.remove("is-drop-target");
                if (chipEl?.dataset.groupKey) {
                    this.draggingTabId = "";
                    this.joinTabGroupByKey(sourceId, chipEl.dataset.groupKey);
                    return;
                }
                const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>(".workspace-tab");
                const targetId = tabEl?.dataset.id;
                this.draggingTabId = "";
                if (targetId && targetId !== sourceId) {
                    this.moveTab(sourceId, targetId);
                }
            }, { signal });
            tabsContainer.addEventListener("dragend", () => {
                this.draggingTabId = "";
                for (const el of Array.from(tabsContainer.querySelectorAll(".is-drop-target"))) el.classList.remove("is-drop-target");
            }, { signal });
            this.querySelector<HTMLElement>(".workspace-tabs")?.addEventListener("dblclick", (event) => {
                const raw = event.target as HTMLElement | null;
                if (raw?.closest("button, .workspace-tab")) return;
                this.newTab();
                this.element<HTMLInputElement>("[data-address]").focus();
            }, { signal });
            window.addEventListener("blur", () => { this.closeTabContextMenu(); this.closePageContextMenu(); this.hideTabPreview(); this.cancelTabLongPress(true); }, { signal });
            // Fit the shell to the visual viewport so the on-screen keyboard
            // (which interactive-widget=resizes-content does not cover on iOS)
            // cannot bury the mobile bar / Lens sheet.
            const visualViewport = window.visualViewport;
            if (visualViewport) {
                const fitToVisualViewport = () => {
                    this.style.height = visualViewport.height > 0 ? `${Math.round(visualViewport.height)}px` : "";
                };
                fitToVisualViewport();
                visualViewport.addEventListener("resize", fitToVisualViewport, { signal });
                visualViewport.addEventListener("scroll", fitToVisualViewport, { signal });
            }
            window.addEventListener("online", () => this.network(), { signal });
            window.addEventListener("offline", () => this.network(), { signal });
            this.network();
            this.interval = setInterval(() => {
                let audibleChanged = false;
                for (const tab of this.tabs) {
                    this.syncFrame(tab);
                    audibleChanged = this.syncTabAudible(tab) || audibleChanged;
                }
                if (audibleChanged) this.renderTabs();
                this.sweepAutoDiscard();
            }, 1500);
            // Extensions are optional: load their host lazily, after all
            // listeners are bound, and never let it break the workspace.
            void this.startExtensionHost(signal);
            // Explicit browser links (for example, the AI partner CTA) use the
            // same proxied navigation path as the address bar, never a raw src.
            // First-party AI destinations arrive root-relative and resolve
            // against this origin; navigate() loads them in a plain tab.
            const destination = new URLSearchParams(window.location.search).get("url");
            if (destination !== null && /^sf:\/\//i.test(destination.trim())) {
                void this.navigate(destination);
            } else if (destination !== null) {
                const relativeAi = /^\/(?:en_US|jp)\/ai\/?$/.test(destination);
                // Resolve against the package root so package prefixes such as
                // a jsDelivr /gh/…/dist/ base survive at any route depth.
                const url = webUrl(destination)
                    ?? (relativeAi ? new URL(destination.replace(/^\//, ""), this.packageBaseUrl()).href : null);
                if (url) void this.navigate(url);
                else this.status2("This browser link is invalid. Use an HTTP or HTTPS address without embedded credentials.", "このブラウザリンクは無効です。認証情報を含まないHTTP/HTTPSアドレスを使用してください。");
            }
        }

        private active(): BrowserTab | undefined {
            return this.tabs.find((tab) => tab.id === this.activeId);
        }

        private splitSecondaryTab(): BrowserTab | undefined {
            const tab = this.tabs.find((item) => item.id === this.splitSecondaryId);
            return tab && tab.id !== this.activeId && !!tab.iframe && !tab.panelKind && !tab.discarded ? tab : undefined;
        }

        private clampSplitRatio(value: number): number {
            return Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, value));
        }

        private saveSplitRatio(): void {
            try { localStorage.setItem(SPLIT_RATIO_KEY, String(this.splitRatio)); } catch {}
        }

        private applySplitLayout(): void {
            const stage = this.element("[data-stage]");
            const divider = this.querySelector<HTMLElement>("[data-split-divider]");
            const active = this.active();
            const secondary = this.splitSecondaryTab();
            const valid = !!active && !!secondary && !!active.iframe && !active.panelKind;
            if (!valid && this.splitSecondaryId) this.splitSecondaryId = "";
            stage.classList.toggle("is-split", valid);
            if (divider) {
                divider.hidden = !valid;
                divider.setAttribute("aria-valuenow", String(Math.round(this.splitRatio * 100)));
                divider.setAttribute("aria-valuetext", `${Math.round(this.splitRatio * 100)}% / ${Math.round((1 - this.splitRatio) * 100)}%`);
                divider.classList.toggle("is-dragging", this.splitDragging);
            }
            for (const tab of this.tabs) {
                const el = tab.iframe ?? tab.panel;
                if (el) {
                    el.style.order = "";
                    el.style.flexBasis = "";
                }
            }
            if (!valid || !active?.iframe || !secondary?.iframe) return;
            active.iframe.style.order = "1";
            active.iframe.style.flexBasis = `calc(${this.splitRatio * 100}% - 4px)`;
            secondary.iframe.style.order = "3";
            secondary.iframe.style.flexBasis = `calc(${(1 - this.splitRatio) * 100}% - 4px)`;
        }

        private openSplit(id: string): void {
            const target = this.tabs.find((tab) => tab.id === id);
            const active = this.active();
            if (!target || !active || target.id === active.id) return;
            const jp = this.isJapanese();
            if (!target.iframe || target.panelKind || target.discarded || !active.iframe || active.panelKind || active.discarded) {
                this.status(jp ? "分割ビューにはウェブページのタブが2つ必要です。" : "Split view needs two web page tabs.");
                return;
            }
            if (window.innerWidth > 0 && window.innerWidth <= 720) {
                this.status(jp ? "分割ビューは小さい画面では利用できません。" : "Split view isn't available on small screens.");
                return;
            }
            if (this.lensActive) this.cancelLens();
            this.setLensDocked(false);
            this.closeExtensionSidePanel();
            if (this.findOpen) this.closeFindBar();
            this.splitSecondaryId = id;
            active.thumbnailKey = undefined;
            target.thumbnailKey = undefined;
            this.select(this.activeId);
            this.status(jp ? `分割ビュー: ${active.title} / ${target.title}` : `Split view: ${active.title} / ${target.title}`);
        }

        private closeSplit(): void {
            if (!this.splitSecondaryId) return;
            this.splitSecondaryId = "";
            this.select(this.activeId);
            this.status(this.isJapanese() ? "分割ビューを閉じました。" : "Closed split view.");
        }

        private toggleSplitTab(id: string): void {
            const secondary = this.splitSecondaryTab();
            const active = this.active();
            if (secondary && (id === secondary.id || (active && id === active.id))) this.closeSplit();
            else this.openSplit(id);
        }

        private broadcastTabsEvent(payload: Record<string, unknown>): void {
            try {
                this.extensionHost?.broadcastTabsEvent?.(payload);
            } catch {
                // Tabs-event fan-out is best-effort; browsing continues.
            }
        }

        private broadcastTabGroupsEvent(payload: Record<string, unknown>): void {
            try {
                this.extensionHost?.broadcastTabGroupsEvent?.(payload);
            } catch {
                // TabGroups-event fan-out is best-effort; browsing continues.
            }
        }

        // Snapshot/diff emitter for chrome.tabGroups lifecycle events. Group
        // objects are compared by ext id; membership-only changes (joining an
        // existing group) produce no event, matching Chrome.
        private tabGroupEventSuppression = 0;

        private captureTabGroupStates(): Map<number, ChromeTabGroupLike> {
            const states = new Map<number, ChromeTabGroupLike>();
            for (const group of this.extensionTabGroups()) states.set(group.id, { ...group });
            return states;
        }

        private emitTabGroupDiff(before: Map<number, ChromeTabGroupLike>): void {
            if (this.tabGroupEventSuppression > 0) return;
            const after = this.captureTabGroupStates();
            for (const [id, group] of after) {
                const prior = before.get(id);
                if (!prior) {
                    this.broadcastTabGroupsEvent({ name: "created", group: { ...group } });
                } else if (prior.title !== group.title || prior.color !== group.color || prior.collapsed !== group.collapsed) {
                    this.broadcastTabGroupsEvent({ name: "updated", group: { ...group } });
                }
            }
            for (const [id, group] of before) {
                if (!after.has(id)) this.broadcastTabGroupsEvent({ name: "removed", group: { ...group } });
            }
        }

        private status(message: string): void {
            const status = this.querySelector<HTMLElement>("[data-status]");
            if (status) status.textContent = message;
        }

        private status2(en: string, jp: string): void {
            this.status(this.isJapanese() ? jp : en);
        }

        private network(): void {
            const network = this.element("[data-network]");
            network.textContent = navigator.onLine ? "Online" : "Offline";
            network.dataset.offline = String(!navigator.onLine);
            if (!navigator.onLine) this.status2("You are offline. Saved bookmarks are available; web pages need a connection.", "オフラインです。ブックマークは利用できますが、ウェブページには接続が必要です。");
        }

        private newTab(
            insertIndex?: number,
            opts?: { pinned?: boolean; muted?: boolean; groupColor?: TabGroupColor; groupName?: string; discarded?: boolean; url?: string; zoom?: number; ephemeral?: boolean },
        ): BrowserTab | undefined {
            if (this.tabs.length >= MAX_TABS) {
                this.status2(`Up to ${MAX_TABS} tabs can be open. Close a tab to add another.`, `開けるタブは${MAX_TABS}つまでです。タブを閉じてください。`);
                return;
            }
            const pinned = opts?.pinned === true;
            const tab: BrowserTab = {
                id: crypto.randomUUID(),
                extId: this.nextExtTabId++,
                title: "New tab",
                url: opts?.url ?? "",
                attempt: 0,
                pinned,
                muted: opts?.muted === true,
                groupColor: opts?.pinned ? undefined : opts?.groupColor,
                groupName: opts?.pinned ? undefined : opts?.groupName,
                zoom: opts?.zoom,
                zoomSeeded: opts?.zoom !== undefined,
                discarded: opts?.discarded ?? false,
                ephemeral: opts?.ephemeral === true,
                profileId: this.toolkitActiveProfileId || undefined,
            };
            const groupBefore = opts?.groupColor ? this.captureTabGroupStates() : undefined;
            const pinnedBoundary = this.pinnedCount();
            let index: number;
            if (typeof insertIndex === "number" && Number.isFinite(insertIndex)) {
                const raw = Math.max(0, Math.min(this.tabs.length, Math.trunc(insertIndex)));
                index = pinned ? Math.min(raw, pinnedBoundary) : Math.max(raw, pinnedBoundary);
                this.tabs.splice(index, 0, tab);
            } else if (pinned) {
                index = pinnedBoundary;
                this.tabs.splice(index, 0, tab);
            } else {
                this.tabs.push(tab);
                index = this.tabs.length - 1;
            }
            this.broadcastTabsEvent({
                name: "created",
                tabId: tab.extId,
                tab: this.extensionTabInfo(tab, index),
            });
            if (groupBefore) this.emitTabGroupDiff(groupBefore);
            this.select(tab.id, opts?.discarded ? { suppressDiscardReload: true } : undefined);
            try {
                this.element<HTMLInputElement>("[data-newtab-address]").value = "";
            } catch {
                // New-tab address field may not exist during early startup.
            }
            return tab;
        }

        private scrollSelectedTabIntoView(): void {
            const root = this.element("[data-tabs]");
            const selected = root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
            if (!selected) return;
            const wrapper = selected.closest<HTMLElement>(".workspace-tab") ?? selected;
            const strip = root.getBoundingClientRect();
            const tab = wrapper.getBoundingClientRect();
            const vertical = this.verticalTabs && window.matchMedia?.("(min-width: 641px)").matches;
            if (vertical) {
                if (tab.bottom > strip.bottom) root.scrollTop += tab.bottom - strip.bottom + 6;
                else if (tab.top < strip.top) root.scrollTop -= strip.top - tab.top + 6;
            } else {
                if (tab.right > strip.right) root.scrollLeft += tab.right - strip.right + 6;
                else if (tab.left < strip.left) root.scrollLeft -= strip.left - tab.left + 6;
            }
        }

        private select(id: string, opts?: { suppressDiscardReload?: boolean }): void {
            this.hideTabPreview();
            const previousId = this.activeId;
            const previousTab = previousId ? this.tabs.find((tab) => tab.id === previousId) : undefined;
            const splitSecondary = this.splitSecondaryTab();
            let swapped = false;
            if (splitSecondary && id === splitSecondary.id && previousTab && previousTab.id !== id) {
                // Clicking the secondary pane's tab swaps the panes.
                this.splitSecondaryId = previousId;
                previousTab.thumbnailKey = undefined;
                splitSecondary.thumbnailKey = undefined;
                swapped = true;
            } else if (splitSecondary && id !== this.activeId) {
                this.splitSecondaryId = "";
            }
            if (previousId && previousId !== id) {
                const leaving = this.tabs.find((tab) => tab.id === previousId);
                if (leaving && !swapped) void this.captureTabThumbnail(leaving, { force: true });
                if (this.lensActive) this.cancelLens();
                if (this.findOpen) this.closeFindBar();
                this.closePageContextMenu();
                if (this.siteInfoOpen) this.closeSiteInfo();
                if (this.mediaSessionsOpen) this.closeMediaSessions();
                this.closeGroupContextMenu();
                this.closeShortcutsPopover();
                this.closeCommandPalette();
                this.closeToolkit();
                this.closeDevTools();
                this.closeBookmarkPopover(false);
                this.hideOmniboxSuggestions();
            }
            this.activeId = id;
            const active = this.active();
            if (active) active.lastActivatedAt = Date.now();
            // Activating a member of a collapsed group expands it (Chrome).
            if (active) {
                const key = this.tabGroupKey(active);
                if (key && this.collapsedTabGroups.has(key)) {
                    const groupBefore = this.captureTabGroupStates();
                    this.collapsedTabGroups.delete(key);
                    this.saveCollapsedTabGroups();
                    this.emitTabGroupDiff(groupBefore);
                }
            }
            if (!opts?.suppressDiscardReload && previousId !== id && active?.discarded) {
                const dest = this.sfDisplay(active) ?? active.url;
                active.discarded = false;
                if (dest) void this.navigate(dest, active, { skipOmnibox: true });
            }
            this.applySplitLayout();
            const visibleSecondary = this.splitSecondaryTab();
            for (const tab of this.tabs) {
                if (tab.iframe) tab.iframe.hidden = !(tab === active || tab === visibleSecondary);
                if (tab.panel) tab.panel.hidden = tab !== active;
            }
            if (active) void this.captureTabThumbnail(active);
            if (active?.panelKind === "ai") {
                this.setLensDocked(false);
                if (active.panel) active.panel.hidden = false;
            } else {
                this.syncLensDockVisibility(active);
            }
            this.syncExtensionSidePanelVisibility(active);
            this.element("[data-empty]").hidden = !!active?.iframe || !!active?.panel;
            this.element<HTMLInputElement>("[data-address]").value = active ? (this.sfDisplay(active) ?? active.url) : "";
            this.syncLoadError();
            this.syncToolbarNav();
            this.syncZoomIndicator(active);
            this.updateSiteIcon(active);
            const stage = this.element("[data-stage]");
            if (active) stage.setAttribute("aria-labelledby", `workspace-tab-${active.id}`);
            else stage.removeAttribute("aria-labelledby");
            this.renderTabs();
            this.scrollSelectedTabIntoView();
            this.updateBookmark();
            if (previousId !== id && active?.extId !== undefined) {
                this.broadcastTabsEvent({
                    name: "activated",
                    tabId: active.extId,
                    activeInfo: { tabId: active.extId, windowId: 1 },
                });
            }
        }

        private renderTabs(): void {
            const root = this.element("[data-tabs]");
            const activeElement = document.activeElement as HTMLElement | null;
            const focusInTabs = !!activeElement && root.contains(activeElement);
            const focusedTabId = activeElement?.closest<HTMLElement>('[role="tab"]')?.dataset.id;
            const focusedCloseId = activeElement?.dataset.action === "close-tab" ? activeElement.dataset.id : undefined;
            const focusedMuteId = activeElement?.dataset.action === "toggle-mute-tab" ? activeElement.dataset.id : undefined;
            const focusedGroupKey = activeElement?.dataset.action === "toggle-tab-group" ? activeElement.dataset.groupKey : undefined;
            const fragment = document.createDocumentFragment();
            const totalPinned = this.pinnedCount();
            const hasUnpinned = totalPinned < this.tabs.length;
            const jp = this.isJapanese();
            // Group bookkeeping: counts per identity, prune collapse/ext-id
            // state for groups whose last member was closed.
            const groupCounts = new Map<string, number>();
            for (const candidate of this.tabs) {
                const candidateKey = this.tabGroupKey(candidate);
                if (candidateKey) groupCounts.set(candidateKey, (groupCounts.get(candidateKey) ?? 0) + 1);
            }
            let groupsPruned = false;
            for (const key of [...this.collapsedTabGroups]) {
                if (!groupCounts.has(key)) { this.collapsedTabGroups.delete(key); groupsPruned = true; }
            }
            for (const key of [...this.tabGroupIds.keys()]) {
                if (!groupCounts.has(key)) this.tabGroupIds.delete(key);
            }
            if (groupsPruned) this.saveCollapsedTabGroups();
            const emittedGroupChips = new Set<string>();
            for (let index = 0; index < this.tabs.length; index++) {
                const tab = this.tabs[index];
                if (this.verticalTabs && totalPinned > 0 && hasUnpinned && index === totalPinned) {
                    const divider = document.createElement("div");
                    divider.className = "workspace-tab-pinned-divider";
                    divider.setAttribute("aria-hidden", "true");
                    fragment.append(divider);
                }
                const groupKey = this.tabGroupKey(tab);
                const groupCount = groupKey ? (groupCounts.get(groupKey) ?? 0) : 0;
                const groupCollapsed = !!groupKey && groupCount >= 2 && this.collapsedTabGroups.has(groupKey);
                if (groupKey && groupCount >= 2 && !emittedGroupChips.has(groupKey)) {
                    emittedGroupChips.add(groupKey);
                    const chip = document.createElement("button");
                    chip.type = "button";
                    chip.className = "workspace-tab-group-chip";
                    chip.dataset.action = "toggle-tab-group";
                    chip.dataset.groupKey = groupKey;
                    if (tab.groupColor) chip.dataset.groupColor = tab.groupColor;
                    chip.setAttribute("aria-expanded", String(!groupCollapsed));
                    const label = this.tabGroupLabel(tab);
                    chip.setAttribute("aria-label", jp
                        ? `${label} グループを${groupCollapsed ? "展開" : "折りたたみ"}`
                        : `${label} group, ${groupCollapsed ? "expand" : "collapse"}`);
                    const caret = document.createElement("span");
                    caret.className = "workspace-tab-group-caret";
                    caret.setAttribute("aria-hidden", "true");
                    caret.textContent = groupCollapsed ? "▸" : "▾";
                    const name = document.createElement("span");
                    name.className = "workspace-tab-group-chip-name";
                    name.textContent = label;
                    const count = document.createElement("span");
                    count.className = "workspace-tab-group-chip-count";
                    count.textContent = String(groupCount);
                    chip.append(caret, name, count);
                    fragment.append(chip);
                }
                if (groupCollapsed) continue;
                const wrapper = document.createElement("div");
                wrapper.className = `workspace-tab${tab.id === this.activeId ? " is-active" : ""}${tab.id === this.splitSecondaryId ? " is-split-secondary" : ""}${tab.pinned ? " is-pinned" : ""}${tab.muted ? " is-muted" : ""}${tab.audible && !tab.muted ? " is-audible" : ""}${tab.discarded ? " is-discarded" : ""}${tab.ephemeral ? " is-ephemeral" : ""}`;
                wrapper.dataset.id = tab.id;
                wrapper.draggable = true;
                if (tab.groupColor) wrapper.dataset.groupColor = tab.groupColor;
                if (tab.groupName) wrapper.dataset.groupName = tab.groupName;
                if (tab.ephemeral) wrapper.dataset.ephemeral = "true";
                const select = document.createElement("button");
                select.type = "button";
                select.setAttribute("role", "tab");
                select.setAttribute("aria-selected", String(tab.id === this.activeId));
                select.setAttribute("aria-controls", "workspace-stage");
                select.tabIndex = tab.id === this.activeId ? 0 : -1;
                select.dataset.action = "select-tab";
                select.dataset.id = tab.id;
                select.id = `workspace-tab-${tab.id}`;
                select.setAttribute("aria-label", jp
                    ? `${tab.title}${tab.pinned ? "、固定済み" : ""}${tab.muted ? "、ミュート中" : ""}${tab.audible && !tab.muted ? "、音声再生中" : ""}${tab.discarded ? "、破棄済み" : ""}${tab.ephemeral ? "、一時タブ" : ""}${tab.groupColor ? `、${this.tabGroupLabel(tab)}グループ` : ""}${tab.id === this.splitSecondaryId ? "、分割ビュー（右側）" : ""}${tab.loading ? "、読み込み中" : ""}${tab.failed ? "、読み込み失敗" : ""}`
                    : `${tab.title}${tab.pinned ? ", pinned" : ""}${tab.muted ? ", muted" : ""}${tab.audible && !tab.muted ? ", playing sound" : ""}${tab.discarded ? ", discarded" : ""}${tab.ephemeral ? ", ephemeral" : ""}${tab.groupColor ? `, ${this.tabGroupLabel(tab)} group` : ""}${tab.id === this.splitSecondaryId ? ", split view (right pane)" : ""}${tab.loading ? ", loading" : ""}${tab.failed ? ", failed to load" : ""}`);
                const faviconOrigin = this.faviconOriginFor(tab.url);
                const faviconUrl = tab.faviconUrl ?? (faviconOrigin ? this.faviconCache.get(faviconOrigin) : undefined);
                let icon: SVGSVGElement | HTMLImageElement;
                if (faviconUrl && !tab.loading && !tab.failed) {
                    const img = document.createElement("img");
                    img.className = "workspace-tab-icon workspace-tab-favicon";
                    img.src = faviconUrl;
                    img.alt = "";
                    img.loading = "lazy";
                    img.decoding = "async";
                    icon = img;
                } else {
                    icon = this.icon(this.tabIconPath(tab));
                    icon.classList.add("workspace-tab-icon");
                    if (tab.loading) icon.classList.add("workspace-tab-loading");
                    if (tab.failed) icon.classList.add("workspace-tab-error");
                    if (faviconOrigin) this.ensureTabFavicon(tab);
                }
                const title = document.createElement("span");
                title.className = "workspace-tab-title";
                title.textContent = tab.title;
                select.append(icon, title);
                // No native title tooltip: the custom hover preview card
                // replaces it (aria-label above carries the same state).
                wrapper.append(select);
                if (tab.pinned) {
                    const dot = document.createElement("span");
                    dot.className = "workspace-tab-pin-dot";
                    dot.setAttribute("aria-hidden", "true");
                    wrapper.append(dot);
                }
                if (tab.containerId && tab.containerId !== "default") {
                    const container = this.toolkitContainers.containers.find((item) => item.id === tab.containerId);
                    if (container) {
                        const dot = document.createElement("span");
                        dot.className = "workspace-tab-container-dot";
                        dot.dataset.containerColor = container.color;
                        dot.style.background = container.color;
                        dot.setAttribute("aria-hidden", "true");
                        dot.title = container.name;
                        wrapper.append(dot);
                    }
                }
                if (tab.muted || tab.audible) {
                    const muteBtn = document.createElement("button");
                    muteBtn.type = "button";
                    muteBtn.tabIndex = -1;
                    muteBtn.className = `workspace-tab-mute${tab.muted ? "" : " is-audible"}`;
                    muteBtn.dataset.action = "toggle-mute-tab";
                    muteBtn.dataset.id = tab.id;
                    const stateLabel = tab.muted
                        ? (jp ? `${tab.title} のミュートを解除` : `Unmute ${tab.title}`)
                        : (jp ? `${tab.title} をミュート` : `Mute ${tab.title}`);
                    muteBtn.setAttribute("aria-label", stateLabel);
                    muteBtn.title = stateLabel;
                    muteBtn.append(this.icon(tab.muted ? MUTE_PATH : SPEAKER_PATH));
                    wrapper.append(muteBtn);
                }
                const close = document.createElement("button");
                close.type = "button";
                close.tabIndex = -1;
                close.dataset.action = "close-tab";
                close.dataset.id = tab.id;
                const closeLabel = jp ? `${tab.title} を閉じる` : `Close ${tab.title}`;
                close.setAttribute("aria-label", closeLabel);
                close.title = closeLabel;
                close.append(this.icon("m6 6 12 12M6 18 18 6"));
                wrapper.append(close);
                fragment.append(wrapper);
            }
            root.replaceChildren(fragment);
            const reopenBtn = this.querySelector<HTMLButtonElement>("[data-menu-reopen]");
            if (reopenBtn) reopenBtn.disabled = this.closedTabs.length === 0;
            const focusTarget = (selector: string): boolean => {
                const el = root.querySelector<HTMLElement>(selector);
                if (!el) return false;
                el.focus({ preventScroll: true });
                return document.activeElement === el;
            };
            const restored = (focusedMuteId && focusTarget(`[data-action="toggle-mute-tab"][data-id="${focusedMuteId}"]`))
                || (focusedCloseId && focusTarget(`[data-action="close-tab"][data-id="${focusedCloseId}"]`))
                || (focusedGroupKey && focusTarget(`[data-action="toggle-tab-group"][data-group-key="${focusedGroupKey}"]`))
                || (focusedTabId && focusTarget(`[data-id="${focusedTabId}"][role="tab"]`));
            if (!restored && focusInTabs) {
                focusTarget('[role="tab"][aria-selected="true"]');
            }
            if (this.mediaSessionsOpen) this.renderMediaSessions();
            if (this.tilingLayout) this.applyTilingStyles();
            this.syncToolbarNav();
            const previewBox = this.querySelector<HTMLElement>("[data-tab-preview]");
            if (this.tabPreviewTabId && previewBox && !previewBox.hidden) {
                this.showTabPreview(this.tabPreviewTabId);
            } else if (this.tabPreviewGroupKey && previewBox && !previewBox.hidden) {
                this.showGroupPreview(this.tabPreviewGroupKey);
            }
        }

        private icon(path: string): SVGSVGElement {
            const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
            svg.setAttribute("viewBox", "0 0 24 24");
            svg.setAttribute("aria-hidden", "true");
            const shape = document.createElementNS("http://www.w3.org/2000/svg", "path");
            shape.setAttribute("d", path);
            svg.append(shape);
            return svg;
        }

        private tabIconPath(tab: BrowserTab): string {
            if (tab.loading) return RELOAD_PATH;
            if (tab.failed) return ALERT_PATH;
            if (!tab.url) return COMPASS_PATH;
            try {
                const host = new URL(tab.url).hostname;
                return SITE_GLYPHS.find(([suffix]) => host.endsWith(suffix))?.[1] ?? GLOBE_PATH;
            } catch {
                return GLOBE_PATH;
            }
        }

        private faviconOriginFor(url: string): string | null {
            const valid = webUrl(url);
            if (!valid) return null;
            try {
                const parsed = new URL(valid);
                return parsed.origin === window.location.origin ? null : parsed.origin;
            } catch {
                return null;
            }
        }

        private declaredFaviconUrls(tab: BrowserTab): string[] {
            try {
                const doc = tab.iframe?.contentDocument;
                if (!doc) return [];
                const urls: string[] = [];
                for (const link of Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')).slice(0, 3)) {
                    const decoded = this.unproxyFrameUrl(tab, link.getAttribute("href"), doc.defaultView)
                        ?? this.unproxyFrameUrl(tab, link.href, doc.defaultView);
                    if (decoded) urls.push(decoded);
                }
                return urls;
            } catch {
                return [];
            }
        }

        private async fetchFaviconBlob(url: string): Promise<string | null> {
            const client = (window as unknown as { client?: { fetch?: (u: string) => Promise<Response> } }).client;
            if (!client || typeof client.fetch !== "function" || typeof URL.createObjectURL !== "function") return null;
            try {
                let timer: ReturnType<typeof setTimeout> | undefined;
                const response = await Promise.race([
                    client.fetch(url),
                    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 4000); }),
                ]).finally(() => clearTimeout(timer));
                if (!response?.ok) return null;
                const type = response.headers?.get?.("content-type") ?? "";
                if (type && !type.toLowerCase().startsWith("image/")) return null;
                const blob = await response.blob();
                if (!blob.type.startsWith("image/") || blob.size === 0 || blob.size > 200_000) return null;
                return URL.createObjectURL(blob);
            } catch {
                return null;
            }
        }

        private resolveFavicon(origin: string, declared: string[] = [], force = false): Promise<string | null> {
            const cached = this.faviconCache.get(origin);
            if (cached) return Promise.resolve(cached);
            if (force) this.faviconFailed.delete(origin);
            if (this.faviconFailed.has(origin)) return Promise.resolve(null);
            const pending = this.faviconPending.get(origin);
            if (pending) return pending;
            const load = (async () => {
                try {
                    try { await waitForProxyController(window, 5000); } catch {}
                    const candidates = [...new Set([
                        ...declared.filter((candidate) => candidate.startsWith(`${origin}/`)),
                        `${origin}/favicon.ico`,
                        `${origin}/favicon.svg`,
                        `${origin}/apple-touch-icon.png`,
                    ])];
                    for (const candidate of candidates) {
                        const blobUrl = await this.fetchFaviconBlob(candidate);
                        if (blobUrl) {
                            // Bound the cache; evict the oldest origin.
                            while (this.faviconCache.size >= 200) {
                                const oldest = this.faviconCache.keys().next().value;
                                if (!oldest) break;
                                const evicted = this.faviconCache.get(oldest);
                                this.faviconCache.delete(oldest);
                                this.faviconFailed.delete(oldest);
                                if (evicted) try { URL.revokeObjectURL(evicted); } catch {}
                                for (const tab of this.tabs) {
                                    if (tab.faviconUrl === evicted) tab.faviconUrl = undefined;
                                }
                            }
                            this.faviconCache.set(origin, blobUrl);
                            this.faviconFailed.delete(origin);
                            return blobUrl;
                        }
                    }
                    this.faviconFailed.add(origin);
                    return null;
                } finally {
                    this.faviconPending.delete(origin);
                }
            })();
            this.faviconPending.set(origin, load);
            return load;
        }

        private refreshShortcutFavicons(origin: string, blobUrl: string): void {
            for (const slot of Array.from(this.querySelectorAll<HTMLElement>(`[data-favicon-origin="${origin}"]`))) {
                const img = document.createElement("img");
                img.className = "workspace-shortcut-favicon";
                img.src = blobUrl;
                img.alt = "";
                img.loading = "lazy";
                img.decoding = "async";
                slot.replaceChildren(img);
            }
        }

        private ensureTabFavicon(tab: BrowserTab, force = false): void {
            if (!tab.frame) return;
            const origin = this.faviconOriginFor(tab.url);
            if (!origin) return;
            const cached = this.faviconCache.get(origin);
            if (cached) {
                tab.faviconUrl = cached;
                return;
            }
            void this.resolveFavicon(origin, this.declaredFaviconUrls(tab), force).then((blobUrl) => {
                if (!blobUrl || !this.isConnected || !this.tabs.includes(tab)) return;
                for (const item of this.tabs) {
                    if (this.faviconOriginFor(item.url) === origin) item.faviconUrl = blobUrl;
                }
                this.renderTabs();
                this.refreshShortcutFavicons(origin, blobUrl);
            });
        }

        private ensureShortcutFavicon(url: string): void {
            const origin = this.faviconOriginFor(url);
            if (!origin) return;
            if (this.faviconCache.has(origin)) return;
            void this.resolveFavicon(origin).then((blobUrl) => {
                if (blobUrl && this.isConnected) this.refreshShortcutFavicons(origin, blobUrl);
            });
        }

        private updateSiteIcon(tab?: BrowserTab): void {
            const slot = this.querySelector("[data-site-icon]");
            if (!slot) return;
            const url = tab?.url ?? "";
            const path = !url ? COMPASS_PATH : url.startsWith("https:") ? LOCK_PATH : GLOBE_PATH;
            slot.replaceChildren(this.icon(path));
        }

        private renameActiveFolder(rawName: string): void {
            const jp = this.isJapanese();
            const oldName = this.libraryFolder;
            if (!oldName || oldName === BOOKMARKS_BAR_FOLDER || oldName === OTHER_BOOKMARKS_FOLDER) return;
            const created = sanitizeBookmarkFolder(rawName);
            if (!created) {
                this.status(jp ? "フォルダ名を入力してください。" : "Enter a folder name.");
                return;
            }
            const target = bookmarkFolderNames(this.data.bookmarks)
                .find((name) => name.toLocaleLowerCase() === created.toLocaleLowerCase()) ?? created;
            for (const page of this.data.bookmarks) {
                if (bookmarkFolder(page) !== oldName) continue;
                if (target === BOOKMARKS_BAR_FOLDER) delete page.folder;
                else page.folder = target;
            }
            this.libraryFolder = target === BOOKMARKS_BAR_FOLDER ? "" : target;
            this.persist();
            this.renderSavedPages();
            this.renderLibrary();
            this.status(jp ? `フォルダ名を変更しました: ${target}` : `Folder renamed to ${target}.`);
        }

        private deleteActiveFolder(): void {
            const jp = this.isJapanese();
            const oldName = this.libraryFolder;
            if (!oldName || oldName === BOOKMARKS_BAR_FOLDER || oldName === OTHER_BOOKMARKS_FOLDER) return;
            for (const page of this.data.bookmarks) {
                if (bookmarkFolder(page) === oldName) delete page.folder;
            }
            this.libraryFolder = "";
            const form = this.querySelector<HTMLElement>("[data-folder-form]");
            if (form) form.hidden = true;
            this.persist();
            this.renderSavedPages();
            this.renderLibrary();
            this.status(jp ? "フォルダを削除しました。ブックマークはブックマークバーに移動しました。" : "Folder deleted. Bookmarks moved to the Bookmarks bar.");
        }

        private saveReadingList(): void {
            this.readingList = readingPages(this.readingList, MAX_READING_LIST);
            try {
                localStorage.setItem(READING_LIST_KEY, JSON.stringify(this.readingList));
            } catch {}
            this.updateReadingListBadge();
        }

        private updateReadingListBadge(): void {
            const unread = this.readingList.filter((page) => !page.read).length;
            const jp = this.isJapanese();
            const tabBtn = this.querySelector<HTMLElement>('[data-library-tab="reading"]');
            const badge = tabBtn?.querySelector<HTMLElement>("[data-reading-unread-badge]");
            if (badge) {
                badge.hidden = unread === 0;
                badge.textContent = unread > 99 ? "99+" : String(unread);
            }
            const tabLabel = tabBtn?.querySelector<HTMLElement>("[data-reading-tab-label]");
            if (tabLabel) tabLabel.textContent = jp ? "あとで読む" : "Reading";
            tabBtn?.setAttribute("aria-label", jp
                ? `あとで読むリスト${unread ? `、未読 ${unread} 件` : ""}`
                : `Reading list${unread ? `, ${unread} unread` : ""}`);
            const menuLabel = this.querySelector<HTMLElement>("[data-reading-menu-label]");
            if (menuLabel) {
                menuLabel.textContent = jp
                    ? `あとで読むリスト${unread ? `（未読 ${unread}）` : ""}`
                    : `Reading list${unread ? ` (${unread} unread)` : ""}`;
            }
        }

        private setReadingListEntry(rawUrl: string, title: string, include: boolean): boolean {
            const url = webUrl(rawUrl);
            if (!url) return false;
            const exists = this.readingList.some((page) => page.url === url);
            const jp = this.isJapanese();
            if (include) {
                if (exists) return false;
                if (this.readingList.length >= MAX_READING_LIST) {
                    this.status(jp
                        ? `あとで読むリストがいっぱいです（${MAX_READING_LIST}件）。先に1件削除してください。`
                        : `Reading list is full (${MAX_READING_LIST}). Remove one first.`);
                    return false;
                }
                this.readingList.unshift({
                    url,
                    title: (title || new URL(url).hostname).slice(0, 200),
                    visitedAt: Date.now(),
                    read: false,
                });
                this.saveReadingList();
                this.status(jp ? "あとで読むリストに追加しました。" : "Added to reading list.");
                return true;
            }
            if (!exists) return false;
            this.readingList = this.readingList.filter((page) => page.url !== url);
            this.saveReadingList();
            this.status(jp ? "あとで読むリストから削除しました。" : "Removed from reading list.");
            return true;
        }

        private markReadingPageRead(rawUrl: string): void {
            const url = webUrl(rawUrl);
            if (!url) return;
            const entry = this.readingList.find((page) => page.url === url);
            if (!entry || entry.read) return;
            entry.read = true;
            this.saveReadingList();
        }

        private toggleReadingForTab(id: string): void {
            const tab = this.tabs.find((item) => item.id === id);
            if (!tab) return;
            const url = webUrl(tab.url);
            if (!url) return;
            const exists = this.readingList.some((page) => page.url === url);
            this.setReadingListEntry(url, tab.title, !exists);
            if (this.library === "reading" && !this.element("[data-library]").hidden) this.renderLibrary();
        }

        private saveCustomShortcuts(): void {
            try {
                localStorage.setItem(CUSTOM_SHORTCUTS_KEY, JSON.stringify(this.customShortcuts));
            } catch {}
        }

        private addCustomShortcut(rawTitle: string, rawUrl: string): void {
            const url = webUrl(rawUrl.trim());
            if (!url) {
                this.status(this.isJapanese() ? "有効なhttp(s) URLを入力してください。" : "Enter a valid http(s) URL for the shortcut.");
                return;
            }
            const title = rawTitle.trim().slice(0, 40) || new URL(url).hostname;
            this.customShortcuts = this.customShortcuts.filter((item) => item.url !== url);
            this.customShortcuts.unshift({ title, url });
            this.customShortcuts = this.customShortcuts.slice(0, 24);
            this.saveCustomShortcuts();
            this.renderSavedPages();
            this.status(this.isJapanese() ? `ショートカットを追加しました: ${title}` : `Added shortcut ${title}.`);
        }

        private removeCustomShortcut(url: string): void {
            this.customShortcuts = this.customShortcuts.filter((item) => item.url !== url);
            this.saveCustomShortcuts();
            this.renderSavedPages();
        }

        private renderSavedPages(): void {
            const bar = document.createDocumentFragment();
            const barPages = this.data.bookmarks.filter((item) => bookmarkFolder(item) === BOOKMARKS_BAR_FOLDER);
            for (const page of barPages.slice(0, 6)) {
                const button = document.createElement("button");
                button.type = "button";
                button.dataset.action = "open-bookmark";
                button.dataset.url = page.url;
                button.title = page.url;
                const label = document.createElement("span");
                label.textContent = page.title || new URL(page.url).hostname;
                button.append(this.icon("m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z"), label);
                bar.append(button);
            }
            if (barPages.length > 6) {
                const overflow = document.createElement("button");
                overflow.type = "button";
                overflow.dataset.action = "show-bookmarks";
                overflow.textContent = "»";
                overflow.title = this.isJapanese()
                    ? `あと ${barPages.length - 6} 件のブックマーク`
                    : `${barPages.length - 6} more bookmarks`;
                overflow.setAttribute("aria-label", overflow.title);
                bar.append(overflow);
            }
            if (!bar.childNodes.length) {
                const hint = document.createElement("p");
                hint.textContent = this.isJapanese() ? "ページをブックマークするとここに表示されます。" : "Bookmark a page to keep it here.";
                bar.append(hint);
            }
            this.element("[data-bookmarks-bar]").replaceChildren(bar);

            const shortcuts = document.createDocumentFragment();
            const mergedShortcuts: Array<{ title: string; url: string; custom?: boolean }> = [];
            const seenShortcutUrls = new Set<string>();
            for (const item of this.customShortcuts) {
                if (seenShortcutUrls.has(item.url)) continue;
                seenShortcutUrls.add(item.url);
                mergedShortcuts.push({ title: item.title, url: item.url, custom: true });
            }
            for (const item of this.data.bookmarks) {
                if (seenShortcutUrls.has(item.url)) continue;
                seenShortcutUrls.add(item.url);
                mergedShortcuts.push({ title: item.title, url: item.url });
            }
            if (!mergedShortcuts.length) mergedShortcuts.push(...DEFAULT_SHORTCUTS);
            const pages = mergedShortcuts.slice(0, 8);
            for (const page of pages) {
                const button = document.createElement("button");
                button.type = "button";
                button.className = "workspace-shortcut";
                button.dataset.action = "open-shortcut";
                button.dataset.url = page.url;
                button.title = page.url;
                const title = page.title || new URL(page.url).hostname;
                const icon = document.createElement("span");
                icon.className = "workspace-shortcut-icon";
                icon.setAttribute("aria-hidden", "true");
                icon.textContent = title.slice(0, 1).toLocaleUpperCase();
                const host = new URL(page.url).hostname;
                let hue = 0;
                for (const ch of host) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
                icon.style.backgroundColor = `hsl(${hue} 60% 45%)`;
                icon.style.color = "#fff";
                const faviconOrigin = this.faviconOriginFor(page.url);
                if (faviconOrigin) {
                    icon.dataset.faviconOrigin = faviconOrigin;
                    const cachedFavicon = this.faviconCache.get(faviconOrigin);
                    if (cachedFavicon) {
                        const img = document.createElement("img");
                        img.className = "workspace-shortcut-favicon";
                        img.src = cachedFavicon;
                        img.alt = "";
                        img.loading = "lazy";
                        img.decoding = "async";
                        icon.replaceChildren(img);
                    } else {
                        this.ensureShortcutFavicon(page.url);
                    }
                }
                const label = document.createElement("span");
                label.className = "workspace-shortcut-label";
                label.textContent = title;
                button.append(icon, label);
                const wrap = document.createElement("span");
                wrap.className = "workspace-shortcut-wrap";
                wrap.append(button);
                if (page.custom) {
                    const removeBtn = document.createElement("button");
                    removeBtn.type = "button";
                    removeBtn.className = "workspace-shortcut-remove";
                    removeBtn.dataset.action = "remove-shortcut";
                    removeBtn.dataset.url = page.url;
                    removeBtn.textContent = "×";
                    const removeLabel = this.isJapanese() ? `${title} のショートカットを削除` : `Remove shortcut ${title}`;
                    removeBtn.setAttribute("aria-label", removeLabel);
                    removeBtn.title = removeLabel;
                    wrap.append(removeBtn);
                }
                shortcuts.append(wrap);
            }
            this.element("[data-shortcuts]").replaceChildren(shortcuts);
        }

        private tabKeys(event: KeyboardEvent): void {
            const target = (event.target as HTMLElement).closest<HTMLElement>('[role="tab"]');
            if (!target || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const index = this.tabs.findIndex((tab) => tab.id === target.dataset.id);
            const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
            const next = event.key === "Home" ? 0 : event.key === "End" ? this.tabs.length - 1
                : (index + step + this.tabs.length) % this.tabs.length;
            this.select(this.tabs[next].id);
            this.element<HTMLElement>('[role="tab"][aria-selected="true"]').focus();
        }

        private pinnedCount(): number {
            let count = 0;
            for (const tab of this.tabs) {
                if (tab.pinned) count++;
                else break;
            }
            return count;
        }

        private applyVerticalTabs(enabled: boolean, save = true): void {
            this.verticalTabs = enabled;
            if (!enabled) {
                this.verticalRailCollapsed = false;
                this.classList.remove("is-rail-collapsed");
            }
            this.classList.toggle("is-vertical-tabs", enabled);
            for (const btn of Array.from(this.querySelectorAll<HTMLButtonElement>('[data-action="toggle-vertical-tabs"]'))) {
                btn.setAttribute("aria-pressed", String(enabled));
            }
            const jp = this.isJapanese();
            const label = this.querySelector<HTMLElement>("[data-vertical-label]");
            if (label) {
                label.textContent = enabled
                    ? (jp ? "水平タブに切り替え" : "Horizontal tabs")
                    : (jp ? "垂直タブに切り替え" : "Vertical tabs");
            }
            const screenshotLabel = this.querySelector<HTMLElement>("[data-screenshot-label]");
            if (screenshotLabel) screenshotLabel.textContent = jp ? "スクリーンショット" : "Screenshot";
            const shortcutsLabel = this.querySelector<HTMLElement>("[data-shortcuts-label]");
            if (shortcutsLabel) shortcutsLabel.textContent = jp ? "キーボードショートカット" : "Keyboard shortcuts";
            const translateLabel = this.querySelector<HTMLElement>("[data-translate-label]");
            if (translateLabel) translateLabel.textContent = jp ? "ページを翻訳" : "Translate page";
            const cloakLabel = this.querySelector<HTMLElement>("[data-cloak-label]");
            if (cloakLabel) cloakLabel.textContent = jp ? "タブをクローク" : "Cloak tab";
            const autoDiscardLabel = this.querySelector<HTMLElement>("[data-auto-discard-label]");
            if (autoDiscardLabel) autoDiscardLabel.textContent = jp ? "30分操作のないタブを破棄" : "Discard inactive tabs after 30 minutes";
            const chromeLabels: Record<string, [string, string]> = {
                newTab: ["New tab", "新しいタブ"],
                reopenTab: ["Reopen closed tab", "閉じたタブを再度開く"],
                searchTabs: ["Search tabs", "タブを検索"],
                findInPage: ["Find in page…", "ページ内を検索…"],
                history: ["History", "履歴"],
                bookmarks: ["Bookmarks", "ブックマーク"],
                downloads: ["Downloads", "ダウンロード"],
                savePage: ["Save page as…", "ページを保存…"],
                print: ["Print…", "印刷…"],
                viewSource: ["View page source", "ページのソースを表示"],
                shareTab: ["Share external tab", "外部タブを共有"],
                aiChat: ["AI chat", "AIチャット"],
                games: ["Games", "ゲーム"],
                catalog: ["Catalog", "カタログ"],
                extensions: ["Extensions", "拡張機能"],
                connection: ["Connection settings", "接続設定"],
                appearance: ["Appearance", "外観"],
                tabCloak: ["Tab cloak", "タブクローク"],
            };
            for (const el of Array.from(this.querySelectorAll<HTMLElement>("[data-i18n]"))) {
                const entry = chromeLabels[el.dataset.i18n ?? ""];
                if (entry) el.textContent = jp ? entry[1] : entry[0];
            }
            const collapseBtn = this.querySelector<HTMLButtonElement>('[data-action="toggle-rail-collapse"]');
            if (collapseBtn) collapseBtn.setAttribute("aria-pressed", String(this.verticalRailCollapsed));
            if (save) {
                try { localStorage.setItem(VERTICAL_TABS_KEY, enabled ? "1" : "0"); } catch {}
                this.status2(enabled ? "Vertical tabs enabled." : "Horizontal tabs enabled.", enabled ? "垂直タブを有効にしました。" : "水平タブを有効にしました。");
            }
            if (this.tabs.length) this.renderTabs();
        }

        private toggleRailCollapse(): void {
            if (!this.verticalTabs) return;
            this.verticalRailCollapsed = !this.verticalRailCollapsed;
            this.classList.toggle("is-rail-collapsed", this.verticalRailCollapsed);
            const btn = this.querySelector<HTMLButtonElement>('[data-action="toggle-rail-collapse"]');
            if (btn) btn.setAttribute("aria-pressed", String(this.verticalRailCollapsed));
        }

        private togglePinTab(id: string): void {
            const index = this.tabs.findIndex((item) => item.id === id);
            if (index < 0) return;
            const tab = this.tabs[index];
            const nextPinned = !tab.pinned;
            const groupBefore = nextPinned && tab.groupColor ? this.captureTabGroupStates() : undefined;
            this.tabs.splice(index, 1);
            const boundary = this.pinnedCount();
            tab.pinned = nextPinned;
            // Pinned tabs live outside tab groups (Chrome parity).
            if (nextPinned) {
                tab.groupColor = undefined;
                tab.groupName = undefined;
            }
            const dest = boundary;
            this.tabs.splice(dest, 0, tab);
            this.renderTabs();
            this.persist();
            if (tab.extId !== undefined) {
                if (dest !== index) {
                    this.broadcastTabsEvent({
                        name: "moved",
                        tabId: tab.extId,
                        moveInfo: { windowId: 1, fromIndex: index, toIndex: dest },
                    });
                }
                this.broadcastTabsEvent({
                    name: "updated",
                    tabId: tab.extId,
                    changeInfo: { pinned: nextPinned },
                    tab: this.extensionTabInfo(tab, dest),
                });
            }
            if (groupBefore) this.emitTabGroupDiff(groupBefore);
            this.status2(nextPinned ? `Pinned ${tab.title}.` : `Unpinned ${tab.title}.`, nextPinned ? `固定しました: ${tab.title}` : `固定を解除しました: ${tab.title}`);
        }

        private tabIsAudible(tab: BrowserTab): boolean {
            if (tab.muted || !tab.iframe) return false;
            try {
                const doc = tab.iframe.contentDocument;
                if (!doc) return false;
                return Array.from(doc.querySelectorAll<HTMLMediaElement>("audio, video"))
                    .some((media) => !media.paused && !media.muted && media.volume > 0);
            } catch {
                return false;
            }
        }

        private tabHasMediaElements(tab: BrowserTab): boolean {
            try {
                return (tab.iframe?.contentDocument?.querySelectorAll("audio, video").length ?? 0) > 0;
            } catch {
                return false;
            }
        }

        private syncTabAudible(tab: BrowserTab): boolean {
            const next = this.tabIsAudible(tab);
            if (!!tab.audible === next) return false;
            tab.audible = next;
            return true;
        }

        private applyTabMute(tab: BrowserTab): void {
            try {
                tab.muteObserver?.disconnect();
                tab.muteObserver = undefined;
            } catch {}
            const muteDocs = (docs: Document[]) => {
                for (const doc of docs) {
                    try {
                        for (const media of Array.from(doc.querySelectorAll<HTMLMediaElement>("audio, video"))) {
                            if (tab.muted) {
                                if (!MEDIA_PREV_MUTED.has(media)) MEDIA_PREV_MUTED.set(media, media.muted);
                                media.muted = true;
                            } else if (MEDIA_PREV_MUTED.has(media)) {
                                media.muted = MEDIA_PREV_MUTED.get(media) ?? false;
                                MEDIA_PREV_MUTED.delete(media);
                            } else {
                                media.muted = false;
                            }
                        }
                    } catch {}
                }
            };
            const docs: Document[] = [];
            try {
                if (tab.iframe?.contentDocument) docs.push(tab.iframe.contentDocument);
                for (const frame of this.enumerateFrames(tab)) {
                    if (frame.document && !docs.includes(frame.document)) docs.push(frame.document);
                }
            } catch {}
            muteDocs(docs);
            if (tab.muted && docs[0]?.documentElement && typeof MutationObserver === "function") {
                try {
                    const topDoc = docs[0];
                    const observer = new MutationObserver(() => {
                        if (!tab.muted) {
                            observer.disconnect();
                            return;
                        }
                        muteDocs([topDoc]);
                    });
                    observer.observe(topDoc.documentElement, { childList: true, subtree: true });
                    tab.muteObserver = observer;
                } catch {}
            }
        }

        private sweepAutoDiscard(): void {
            if (this.autoDiscardMinutes === null) return;
            if (this.autoDiscardMinutes === 0) {
                // Historical workspace setting: 0 means "immediately". The
                // memory-saver module clamps to a 5-minute product minimum,
                // so keep the original immediate sweep for this value only.
                const immediateNow = Date.now();
                for (const tab of [...this.tabs]) {
                    if (tab.id === this.activeId || tab.pinned || tab.audible || tab.loading || !tab.lastActivatedAt) continue;
                    if (immediateNow - tab.lastActivatedAt < 0) continue;
                    this.discardTab(tab.id, { silent: true });
                }
                return;
            }
            const options = sanitizeMemorySaverOptions({ enabled: true, inactiveMinutes: this.autoDiscardMinutes });
            const now = Date.now();
            const hasUnsavedInput = (candidate: BrowserTab): boolean => {
                try {
                    const fields = candidate.iframe?.contentDocument?.querySelectorAll("input, textarea") ?? [];
                    return Array.from(fields).some((field) => {
                        const el = field as HTMLInputElement;
                        return typeof el.value === "string" && el.value !== (el.defaultValue ?? "");
                    });
                } catch { return false; }
            };
            const candidates = this.tabs.map((tab) => ({
                id: tab.id,
                lastActiveAt: tab.lastActivatedAt ?? 0,
                audible: !!tab.audible,
                pinned: !!tab.pinned,
                discarded: !!tab.discarded,
                isActive: tab.id === this.activeId || tab.id === this.splitSecondaryId,
                loading: !!tab.loading,
                hasUnsavedInput: hasUnsavedInput(tab),
                ephemeral: !!tab.ephemeral,
            }));
            for (const candidate of selectDiscardCandidates(candidates, now, options)) {
                this.discardTab(candidate.id, { silent: true });
            }
        }

        private discardTab(id: string, opts?: { silent?: boolean }): boolean {
            const tab = this.tabs.find((item) => item.id === id);
            if (!tab || tab.discarded || tab.id === this.activeId || tab.id === this.splitSecondaryId || tab.panelKind || tab.blobUrl
                || !tab.iframe || tab.url === "about:blank" || tab.url.startsWith("view-source:")) return false;
            tab.attempt++;
            this.clearProxyLoadTimeout(tab);
            this.detachFrameLoadHandler(tab);
            this.pendingExtensionTabs.delete(tab);
            try {
                const win = tab.iframe?.contentWindow;
                if (win) {
                    this.popupFrames.delete(win);
                    try { this.extensionHost?.unregisterExtFrame?.(win); } catch {}
                }
            } catch {}
            if (tab.frame) this.detachProxiedFrame(tab);
            try {
                tab.muteObserver?.disconnect();
                tab.muteObserver = undefined;
            } catch {}
            tab.iframe?.remove();
            tab.iframe = undefined;
            tab.loading = false;
            tab.failed = false;
            tab.discarded = true;
            const index = this.tabs.indexOf(tab);
            this.renderTabs();
            this.persist();
            if (tab.extId !== undefined) {
                this.broadcastTabsEvent({
                    name: "updated",
                    tabId: tab.extId,
                    changeInfo: { discarded: true, status: "unloaded" },
                    tab: this.extensionTabInfo(tab, index),
                });
            }
            if (!opts?.silent) this.status2(`Discarded ${tab.title}. It will reload when selected.`, `破棄しました: ${tab.title}。選択すると再読み込みします。`);
            return true;
        }

        private toggleMuteTab(id: string): void {
            const index = this.tabs.findIndex((item) => item.id === id);
            if (index < 0) return;
            const tab = this.tabs[index];
            tab.muted = !tab.muted;
            if (tab.muted) tab.audible = false;
            this.applyTabMute(tab);
            if (!tab.muted) this.syncTabAudible(tab);
            this.renderTabs();
            if (tab.extId !== undefined) {
                this.broadcastTabsEvent({
                    name: "updated",
                    tabId: tab.extId,
                    changeInfo: { mutedInfo: { muted: tab.muted } },
                    tab: this.extensionTabInfo(tab, index),
                });
            }
            this.status2(tab.muted ? `Muted ${tab.title}.` : `Unmuted ${tab.title}.`, tab.muted ? `ミュートしました: ${tab.title}` : `ミュートを解除しました: ${tab.title}`);
        }

        // Group identity is color + normalized name: tabs sharing both are
        // one group, so recoloring/renaming one member applies to the whole
        // cohort, while ungrouping affects only that tab.
        private tabGroupKey(tab: BrowserTab): string | undefined {
            return tab.groupColor ? `${tab.groupColor}|${(tab.groupName ?? "").trim().toLocaleLowerCase()}` : undefined;
        }

        private tabGroupMembers(key: string): BrowserTab[] {
            return this.tabs.filter((tab) => this.tabGroupKey(tab) === key);
        }

        private tabGroupLabel(tab: BrowserTab): string {
            if (!tab.groupColor) return "";
            if (tab.groupName?.trim()) return tab.groupName.trim();
            if (this.isJapanese()) {
                const jp: Record<TabGroupColor, string> = {
                    blue: "ブルー", cyan: "シアン", purple: "紫", green: "緑", yellow: "黄色", red: "赤",
                };
                return jp[tab.groupColor];
            }
            return tab.groupColor[0].toUpperCase() + tab.groupColor.slice(1);
        }

        // Group identity is derived from color+name, so rename/recolor moves
        // the key: carry collapse state (and the stable extension groupId)
        // over to the new key.
        private transferTabGroupState(oldKey: string, newKey: string): void {
            if (!oldKey || !newKey || oldKey === newKey) return;
            const extId = this.tabGroupIds.get(oldKey);
            if (extId !== undefined) {
                this.tabGroupIds.delete(oldKey);
                if (!this.tabGroupIds.has(newKey)) this.tabGroupIds.set(newKey, extId);
            }
            if (this.collapsedTabGroups.delete(oldKey)) {
                this.collapsedTabGroups.add(newKey);
                this.saveCollapsedTabGroups();
            }
        }

        private saveCollapsedTabGroups(): void {
            try {
                localStorage.setItem(TAB_GROUPS_COLLAPSED_KEY, JSON.stringify([...this.collapsedTabGroups]));
            } catch {}
        }

        private extensionGroupId(tab: BrowserTab): number {
            const key = this.tabGroupKey(tab);
            if (!key) return -1;
            let id = this.tabGroupIds.get(key);
            if (id === undefined) {
                id = this.nextTabGroupId++;
                this.tabGroupIds.set(key, id);
            }
            return id;
        }

        private broadcastTabGroupUpdate(members: BrowserTab[]): void {
            for (const member of members) {
                if (member.extId === undefined) continue;
                this.broadcastTabsEvent({
                    name: "updated",
                    tabId: member.extId,
                    changeInfo: { groupId: this.extensionGroupId(member) },
                    tab: this.extensionTabInfo(member, this.tabs.indexOf(member)),
                });
            }
        }

        private setTabGroup(id: string, color: string): void {
            const tab = this.tabs.find((item) => item.id === id);
            if (!tab) return;
            const parsed = TAB_GROUP_COLORS.has(color as TabGroupColor) ? (color as TabGroupColor) : undefined;
            if (tab.pinned && parsed) {
                this.status(this.isJapanese() ? "固定されたタブはグループに入れられません。" : "Pinned tabs cannot be placed in a tab group.");
                return;
            }
            const groupBefore = this.captureTabGroupStates();
            if (!parsed) {
                tab.groupColor = undefined;
                tab.groupName = undefined;
                this.renderTabs();
                this.broadcastTabGroupUpdate([tab]);
                this.emitTabGroupDiff(groupBefore);
                this.status2(`Removed ${tab.title} from tab group.`, `タブグループから外しました: ${tab.title}`);
                return;
            }
            const oldKey = this.tabGroupKey(tab);
            const members = oldKey ? this.tabGroupMembers(oldKey) : [tab];
            for (const member of members) member.groupColor = parsed;
            if (oldKey) {
                const newKey = this.tabGroupKey(tab);
                if (newKey) this.transferTabGroupState(oldKey, newKey);
            }
            this.renderTabs();
            this.broadcastTabGroupUpdate(members);
            this.emitTabGroupDiff(groupBefore);
            const label = this.tabGroupLabel(tab);
            this.status2(members.length > 1
                ? `Grouped ${members.length} tabs (${label}).`
                : `Grouped ${tab.title} (${label}).`, members.length > 1
                ? `タブ${members.length}件をグループ化しました（${label}）。`
                : `グループ化しました: ${tab.title}（${label}）`);
        }

        private renameTabGroup(id: string, rawName: string): void {
            const tab = this.tabs.find((item) => item.id === id);
            if (!tab) return;
            if (tab.pinned) {
                this.status(this.isJapanese() ? "固定されたタブはグループに入れられません。" : "Pinned tabs cannot be placed in a tab group.");
                return;
            }
            const groupBefore = this.captureTabGroupStates();
            const name = rawName
                .replace(/[\u0000-\u001f\u007f-\u009f"\\]/g, " ")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 32)
                .trimEnd();
            const oldKey = this.tabGroupKey(tab);
            if (!oldKey && !name) {
                this.status(this.isJapanese() ? "グループ名を入力してください。" : "Enter a group name to create a tab group.");
                return;
            }
            const members = oldKey ? this.tabGroupMembers(oldKey) : [tab];
            const color: TabGroupColor = tab.groupColor ?? "blue";
            for (const member of members) {
                member.groupColor = color;
                member.groupName = name || undefined;
            }
            if (oldKey) {
                const newKey = this.tabGroupKey(tab);
                if (newKey) this.transferTabGroupState(oldKey, newKey);
            }
            this.renderTabs();
            this.broadcastTabGroupUpdate(members);
            this.emitTabGroupDiff(groupBefore);
            const label = this.tabGroupLabel(tab);
            this.status2(name ? `Renamed tab group to "${label}".` : `Cleared tab group name (${label}).`, name ? `タブグループ名を変更しました: ${label}` : `タブグループ名を消去しました（${label}）`);
        }

        private toggleTabGroup(key: string): void {
            if (!key) return;
            const collapsing = !this.collapsedTabGroups.has(key);
            let groupBefore = this.captureTabGroupStates();
            if (collapsing) {
                const activeTab = this.active();
                if (activeTab && this.tabGroupKey(activeTab) === key) {
                    const fallback = this.tabs.find((tab) => this.tabGroupKey(tab) !== key && !tab.pinned)
                        ?? this.tabs.find((tab) => this.tabGroupKey(tab) !== key);
                    if (fallback && fallback.id !== activeTab.id) this.select(fallback.id);
                }
                groupBefore = this.captureTabGroupStates();
                this.collapsedTabGroups.add(key);
            } else {
                this.collapsedTabGroups.delete(key);
            }
            this.saveCollapsedTabGroups();
            this.renderTabs();
            this.emitTabGroupDiff(groupBefore);
        }

        private joinTabGroupByKey(tabId: string, key: string): void {
            const tab = this.tabs.find((item) => item.id === tabId);
            if (!tab || tab.pinned || !key || this.tabGroupKey(tab) === key) return;
            const member = this.tabGroupMembers(key)[0];
            if (!member) return;
            tab.groupColor = member.groupColor;
            tab.groupName = member.groupName;
            this.renderTabs();
            this.broadcastTabGroupUpdate([tab]);
            this.status2(`Grouped ${tab.title} (${this.tabGroupLabel(tab)}).`, `グループ化しました: ${tab.title}（${this.tabGroupLabel(tab)}）`);
        }

        private openGroupContextMenu(key: string, clientX: number, clientY: number): void {
            const menu = this.querySelector<HTMLElement>("[data-group-menu]");
            if (!menu || !this.tabGroupMembers(key).length) return;
            this.closeTabContextMenu();
            this.groupMenuKey = key;
            const member = this.tabGroupMembers(key)[0];
            const jp = this.isJapanese();
            const collapsed = this.collapsedTabGroups.has(key);
            const toggleLabel = menu.querySelector<HTMLElement>("[data-group-menu-toggle-label]");
            if (toggleLabel) toggleLabel.textContent = collapsed
                ? (jp ? "グループを展開" : "Expand group")
                : (jp ? "グループを折りたたむ" : "Collapse group");
            const ungroupLabel = menu.querySelector<HTMLElement>("[data-group-menu-ungroup-label]");
            if (ungroupLabel) ungroupLabel.textContent = jp ? "グループを解除" : "Ungroup group";
            const closeLabel = menu.querySelector<HTMLElement>("[data-group-menu-close-label]");
            if (closeLabel) closeLabel.textContent = jp ? "グループのタブを閉じる" : "Close group tabs";
            menu.setAttribute("aria-label", jp ? `${this.tabGroupLabel(member)} グループの操作` : `${this.tabGroupLabel(member)} group actions`);
            menu.hidden = false;
            const vw = window.innerWidth || 1024;
            const vh = window.innerHeight || 768;
            const mw = menu.offsetWidth || 220;
            const mh = menu.offsetHeight || 120;
            menu.style.left = `${Math.round(Math.max(8, Math.min(vw - mw - 8, clientX)))}px`;
            menu.style.top = `${Math.round(Math.max(8, Math.min(vh - mh - 8, clientY)))}px`;
        }

        private closeGroupContextMenu(): void {
            this.groupMenuKey = "";
            const menu = this.querySelector<HTMLElement>("[data-group-menu]");
            if (menu) menu.hidden = true;
        }

        private ungroupTabGroup(key: string): void {
            const groupBefore = this.captureTabGroupStates();
            const members = this.tabGroupMembers(key);
            for (const member of members) {
                member.groupColor = undefined;
                member.groupName = undefined;
            }
            if (this.collapsedTabGroups.delete(key)) this.saveCollapsedTabGroups();
            this.renderTabs();
            this.broadcastTabGroupUpdate(members);
            this.emitTabGroupDiff(groupBefore);
            this.status2(`Ungrouped ${members.length} ${members.length === 1 ? "tab" : "tabs"}.`, `${members.length}件のタブをグループから外しました。`);
        }

        private closeTabGroup(key: string): void {
            const members = this.tabGroupMembers(key);
            if (!members.length) return;
            const activeWasMember = members.some((member) => member.id === this.activeId);
            for (const member of [...members].reverse()) {
                const index = this.tabs.indexOf(member);
                if (index < 0) continue;
                this.recordClosedTab(member);
                this.dispose(member);
                this.tabs.splice(index, 1);
            }
            if (this.collapsedTabGroups.delete(key)) this.saveCollapsedTabGroups();
            if (!this.tabs.length) this.newTab();
            else if (activeWasMember || !this.active()) {
                const fallback = this.tabs.find((tab) => !tab.pinned) ?? this.tabs[0];
                this.select(fallback.id);
            } else this.renderTabs();
            this.persist();
            this.status2(`Closed ${members.length} ${members.length === 1 ? "tab" : "tabs"} in group.`, `グループのタブ${members.length}件を閉じました。`);
        }

        private moveActiveTab(direction: 1 | -1): void {
            const activeTab = this.active();
            if (!activeTab) return;
            const index = this.tabs.indexOf(activeTab);
            const targetIndex = index + direction;
            if (targetIndex < 0 || targetIndex >= this.tabs.length) return;
            const target = this.tabs[targetIndex];
            if (target) this.moveTab(activeTab.id, target.id);
        }

        private duplicateTab(id: string): void {
            const index = this.tabs.findIndex((item) => item.id === id);
            if (index < 0) return;
            const source = this.tabs[index];
            const destination = this.sfDisplay(source) ?? source.url;
            const created = this.newTab(Math.max(this.pinnedCount(), index + 1), {
                pinned: source.pinned,
                muted: source.muted,
                groupColor: source.groupColor,
                groupName: source.groupName,
                zoom: source.zoom,
                ephemeral: source.ephemeral,
            });
            if (!created) return;
            if (destination) void this.navigate(destination, created);
        }

        private normalizedTabUrl(tab: BrowserTab): string {
            const raw = this.sfDisplay(tab) ?? tab.url;
            return webUrl(raw) ?? raw.trim();
        }

        private closeDuplicateTabs(keepId: string): void {
            const keep = this.tabs.find((tab) => tab.id === keepId);
            if (!keep) return;
            const keepUrl = this.normalizedTabUrl(keep);
            if (!keepUrl) return;
            const seen = new Set<string>([keepUrl]);
            let closed = 0;
            for (let i = this.tabs.length - 1; i >= 0; i--) {
                const candidate = this.tabs[i];
                if (candidate.id === keepId || candidate.pinned) continue;
                const url = this.normalizedTabUrl(candidate);
                if (!url) continue;
                if (seen.has(url)) {
                    this.recordClosedTab(candidate);
                    this.dispose(candidate);
                    this.tabs.splice(i, 1);
                    closed++;
                } else {
                    seen.add(url);
                }
            }
            if (!this.tabs.length) this.newTab();
            else this.select(this.active() ? this.activeId : keepId);
            this.persist();
            const jp = this.isJapanese();
            if (closed > 0) {
                this.status(jp
                    ? `重複するタブを${closed}件閉じました。`
                    : `Closed ${closed} duplicate ${closed === 1 ? "tab" : "tabs"}.`);
            } else {
                this.status(jp ? "重複するタブはありません。" : "No duplicate tabs to close.");
            }
        }

        private toggleEphemeralTab(id: string): void {
            const tab = this.tabs.find((item) => item.id === id);
            if (!tab || tab.panelKind) return;
            tab.ephemeral = !tab.ephemeral;
            this.renderTabs();
            this.persist();
            const jp = this.isJapanese();
            this.status(tab.ephemeral
                ? (jp ? "一時タブをオンにしました。訪問履歴・セッション・最近閉じたタブには保存されません。" : "Ephemeral on: this tab's visits, session, and closed-tab entry will not be saved. Cookies and proxy traffic are still shared.")
                : (jp ? "一時タブをオフにしました。" : "Ephemeral off: visits will be saved again."));
        }

        private recordClosedTab(tab: BrowserTab): void {
            if (tab.ephemeral) return;
            const destination = this.sfDisplay(tab) ?? tab.url;
            if (!destination) return;
            this.closedTabs.push({
                id: crypto.randomUUID(),
                url: destination,
                title: tab.title,
                pinned: tab.pinned,
                muted: tab.muted,
                groupColor: tab.groupColor,
                groupName: tab.groupName,
                zoom: tab.zoom,
                closedAt: Date.now(),
            });
            if (this.closedTabs.length > MAX_CLOSED_TABS) {
                this.closedTabs.splice(0, this.closedTabs.length - MAX_CLOSED_TABS);
            }
            this.persistClosedTabs();
        }

        private persistClosedTabs(): void {
            if (!this.data.saveVisits) return;
            try {
                localStorage.setItem(CLOSED_TABS_KEY, JSON.stringify(this.closedTabs.slice(-MAX_CLOSED_TABS)));
            } catch {}
        }

        private loadClosedTabs(): void {
            try {
                const raw = localStorage.getItem(CLOSED_TABS_KEY);
                const parsed: unknown = raw ? JSON.parse(raw) : [];
                if (!Array.isArray(parsed)) return;
                const loaded: ClosedTabEntry[] = [];
                for (const item of parsed) {
                    if (!item || typeof item !== "object") continue;
                    const record = item as Record<string, unknown>;
                    const url = typeof record.url === "string" ? webUrl(record.url) : null;
                    if (!url) continue;
                    loaded.push({
                        id: typeof record.id === "string" && record.id ? record.id : crypto.randomUUID(),
                        url,
                        title: typeof record.title === "string" ? record.title.slice(0, 200) : new URL(url).hostname,
                        pinned: record.pinned === true,
                        muted: record.muted === true,
                        groupColor: typeof record.groupColor === "string" && TAB_GROUP_COLORS.has(record.groupColor as TabGroupColor)
                            ? (record.groupColor as TabGroupColor)
                            : undefined,
                        groupName: typeof record.groupName === "string" ? record.groupName.slice(0, 32) : undefined,
                        zoom: typeof record.zoom === "number" && Number.isFinite(record.zoom) ? record.zoom : undefined,
                        closedAt: typeof record.closedAt === "number" && Number.isFinite(record.closedAt) ? record.closedAt : undefined,
                    });
                }
                this.closedTabs = loaded.slice(-MAX_CLOSED_TABS);
            } catch {
                this.closedTabs = [];
            }
        }

        private reopenClosedEntry(entry: ClosedTabEntry): BrowserTab | undefined {
            const created = this.newTab(undefined, {
                pinned: entry.pinned,
                muted: entry.muted,
                groupColor: entry.groupColor,
                groupName: entry.groupName,
                zoom: entry.zoom,
            });
            if (!created) return undefined;
            void this.navigate(entry.url, created);
            return created;
        }

        private closeTabById(id: string): void {
            const index = this.tabs.findIndex((item) => item.id === id);
            if (index < 0) return;
            const target = this.tabs[index];
            if (id === this.splitSecondaryId || id === this.activeId) this.splitSecondaryId = "";
            this.recordClosedTab(target);
            this.dispose(target);
            this.tabs.splice(index, 1);
            if (!this.tabs.length) this.newTab();
            else this.select(this.active() ? this.activeId : this.tabs[Math.min(index, this.tabs.length - 1)].id);
            this.persist();
        }

        private closeOtherTabs(keepId: string): void {
            if (!this.tabs.some((item) => item.id === keepId)) return;
            let closed = 0;
            for (let i = this.tabs.length - 1; i >= 0; i--) {
                const candidate = this.tabs[i];
                if (candidate.id === keepId || candidate.pinned) continue;
                this.recordClosedTab(candidate);
                this.dispose(candidate);
                this.tabs.splice(i, 1);
                closed++;
            }
            if (!this.tabs.length) this.newTab();
            else this.select(this.active() ? this.activeId : keepId);
            this.persist();
            if (closed > 0) this.status2(`Closed ${closed} other ${closed === 1 ? "tab" : "tabs"}.`, `他のタブ${closed}件を閉じました。`);
        }

        private closeTabsAfter(id: string): void {
            const index = this.tabs.findIndex((item) => item.id === id);
            if (index < 0) return;
            let closed = 0;
            for (let i = this.tabs.length - 1; i > index; i--) {
                const candidate = this.tabs[i];
                if (candidate.pinned) continue;
                this.recordClosedTab(candidate);
                this.dispose(candidate);
                this.tabs.splice(i, 1);
                closed++;
            }
            if (!this.tabs.length) this.newTab();
            else this.select(this.active() ? this.activeId : id);
            this.persist();
            if (closed > 0) this.status2(`Closed ${closed} ${closed === 1 ? "tab" : "tabs"}.`, `タブ${closed}件を閉じました。`);
        }

        private reopenClosedTab(): void {
            const entry = this.closedTabs.pop();
            if (!entry) {
                this.status2("No recently closed tabs to reopen.", "最近閉じたタブはありません。");
                return;
            }
            const created = this.reopenClosedEntry(entry);
            if (!created) {
                this.closedTabs.push(entry);
                this.persistClosedTabs();
                return;
            }
            this.persistClosedTabs();
            this.status2(`Reopened ${entry.title || entry.url}.`, `再度開きました: ${entry.title || entry.url}`);
        }

        private moveTab(fromId: string, toId: string): void {
            const fromIndex = this.tabs.findIndex((item) => item.id === fromId);
            const toIndex = this.tabs.findIndex((item) => item.id === toId);
            if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;
            const tab = this.tabs[fromIndex];
            const boundary = this.pinnedCount();
            // Respect Chrome's pinned/unpinned boundary when dragging tabs.
            let targetIndex = toIndex;
            if (tab.pinned) {
                targetIndex = Math.max(0, Math.min(boundary - 1, targetIndex));
            } else {
                targetIndex = Math.max(boundary, Math.min(this.tabs.length - 1, targetIndex));
            }
            if (targetIndex === fromIndex) return;
            const movedGroupKey = this.tabGroupKey(tab);
            const movedGroupFirstBefore = movedGroupKey
                ? this.tabs.findIndex((item) => this.tabGroupKey(item) === movedGroupKey)
                : -1;
            this.tabs.splice(fromIndex, 1);
            this.tabs.splice(targetIndex, 0, tab);
            this.renderTabs();
            this.persist();
            if (tab.extId !== undefined) {
                this.broadcastTabsEvent({
                    name: "moved",
                    tabId: tab.extId,
                    moveInfo: { windowId: 1, fromIndex, toIndex: targetIndex },
                });
            }
            if (movedGroupKey) {
                const firstAfter = this.tabs.findIndex((item) => this.tabGroupKey(item) === movedGroupKey);
                if (firstAfter >= 0 && firstAfter !== movedGroupFirstBefore) {
                    const group = this.extensionTabGroups().find((item) => item.id === this.extensionGroupId(tab));
                    if (group) this.broadcastTabGroupsEvent({ name: "moved", group: { ...group } });
                }
            }
        }

        private openTabContextMenu(tabId: string, clientX: number, clientY: number): void {
            const menu = this.querySelector<HTMLElement>("[data-tab-menu]");
            const index = this.tabs.findIndex((item) => item.id === tabId);
            if (!menu || index < 0) return;
            const tab = this.tabs[index];
            this.closeGroupContextMenu();
            this.tabMenuTargetId = tabId;
            const jp = this.isJapanese();

            const newLabel = menu.querySelector<HTMLElement>("[data-ctx-new-label]");
            if (newLabel) {
                newLabel.textContent = this.verticalTabs
                    ? (jp ? "下に新しいタブ" : "New tab below")
                    : (jp ? "右側に新しいタブ" : "New tab to the right");
            }
            const pinLabel = menu.querySelector<HTMLElement>("[data-ctx-pin-label]");
            if (pinLabel) {
                pinLabel.textContent = tab.pinned
                    ? (jp ? "固定を解除" : "Unpin")
                    : (jp ? "固定" : "Pin");
            }
            const muteLabel = menu.querySelector<HTMLElement>("[data-ctx-mute-label]");
            if (muteLabel) {
                muteLabel.textContent = tab.muted
                    ? (jp ? "サイトのミュートを解除" : "Unmute site")
                    : (jp ? "サイトをミュート" : "Mute site");
            }
            const tabUrl = webUrl(tab.url);
            const inReadingList = !!tabUrl && this.readingList.some((page) => page.url === tabUrl);
            const readingLabel = menu.querySelector<HTMLElement>("[data-ctx-reading-label]");
            if (readingLabel) {
                readingLabel.textContent = inReadingList
                    ? (jp ? "あとで読むリストから削除" : "Remove from reading list")
                    : (jp ? "あとで読むリストに追加" : "Add to reading list");
            }
            const readingBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-reading"]');
            if (readingBtn) {
                readingBtn.disabled = !tabUrl || !!tab.panelKind || !!tab.sfRoute || !!tab.blobUrl;
            }
            const translateLabel = menu.querySelector<HTMLElement>("[data-ctx-translate-label]");
            if (translateLabel) translateLabel.textContent = jp ? "ページを翻訳" : "Translate page";
            const translateBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-translate"]');
            if (translateBtn) {
                translateBtn.disabled = !tabUrl || !!tab.panelKind || !!tab.sfRoute || !!tab.blobUrl;
            }
            const closeRightLabel = menu.querySelector<HTMLElement>("[data-ctx-close-right-label]");
            if (closeRightLabel) {
                closeRightLabel.textContent = this.verticalTabs
                    ? (jp ? "下のタブを閉じる" : "Close tabs below")
                    : (jp ? "右側のタブを閉じる" : "Close tabs to the right");
            }
            const vertLabel = menu.querySelector<HTMLElement>("[data-ctx-vertical-label]");
            if (vertLabel) {
                vertLabel.textContent = this.verticalTabs
                    ? (jp ? "水平タブに切り替え" : "Use horizontal tabs")
                    : (jp ? "垂直タブに切り替え" : "Use vertical tabs");
            }

            const reloadBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-reload"]');
            if (reloadBtn) reloadBtn.disabled = !tab.iframe;
            const discardLabel = menu.querySelector<HTMLElement>("[data-ctx-discard-label]");
            if (discardLabel) discardLabel.textContent = jp ? "タブを破棄" : "Discard tab";
            const discardBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-discard"]');
            if (discardBtn) {
                discardBtn.disabled = tab.id === this.activeId || tab.id === this.splitSecondaryId || !!tab.discarded || !!tab.panelKind
                    || !!tab.blobUrl || !tab.iframe || tab.url === "about:blank"
                    || tab.url.startsWith("view-source:");
            }
            const activeTabForSplit = this.active();
            const splitSecondary = this.splitSecondaryTab();
            const isSplitPane = !!splitSecondary && (tab.id === activeTabForSplit?.id || tab.id === splitSecondary.id);
            const splitLabel = menu.querySelector<HTMLElement>("[data-ctx-split-label]");
            if (splitLabel) {
                splitLabel.textContent = isSplitPane
                    ? (jp ? "分割ビューを閉じる" : "Close split view")
                    : (jp ? "分割ビューで開く" : "Open in split view");
            }
            const splitBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-split"]');
            if (splitBtn) {
                splitBtn.disabled = !tab.iframe || !!tab.panelKind || !!tab.discarded
                    || (tab.id === this.activeId && !splitSecondary)
                    || (!isSplitPane && (!activeTabForSplit?.iframe || !!activeTabForSplit?.panelKind || !!activeTabForSplit?.discarded))
                    || (!isSplitPane && window.innerWidth > 0 && window.innerWidth <= 720);
            }
            const reopenBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-reopen"]');
            if (reopenBtn) reopenBtn.disabled = this.closedTabs.length === 0;
            const closeOthersBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-close-others"]');
            if (closeOthersBtn) closeOthersBtn.disabled = !this.tabs.some((item) => item.id !== tabId && !item.pinned);
            const dupLabel = menu.querySelector<HTMLElement>("[data-ctx-close-dup-label]");
            if (dupLabel) dupLabel.textContent = jp ? "重複するタブを閉じる" : "Close duplicate tabs";
            const dupBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-close-duplicates"]');
            if (dupBtn) {
                const ownUrl = this.normalizedTabUrl(tab);
                dupBtn.disabled = !ownUrl || !this.tabs.some((item) => item.id !== tab.id && !item.pinned && this.normalizedTabUrl(item) === ownUrl);
            }
            const ephemeralLabel = menu.querySelector<HTMLElement>("[data-ctx-ephemeral-label]");
            if (ephemeralLabel) {
                ephemeralLabel.textContent = tab.ephemeral
                    ? (jp ? "一時タブ：オン" : "Ephemeral tab: on")
                    : (jp ? "一時タブ" : "Ephemeral tab");
            }
            const ephemeralBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-ephemeral"]');
            if (ephemeralBtn) {
                ephemeralBtn.disabled = !!tab.panelKind;
                ephemeralBtn.setAttribute("aria-pressed", String(!!tab.ephemeral));
            }
            const closeRightBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-close-right"]');
            if (closeRightBtn) closeRightBtn.disabled = !this.tabs.slice(index + 1).some((item) => !item.pinned);

            for (const swatch of Array.from(menu.querySelectorAll<HTMLButtonElement>('[data-action="tab-ctx-group"]'))) {
                const active = (swatch.dataset.color || "") === (tab.groupColor ?? "");
                swatch.setAttribute("aria-pressed", String(active));
                swatch.disabled = !!tab.pinned && (swatch.dataset.color || "") !== "";
            }
            const groupNameInput = menu.querySelector<HTMLInputElement>("[data-tab-group-name]");
            if (groupNameInput) {
                groupNameInput.value = tab.groupName ?? "";
                groupNameInput.disabled = !!tab.pinned;
                groupNameInput.placeholder = jp ? "グループ名" : "Group name";
                groupNameInput.setAttribute("aria-label", jp ? "タブグループ名" : "Tab group name");
            }
            const groupRenameLabel = menu.querySelector<HTMLElement>("[data-ctx-group-rename-label]");
            if (groupRenameLabel) groupRenameLabel.textContent = jp ? "名前を変更" : "Rename";
            const groupRenameBtn = menu.querySelector<HTMLButtonElement>('[data-action="tab-ctx-group-rename"]');
            if (groupRenameBtn) groupRenameBtn.disabled = !!tab.pinned;

            menu.hidden = false;
            const vw = window.innerWidth || 1024;
            const vh = window.innerHeight || 768;
            const mw = menu.offsetWidth || 236;
            const mh = menu.offsetHeight || 360;
            const left = Math.max(8, Math.min(vw - mw - 8, clientX));
            const top = Math.max(8, Math.min(vh - mh - 8, clientY));
            menu.style.left = `${Math.round(left)}px`;
            menu.style.top = `${Math.round(top)}px`;
        }

        private closeTabContextMenu(): void {
            this.tabMenuTargetId = "";
            const menu = this.querySelector<HTMLElement>("[data-tab-menu]");
            if (menu) menu.hidden = true;
        }

        private cancelTabLongPress(clearSuppression = false): void {
            if (this.tabLongPressTimer) {
                clearTimeout(this.tabLongPressTimer);
                this.tabLongPressTimer = undefined;
            }
            this.tabLongPressPointerId = undefined;
            this.tabLongPressTabId = "";
            if (clearSuppression) this.tabLongPressSuppressedTabId = "";
        }

        private hideTabPreview(): void {
            if (this.tabPreviewTimer) {
                clearTimeout(this.tabPreviewTimer);
                this.tabPreviewTimer = undefined;
            }
            this.tabPreviewTabId = "";
            this.tabPreviewGroupKey = "";
            const box = this.querySelector<HTMLElement>("[data-tab-preview]");
            if (box) box.hidden = true;
        }

        private showTabPreview(tabId: string): void {
            const box = this.querySelector<HTMLElement>("[data-tab-preview]");
            const tab = this.tabs.find((item) => item.id === tabId);
            if (!box || !tab) return;
            const titleEl = box.querySelector<HTMLElement>("[data-tab-preview-title]");
            const subEl = box.querySelector<HTMLElement>("[data-tab-preview-sub]");
            const metaEl = box.querySelector<HTMLElement>("[data-tab-preview-meta]");
            if (titleEl) titleEl.textContent = tab.title;
            if (subEl) subEl.textContent = this.sfDisplay(tab) ?? (tab.url || "New tab");
            const jp = this.isJapanese();
            const parts: string[] = [];
            if (tab.pinned) parts.push(jp ? "固定済み" : "Pinned");
            if (tab.muted) parts.push(jp ? "ミュート中" : "Muted");
            else if (tab.audible) parts.push(jp ? "音声再生中" : "Playing sound");
            if (tab.groupColor) parts.push(this.tabGroupLabel(tab));
            if (tab.readerAvailable && tab.readingMinutes) {
                parts.push(jp ? `約${tab.readingMinutes}分` : `${tab.readingMinutes} min read`);
            }
            if (metaEl) metaEl.textContent = parts.join(" · ");
            const thumbEl = box.querySelector<HTMLImageElement>("[data-tab-preview-thumb]");
            if (thumbEl) {
                if (tab.thumbnailUrl) {
                    thumbEl.src = tab.thumbnailUrl;
                    thumbEl.hidden = false;
                } else {
                    thumbEl.hidden = true;
                    thumbEl.removeAttribute("src");
                }
            }
            box.hidden = false;
            this.tabPreviewTabId = tabId;
            this.tabPreviewGroupKey = "";
            const wrapper = this.querySelector<HTMLElement>(`[data-tabs] .workspace-tab[data-id="${tabId}"]`);
            if (!wrapper) return;
            const rect = wrapper.getBoundingClientRect();
            const vw = window.innerWidth || 1024;
            const vh = window.innerHeight || 768;
            const mw = box.offsetWidth || 280;
            const mh = box.offsetHeight || 64;
            if (this.verticalTabs && window.matchMedia?.("(min-width: 641px)").matches) {
                box.style.left = `${Math.round(Math.min(vw - mw - 8, rect.right + 8))}px`;
                box.style.top = `${Math.round(Math.max(8, Math.min(vh - mh - 8, rect.top)))}px`;
            } else {
                box.style.left = `${Math.round(Math.max(8, Math.min(vw - mw - 8, rect.left)))}px`;
                box.style.top = `${Math.round(Math.min(vh - mh - 8, rect.bottom + 8))}px`;
            }
        }

        private async downscaleThumbnail(dataUrl: string): Promise<string> {
            try {
                const probe = document.createElement("canvas");
                if (!probe.getContext?.("2d") || typeof Image === "undefined") return dataUrl;
                const img = await new Promise<HTMLImageElement | null>((resolve) => {
                    const image = new Image();
                    const timer = setTimeout(() => resolve(null), 250);
                    image.onload = () => { clearTimeout(timer); resolve(image); };
                    image.onerror = () => { clearTimeout(timer); resolve(null); };
                    image.src = dataUrl;
                });
                if (!img?.naturalWidth) return dataUrl;
                const scale = Math.min(1, 320 / img.naturalWidth);
                if (scale >= 1) return dataUrl;
                const canvas = document.createElement("canvas");
                canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
                canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
                const ctx = canvas.getContext("2d");
                if (!ctx) return dataUrl;
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                return canvas.toDataURL("image/jpeg", 0.78) || dataUrl;
            } catch {
                return dataUrl;
            }
        }

        private async captureTabThumbnail(tab: BrowserTab, opts?: { force?: boolean }): Promise<void> {
            const signal = this.events?.signal;
            if (!signal || !this.current(signal) || !this.tabs.includes(tab)) return;
            if (typeof captureLensSelection !== "function") return;
            if (!tab.iframe || tab.panelKind || tab.discarded || tab.loading || tab.failed) return;
            if ((this.active() !== tab && this.splitSecondaryTab() !== tab) || tab.iframe.hidden) return;
            const stage = this.element("[data-stage]");
            if (!stage) return;
            const sBox = stage.getBoundingClientRect();
            const iBox = tab.iframe.getBoundingClientRect();
            if (iBox.width < 48 || iBox.height < 48 || sBox.width < 48 || sBox.height < 48) return;
            const key = `${tab.attempt}:${tab.url}`;
            if (!opts?.force && tab.thumbnailKey === key && tab.thumbnailUrl) return;
            const flight = `${tab.id}:${key}`;
            if (this.thumbnailPending.has(flight)) return;
            this.thumbnailPending.add(flight);
            const attempt = tab.attempt;
            const url = tab.url;
            try {
                const capture = await captureLensSelection(tab.iframe, stage, {
                    x: iBox.left - sBox.left,
                    y: iBox.top - sBox.top,
                    width: iBox.width,
                    height: iBox.height,
                }, { pageTitle: tab.title, pageUrl: tab.url });
                if (!capture?.dataUrl) return;
                const thumb = await this.downscaleThumbnail(capture.dataUrl);
                if (!this.current(signal) || !this.tabs.includes(tab) || tab.attempt !== attempt || tab.url !== url) {
                    if (this.active() === tab && !tab.loading) void this.captureTabThumbnail(tab);
                    return;
                }
                tab.thumbnailUrl = thumb;
                tab.thumbnailKey = key;
                if (this.tabPreviewTabId === tab.id) this.showTabPreview(tab.id);
            } catch {
                // Thumbnails are best-effort; the text preview remains.
            } finally {
                this.thumbnailPending.delete(flight);
            }
        }

        private scheduleTabPreview(tabId: string): void {
            if (this.tabPreviewTimer) clearTimeout(this.tabPreviewTimer);
            this.tabPreviewTabId = tabId;
            this.tabPreviewGroupKey = "";
            const box = this.querySelector<HTMLElement>("[data-tab-preview]");
            if (box) box.hidden = true;
            this.tabPreviewTimer = setTimeout(() => {
                this.tabPreviewTimer = undefined;
                this.showTabPreview(tabId);
            }, 400);
        }

        private scheduleGroupPreview(key: string): void {
            if (this.tabPreviewTimer) clearTimeout(this.tabPreviewTimer);
            this.tabPreviewGroupKey = key;
            this.tabPreviewTabId = "";
            const box = this.querySelector<HTMLElement>("[data-tab-preview]");
            if (box) box.hidden = true;
            this.tabPreviewTimer = setTimeout(() => {
                this.tabPreviewTimer = undefined;
                this.showGroupPreview(key);
            }, 400);
        }

        private showGroupPreview(key: string): void {
            const box = this.querySelector<HTMLElement>("[data-tab-preview]");
            const members = this.tabGroupMembers(key);
            if (!box || !members.length) return;
            const rep = members[0];
            const jp = this.isJapanese();
            const collapsed = this.collapsedTabGroups.has(key);
            const titleEl = box.querySelector<HTMLElement>("[data-tab-preview-title]");
            const subEl = box.querySelector<HTMLElement>("[data-tab-preview-sub]");
            const metaEl = box.querySelector<HTMLElement>("[data-tab-preview-meta]");
            if (titleEl) titleEl.textContent = this.tabGroupLabel(rep);
            if (subEl) {
                const titles = members.slice(0, 4).map((member) => member.title);
                if (members.length > 4) titles.push(`+${members.length - 4}`);
                subEl.textContent = titles.join(" · ");
            }
            if (metaEl) {
                metaEl.textContent = [
                    jp ? `${members.length} タブ` : `${members.length} tabs`,
                    collapsed ? (jp ? "折りたたみ中" : "Collapsed") : (jp ? "展開中" : "Expanded"),
                ].join(" · ");
            }
            const thumbEl = box.querySelector<HTMLImageElement>("[data-tab-preview-thumb]");
            if (thumbEl) {
                thumbEl.hidden = true;
                thumbEl.removeAttribute("src");
            }
            box.hidden = false;
            this.tabPreviewGroupKey = key;
            this.tabPreviewTabId = "";
            const chip = this.querySelector<HTMLElement>(`[data-tabs] .workspace-tab-group-chip[data-group-key="${key}"]`);
            if (!chip) return;
            const rect = chip.getBoundingClientRect();
            const vw = window.innerWidth || 1024;
            const vh = window.innerHeight || 768;
            const mw = box.offsetWidth || 280;
            const mh = box.offsetHeight || 64;
            if (this.verticalTabs && window.matchMedia?.("(min-width: 641px)").matches) {
                box.style.left = `${Math.round(Math.min(vw - mw - 8, rect.right + 8))}px`;
                box.style.top = `${Math.round(Math.max(8, Math.min(vh - mh - 8, rect.top)))}px`;
            } else {
                box.style.left = `${Math.round(Math.max(8, Math.min(vw - mw - 8, rect.left)))}px`;
                box.style.top = `${Math.round(Math.min(vh - mh - 8, rect.bottom + 8))}px`;
            }
        }

        private openPageContextMenu(
            tab: BrowserTab,
            clientX: number,
            clientY: number,
            target: { linkUrl: string | null; imageUrl: string | null; linkProxyUrl: string | null; imageProxyUrl: string | null; downloadName?: string; selectionText?: string },
        ): boolean {
            const menu = this.querySelector<HTMLElement>("[data-page-menu]");
            if (!menu || !this.tabs.includes(tab)) return false;
            this.closeTabContextMenu();
            this.pageMenuTarget = { tabId: tab.id, ...target };
            const jp = this.isJapanese();
            const setLabel = (selector: string, en: string, ja: string) => {
                const el = menu.querySelector<HTMLElement>(selector);
                if (el) el.textContent = jp ? ja : en;
            };
            setLabel("[data-page-back]", "Back", "戻る");
            setLabel("[data-page-forward]", "Forward", "進む");
            setLabel("[data-page-open-link]", "Open link in new tab", "リンクを新しいタブで開く");
            setLabel("[data-page-copy-link]", "Copy link address", "リンクのアドレスをコピー");
            setLabel("[data-page-save-link]", "Save link as…", "リンクを名前を付けて保存…");
            setLabel("[data-page-open-image]", "Open image in new tab", "画像を新しいタブで開く");
            setLabel("[data-page-copy-image]", "Copy image address", "画像のアドレスをコピー");
            setLabel("[data-page-save-image]", "Save image as…", "画像を名前を付けて保存…");
            setLabel("[data-page-copy-selection]", "Copy", "コピー");
            const toggle = (selector: string, show: boolean) => {
                const el = menu.querySelector<HTMLElement>(selector);
                if (el) el.hidden = !show;
            };
            const hasLink = !!target.linkUrl;
            const hasImage = !!target.imageUrl;
            const hasSelection = !!target.selectionText;
            toggle("[data-page-link-sep]", hasLink || hasImage);
            toggle("[data-page-open-link]", hasLink);
            toggle("[data-page-copy-link]", hasLink);
            toggle("[data-page-save-link]", hasLink);
            toggle("[data-page-open-image]", hasImage);
            toggle("[data-page-copy-image]", hasImage);
            toggle("[data-page-save-image]", hasImage);
            toggle("[data-page-selection-sep]", hasSelection);
            toggle("[data-page-copy-selection]", hasSelection);
            const reloadBtn = menu.querySelector<HTMLButtonElement>('[data-action="page-ctx-reload"]');
            if (reloadBtn) reloadBtn.disabled = !tab.iframe;
            menu.hidden = false;
            const vw = window.innerWidth || 1024;
            const vh = window.innerHeight || 768;
            const mw = menu.offsetWidth || 236;
            const mh = menu.offsetHeight || 300;
            const left = Math.max(8, Math.min(vw - mw - 8, clientX));
            const top = Math.max(8, Math.min(vh - mh - 8, clientY));
            menu.style.left = `${Math.round(left)}px`;
            menu.style.top = `${Math.round(top)}px`;
            return true;
        }

        private closePageContextMenu(): void {
            if (!this.pageMenuTarget) return;
            this.pageMenuTarget = undefined;
            const menu = this.querySelector<HTMLElement>("[data-page-menu]");
            if (menu) menu.hidden = true;
        }

        private async copyTextToClipboard(text: string, label: string): Promise<void> {
            try {
                await navigator.clipboard?.writeText?.(text);
                this.status2(`${label} copied to clipboard.`, `${label}をコピーしました。`);
            } catch {
                this.status2(`Could not copy ${label.toLowerCase()} to the clipboard.`, `${label}をクリップボードにコピーできませんでした。`);
            }
        }

        private sanitizeDownloadName(name: string): string {
            const cleaned = name.replace(/[\/\\]+/g, "_").replace(/[\u0000-\u001f]/g, "").replace(/^\.+/, "").trim();
            return cleaned.slice(0, 180) || "download";
        }

        private async savePageMenuTarget(decodedUrl: string, proxyUrl: string | null, filenameHint?: string): Promise<void> {
            // Fetch the same-origin proxied URL so the service worker serves it
            // (no CORS, no navigation away from the workspace).
            let blob: Blob | undefined;
            try {
                const response = await fetch(proxyUrl ?? decodedUrl);
                if (!response.ok) throw new Error("download failed");
                blob = await response.blob();
            } catch {
                this.status2("Could not save this file. Try opening it in a new tab instead.", "このファイルを保存できませんでした。新しいタブで開くことをお試しください。");
                return;
            }
            let filename = filenameHint ? this.sanitizeDownloadName(filenameHint) : "";
            if (!filename) {
                try {
                    const segment = decodeURIComponent(new URL(decodedUrl).pathname.split("/").filter(Boolean).pop() ?? "");
                    filename = segment ? this.sanitizeDownloadName(segment) : "";
                } catch {}
            }
            if (!filename) {
                try { filename = `${new URL(decodedUrl).hostname}.download`; } catch { filename = "download"; }
            }
            let objectUrl: string | undefined;
            try {
                objectUrl = URL.createObjectURL(blob);
                const link = document.createElement("a");
                link.href = objectUrl;
                link.download = filename;
                link.click();
                this.recordDownload(filename, decodedUrl);
                this.status2(`Saving ${filename}.`, `保存中: ${filename}`);
            } catch {
                this.status2("Could not save this file. Try opening it in a new tab instead.", "このファイルを保存できませんでした。新しいタブで開くことをお試しください。");
            } finally {
                if (objectUrl) setTimeout(() => { try { URL.revokeObjectURL(objectUrl!); } catch {} }, 1000);
            }
        }

        private handleWorkspaceKeydown(event: KeyboardEvent): void {
            const mod = event.ctrlKey || event.metaKey;
            const key = event.key.toLowerCase();
            const rawTarget = event.target as (Element | null);
            const inEditable = !!(rawTarget && typeof rawTarget.closest === "function" && rawTarget.closest("input, textarea, select, [contenteditable]"));
            try {
                // Plain-key extension commands must not fire while typing.
                if ((!inEditable || mod || event.altKey) && this.tryExtensionCommandShortcut(event)) {
                    event.preventDefault();
                    return;
                }
            } catch {}
            if (mod && event.shiftKey && key === "l") {
                event.preventDefault();
                if (this.lensActive) this.cancelLens();
                else this.startLens();
            } else if (mod && event.shiftKey && key === "t") {
                event.preventDefault();
                this.reopenClosedTab();
            } else if (mod && event.shiftKey && key === "s") {
                event.preventDefault();
                void this.takeScreenshot();
            } else if (mod && event.shiftKey && key === "c") {
                event.preventDefault();
                const activeTab = this.active();
                const url = activeTab ? (this.sfDisplay(activeTab) ?? activeTab.url) : "";
                if (url) void this.copyTextToClipboard(url, "Page URL");
            } else if (mod && event.shiftKey && key === "k") {
                event.preventDefault();
                this.toggleCloak();
            } else if (mod && !event.shiftKey && key === "t") {
                event.preventDefault();
                this.newTab();
                this.element<HTMLInputElement>("[data-address]").focus();
            } else if (mod && !event.shiftKey && key === "w") {
                event.preventDefault();
                const activeTab = this.active();
                if (activeTab) this.closeTabById(activeTab.id);
            } else if (event.key === "F11") {
                event.preventDefault();
                void this.toggleFullscreen();
            } else if (mod && event.shiftKey && key === "v") {
                event.preventDefault();
                this.applyVerticalTabs(!this.verticalTabs, true);
            } else if (mod && event.shiftKey && key === "a") {
                event.preventDefault();
                this.toggleTabSearch();
            } else if (mod && event.shiftKey && key === "p") {
                event.preventDefault();
                if (this.paletteOpen) this.closeCommandPalette();
                else this.openCommandPalette();
            } else if ((mod && event.shiftKey && key === "i") || event.key === "F12") {
                event.preventDefault();
                this.toggleDevTools();
            } else if (mod && event.shiftKey && key === "o") {
                event.preventDefault();
                this.showLibrary("bookmarks");
            } else if (mod && !event.shiftKey && (key === "k" || key === "l")) {
                event.preventDefault();
                const address = this.element<HTMLInputElement>("[data-address]");
                address.focus();
                address.select();
            } else if (mod && !event.shiftKey && key === "f" && this.active()?.iframe) {
                event.preventDefault();
                this.openFindBar();
            } else if (event.key === "F3" && this.findOpen) {
                event.preventDefault();
                this.stepFind(event.shiftKey ? -1 : 1);
            } else if (mod && !event.shiftKey && !inEditable && key === "j") {
                event.preventDefault();
                this.showLibrary("downloads");
            } else if (mod && !event.shiftKey && !inEditable && key === "h") {
                event.preventDefault();
                this.showLibrary("history");
            } else if (mod && !event.shiftKey && key === "d") {
                event.preventDefault();
                this.toggleBookmark();
            } else if (mod && key === "g" && this.active()?.iframe) {
                event.preventDefault();
                if (this.findOpen) this.stepFind(event.shiftKey ? -1 : 1);
                else this.openFindBar();
            } else if (mod && !event.shiftKey && key === "s" && this.active()?.iframe) {
                event.preventDefault();
                this.saveActivePage();
            } else if (mod && !event.shiftKey && key === "p" && this.active()?.iframe) {
                event.preventDefault();
                this.printActiveTab();
            } else if (mod && !event.shiftKey && key === "u" && this.active()?.iframe) {
                event.preventDefault();
                this.viewPageSource();
            } else if (((mod && !event.shiftKey && key === "r") || event.key === "F5") && this.active()?.iframe) {
                event.preventDefault();
                this.reloadTab(this.active());
            } else if (mod && !event.shiftKey && (event.key === "=" || event.key === "+") && this.active()?.iframe) {
                event.preventDefault();
                this.stepZoom(1);
            } else if (mod && !event.shiftKey && event.key === "-" && this.active()?.iframe) {
                event.preventDefault();
                this.stepZoom(-1);
            } else if (mod && !event.shiftKey && event.key === "0" && this.active()?.iframe) {
                event.preventDefault();
                const active = this.active();
                if (active) this.setTabZoom(active, 100);
            } else if (mod && (event.key === "Tab" || event.altKey && key === "tab") && this.tabs.length > 1) {
                event.preventDefault();
                const current = this.tabs.findIndex((tab) => tab.id === this.activeId);
                const step = event.shiftKey ? -1 : 1;
                const next = this.tabs[(current + step + this.tabs.length) % this.tabs.length];
                if (next) this.select(next.id);
            } else if (mod && event.shiftKey && (event.key === "PageDown" || event.key === "PageUp") && this.tabs.length > 1) {
                // Chrome: Ctrl+Shift+PageDown/PageUp moves the active tab.
                event.preventDefault();
                this.moveActiveTab(event.key === "PageDown" ? 1 : -1);
            } else if (mod && !event.shiftKey && event.key === "PageDown" && this.tabs.length > 1) {
                event.preventDefault();
                const current = this.tabs.findIndex((tab) => tab.id === this.activeId);
                const next = this.tabs[(current + 1) % this.tabs.length];
                if (next) this.select(next.id);
            } else if (mod && !event.shiftKey && event.key === "PageUp" && this.tabs.length > 1) {
                event.preventDefault();
                const current = this.tabs.findIndex((tab) => tab.id === this.activeId);
                const next = this.tabs[(current - 1 + this.tabs.length) % this.tabs.length];
                if (next) this.select(next.id);
            } else if (mod && !event.shiftKey && !inEditable && /^[1-9]$/.test(event.key) && this.tabs.length > 0) {
                event.preventDefault();
                const n = Number(event.key);
                const targetTab = n === 9 ? this.tabs[this.tabs.length - 1] : this.tabs[n - 1];
                if (targetTab) this.select(targetTab.id);
            } else if (!inEditable && ((event.altKey && event.key === "ArrowLeft") || (event.metaKey && event.key === "["))) {
                event.preventDefault();
                this.traverseNav(this.active(), "back");
            } else if (!inEditable && ((event.altKey && event.key === "ArrowRight") || (event.metaKey && event.key === "]"))) {
                event.preventDefault();
                this.traverseNav(this.active(), "forward");
            } else if (event.key === "Escape") {
                if (this.devtoolsOpen) {
                    event.preventDefault();
                    this.closeDevTools();
                } else if (this.paletteOpen) {
                    event.preventDefault();
                    this.closeCommandPalette();
                } else if (this.toolkitOpen) {
                    event.preventDefault();
                    this.closeToolkit();
                } else if (this.tabMenuTargetId) {
                    event.preventDefault();
                    this.closeTabContextMenu();
                } else if (this.groupMenuKey) {
                    event.preventDefault();
                    this.closeGroupContextMenu();
                } else if (this.pageMenuTarget) {
                    event.preventDefault();
                    this.closePageContextMenu();
                } else if (this.extensionPopup) {
                    event.preventDefault();
                    this.closeExtensionPopup();
                } else if (this.extensionSidePanel) {
                    event.preventDefault();
                    this.closeExtensionSidePanel();
                } else if (this.tabSearchOpen) {
                    event.preventDefault();
                    this.closeTabSearch();
                } else if (this.siteInfoOpen) {
                    event.preventDefault();
                    this.closeSiteInfo();
                } else if (this.mediaSessionsOpen) {
                    event.preventDefault();
                    this.closeMediaSessions();
                } else if (this.bookmarkPopUrl) {
                    event.preventDefault();
                    this.closeBookmarkPopover(true);
                } else if (this.shortcutsPopOpen) {
                    event.preventDefault();
                    this.closeShortcutsPopover();
                } else if (this.lensActive) {
                    event.preventDefault();
                    this.cancelLens();
                } else if (this.findOpen) {
                    event.preventDefault();
                    this.closeFindBar();
                } else if (this.omniboxItems.length) {
                    event.preventDefault();
                    this.hideOmniboxSuggestions();
                } else {
                    const menu = this.querySelector<HTMLDetailsElement>(".workspace-menu[open]");
                    if (menu) {
                        menu.open = false;
                        menu.querySelector<HTMLElement>("summary")?.focus();
                    } else if (!this.element("[data-library]").hidden) {
                        this.closeLibrary();
                    } else if (this.lensDocked) {
                        this.setLensDocked(false);
                    }
                }
            }
        }

        private clearProxyLoadTimeout(tab: BrowserTab): void {
            if (tab.loadTimeout === undefined) return;
            window.clearTimeout(tab.loadTimeout);
            tab.loadTimeout = undefined;
        }

        private detachFrameLoadHandler(tab: BrowserTab): void {
            if (!tab.frameLoadHandler) return;
            if (tab.iframe) tab.iframe.removeEventListener("load", tab.frameLoadHandler);
            tab.frameLoadHandler = undefined;
        }

        private syncLoadError(): void {
            const panel = this.querySelector<HTMLElement>("[data-load-error]");
            if (!panel) return;
            const tab = this.active();
            panel.hidden = !tab?.failed;
            if (panel.hidden) return;
            const jp = this.isJapanese();
            const title = panel.querySelector<HTMLElement>("[data-load-error-title]");
            const message = panel.querySelector<HTMLElement>("[data-load-error-message]");
            const retry = panel.querySelector<HTMLButtonElement>('[data-action="retry-navigation"]');
            if (title) title.textContent = jp ? "ページを読み込めませんでした" : "Page didn’t load";
            if (message) message.textContent = jp
                ? "接続に時間がかかっているか、応答がありません。接続を確認して再試行してください。"
                : "The page took too long to respond. Check your connection and retry.";
            if (retry) retry.textContent = jp ? "再試行" : "Retry";
        }

        private armProxyLoadTimeout(tab: BrowserTab, attempt: number, signal: AbortSignal): void {
            this.clearProxyLoadTimeout(tab);
            tab.loadTimeout = window.setTimeout(() => {
                tab.loadTimeout = undefined;
                if (!this.current(signal) || !this.tabs.includes(tab) || tab.attempt !== attempt || !tab.loading) return;
                tab.loading = false;
                tab.failed = true;
                this.renderTabs();
                if (this.active() === tab) {
                    this.syncLoadError();
                    this.status(this.isJapanese()
                        ? "ページの応答がタイムアウトしました。接続を確認して再試行してください。"
                        : "Page load timed out. Check your connection and retry.");
                }
                if (tab.extId !== undefined) {
                    this.broadcastTabsEvent({
                        name: "updated",
                        tabId: tab.extId,
                        changeInfo: { status: "error", url: tab.url, title: tab.title },
                        tab: this.extensionTabInfo(tab, this.tabs.indexOf(tab)),
                    });
                }
            }, PROXY_FRAME_LOAD_TIMEOUT_MS);
        }

        private navKey(url: string): string {
            return url.split("#")[0];
        }

        private pushNav(tab: BrowserTab, url: string): void {
            const key = this.navKey(url);
            if (!key || key === "about:blank") return;
            tab.navStack ??= [];
            tab.navIndex ??= -1;
            if (tab.navStack[tab.navIndex] === key) return;
            tab.navStack.length = tab.navIndex + 1;
            tab.navStack.push(key);
            tab.navIndex = tab.navStack.length - 1;
            while (tab.navStack.length > 50) {
                tab.navStack.shift();
                tab.navIndex--;
            }
        }

        private reconcileNav(tab: BrowserTab, url: string): void {
            const key = this.navKey(url);
            if (!key || key === "about:blank") return;
            if (!tab.navStack || tab.navIndex === undefined) {
                this.pushNav(tab, url);
                return;
            }
            if (tab.navStack[tab.navIndex] === key) return;
            if (tab.navStack[tab.navIndex - 1] === key) {
                tab.navIndex--;
                return;
            }
            if (tab.navStack[tab.navIndex + 1] === key) {
                tab.navIndex++;
                return;
            }
            this.pushNav(tab, url);
        }

        private traverseNav(tab: BrowserTab | undefined, direction: "back" | "forward"): void {
            if (!tab) return;
            const tracked = !!tab.navStack && tab.navIndex !== undefined;
            if (tracked) {
                if (direction === "back" && tab.navIndex! <= 0) return;
                if (direction === "forward" && tab.navIndex! >= tab.navStack!.length - 1) return;
                tab.navIndex! += direction === "back" ? -1 : 1;
            }
            try {
                if (tab.frame) tab.frame[direction]();
                else tab.iframe?.contentWindow?.history[direction]();
            } catch {
                this.status2("This page could not be navigated. Try entering its address again.", "このページに移動できませんでした。アドレスを再入力してください。");
            }
            if (this.active() === tab) this.syncToolbarNav();
        }

        private syncToolbarNav(): void {
            const active = this.active();
            const hasIframe = !!active?.iframe;
            const stopping = !!active?.loading && !active?.blobUrl;
            const tracked = !!active?.navStack && active.navIndex !== undefined;
            const backDisabled = !hasIframe || (tracked && active!.navIndex! <= 0);
            const forwardDisabled = !hasIframe || (tracked && active!.navIndex! >= active!.navStack!.length - 1);
            for (const btn of Array.from(this.querySelectorAll<HTMLButtonElement>('[data-action="back"]'))) {
                btn.disabled = backDisabled;
            }
            for (const btn of Array.from(this.querySelectorAll<HTMLButtonElement>('[data-action="forward"]'))) {
                btn.disabled = forwardDisabled;
            }
            const jp = this.isJapanese();
            const reloadLabel = jp ? "ページを再読み込み" : "Reload page";
            const stopLabel = jp ? "読み込みを中止" : "Stop loading";
            for (const btn of Array.from(this.querySelectorAll<HTMLButtonElement>('[data-action="reload"]'))) {
                btn.disabled = !hasIframe;
                const label = stopping ? stopLabel : reloadLabel;
                btn.setAttribute("aria-label", label);
                btn.title = label;
                btn.classList.toggle("is-stopping", stopping);
            }
            const showReader = !!active?.readerAvailable && !active?.isReader;
            for (const btn of Array.from(this.querySelectorAll<HTMLButtonElement>('[data-action="reader"]'))) {
                btn.hidden = !showReader;
            }
            const showMedia = this.tabs.some((tab) => tab.audible);
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>("[data-media-btn]"))) {
                btn.hidden = !showMedia && !this.mediaSessionsOpen;
            }
        }

        private stopTab(tab = this.active()): void {
            if (!tab?.loading || tab.blobUrl || !tab.iframe) return;
            tab.attempt++;
            tab.thumbnailUrl = undefined;
            tab.thumbnailKey = undefined;
            this.clearProxyLoadTimeout(tab);
            this.detachFrameLoadHandler(tab);
            try { tab.iframe.src = "about:blank"; } catch {}
            tab.loading = false;
            tab.failed = false;
            this.renderTabs();
            this.syncLoadError();
            this.syncToolbarNav();
            if (this.active() === tab) {
                this.status(this.isJapanese() ? "読み込みを中止しました。" : "Loading stopped.");
            }
            if (tab.extId !== undefined) {
                this.broadcastTabsEvent({
                    name: "updated",
                    tabId: tab.extId,
                    changeInfo: { status: "complete", url: tab.url, title: tab.title },
                    tab: this.extensionTabInfo(tab, this.tabs.indexOf(tab)),
                });
            }
        }

        private reloadTab(tab = this.active()): void {
            if (!tab?.iframe) return;
            if (tab.frame && tab.url) {
                void this.navigate(this.sfDisplay(tab) ?? tab.url, tab, { skipOmnibox: true });
                return;
            }
            if (!tab.frame) {
                const signal = this.events?.signal;
                if (!signal) return;
                this.detachFrameLoadHandler(tab);
                const attempt = ++tab.attempt;
                this.clearProxyLoadTimeout(tab);
                tab.loading = true;
                tab.failed = false;
                this.renderTabs();
                this.syncLoadError();
                this.syncToolbarNav();
                const onReloadLoad: EventListener = () => {
                    if (!this.current(signal) || !this.tabs.includes(tab) || tab.attempt !== attempt || tab.frame) return;
                    try {
                        const href = tab.iframe?.contentWindow?.location.href;
                        if (!href || href === "about:blank" || new URL(href).origin !== window.location.origin) return;
                    } catch { return; }
                    this.clearProxyLoadTimeout(tab);
                    tab.loading = false;
                    tab.failed = false;
                    this.syncLoadError();
                    this.syncFrame(tab);
                    void this.captureTabThumbnail(tab);
                    this.renderTabs();
                    this.syncToolbarNav();
                };
                tab.frameLoadHandler = onReloadLoad;
                tab.iframe.addEventListener("load", onReloadLoad, { signal });
                this.armProxyLoadTimeout(tab, attempt, signal);
                try { tab.iframe.contentWindow?.location.reload(); } catch {
                    this.clearProxyLoadTimeout(tab);
                    tab.loading = false;
                    tab.failed = true;
                    this.renderTabs();
                    this.syncLoadError();
                    this.syncToolbarNav();
                    this.status2("This page could not be reloaded. Try entering its address again.", "このページを再読み込みできませんでした。アドレスを再入力してください。");
                }
                return;
            }
            const attempt = ++tab.attempt;
            this.clearProxyLoadTimeout(tab);
            tab.loading = true;
            tab.failed = false;
            this.renderTabs();
            this.syncLoadError();
            const signal = this.events?.signal;
            if (signal) this.armProxyLoadTimeout(tab, attempt, signal);
            try {
                tab.frame.reload();
            } catch {
                this.clearProxyLoadTimeout(tab);
                tab.loading = false;
                tab.failed = true;
                this.renderTabs();
                this.syncLoadError();
                this.status2("This page could not be reloaded. Try entering its address again.", "このページを再読み込みできませんでした。アドレスを再入力してください。");
            }
        }

        private async runtime(): Promise<Controller> {
            // Cold start: the Loader may legitimately take up to ~30s probing
            // Wisp endpoints before the controller exists; don't fail typed
            // navigations during that window at the warm-path 10s budget.
            const controllerWaitMs = typeof performance !== "undefined" && performance.now() < 30_000 ? 30_000 : 10_000;
            const controller = await waitForProxyController(window, controllerWaitMs) as Controller;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    controller.wait(),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new Error("Proxy startup timed out. Check your connection and proxy settings, then try again.")), 10_000);
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
            await this.ensureWorkerRoute(controller);
            return controller;
        }

        private async ensureWorkerRoute(controller: Controller, forceRebind = false): Promise<void> {
            if (typeof ensureControllerWorkerRouteReady !== "function") return;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    ensureControllerWorkerRouteReady(controller, window, forceRebind ? { forceRebind: true } : undefined),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new Error("Proxy worker route check timed out.")), 2500);
                    }),
                ]);
            } catch {
                // A stuck route probe must not block navigation. The iframe
                // load handler can recover a missed worker route once.
            } finally {
                clearTimeout(timer);
            }
        }

        private isMissedProxyFrameLoad(tab: BrowserTab, controller: Controller): boolean {
            try {
                const win = tab.iframe?.contentWindow;
                const doc = tab.iframe?.contentDocument;
                if (!win || !doc || !tab.url) return false;
                if (win.location.origin !== window.location.origin) return false;
                const prefix = tab.frame?.prefix || (controller as { prefix?: string }).prefix || "";
                if (!prefix || !win.location.pathname.startsWith(prefix)) return false;
                const body = (doc.body?.textContent ?? "").trim();
                if (!body || body.length > 512) return false;
                return body.startsWith("Couldn't find the requested file")
                    || body.startsWith("Proxy service worker is reconnecting");
            } catch {
                return false;
            }
        }

        private isProxyFrameDocument(tab: BrowserTab, controller: Controller): boolean {
            try {
                const framePath = tab.iframe?.contentWindow?.location.pathname;
                const prefix = tab.frame?.prefix || (controller as { prefix?: string }).prefix || "";
                return !!framePath && !!prefix && framePath.startsWith(prefix);
            } catch {
                return false;
            }
        }

        private async retryMissedProxyFrame(
            tab: BrowserTab,
            controller: Controller,
            signal: AbortSignal,
        ): Promise<void> {
            const attempt = tab.attempt;
            tab.swRetries = (tab.swRetries ?? 0) + 1;
            tab.loading = true;
            this.renderTabs();
            if (this.active() === tab) this.status2("Reconnecting proxy worker…", "プロキシ再接続中…");
            await this.ensureWorkerRoute(controller, true);
            if (!this.current(signal) || !this.tabs.includes(tab) || tab.attempt !== attempt) return;
            try {
                this.armProxyLoadTimeout(tab, attempt, signal);
                tab.frame?.go(tab.url);
            } catch {}
        }

        private async navigate(
            input: string,
            target = this.active(),
            opts?: { inPlace?: boolean; depth?: number; skipOmnibox?: boolean },
        ): Promise<void> {
            const signal = this.events?.signal;
            if (!target || !signal || !this.current(signal) || !this.tabs.includes(target)) return;
            const attempt = ++target.attempt;
            target.discarded = false;
            target.thumbnailUrl = undefined;
            target.thumbnailKey = undefined;
            this.clearProxyLoadTimeout(target);
            this.detachFrameLoadHandler(target);
            const current = () => this.current(signal) && target.attempt === attempt && this.tabs.includes(target);
            try {
                const depth = opts?.depth ?? 0;
                // /<locale>/browser/?url=… deep links never reload the
                // top-level document: unwrap the destination and navigate
                // it inside the workspace (new/existing tab per opts).
                if (depth < 3) {
                    const unwrapped = this.unwrapBrowserDestination(input);
                    if (unwrapped !== null && unwrapped !== input.trim()) {
                        await this.navigate(unwrapped, target, { ...opts, depth: depth + 1 });
                        return;
                    }
                }
                const trimmedInput = input.trim();
                const directInput = !!webUrl(trimmedInput)
                    || this.isDirectHostAddress(trimmedInput)
                    || /^[a-z][a-z\d+.-]*:/i.test(trimmedInput);
                if (depth < 3 && !opts?.skipOmnibox && !directInput) {
                    // Extension keyword lookup must never stall typed navigation:
                    // race it briefly and fall through to normal resolution.
                    const keywordHandled = await Promise.race([
                        this.tryOmniboxKeyword(input, target, depth, opts).catch(() => false),
                        new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 600); }),
                    ]);
                    if (keywordHandled) return;
                }
                if (!current()) return;
                const sf = this.parseSf(input);
                if (sf === null) {
                    target.loading = false;
                    this.renderTabs();
                    this.status2("Unknown Superfission address. Try sf://ai, sf://games, sf://catalog, or sf://settings.", "不明なSuperfissionアドレスです。sf://ai、sf://games、sf://catalog、sf://settingsをお試しください。");
                    return;
                }
                // Explicit web URLs do not depend on the search-engine preference.
                const direct = sf === "games"
                    ? spaceGamesUrl(SPACE_ORIGIN || "")
                    : sf !== undefined ? null : webUrl(input.trim());
                const isDirectHost = sf === undefined && !direct && this.isDirectHostAddress(input);
                const directHostUrl = isDirectHost ? webUrl(`https://${input.trim()}`) : null;
                const engine = direct || isDirectHost || sf !== undefined
                    ? null
                    : await Promise.race([
                        defaultStore.getVal(SettingsVals.proxy.searchEngine).catch(() => null),
                        new Promise<null>((resolve) => { setTimeout(() => resolve(null), 600); }),
                    ]);
                if (!current()) return;
                const template = engine && Object.prototype.hasOwnProperty.call(SearchEngines, engine) ? SearchEngines[engine] : SearchEngines.ddg;
                const keywordSearch = sf === undefined && !direct && !isDirectHost
                    ? resolveKeywordSearch(input, mergeWithBuiltIns(this.toolkitSearchEngines))
                    : null;
                let url = direct ?? directHostUrl ?? keywordSearch?.url ?? (sf !== undefined ? this.internalUrl(sf) : resolveAddress(input, template));
                if (sf === undefined && !target.panelKind) {
                    try {
                        const container = containerForUrl(url, this.toolkitContainers.containers, this.toolkitContainers.rules);
                        if (container) target.containerId = container.id;
                        const workspace = resolveWorkspaceForUrl(url, this.toolkitWorkspaces.workspaces);
                        if (workspace) target.workspaceId = workspace.id;
                    } catch {}
                }
                if (sf === "downloads") {
                    target.loading = false;
                    this.showLibrary("downloads");
                    return;
                }
                if (sf === "history" || sf === "bookmarks") {
                    target.loading = false;
                    this.showLibrary(sf);
                    return;
                }
                if (sf === "shortcuts") {
                    target.loading = false;
                    this.openShortcutsPopover();
                    return;
                }
                if (sf === undefined && this.routeKeyForUrl(url) === "history") {
                    this.showLibrary("history");
                    return;
                }
                if (sf === undefined && this.routeKeyForUrl(url) === "bookmarks") {
                    this.showLibrary("bookmarks");
                    return;
                }
                if (sf === "browser" || sf === "") {
                    // Superfission IS the browser (no separate landing page):
                    // sf://browser and sf://home open or focus a new-tab view
                    // instead of nesting a second browser inside an iframe.
                    this.openBrowserHomeTab(target);
                    return;
                }
                if (sf !== undefined && sf !== "games") {
                    this.openInternal(url, signal, sf, target, opts?.inPlace);
                    return;
                }
                if (sf === undefined && this.routeKeyForUrl(url) === "" && depth < 3) {
                    this.openBrowserHomeTab(target);
                    return;
                }
                if (sf === undefined && this.routeKeyForUrl(url) === "games" && depth < 3) {
                    await this.navigate("sf://games", target, { ...opts, depth: depth + 1 });
                    return;
                }
                target.sfRoute = sf === "games" ? "games" : undefined;
                // A browser deep link typed/pasted as an address (or produced
                // by resolveAddress for an own-domain host): unwrap ?url=.
                if (this.isBrowserPath(url)) {
                    if (depth < 3) {
                        const dest = this.browserDestParam(url);
                        if (dest && this.isSafeBrowserDest(dest)) {
                            await this.navigate(this.resolveAppDestination(dest), target, { ...opts, depth: depth + 1 });
                            return;
                        }
                    }
                    this.openBrowserHomeTab(target);
                    return;
                }
                if (this.firstPartyInternal(url)) {
                    this.openInternal(this.normalizeInternalUrl(url), signal, undefined, target, opts?.inPlace);
                    return;
                }
                // Remaining own-app URLs (games, nested catalog/settings
                // paths): open in-workspace, never a top-level reload and
                // never proxied.
                if (this.ownAppUrl(url)) {
                    this.openInternal(this.normalizeInternalUrl(url), signal, undefined, target, opts?.inPlace);
                    return;
                }
                if (target.panel) {
                    this.detachTabPanel(target);
                }
                // Extension request blocking (declarativeNetRequest static
                // rulesets): consult the host before any proxied load.
                const blockedByExt = this.extensionHostReady
                    ? (this.extensionHost as any)?.shouldBlockRequest?.(url, "main_frame")
                    : undefined;
                if (blockedByExt?.blocked) {
                    if (blockedByExt.redirectUrl) {
                        url = blockedByExt.redirectUrl;
                    } else {
                        target.loading = false;
                        target.failed = true;
                        target.title = new URL(url).hostname;
                        this.renderTabs();
                        this.syncLoadError();
                        this.status2("Blocked by an extension request rule.", "拡張機能のリクエストルールによりブロックされました。");
                        return;
                    }
                }
                if (target.blobUrl) {
                    try { URL.revokeObjectURL(target.blobUrl); } catch {}
                    target.blobUrl = undefined;
                }
                target.loading = true;
                target.failed = false;
                target.swRetries = 0;
                target.url = url;
                target.title = new URL(url).hostname;
                this.syncLoadError();
                this.renderTabs();
                if (this.active() === target) {
                    this.element<HTMLInputElement>("[data-address]").value = this.sfDisplay(target) ?? url;
                    this.updateSiteIcon(target);
                }
                this.status2("Connecting…", "接続中…");
                const controller = await this.runtime();
                if (!current()) return;
                const onProxyLoad = () => {
                    if (!current()) return;
                    if (this.isMissedProxyFrameLoad(target, controller)) {
                        if ((target.swRetries ?? 0) < 1) {
                            this.clearProxyLoadTimeout(target);
                            void this.retryMissedProxyFrame(target, controller, signal);
                            return;
                        }
                        this.clearProxyLoadTimeout(target);
                        target.loading = false;
                        target.failed = true;
                        this.renderTabs();
                        this.syncLoadError();
                        if (this.active() === target) this.status(this.isJapanese()
                            ? "プロキシワーカーが応答していません。接続を確認して再試行してください。"
                            : "The proxy worker did not recover. Check your connection and retry.");
                        return;
                    }
                    // Creating an iframe produces an initial about:blank load.
                    // Ignore it so it cannot cancel the real navigation timeout.
                    if (!this.isProxyFrameDocument(target, controller)) return;
                    this.clearProxyLoadTimeout(target);
                    target.agentRefs?.clear();
                    this.agentDescribes.clear();
                    target.loading = false;
                    target.failed = false;
                    this.syncLoadError();
                    this.syncFrame(target);
                    if (target.muted) this.applyTabMute(target);
                    if (target.zoom && target.zoom !== 100) this.applyTabZoom(target);
                    this.applyExtensionContentScripts(target);
                    this.ensureTabFavicon(target, true);
                    void this.captureTabThumbnail(target);
                    if (target.extId !== undefined && target.url) {
                        try {
                            (this.extensionHost as any)?.broadcastWebNavigationEvent?.({
                                event: "onCompleted",
                                tabId: target.extId,
                                url: target.url,
                                frameId: 0,
                            });
                        } catch {}
                    }
                    if (this.active() === target) this.status2("Page loaded. Use the address bar or saved pages to continue.", "ページを読み込みました。アドレスバーか保存ページから続行できます。");
                };
                if (!target.iframe) {
                    const iframe = document.createElement("iframe");
                    iframe.title = "Proxied web page";
                    iframe.referrerPolicy = "no-referrer";
                    iframe.allowFullscreen = true;
                    iframe.allow = VIRTUAL_TAB_ALLOW;
                    target.iframe = iframe;
                    target.frame = controller.createFrame(iframe);
                    this.element("[data-stage]").append(iframe);
                } else if (!target.frame) {
                    // Internal/blob iframe reused for a proxied page (e.g. a
                    // navigate-frame message from an embedded page): attach a
                    // proxy frame instead of navigating the top level.
                    target.frame = controller.createFrame(target.iframe);
                }
                target.frameLoadHandler = onProxyLoad;
                target.iframe.addEventListener("load", onProxyLoad, { signal });
                target.url = url;
                target.title = new URL(url).hostname;
                // Per-host zoom: stored host zoom wins; a seeded tab zoom
                // (duplicate/reopen) survives when nothing is stored;
                // otherwise reset instead of carrying zoom across hosts.
                const hostKey = this.hostZoomKey(url);
                if (hostKey) {
                    const zooms = await Promise.race([
                        this.ensureHostZoom(),
                        new Promise<null>((resolve) => { setTimeout(() => resolve(null), 600); }),
                    ]);
                    if (!current()) return;
                    if (zooms) {
                        const stored = zooms.get(hostKey);
                        if (stored !== undefined) target.zoom = stored;
                        else if (!target.zoomSeeded) target.zoom = undefined;
                        target.zoomSeeded = false;
                    }
                }
                if (target.extId !== undefined) {
                    this.broadcastTabsEvent({
                        name: "updated",
                        tabId: target.extId,
                        changeInfo: { status: "loading", url: target.url, title: target.title },
                        tab: this.extensionTabInfo(target, this.tabs.indexOf(target)),
                    });
                    try {
                        (this.extensionHost as any)?.broadcastWebNavigationEvent?.({
                            event: "onBeforeNavigate",
                            tabId: target.extId,
                            url: target.url,
                            frameId: 0,
                        });
                    } catch {}
                }
                this.armProxyLoadTimeout(target, attempt, signal);
                target.frame!.go(url);
                this.pushNav(target, url);
                if (target.extId !== undefined) {
                    try {
                        (this.extensionHost as any)?.broadcastWebNavigationEvent?.({
                            event: "onCommitted",
                            tabId: target.extId,
                            url: target.url,
                            frameId: 0,
                            transitionType: "link",
                        });
                    } catch {}
                }
                this.record(target);
                this.select(this.activeId);
            } catch (error) {
                if (current()) {
                    this.clearProxyLoadTimeout(target);
                    target.loading = false;
                    target.failed = true;
                    this.renderTabs();
                    this.syncLoadError();
                    this.status(error instanceof Error ? error.message : "Could not open this page. Try again.");
                }
            }
        }

        private parseSf(value: string): string | null | undefined {
            const trimmed = value.trim();
            if (!/^sf:\/\//i.test(trimmed)) return undefined;
            try {
                const parsed = new URL(trimmed);
                if (parsed.protocol !== "sf:" || parsed.username || parsed.password) return null;
                const key = `${parsed.hostname}${parsed.pathname}`.replace(/\/+$/, "").toLowerCase();
                return Object.prototype.hasOwnProperty.call(SF_ROUTES, key) ? SF_ROUTES[key] : null;
            } catch {
                return null;
            }
        }

        private packageBaseUrl(): string {
            const ddx = (globalThis as { __ddxBase?: unknown }).__ddxBase;
            if (typeof ddx === "string" && ddx) {
                try { return new URL(ddx, window.location.href).href; } catch {}
            }
            const parsed = new URL(window.location.href);
            const match = /^(.*?\/)(?:en_US|jp)(?:\/|$)/.exec(parsed.pathname);
            if (match) {
                parsed.pathname = match[1];
                parsed.search = "";
                parsed.hash = "";
                return parsed.href;
            }
            parsed.pathname = parsed.pathname.replace(/[^/]*$/, "");
            parsed.search = "";
            parsed.hash = "";
            return parsed.href;
        }

        private internalUrl(route: string): string {
            const locale = /(?:^|\/)(en_US|jp)(?:\/|$)/.test(window.location.pathname)
                ? window.location.pathname.match(/(?:^|\/)(en_US|jp)(?:\/|$)/)?.[1]
                : "en_US";
            const resolved = new URL(`${locale}/${route ? `${route}/` : ""}`, this.packageBaseUrl());
            if (route === "catalog") resolved.search = "?page=1";
            return resolved.href;
        }

        private isDirectHostAddress(value: string): boolean {
            const input = value.trim();
            if (!input || /\s/.test(input)) return false;
            const searchOperator = /^(?:site|filetype|ext|intitle|allintitle|inurl|allinurl|intext|allintext|before|after):/i.test(input);
            const hostPort = /^[\w.-]+:\d+(?:[/?#]|$)/.test(input);
            if (/^[a-z][a-z\d+.-]*:/i.test(input) && !hostPort && !searchOperator) return false;
            const candidate = webUrl(`https://${input}`);
            if (!candidate) return false;
            try {
                const hostname = new URL(candidate).hostname;
                return hostname.includes(".") || hostname === "localhost" || hostname.startsWith("[");
            } catch {
                return false;
            }
        }

        private routeKeyForUrl(value: string): string | null {
            try {
                const parsed = new URL(value);
                if (parsed.origin !== window.location.origin) return null;
                const segments = parsed.pathname.split("/").filter(Boolean);
                const localeIndex = segments.findIndex((s) => s === "en_US" || s === "jp");
                if (localeIndex < 0) return null;
                const rest = segments.slice(localeIndex + 1).join("/")
                    .replace(/(?:^|\/)index\.[a-z0-9]+$/i, "");
                return SF_CANONICAL_ROUTES.has(rest) ? rest : null;
            } catch {
                return null;
            }
        }

        private sfDisplay(tab: BrowserTab): string | null {
            if (tab.sfRoute) return `sf://${tab.sfRoute}`;
            if (tab.frame) return null;
            const route = this.routeKeyForUrl(tab.url);
            if (route === null) return null;
            const display: Record<string, string> = {
                "": "home", "settings/appearance": "settings", "settings/pr": "connection",
            };
            return `sf://${display[route] ?? route}`;
        }

        private firstPartyInternal(url: string): boolean {
            try {
                const parsed = new URL(url);
                const pathname = parsed.pathname.replace(/(?:^|\/)index\.[a-z0-9]+$/i, "/");
                return parsed.origin === window.location.origin
                    && /(?:^|\/)(?:en_US|jp)(?:\/(?:ai|catalog|extensions|settings(?:\/[a-z0-9_-]+)?))?\/?$/i.test(pathname);
            } catch {
                return false;
            }
        }

        private normalizeInternalUrl(url: string): string {
            try {
                const parsed = new URL(url);
                const match = /^(.*\/)(en_US|jp)\/settings(?:\/(?:index\.[a-z0-9]+)?)?$/i.exec(parsed.pathname);
                if (match) {
                    parsed.pathname = `${match[1]}${match[2]}/settings/appearance/`;
                    return parsed.href;
                }
            } catch {}
            return url;
        }

        private isBrowserPath(url: string): boolean {
            try {
                const parsed = new URL(url);
                return parsed.origin === window.location.origin
                    && /\/(?:en_US|jp)\/browser\/?(?:index\.[a-z0-9]+)?$/i.test(parsed.pathname);
            } catch {
                return false;
            }
        }

        private browserDestParam(url: string): string | null {
            try {
                return new URL(url).searchParams.get("url")?.trim() || null;
            } catch {
                return null;
            }
        }

        private isSafeBrowserDest(dest: string): boolean {
            if (!dest || dest.length > 8192 || dest.startsWith("//")) return false;
            if (/^[a-z][a-z\d+.-]*:/i.test(dest) && !/^(?:https?|sf):\/\//i.test(dest)) return false;
            return true;
        }

        // Resolve a destination against the package root (not the origin root)
        // so package prefixes on CDN-hosted builds survive at any route depth.
        private resolveAppDestination(dest: string): string {
            const trimmed = dest.trim();
            if (/^(?:https?|sf):\/\//i.test(trimmed)) return trimmed;
            if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
                try { return new URL(trimmed.slice(1), this.packageBaseUrl()).href; } catch { return trimmed; }
            }
            try { return new URL(trimmed, window.location.href).href; } catch { return trimmed; }
        }

        private unwrapBrowserDestination(value: string): string | null {
            const trimmed = value.trim();
            if (!trimmed || trimmed.length > 8192 || /^sf:\/\//i.test(trimmed)) return null;
            let parsed: URL;
            try {
                if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
                    parsed = new URL(this.resolveAppDestination(trimmed));
                } else {
                    parsed = new URL(trimmed);
                    if (!["http:", "https:"].includes(parsed.protocol)) return null;
                }
            } catch {
                return null;
            }
            if (parsed.origin !== window.location.origin || !this.isBrowserPath(parsed.href)) return null;
            const dest = parsed.searchParams.get("url")?.trim();
            if (!dest || !this.isSafeBrowserDest(dest)) return null;
            return this.resolveAppDestination(dest);
        }

        private openBrowserHomeTab(target: BrowserTab): void {
            try {
                if (!target.url && !target.iframe && !target.panel && !target.frame) {
                    target.sfRoute = undefined;
                    this.select(target.id);
                    return;
                }
                if (!this.newTab()) this.select(target.id);
            } catch {}
        }

        private tabShowsRoute(tab: BrowserTab, route: string | null | undefined, url: string): boolean {
            try {
                if (route === "ai" && tab.panel && tab.panelKind === "ai") return true;
                if (route === "settings/pr" && tab.panel && tab.panelKind === "connection") return true;
                if (route && tab.sfRoute && tab.sfRoute === route && !tab.frame) return true;
                if (tab.frame || !tab.url) return false;
                if (route !== null && route !== undefined) return this.routeKeyForUrl(tab.url) === route;
                return this.normalizeInternalUrl(tab.url) === this.normalizeInternalUrl(url);
            } catch {
                return false;
            }
        }

        private findExistingInternalTab(
            url: string,
            route: string | null | undefined,
            exclude?: BrowserTab,
        ): BrowserTab | undefined {
            const normalized = this.normalizeInternalUrl(url);
            for (const tab of this.tabs) {
                if (exclude && tab === exclude) continue;
                if (route === "ai" && tab.panel && tab.panelKind === "ai") return tab;
                if (route === "settings/pr" && tab.panel && tab.panelKind === "connection") return tab;
                if (route && tab.sfRoute && tab.sfRoute === route) return tab;
                if (tab.frame || !tab.url) continue;
                if (route !== null && route !== undefined) {
                    if (this.routeKeyForUrl(tab.url) === route) return tab;
                } else if (this.normalizeInternalUrl(tab.url) === normalized) return tab;
            }
            return undefined;
        }

        private internalRouteForDestination(destination: string, depth = 0): { url: string; route: string | null } | null {
            try {
                const trimmed = destination.trim();
                if (!trimmed || trimmed.length > 8192) return null;
                const sf = this.parseSf(trimmed);
                if (sf !== undefined) {
                    return sf === null ? null : { url: this.normalizeInternalUrl(this.internalUrl(sf)), route: sf };
                }
                const resolved = trimmed.startsWith("/") && !trimmed.startsWith("//")
                    ? this.resolveAppDestination(trimmed) : trimmed;
                const parsed = new URL(resolved);
                if (parsed.origin !== window.location.origin) return null;
                if (this.isBrowserPath(parsed.href)) {
                    if (depth >= 3) return null;
                    const dest = this.browserDestParam(parsed.href);
                    return dest && this.isSafeBrowserDest(dest)
                        ? this.internalRouteForDestination(this.resolveAppDestination(dest), depth + 1) : null;
                }
                if (this.firstPartyInternal(parsed.href) || this.ownAppUrl(parsed.href)) {
                    const normalized = this.normalizeInternalUrl(parsed.href);
                    return { url: normalized, route: this.routeKeyForUrl(normalized) };
                }
                return null;
            } catch {
                return null;
            }
        }

        private isInternalDestination(dest: string): boolean {
            try {
                if (this.parseSf(dest) !== undefined) return true;
                return this.internalRouteForDestination(dest) !== null;
            } catch {
                return false;
            }
        }

        private detachTabPanel(tab: BrowserTab): void {
            if (!tab.panel) return;
            if (tab.panel === this.aiPanelElement) {
                if (!this.lensDocked) tab.panel.hidden = true;
            } else {
                try { tab.panel.remove(); } catch {}
            }
            tab.panel = undefined;
            tab.panelKind = undefined;
        }

        private detachProxiedFrame(tab: BrowserTab): void {
            this.detachFrameLoadHandler(tab);
            try {
                if (tab.frame) {
                    const frames = tab.frame.controller.frames;
                    const index = frames.indexOf(tab.frame);
                    if (index !== -1) frames.splice(index, 1);
                    tab.frame = undefined;
                }
            } catch {
                try { tab.frame = undefined; } catch {}
            }
            try { tab.agentRefs?.clear(); } catch {}
        }

        private ownAppUrl(url: string): boolean {
            try {
                const parsed = new URL(url);
                return parsed.origin === window.location.origin
                    && /(?:^|\/)(?:en_US|jp)\/(?:browser|ai|games|catalog|extensions|settings)(?:\/|$)/.test(parsed.pathname);
            } catch {
                return false;
            }
        }

        private firstPartySrc(url: string): string {
            const parsed = new URL(url);
            // Derive the sibling document format from this document's own URL
            // (svg.gz first), regardless of how the host parsed our namespace.
            // A directory-only URL 404s on directory-less static hosts, so in
            // static/package mode always name the concrete index document and
            // normalize any existing index.<ext> on the target.
            const hostExt = window.location.pathname.match(/\.(svg\.gz|svgz|xml|xhtml|xsl|html?|svg)$/i)?.[1].toLowerCase();
            const ddx = (globalThis as { __ddxBase?: unknown }).__ddxBase;
            let ext = hostExt ?? (typeof ddx === "string" && ddx ? "html" : undefined);
            if (!ext && document.documentElement.namespaceURI === "http://www.w3.org/2000/svg") {
                ext = "xml";
            }
            if (ext) {
                const clean = parsed.pathname.replace(/\/index\.(?:html?|svgz|svg\.gz|svg|xml|xhtml|xsl)$/i, "");
                parsed.pathname = `${clean.replace(/\/?$/, "/")}index.${ext}`;
            }
            // The hash marks the framed page as embedded so its layout can
            // drop the top bar; it is never sent to the server. Preserve any
            // real anchor the destination carried.
            const existingHash = parsed.hash.replace(/^#/, "");
            parsed.hash = existingHash
                ? (existingHash.includes("nebula-embed") ? existingHash : `${existingHash}&nebula-embed`)
                : "nebula-embed";
            return parsed.href;
        }

        private openInternal(
            url: string,
            signal: AbortSignal,
            route?: string,
            preferredTarget?: BrowserTab,
            inPlace?: boolean,
        ): void {
            const normalizedUrl = this.normalizeInternalUrl(url);
            const routeKey: string | null = route !== undefined ? route : this.routeKeyForUrl(normalizedUrl);
            const explicitTarget = preferredTarget && this.tabs.includes(preferredTarget) ? preferredTarget : undefined;
            const mayReuseExisting = !explicitTarget || explicitTarget === this.active();

            // AI chat lives in a single panel: reuse the existing panel tab
            // (preserving chat state) instead of cloning it into a new tab.
            if (routeKey === "ai" && mayReuseExisting) {
                const existingPanelTab = this.tabs.find((tab) => tab.panel && tab.panelKind === "ai");
                if (existingPanelTab?.panel?.isConnected) {
                    const agentHost = this.aiHostFromPanel(existingPanelTab.panel);
                    if (agentHost) registerAgentExecutor(agentHost, (call, phase) => this.executeAgentTool(call, phase));
                    existingPanelTab.url = normalizedUrl;
                    existingPanelTab.title = SF_TITLES.ai;
                    existingPanelTab.sfRoute = undefined;
                    existingPanelTab.loading = false;
                    existingPanelTab.failed = false;
                    this.setLensDocked(false);
                    this.record(existingPanelTab);
                    this.select(existingPanelTab.id);
                    return;
                }
            }
            // Connection settings also lives in a dedicated native panel so
            // Wisp/transport changes apply live inside the browser without an
            // iframe reload or outer app chrome.
            if (routeKey === "settings/pr" && mayReuseExisting) {
                const existingConnTab = this.tabs.find((tab) => tab.panel && tab.panelKind === "connection");
                if (existingConnTab?.panel?.isConnected) {
                    existingConnTab.url = normalizedUrl;
                    existingConnTab.title = SF_TITLES["settings/pr"];
                    existingConnTab.sfRoute = undefined;
                    existingConnTab.loading = false;
                    existingConnTab.failed = false;
                    this.record(existingConnTab);
                    this.select(existingConnTab.id);
                    return;
                }
            }

            let target: BrowserTab | undefined;
            if (explicitTarget) {
                const hasContent = !!(explicitTarget.frame || explicitTarget.iframe || explicitTarget.panel);
                if (inPlace || explicitTarget !== this.active() || !hasContent) target = explicitTarget;
            }
            if (!target) {
                const current = this.active();
                if (current && !current.frame && !current.iframe && !current.panel) target = current;
            }
            // Same route already shown: select only, never reload the frame.
            // A failed tab must fall through so Retry/re-entry reloads it.
            if (target && this.tabShowsRoute(target, routeKey, normalizedUrl) && !target.failed) {
                this.select(target.id);
                return;
            }
            // Reuse an existing tab for this route instead of duplicating it.
            // Explicit in-place navigation (plain in-workspace link clicks,
            // navigate-frame messages) converts the current/owner tab instead.
            if (mayReuseExisting && !inPlace) {
                const existing = this.findExistingInternalTab(normalizedUrl, routeKey, target);
                if (existing && !existing.failed) {
                    this.select(existing.id);
                    return;
                }
                if (existing) target = existing;
            }
            if (!target) {
                target = this.newTab();
                if (!target) return;
            }
            target.attempt++;
            target.thumbnailUrl = undefined;
            target.thumbnailKey = undefined;
            this.clearProxyLoadTimeout(target);
            const title = (routeKey !== null ? SF_TITLES[routeKey] : undefined) ?? "Superfission";
            url = normalizedUrl;
            // AI chat gets a dedicated panel (the AIChat component itself)
            // instead of an embedded page, so no app chrome comes with it.
            if (routeKey === "ai") {
                if (target.panel && target.panelKind !== "ai") {
                    try { target.panel.remove(); } catch {}
                    target.panel = undefined;
                    target.panelKind = undefined;
                }
                const panel = target.panel?.isConnected ? target.panel : this.ensureAiPanel();
                if (panel) {
                    target.panel = panel;
                    target.panelKind = "ai";
                    if (target.iframe) {
                        try { target.iframe.remove(); } catch {}
                        target.iframe = undefined;
                    }
                    if (target.frame) this.detachProxiedFrame(target);
                    const agentHost = this.aiHostFromPanel(panel);
                    // WeakMap registry, never a DOM property: same-origin
                    // proxied page scripts must not reach the executor.
                    if (agentHost) registerAgentExecutor(agentHost, (call, phase) => this.executeAgentTool(call, phase));
                    target.url = url;
                    target.title = title;
                    target.sfRoute = undefined;
                    target.loading = false;
                    target.failed = false;
                    this.setLensDocked(false);
                    this.record(target);
                    this.select(target.id);
                    return;
                }
                // No AI source available: fall through to the embedded page.
            }
            // Connection settings gets a dedicated native panel inside the
            // browser workspace so Wisp/transport settings live directly inside
            // Superfission and apply immediately to the live proxy controller.
            if (routeKey === "settings/pr") {
                if (target.panel && target.panelKind !== "connection") {
                    this.detachTabPanel(target);
                }
                if (target.panel && !target.panel.isConnected) {
                    try { this.element("[data-stage]").append(target.panel); } catch {}
                }
                const source = this.querySelector<HTMLElement>("[data-connection-source] > *");
                if (source || target.panel) {
                    if (!target.panel) {
                        const panel = document.createElement("div");
                        panel.className = "workspace-connection-panel";
                        if (!this.connectionSourceMoved && source) {
                            this.connectionSourceMoved = true;
                            panel.append(source);
                        } else {
                            const existing = this.querySelector<HTMLElement>(".workspace-connection-panel > *");
                            const cloneSource = existing ?? source;
                            if (cloneSource) panel.append(cloneSource.cloneNode(true) as HTMLElement);
                        }
                        if (panel.childNodes.length) {
                            target.panel = panel;
                            target.panelKind = "connection";
                            this.element("[data-stage]").append(panel);
                        }
                    }
                    if (target.panel) {
                        if (target.iframe) {
                            try { target.iframe.remove(); } catch {}
                            target.iframe = undefined;
                        }
                        if (target.frame) this.detachProxiedFrame(target);
                        target.url = url;
                        target.title = title;
                        target.sfRoute = undefined;
                        target.loading = false;
                        target.failed = false;
                        this.record(target);
                        this.select(target.id);
                        return;
                    }
                }
                // No connection source available: fall through to the embedded page.
            }
            if (target.panel) {
                this.detachTabPanel(target);
            }
            if (target.frame) this.detachProxiedFrame(target);
            this.detachFrameLoadHandler(target);
            if (target.blobUrl) {
                try { URL.revokeObjectURL(target.blobUrl); } catch {}
                target.blobUrl = undefined;
            }
            if (!target.iframe) {
                const iframe = document.createElement("iframe");
                iframe.title = title;
                iframe.name = "superfission-embed";
                iframe.referrerPolicy = "same-origin";
                iframe.allowFullscreen = true;
                iframe.allow = VIRTUAL_TAB_ALLOW;
                target.iframe = iframe;
                this.element("[data-stage]").append(iframe);
            } else {
                target.iframe.name = "superfission-embed";
                target.iframe.referrerPolicy = "same-origin";
                target.iframe.allowFullscreen = true;
                target.iframe.allow = VIRTUAL_TAB_ALLOW;
            }
            target.url = url;
            target.title = title;
            target.sfRoute = undefined;
            target.loading = true;
            target.failed = false;
            this.syncLoadError();
            const internalAttempt = target.attempt;
            const onInternalLoad: EventListener = () => {
                if (!this.current(signal) || !this.tabs.includes(target) || target.attempt !== internalAttempt || target.frame) return;
                let frameUrl: string | undefined;
                try {
                    frameUrl = target.iframe?.contentWindow?.location.href;
                    if (!frameUrl || frameUrl === "about:blank" || new URL(frameUrl).origin !== window.location.origin) return;
                } catch { return; }
                // Validate the loaded document really is the internal page we
                // asked for. A host 404 / SPA fallback / directory listing also
                // fires load; certifying it as success is what made sf:// pages
                // appear blank with no error and no way to retry.
                try {
                    const stripIndex = (value: string) => value.replace(/\/index\.(?:html?|svgz|svg\.gz|svg|xml|xhtml|xsl)$/i, "").replace(/\/$/, "");
                    const expectedPath = stripIndex(new URL(url).pathname);
                    const actualPath = stripIndex(new URL(frameUrl).pathname);
                    const doc = target.iframe?.contentDocument;
                    const bodyText = (doc?.body?.textContent ?? "").trim();
                    const looksLikeHostError = bodyText.startsWith("Couldn't find the requested file")
                        || (bodyText.length > 0 && bodyText.length <= 512 && /^(404|not found|page not found)/i.test(bodyText));
                    const hasAppContent = !!doc?.querySelector("#stylesheet, nebula-browser, sf-connection-settings, main, [class~='sf-fission-surface']");
                    if (actualPath !== expectedPath || looksLikeHostError || !hasAppContent) {
                        this.clearProxyLoadTimeout(target);
                        target.loading = false;
                        target.failed = true;
                        this.renderTabs();
                        this.syncLoadError();
                        if (this.active() === target) this.status(this.isJapanese()
                            ? "内部ページを読み込めませんでした。接続を確認して再試行してください。"
                            : "This internal page could not be loaded. Check your connection and retry.");
                        return;
                    }
                } catch {}
                this.clearProxyLoadTimeout(target);
                target.loading = false;
                target.failed = false;
                this.syncLoadError();
                this.syncFrame(target);
                void this.captureTabThumbnail(target);
                try { target.iframe?.contentWindow?.postMessage({ type: "superfission-embed" }, window.location.origin); } catch {}
                if (this.active() === target) this.status2("Page loaded. Use the address bar or saved pages to continue.", "ページを読み込みました。アドレスバーか保存ページから続行できます。");
            };
            target.frameLoadHandler = onInternalLoad;
            target.iframe.addEventListener("load", onInternalLoad, { signal });
            this.armProxyLoadTimeout(target, internalAttempt, signal);
            try { sessionStorage.setItem("superfission-embed", "1"); } catch {}
            target.iframe.src = this.firstPartySrc(url);
            this.pushNav(target, url);
            this.record(target);
            this.select(target.id);
        }

        private attachFrameKeyboard(tab: BrowserTab): void {
            try {
                const doc = tab.iframe?.contentDocument;
                if (!doc || this.frameKeyboardDocs.has(doc)) return;
                this.frameKeyboardDocs.add(doc);
                doc.addEventListener("keydown", (event) => {
                    // Only real user keypresses may drive workspace shortcuts;
                    // synthetic events dispatched by page scripts are ignored.
                    if (!(event as KeyboardEvent).isTrusted) return;
                    this.handleWorkspaceKeydown(event as KeyboardEvent);
                });
            } catch {}
        }

        private syncFrame(tab: BrowserTab): void {
            this.attachFrameKeyboard(tab);
            this.attachFrameContextMenu(tab);
            if (this.active() === tab) this.syncToolbarNav();
            if (!tab.frame) {
                if (!tab.iframe) return;
                try {
                    const frameHref = tab.iframe.contentWindow?.location.href;
                    let changed = false;
                    if (frameHref && frameHref !== "about:blank") {
                        const parsed = new URL(frameHref);
                        if (parsed.origin === window.location.origin) {
                            if (parsed.hash === "#nebula-embed") parsed.hash = "";
                            const clean = parsed.href;
                            if (clean !== tab.url && (this.firstPartyInternal(clean) || this.ownAppUrl(clean))) {
                                tab.url = clean;
                                this.reconcileNav(tab, clean);
                                tab.thumbnailUrl = undefined;
                                tab.thumbnailKey = undefined;
                                if (this.active() === tab) void this.captureTabThumbnail(tab);
                                tab.sfRoute = undefined;
                                changed = true;
                                if (this.active() === tab && document.activeElement !== this.element("[data-address]")) {
                                    this.element<HTMLInputElement>("[data-address]").value = this.sfDisplay(tab) ?? clean;
                                }
                            }
                        }
                    }
                    const title = tab.iframe.contentDocument?.title?.trim().slice(0, 200);
                    if (title && title !== tab.title && !tab.failed) {
                        tab.title = title;
                        tab.iframe.title = `${title} — Superfission`;
                        changed = true;
                    }
                    if (changed) {
                        this.renderTabs();
                        this.updateBookmark();
                        this.persist();
                        if (tab.extId !== undefined) {
                            this.broadcastTabsEvent({
                                name: "updated",
                                tabId: tab.extId,
                                changeInfo: { status: "complete", url: tab.url, title: tab.title },
                                tab: this.extensionTabInfo(tab, this.tabs.indexOf(tab)),
                            });
                        }
                    }
                } catch {
                    // Framed documents that are not readable keep their tab title.
                }
                return;
            }
            if (!tab.iframe) return;
            try {
                const location = new URL(tab.iframe.contentWindow!.location.href);
                if (location.origin !== window.location.origin || !location.pathname.startsWith(tab.frame.prefix)) return;
                const url = webUrl(tab.frame.controller.config.codec.decode(location.pathname.slice(tab.frame.prefix.length)) + location.search + location.hash);
                if (!url) return;
                const title = tab.iframe.contentDocument?.title?.trim().slice(0, 200) || new URL(url).hostname;
                if (url === tab.url && title === tab.title) return;
                const changedUrl = url !== tab.url;
                if (changedUrl) {
                    tab.sfRoute = undefined;
                    tab.agentRefs?.clear();
                    this.agentDescribes.clear();
                }
                tab.url = url;
                if (changedUrl) {
                    const hostKey = this.hostZoomKey(url);
                    if (hostKey && this.hostZoom) tab.zoom = this.hostZoom.get(hostKey);
                    this.reconcileNav(tab, url);
                    tab.thumbnailUrl = undefined;
                    tab.thumbnailKey = undefined;
                }
                tab.readerAvailable = this.readerHeuristic(tab.iframe.contentDocument);
                tab.readingMinutes = tab.readerAvailable
                    ? this.readingMinutesForDoc(tab.iframe.contentDocument)
                    : undefined;
                tab.title = title;
                tab.iframe.title = `${title} — proxied web page`;
                if (this.active() === tab && document.activeElement !== this.element("[data-address]")) {
                    this.element<HTMLInputElement>("[data-address]").value = this.sfDisplay(tab) ?? url;
                }
                this.renderTabs();
                if (this.active() === tab) this.updateSiteIcon(tab);
                this.updateBookmark();
                if (tab.extId !== undefined) {
                    this.broadcastTabsEvent({
                        name: "updated",
                        tabId: tab.extId,
                        changeInfo: { status: "complete", url: tab.url, title: tab.title },
                        tab: this.extensionTabInfo(tab, this.tabs.indexOf(tab)),
                    });
                }
                if (changedUrl) {
                    this.record(tab);
                    this.applyExtensionContentScripts(tab);
                    if (this.active() === tab) void this.captureTabThumbnail(tab);
                } else this.persist();
            } catch {
                // Cross-origin/error pages are not readable; keep the last verified address.
            }
        }

        // Agent tools only ever act on proxied (frame-backed) tabs. Internal
        // Superfission tabs also have iframes; reading/filling them through
        // the agent would expose first-party pages to the model. Model- or
        // page-supplied tab ids are ignored: the target tab is the one bound
        // at describe time (or the most recent proxied tab when no describe
        // binding exists).
        private agentTab(): BrowserTab | undefined {
            const active = this.active();
            if (active?.frame && active.iframe) return active;
            for (let index = this.tabs.length - 1; index >= 0; index--) {
                const tab = this.tabs[index];
                if (tab.frame && tab.iframe) return tab;
            }
            return undefined;
        }

        private agentHost(url: string): string {
            try { return new URL(url).hostname; } catch { return ""; }
        }

        private agentOrigin(url: string): string {
            try { return new URL(url).origin; } catch { return ""; }
        }

        private agentFieldInfo(el: Element): { tag: string; type?: string; sensitive: boolean } {
            const elAny = el as unknown as Record<string, unknown>;
            const tag = el.tagName.toLowerCase();
            const type = tag === "input" && typeof elAny.type === "string" && elAny.type ? elAny.type : undefined;
            let autocomplete: string | undefined;
            let name: string | undefined;
            try { autocomplete = el.getAttribute("autocomplete") ?? undefined; } catch {}
            if (typeof elAny.name === "string") name = elAny.name;
            const sensitive = isSensitiveField({ type, autocomplete, name, id: (el as HTMLElement).id });
            return { tag, type, sensitive };
        }

        private agentElementText(el: Element): string {
            const { sensitive } = this.agentFieldInfo(el);
            if (sensitive) return "[sensitive field]";
            const elAny = el as unknown as Record<string, unknown>;
            // Never serialize input values: they may hold credentials or
            // other secrets, and labels/placeholders identify the field.
            const raw = elAny.innerText || el.getAttribute("aria-label") || elAny.placeholder || el.textContent || "";
            return String(raw ?? "").trim().slice(0, 80);
        }

        private agentFingerprint(el: Element): string {
            const info = this.agentFieldInfo(el);
            return `${info.tag}|${info.type ?? ""}|${this.agentElementText(el)}`;
        }

        private agentTargetLabel(el: Element): string {
            const info = this.agentFieldInfo(el);
            const text = this.agentElementText(el);
            const bits = [info.tag];
            if (info.type) bits.push(info.type);
            if (text) bits.push(`"${text}"`);
            return bits.join(" ");
        }

        private resolveAgentRef(tab: BrowserTab | undefined, args: Record<string, unknown>): { ref: number; el: Element } | { error: string } {
            const refs = tab?.agentRefs;
            if (!refs?.size) return { error: "Unknown ref: no refs available. Call read_tab first." };
            const raw = args.ref;
            const ref = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
            const el = Number.isInteger(ref) ? refs.get(ref) : undefined;
            if (!el) return { error: "Unknown ref. Call read_tab again and use a current ref." };
            if (!el.isConnected) return { error: "That element is no longer on the page. Call read_tab again." };
            const expected = tab?.agentFingerprints?.get(ref);
            if (expected && expected !== this.agentFingerprint(el)) {
                return { error: "That element changed since it was read. Call read_tab again." };
            }
            return { ref, el };
        }

        private checkAgentBinding(callId: string, tab: BrowserTab): { error: string } | undefined {
            const binding = this.agentDescribes.get(callId);
            if (!binding) return undefined;
            if (binding.tabKey !== tab.id) return { error: "The tab changed since this action was approved. Nothing was done." };
            if (binding.origin && this.agentOrigin(tab.url) !== binding.origin) {
                return { error: "The page changed since this action was approved. Nothing was done." };
            }
            return undefined;
        }

        private dispatchAgentEvent(el: Element, type: string): void {
            try {
                const view = el.ownerDocument?.defaultView as (Window & { Event?: typeof Event }) | null | undefined;
                const EventCtor = view?.Event ?? Event;
                el.dispatchEvent(new EventCtor(type, { bubbles: true }));
                return;
            } catch {
                // Fall through to this realm's Event constructor.
            }
            try {
                el.dispatchEvent(new Event(type, { bubbles: true }));
            } catch {
                // Event dispatch is best-effort for cross-realm elements.
            }
        }

        private async executeAgentTool(
            call: { id: string; name: string; args: Record<string, unknown> },
            phase: 'describe' | 'execute'
        ): Promise<AgentExecutorResult> {
            try {
                const args = (call?.args ?? {}) as Record<string, unknown>;
                if (phase === 'describe') {
                    const tab = this.agentTab();
                    if (!tab) return { error: 'Open a web page tab first' };
                    const host = this.agentHost(tab.url);
                    const callName = call?.name ?? "";
                    let target: string | undefined;
                    let requiresApproval = callName === "navigate";
                    if (callName === "click" || callName === "fill") {
                        const resolved = this.resolveAgentRef(tab, args);
                        if ("error" in resolved) return { error: resolved.error };
                        target = this.agentTargetLabel(resolved.el);
                        const info = this.agentFieldInfo(resolved.el);
                        if (info.sensitive || isDestructiveText(target)) requiresApproval = true;
                        this.agentDescribes.set(String(call?.id ?? ""), {
                            tabKey: tab.id,
                            origin: this.agentOrigin(tab.url),
                            fingerprint: this.agentFingerprint(resolved.el),
                        });
                    } else {
                        this.agentDescribes.set(String(call?.id ?? ""), {
                            tabKey: tab.id,
                            origin: callName === "navigate" ? "" : this.agentOrigin(tab.url),
                        });
                        if (callName === "navigate") {
                            const dest = webUrl(args.url);
                            if (dest) target = this.agentHost(dest);
                        }
                    }
                    return { tabId: tab.id, url: tab.url, title: tab.title, host, target, requiresApproval };
                }
                const name = call?.name ?? "";
                if (name === "read_tab") {
                    const tab = this.agentTab();
                    if (!tab) return { error: 'Open a web page tab first' };
                    const bindingError = this.checkAgentBinding(String(call.id ?? ""), tab);
                    if (bindingError) return bindingError;
                    let doc: Document | null = null;
                    try {
                        doc = tab.iframe?.contentDocument ?? null;
                    } catch {
                        return { error: "The active tab could not be read (unreadable page)." };
                    }
                    if (!doc) return { error: "The active tab could not be read (unreadable page)." };
                    let candidates: Element[] = [];
                    try {
                        candidates = Array.from(doc.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[contenteditable]'));
                    } catch {
                        return { error: "The active tab could not be read (unreadable page)." };
                    }
                    const rectCounts = candidates.map((el) => {
                        try {
                            return el.getClientRects?.().length ?? 0;
                        } catch {
                            return 0;
                        }
                    });
                    const hasAnyRects = rectCounts.some((count) => count > 0);
                    const visible = candidates.filter((el, index) => {
                        if (hasAnyRects) return rectCounts[index] > 0;
                        if ((el as HTMLElement).hidden) return false;
                        try {
                            const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
                            if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")) return false;
                        } catch {}
                        return true;
                    });
                    const refs = new Map<number, Element>();
                    const fingerprints = new Map<number, string>();
                    const elements: Array<{ ref: number; tag: string; text: string; type?: string; href?: string }> = [];
                    for (const [index, el] of visible.slice(0, 80).entries()) {
                        const ref = index + 1;
                        refs.set(ref, el);
                        fingerprints.set(ref, this.agentFingerprint(el));
                        try {
                            el.setAttribute("data-sf-agent-ref", String(ref));
                        } catch {}
                        const elAny = el as unknown as Record<string, unknown>;
                        const tag = el.tagName.toLowerCase();
                        const entry: { ref: number; tag: string; text: string; type?: string; href?: string } = {
                            ref,
                            tag,
                            text: this.agentElementText(el),
                        };
                        if (tag === "input" && typeof elAny.type === "string" && elAny.type) entry.type = elAny.type;
                        if (tag === "a") {
                            const href = typeof elAny.href === "string" && elAny.href ? elAny.href : el.getAttribute("href") ?? "";
                            if (href) entry.href = href;
                        }
                        elements.push(entry);
                    }
                    tab.agentRefs = refs;
                    tab.agentFingerprints = fingerprints;
                    const body = doc.body as (HTMLElement & { innerText?: string }) | null;
                    const rawBodyText = typeof body?.innerText === "string" ? body.innerText : body?.textContent ?? "";
                    const title = doc.title?.trim() ? doc.title.trim() : tab.title;
                    const url = tab.url || doc.URL || doc.location?.href || "";
                    return {
                        tabId: tab.id,
                        url,
                        title,
                        output: { url, title, text: String(rawBodyText ?? "").trim().slice(0, 12000), elements },
                    };
                }
                if (name === "click") {
                    const tab = this.agentTab();
                    if (!tab) return { error: 'Open a web page tab first' };
                    const bindingError = this.checkAgentBinding(String(call.id ?? ""), tab);
                    if (bindingError) return bindingError;
                    const resolved = this.resolveAgentRef(tab, args);
                    if ("error" in resolved) return { error: resolved.error };
                    const clickFn = (resolved.el as unknown as Record<string, unknown>).click as (() => void) | undefined;
                    if (typeof clickFn !== "function") return { error: "That element is not clickable." };
                    (resolved.el as HTMLElement).focus?.();
                    clickFn.call(resolved.el);
                    await new Promise((resolve) => { setTimeout(resolve, 500); });
                    if (this.tabs.includes(tab)) {
                        try { this.syncFrame(tab); } catch {}
                    }
                    this.agentDescribes.delete(String(call.id ?? ""));
                    return {
                        tabId: tab.id,
                        url: tab.url,
                        title: tab.title,
                        output: { clicked: resolved.ref, url: tab.url, title: tab.title },
                    };
                }
                if (name === "fill") {
                    const tab = this.agentTab();
                    if (!tab) return { error: 'Open a web page tab first' };
                    const bindingError = this.checkAgentBinding(String(call.id ?? ""), tab);
                    if (bindingError) return bindingError;
                    const resolved = this.resolveAgentRef(tab, args);
                    if ("error" in resolved) return { error: resolved.error };
                    const el = resolved.el;
                    // Credential / card / OTP fields are refused outright,
                    // regardless of approval state.
                    if (this.agentFieldInfo(el).sensitive) {
                        return { error: "Refusing to fill a sensitive field (password, card, or one-time-code)." };
                    }
                    const elAny = el as unknown as Record<string, unknown> & HTMLElement;
                    const tag = el.tagName.toLowerCase();
                    const contentEditableAttr = el.getAttribute("contenteditable");
                    const isContentEditable = elAny.isContentEditable === true
                        || (contentEditableAttr !== null && contentEditableAttr !== "false");
                    const isInput = tag === "input";
                    const isTextarea = tag === "textarea";
                    if (!isInput && !isTextarea && !isContentEditable) {
                        return { error: "That element is not fillable. Expected an input, textarea, or contenteditable element." };
                    }
                    if (typeof args.value !== "string") {
                        return { error: "fill requires a string value." };
                    }
                    const value = args.value.slice(0, 5000);
                    try { elAny.focus?.(); } catch {}
                    if (isInput || isTextarea) {
                        const view = el.ownerDocument?.defaultView;
                        const proto = (isTextarea ? view?.HTMLTextAreaElement?.prototype : view?.HTMLInputElement?.prototype)
                            ?? (isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype);
                        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                        if (setter) setter.call(el, value);
                        else elAny.value = value;
                        this.dispatchAgentEvent(el, "input");
                        this.dispatchAgentEvent(el, "change");
                    } else {
                        const doc = el.ownerDocument as (Document & { execCommand?: (command: string, showUI?: boolean, value?: string) => boolean }) | null;
                        try {
                            const selection = doc?.defaultView?.getSelection?.();
                            if (doc && selection && typeof doc.createRange === "function"
                                && typeof selection.removeAllRanges === "function" && typeof selection.addRange === "function") {
                                const range = doc.createRange();
                                range.selectNodeContents(el);
                                selection.removeAllRanges();
                                selection.addRange(range);
                            }
                        } catch {}
                        let inserted = false;
                        try {
                            inserted = Boolean(doc && typeof doc.execCommand === "function" && doc.execCommand("insertText", false, value));
                        } catch {
                            inserted = false;
                        }
                        if (!inserted) (el as HTMLElement).textContent = value;
                        this.dispatchAgentEvent(el, "input");
                    }
                    this.agentDescribes.delete(String(call.id ?? ""));
                    return {
                        tabId: tab.id,
                        url: tab.url,
                        title: tab.title,
                        output: { filled: resolved.ref },
                    };
                }
                if (name === "scroll") {
                    const tab = this.agentTab();
                    if (!tab) return { error: 'Open a web page tab first' };
                    const bindingError = this.checkAgentBinding(String(call.id ?? ""), tab);
                    if (bindingError) return bindingError;
                    let win: Window | null = null;
                    try {
                        win = tab.iframe!.contentWindow;
                    } catch {
                        return { error: "The active tab could not be scrolled (unreadable page)." };
                    }
                    if (!win) return { error: "The active tab could not be scrolled (unreadable page)." };
                    const amountRaw = args.amount;
                    const amount = typeof amountRaw === "number" ? amountRaw
                        : typeof amountRaw === "string" && amountRaw.trim() !== "" ? Number(amountRaw) : 0;
                    const rawDelta = amount || win.innerHeight || 0;
                    const delta = Number.isFinite(rawDelta) ? Math.max(-20000, Math.min(20000, rawDelta)) : 0;
                    try {
                        if (typeof win.scrollBy === "function") win.scrollBy(0, delta);
                        else if (typeof win.scrollTo === "function") win.scrollTo(0, (win.scrollY || 0) + delta);
                    } catch {
                        try { win.scrollTo?.(0, (win.scrollY || 0) + delta); } catch {}
                    }
                    this.agentDescribes.delete(String(call.id ?? ""));
                    return {
                        tabId: tab.id,
                        url: tab.url,
                        title: tab.title,
                        output: { scrollY: win.scrollY },
                    };
                }
                if (name === "navigate") {
                    const tab = this.agentTab();
                    if (!tab) return { error: 'Open a web page tab first' };
                    const bindingError = this.checkAgentBinding(String(call.id ?? ""), tab);
                    if (bindingError) return bindingError;
                    const url = webUrl(args.url);
                    if (!url) return { error: "Invalid URL. Use an HTTP or HTTPS address." };
                    // Agent navigation must stay out of the app itself.
                    let parsed: URL | null = null;
                    try { parsed = new URL(url); } catch { parsed = null; }
                    if (!parsed || parsed.origin === window.location.origin) {
                        return { error: "Refusing to navigate to an internal Superfission address." };
                    }
                    if (isPrivateAgentHost(parsed.hostname)) {
                        return { error: "Refusing to navigate to a private or local address." };
                    }
                    this.agentDescribes.delete(String(call.id ?? ""));
                    void this.navigate(url, tab);
                    return {
                        tabId: tab.id,
                        url,
                        title: tab.title,
                        output: { navigating: url },
                    };
                }
                return { error: `Unknown tool. Supported tools: read_tab, click, fill, scroll, navigate.` };
            } catch {
                // Never echo raw exception text (may contain URLs/values).
                return { error: "Agent tool failed." };
            }
        }

        private async startExtensionHost(signal: AbortSignal): Promise<void> {
            try {
                const { ExtensionHost } = await import("./extensions/host");
                if (!this.current(signal)) return;
                const host = new ExtensionHost({
                    queryTabs: async (info: ExtensionTabQueryInfo): Promise<ChromeTabLike[]> => this.extensionQueryTabs(info ?? {}),
                    createTab: async (props: ExtensionTabCreateProps): Promise<ChromeTabLike | undefined> => this.extensionCreateTab(props ?? {}),
                    updateTab: async (id: number, props: ExtensionTabUpdateProps): Promise<ChromeTabLike | undefined> => this.extensionUpdateTab(id, props ?? {}),
                    queryTabGroups: async (info: ExtensionTabGroupQueryInfo): Promise<ChromeTabGroupLike[]> => this.extensionQueryTabGroups(info ?? {}),
                    getTabGroup: async (id: number): Promise<ChromeTabGroupLike> => this.extensionGetTabGroup(id),
                    updateTabGroup: async (id: number, props: ExtensionTabGroupUpdateProps): Promise<ChromeTabGroupLike> => this.extensionUpdateTabGroup(id, props ?? {}),
                    moveTabGroup: async (id: number, props: ExtensionTabGroupMoveProps): Promise<ChromeTabGroupLike> => this.extensionMoveTabGroup(id, props ?? {}),
                    getRecentlyClosedTabs: async (maxResults?: number): Promise<Array<{ lastModified: number; tab: ChromeTabLike }>> => this.extensionRecentlyClosed(maxResults),
                    restoreClosedTab: async (sessionId: string): Promise<ChromeTabLike> => this.extensionRestoreClosed(sessionId),
                    detectLanguageInTab: async (tabId?: number) => this.detectLanguageInTab(tabId),
                    removeTab: async (id: number): Promise<void> => { this.extensionRemoveTab(id); },
                    openPopup: (extId: string): void => { void this.extensionOpenPopup(extId); },
                    openOptionsPage: (extId: string): void => { void this.openExtensionOptions(extId); },
                    openSidePanel: (extId: string, tabId?: number): void => { void this.extensionOpenSidePanel(extId, tabId); },
                    confirmPermissions: async (extId: string, permissions: string[], hostPatterns: string[]): Promise<boolean> =>
                        this.extensionConfirmPermissions(extId, permissions, hostPatterns),
                    uiLocale: /(?:^|\/)jp(?:\/|$)/.test(window.location.pathname) ? "ja" : "en",
                    executeInTab: async (tabId: number, code: string, frameId?: number, world?: string): Promise<unknown> =>
                        this.extensionExecuteInTab(tabId, code, frameId, world),
                    onNetworkRulesChanged: (snapshot: { version: 1; rules: unknown[] }): void => {
                        try {
                            navigator.serviceWorker?.controller?.postMessage({
                                type: "superfission:dnr-sync",
                                snapshot,
                            });
                        } catch {}
                    },
                    onWebRequestSync: (info: { armedEvents: string[]; prefilterHosts: string[] }): void => {
                        try {
                            navigator.serviceWorker?.controller?.postMessage({
                                type: "superfission:webrequest-sync",
                                armedEvents: info.armedEvents,
                                prefilterHosts: info.prefilterHosts,
                            });
                        } catch {}
                    },
                    debuggerTargetForTab: (tabId: number): CdpTargetAdapter | null =>
                        this.debuggerAdapterForTab(tabId),
                    transferMediaStream: async (tabId: number, kind: string, port: MessagePort): Promise<void> =>
                        this.buildAndTransferMediaStream(tabId, kind, port),
                    deliverToTabFrame: (tabId: number, frameId: number, message: unknown): void => {
                        try {
                            const resolved = this.extensionTabById(tabId);
                            const frames = resolved ? this.enumerateFrames(resolved.tab) : [];
                            frames[frameId ?? 0]?.window?.postMessage(message, window.location.origin);
                        } catch {}
                    },
                    nativeHostRegistry: (): unknown => this.toolkitNativeHosts,
                    insertCssInTab: async (tabId: number, css: string[], frameId?: number, origin?: string): Promise<void> =>
                        this.extensionInsertCssInTab(tabId, css, frameId, origin),
                    removeCssInTab: async (tabId: number, css: string[], frameId?: number): Promise<void> =>
                        this.extensionRemoveCssInTab(tabId, css, frameId),
                    sendMessageToTab: async (tabId: number, message: unknown, frameId?: number, extId?: string): Promise<unknown> =>
                        this.extensionSendMessageToTab(tabId, message, frameId, extId),
                    reloadTab: (tabId: number): void => {
                        const resolved = this.extensionTabById(tabId);
                        if (!resolved) return;
                        try {
                            if (resolved.tab.frame) resolved.tab.frame.reload();
                            else resolved.tab.iframe?.contentWindow?.location.reload();
                        } catch {}
                    },
                    showNotification: (extId: string, details: { id: string; title: string; message: string; iconUrl?: string }): void => {
                        this.showExtensionNotification(extId, details);
                    },
                    listTabFrames: (tabId: number): Array<{ frameId: number; url: string; parentFrameId: number }> => {
                        const resolved = this.extensionTabById(tabId);
                        if (!resolved) return [];
                        return this.enumerateFrames(resolved.tab).map((frame, index) => ({
                            frameId: index,
                            url: frame.url,
                            parentFrameId: index === 0 ? -1 : 0,
                        }));
                    },
                } as ConstructorParameters<typeof ExtensionHost>[0]);
                if (!this.current(signal)) {
                    try { host.dispose(); } catch {}
                    return;
                }
                this.extensionHost = host as ExtensionHostLike;
                // Content-script chrome.* calls arrive as window messages
                // from proxied tab documents (any descendant frame) and from
                // registered popup/options windows; route them to the host,
                // which validates the sender.
                window.addEventListener("message", (event) => {
                    this.handleExtensionMessage(event, host as ExtensionHostLike);
                }, { signal });
                // Service-worker network bridge: the SW evaluates DNR rules
                // locally, but live chrome.webRequest blocking listeners
                // run in extension workers, so the SW asks this client to
                // dispatch the event through the host. It also says hello
                // after (re)activation so we re-sync rules/arming state.
                navigator.serviceWorker?.addEventListener("message", (event) => {
                    const data = event.data as { type?: unknown; event?: unknown; details?: unknown } | null;
                    if (!data || typeof data !== "object") return;
                    if (data.type === "superfission:dnr-hello") {
                        try { host.syncNetworkToServiceWorker?.(); } catch {}
                        return;
                    }
                    if (data.type === "superfission:webrequest-notify") {
                        try {
                            host.fireWebRequestEvent?.(
                                String(data.event ?? ""),
                                data.details as never,
                            );
                        } catch {}
                        return;
                    }
                    if (data.type !== "superfission:webrequest-query") return;
                    const port = event.ports?.[0];
                    if (!port) return;
                    void (async () => {
                        let decision: unknown = null;
                        try {
                            decision = host.handleLiveWebRequest
                                ? await host.handleLiveWebRequest(data.details as never, String(data.event ?? ""))
                                : null;
                        } catch {
                            decision = null;
                        }
                        try { port.postMessage({ decision }); } catch {}
                        try { port.close(); } catch {}
                    })();
                }, { signal });
                await host.start();
                if (!this.current(signal)) return;
                this.extensionHostReady = true;
                // Flush navigations that queued content scripts during boot,
                // then apply to every current proxied tab frame.
                const pending = [...this.pendingExtensionTabs];
                this.pendingExtensionTabs.clear();
                const toApply = new Set<BrowserTab>([
                    ...pending,
                    ...this.tabs.filter((tab) => tab.frame && tab.iframe),
                ]);
                for (const tab of toApply) {
                    if (this.tabs.includes(tab)) this.applyExtensionContentScripts(tab);
                }
                await this.renderExtensionToolbarButtons();
                if (!this.current(signal)) return;
                // Deep links: ?popup=<extId> / ?options=<extId> open after the
                // host is ready.
                const params = new URLSearchParams(window.location.search);
                const popupExtId = params.get("popup");
                if (popupExtId) void this.extensionOpenPopup(popupExtId);
                const optionsExtId = params.get("options");
                if (optionsExtId) void this.openExtensionOptions(optionsExtId);
            } catch {
                // A missing or unavailable extension runtime must not break browsing.
                this.extensionHostReady = false;
            }
        }

        private handleExtensionMessage(event: MessageEvent, host: ExtensionHostLike): void {
            try {
                if (!event.isTrusted) return;
                const data = event.data as { ns?: unknown; extId?: unknown; type?: unknown; kind?: unknown; id?: unknown; responseFor?: unknown; payload?: unknown; ok?: unknown; error?: unknown } | null;
                if (!data || typeof data !== "object") return;
                // tabs.sendMessage replies from content scripts correlate here.
                if (data.kind === "reply") {
                    const key = String(data.responseFor ?? data.id ?? "");
                    const pending = this.pendingTabMessages.get(key);
                    if (pending && event.source === pending.sourceWin) {
                        this.pendingTabMessages.delete(key);
                        clearTimeout(pending.timer);
                        if (data.ok === false || (data.error && typeof data.error === "string")) {
                            pending.reject(new Error(data.error as string));
                        } else {
                            pending.resolve(data.payload);
                        }
                        return;
                    }
                }
                // Workspace-level messages from the embedded extensions page.
                if (data.type === "superfission-open-popup" || data.type === "superfission-open-options") {
                    if (event.origin !== window.location.origin) return;
                    if (typeof data.extId !== "string" || !data.extId) return;
                    if (data.type === "superfission-open-popup") void this.extensionOpenPopup(data.extId);
                    else void this.openExtensionOptions(data.extId);
                    return;
                }
                if (data.ns !== "superfission-ext" || typeof data.extId !== "string") return;
                const sourceWin = event.source as Window | null;
                if (!sourceWin) return;
                // (b) Registered popup/options windows first: sandboxed srcdoc
                // frames have origin "null" and are not tab frames.
                const registeredExtId = this.popupFrames.get(sourceWin) ?? this.sidePanelFrames.get(sourceWin);
                if (registeredExtId) {
                    if (event.origin !== "null" && event.origin !== window.location.origin) return;
                    if (data.extId !== registeredExtId) return;
                    void host.handleExtMessage?.(data, (reply) => {
                        try { sourceWin.postMessage(reply, "*"); } catch {}
                    }, null, { fallbackExtId: registeredExtId, fromRegisteredFrame: true });
                    return;
                }
                // (a) Any tab iframe or descendant frame of one.
                if (event.origin !== window.location.origin) return;
                const seen = new Set<Window>();
                let hit: { tab: BrowserTab; url: string; frameId: number; document: Document | null } | undefined;
                for (const tab of this.tabs) {
                    for (const [frameIndex, frame] of this.enumerateFrames(tab).entries()) {
                        if (!frame.window || seen.has(frame.window)) continue;
                        seen.add(frame.window);
                        if (frame.window === sourceWin) {
                            hit = { tab, url: frame.url, frameId: frameIndex, document: frame.document };
                            break;
                        }
                    }
                    if (hit) break;
                }
                if (!hit?.tab.iframe) return;
                try {
                    host.registerExtFrame?.(data.extId, sourceWin, "tab", hit.tab.extId);
                } catch {}
                void host.handleExtMessage?.(data, (reply) => {
                    try { sourceWin.postMessage(reply, window.location.origin); } catch {}
                }, hit.document ?? undefined, {
                    senderHint: { tabId: hit.tab.extId, url: hit.url, frameId: hit.frameId },
                });
            } catch {
                // Message routing failures must not break browsing.
            }
        }

        private async extensionSendMessageToTab(tabId: number, message: unknown, frameId?: number, extId?: string): Promise<unknown> {
            const resolved = this.extensionTabById(tabId);
            if (!resolved) throw new Error(`No tab with id: ${tabId}.`);
            const frames = this.enumerateFrames(resolved.tab);
            const frame = frames[frameId ?? 0];
            const win = frame?.window;
            if (!win) throw new Error("Receiving end does not exist.");
            const id = `sf-tabmsg-${++this.tabMessageCounter}`;
            return new Promise<unknown>((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.pendingTabMessages.delete(id);
                    reject(new Error("Receiving end does not exist."));
                }, 10000);
                this.pendingTabMessages.set(id, { resolve, reject, sourceWin: win, timer });
                try {
                    win.postMessage({
                        ns: "superfission-ext",
                        extId: extId ?? "",
                        kind: "runtime-message",
                        id,
                        payload: { message, sender: { id: extId ?? "" } },
                    }, window.location.origin);
                } catch {
                    this.pendingTabMessages.delete(id);
                    clearTimeout(timer);
                    reject(new Error("Receiving end does not exist."));
                }
            });
        }

        private extensionTabInfo(tab: BrowserTab, index: number): ChromeTabLike {
            const active = tab.id === this.activeId;
            return {
                id: tab.extId ?? index + 1,
                windowId: 1,
                index,
                url: tab.url,
                title: tab.title,
                active,
                selected: active,
                pinned: tab.pinned ?? false,
                mutedInfo: { muted: tab.muted ?? false },
                groupId: this.extensionGroupId(tab),
                discarded: tab.discarded ?? false,
                status: tab.discarded ? "unloaded" : tab.loading ? "loading" : tab.failed ? "error" : "complete",
            };
        }

        private extensionTabGroups(): ChromeTabGroupLike[] {
            const byKey = new Map<string, BrowserTab[]>();
            for (const tab of this.tabs) {
                const key = this.tabGroupKey(tab);
                if (!key) continue;
                const members = byKey.get(key) ?? [];
                members.push(tab);
                byKey.set(key, members);
            }
            const groups: Array<{ group: ChromeTabGroupLike; firstIndex: number }> = [];
            for (const [key, members] of byKey) {
                const rep = members[0];
                groups.push({
                    firstIndex: this.tabs.indexOf(rep),
                    group: {
                        id: this.extensionGroupId(rep),
                        windowId: 1,
                        title: rep.groupName ?? "",
                        color: rep.groupColor ?? "grey",
                        collapsed: this.collapsedTabGroups.has(key),
                    },
                });
            }
            groups.sort((a, b) => a.firstIndex - b.firstIndex);
            return groups.map((item) => item.group);
        }

        private extensionGroupByExtId(id: number): { key: string; members: BrowserTab[]; group: ChromeTabGroupLike } | undefined {
            for (const group of this.extensionTabGroups()) {
                if (group.id !== id) continue;
                const rep = this.tabs.find((tab) => this.extensionGroupId(tab) === id);
                if (!rep) return undefined;
                const key = this.tabGroupKey(rep);
                if (!key) return undefined;
                return { key, members: this.tabGroupMembers(key), group };
            }
            return undefined;
        }

        private extensionQueryTabGroups(info: ExtensionTabGroupQueryInfo): ChromeTabGroupLike[] {
            let groups = this.extensionTabGroups();
            if (info.windowId !== undefined && info.windowId !== 1) return [];
            if (typeof info.color === "string") groups = groups.filter((group) => group.color === info.color);
            if (typeof info.collapsed === "boolean") groups = groups.filter((group) => group.collapsed === info.collapsed);
            if (typeof info.title === "string") {
                const needle = info.title.toLocaleLowerCase();
                groups = groups.filter((group) => group.title.toLocaleLowerCase().includes(needle));
            }
            return groups;
        }

        private extensionGetTabGroup(id: number): ChromeTabGroupLike {
            const found = this.extensionGroupByExtId(id);
            if (!found) throw new Error(`No tab group with id: ${id}.`);
            return found.group;
        }

        private extensionUpdateTabGroup(id: number, props: ExtensionTabGroupUpdateProps): ChromeTabGroupLike {
            const found = this.extensionGroupByExtId(id);
            if (!found) throw new Error(`No tab group with id: ${id}.`);
            const groupBefore = this.captureTabGroupStates();
            this.tabGroupEventSuppression++;
            try {
            const rep = found.members[0];
            if (typeof props?.title === "string") {
                this.renameTabGroup(rep.id, props.title);
            }
            if (typeof props?.color === "string") {
                const colorMap: Record<string, string> = { grey: "blue", pink: "purple", orange: "red" };
                const wanted = colorMap[props.color] ?? props.color;
                if (TAB_GROUP_COLORS.has(wanted as TabGroupColor)) {
                    const current = this.extensionGroupByExtId(id);
                    if (current) this.setTabGroup(current.members[0].id, wanted);
                }
            }
            if (typeof props?.collapsed === "boolean") {
                const current = this.extensionGroupByExtId(id);
                const currentTab = current?.members[0] ?? rep;
                const key = this.tabGroupKey(currentTab);
                if (key) {
                    // toggleTabGroup would move activation when collapsing the
                    // active tab's group; for an API update just flip state.
                    if (props.collapsed) this.collapsedTabGroups.add(key);
                    else this.collapsedTabGroups.delete(key);
                    this.saveCollapsedTabGroups();
                    this.renderTabs();
                }
            }
            } finally {
                this.tabGroupEventSuppression--;
            }
            this.emitTabGroupDiff(groupBefore);
            return this.extensionGetTabGroup(id);
        }

        private extensionMoveTabGroup(id: number, props: ExtensionTabGroupMoveProps): ChromeTabGroupLike {
            const found = this.extensionGroupByExtId(id);
            if (!found) throw new Error(`No tab group with id: ${id}.`);
            if (props?.windowId !== undefined && props.windowId !== 1 && props.windowId !== -2) {
                throw new Error(`No window with id: ${props.windowId}.`);
            }
            const rawIndex = Number(props?.index);
            if (!Number.isFinite(rawIndex)) throw new Error("Missing index for tabGroups.move");
            const members = [...found.members];
            const beforeIndices = new Map(members.map((member) => [member.id, this.tabs.indexOf(member)]));
            const beforeOrder = this.tabs.map((tab) => tab.id);
            const boundary = this.pinnedCount();
            for (const member of [...members].sort((a, b) => this.tabs.indexOf(b) - this.tabs.indexOf(a))) {
                const at = this.tabs.indexOf(member);
                if (at >= 0) this.tabs.splice(at, 1);
            }
            const insertPos = rawIndex < 0
                ? this.tabs.length
                : Math.max(boundary, Math.min(this.tabs.length, Math.trunc(rawIndex)));
            this.tabs.splice(insertPos, 0, ...members);
            const orderChanged = beforeOrder.some((tabId, i) => this.tabs[i]?.id !== tabId);
            this.renderTabs();
            this.persist();
            if (orderChanged) {
                for (const member of members) {
                    const toIndex = this.tabs.indexOf(member);
                    const fromIndex = beforeIndices.get(member.id) ?? toIndex;
                    if (toIndex !== fromIndex && member.extId !== undefined) {
                        this.broadcastTabsEvent({
                            name: "moved",
                            tabId: member.extId,
                            moveInfo: { windowId: 1, fromIndex, toIndex },
                        });
                    }
                }
                const group = this.extensionTabGroups().find((item) => item.id === id);
                if (group) this.broadcastTabGroupsEvent({ name: "moved", group: { ...group } });
            }
            return this.extensionGetTabGroup(id);
        }

        private extensionRecentlyClosed(maxResults?: number): Array<{ lastModified: number; tab: ChromeTabLike }> {
            const limit = typeof maxResults === "number" && Number.isFinite(maxResults)
                ? Math.max(1, Math.min(25, Math.trunc(maxResults)))
                : 25;
            return [...this.closedTabs].reverse().slice(0, limit).map((entry, index) => {
                const fakeTab = {
                    id: entry.id,
                    url: entry.url,
                    title: entry.title,
                    pinned: entry.pinned,
                    muted: entry.muted,
                    groupColor: entry.groupColor,
                    groupName: entry.groupName,
                    zoom: entry.zoom,
                    attempt: 0,
                } as BrowserTab;
                return { lastModified: entry.closedAt ?? 0, tab: this.extensionTabInfo(fakeTab, index) };
            });
        }

        private extensionRestoreClosed(sessionId: string): ChromeTabLike {
            const entry = this.closedTabs.find((item) => item.id === String(sessionId));
            if (!entry) throw new Error(`No session with id: ${sessionId}`);
            this.closedTabs = this.closedTabs.filter((item) => item.id !== entry.id);
            const created = this.reopenClosedEntry(entry);
            if (!created) {
                this.closedTabs.push(entry);
                this.persistClosedTabs();
                throw new Error("Maximum tabs exceeded.");
            }
            this.persistClosedTabs();
            return this.extensionTabInfo(created, this.tabs.indexOf(created));
        }

        private extensionTabById(id: number | string): { tab: BrowserTab; index: number } | undefined {
            const numeric = typeof id === "string" ? Number(id) : id;
            if (!Number.isInteger(numeric)) return undefined;
            const index = this.tabs.findIndex((tab) => tab.extId === numeric);
            if (index < 0) return undefined;
            return { tab: this.tabs[index], index };
        }

        private subFrameUrl(tab: BrowserTab, el: HTMLIFrameElement, win: Window): string {
            let src = "";
            try { src = el.getAttribute("src") ?? ""; } catch {}
            try {
                const location = new URL(win.location.href);
                const prefix = tab.frame?.prefix;
                if (prefix && location.origin === window.location.origin && location.pathname.startsWith(prefix)) {
                    try {
                        const decoded = tab.frame!.controller.config.codec.decode(location.pathname.slice(prefix.length)) + location.search + location.hash;
                        return webUrl(decoded) ?? decoded;
                    } catch {}
                }
                if (location.href) return location.href;
            } catch {}
            if (src) {
                const prefix = tab.frame?.prefix;
                if (prefix && src.includes(prefix)) {
                    try {
                        const resolved = new URL(src, window.location.href);
                        const decoded = tab.frame!.controller.config.codec.decode(resolved.pathname.slice(prefix.length)) + resolved.search + resolved.hash;
                        return webUrl(decoded) ?? decoded;
                    } catch {}
                }
                return src;
            }
            return "";
        }

        private unproxyFrameUrl(tab: BrowserTab, raw: string | null | undefined, frameWin: Window | null): string | null {
            if (!raw) return null;
            try {
                const resolved = new URL(raw, frameWin?.location.href ?? window.location.href);
                const prefix = tab.frame?.prefix;
                if (prefix && resolved.origin === window.location.origin && resolved.pathname.startsWith(prefix)) {
                    try {
                        const decoded = tab.frame!.controller.config.codec.decode(resolved.pathname.slice(prefix.length)) + resolved.search + resolved.hash;
                        return webUrl(decoded);
                    } catch { return null; }
                }
                if (/^[a-z][a-z\d+.-]*:/i.test(raw) && !/^https?:/i.test(raw)) return null;
                if (raw.startsWith("#")) return null;
                return webUrl(new URL(raw, tab.url || window.location.href).href);
            } catch {
                return null;
            }
        }

        private attachFrameContextMenu(tab: BrowserTab): void {
            try {
                const doc = tab.iframe?.contentDocument;
                if (!doc || this.frameContextDocs.has(doc)) return;
                this.frameContextDocs.add(doc);
                doc.addEventListener("pointerdown", () => {
                    this.closePageContextMenu();
                }, true);
                doc.addEventListener("pointerdown", (event) => {
                    const ev = event as MouseEvent;
                    if (!this.gesturesEnabled || ev.button !== 2 || !ev.isTrusted) return;
                    this.gesturePoints = [{ x: ev.clientX, y: ev.clientY }];
                }, true);
                doc.addEventListener("pointermove", (event) => {
                    const ev = event as MouseEvent;
                    if (this.gesturePoints && ev.buttons === 2) this.gesturePoints.push({ x: ev.clientX, y: ev.clientY });
                }, true);
                doc.addEventListener("pointerup", (event) => {
                    const ev = event as MouseEvent;
                    if (!this.gesturePoints || ev.button !== 2 || !ev.isTrusted) return;
                    const points = this.gesturePoints;
                    this.gesturePoints = null;
                    const resolved = resolveGesture(points, this.toolkitGestureBindings);
                    if (resolved.sequence) {
                        this.gestureSuppressContextMenuAt = Date.now();
                        ev.preventDefault();
                        this.executeGestureAction(resolved.binding?.action ?? "", resolved.sequence);
                    }
                }, true);
                doc.addEventListener("pointerdown", (event) => {
                    const ev = event as MouseEvent;
                    if (!this.devtoolsOpen || !this.devtoolsPickerActive || !ev.isTrusted) return;
                    const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
                    const el = (path[0] ?? ev.target) as Element | null;
                    if (!el || typeof el.closest !== "function") return;
                    ev.preventDefault();
                    ev.stopPropagation();
                    this.devtoolsPickerActive = false;
                    this.selectDevtoolsElement(el);
                }, true);
                try { this.hookDevtoolsFrame(tab); } catch {}
                try { this.hookOpenerBridge(tab); } catch {}
                try { this.installStorageAccessForTab(tab); } catch {}
                doc.addEventListener("contextmenu", (event) => {
                    const ev = event as MouseEvent;
                    if (Date.now() - this.gestureSuppressContextMenuAt < 800) {
                        ev.preventDefault();
                        return;
                    }
                    if (!ev.isTrusted || ev.defaultPrevented) return;
                    if (!tab.frame || !tab.iframe) return;
                    const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
                    const el = (path[0] ?? ev.target) as Element | null;
                    if (!el || typeof el.closest !== "function") return;
                    if ((el as HTMLElement).isContentEditable || el.closest("input, textarea, select")) return;
                    const frameWin = doc.defaultView;
                    let linkUrl: string | null = null;
                    let linkProxyUrl: string | null = null;
                    let downloadName: string | undefined;
                    const anchor = el.closest<HTMLAnchorElement>("a[href], area[href]");
                    if (anchor) {
                        linkProxyUrl = anchor.href || anchor.getAttribute("href");
                        linkUrl = this.unproxyFrameUrl(tab, linkProxyUrl, frameWin);
                        downloadName = anchor.getAttribute("download") ?? undefined;
                    }
                    let imageUrl: string | null = null;
                    let imageProxyUrl: string | null = null;
                    const img = el.closest<HTMLImageElement>("img")
                        ?? (el.closest<HTMLInputElement>('input[type="image"]') ? el.closest<HTMLInputElement>('input[type="image"]') as unknown as HTMLImageElement : null);
                    if (img) {
                        const srcsetFirst = (img.getAttribute?.("srcset") ?? "").split(",")[0]?.trim().split(/\s+/)[0];
                        imageProxyUrl = (img as HTMLImageElement).currentSrc || (img as HTMLImageElement).src || srcsetFirst || img.getAttribute?.("src");
                        imageUrl = this.unproxyFrameUrl(tab, imageProxyUrl, frameWin);
                    }
                    let selectionText: string | undefined;
                    try {
                        const selected = frameWin?.getSelection?.()?.toString() ?? "";
                        selectionText = selected.trim() ? selected : undefined;
                    } catch {}
                    const rect = tab.iframe.getBoundingClientRect();
                    const opened = this.openPageContextMenu(tab, rect.left + ev.clientX, rect.top + ev.clientY, {
                        linkUrl,
                        imageUrl,
                        linkProxyUrl: linkUrl ? linkProxyUrl : null,
                        imageProxyUrl: imageUrl ? imageProxyUrl : null,
                        downloadName,
                        selectionText,
                    });
                    if (opened) {
                        ev.preventDefault();
                        ev.stopPropagation();
                    }
                }, true);
            } catch {}
        }

        // Top frame (index 0) plus recursive same-origin subframes in
        // breadth-first document order; cross-origin frames are skipped.
        private enumerateFrames(tab: BrowserTab): ExtensionFrameInfo[] {
            const frames: ExtensionFrameInfo[] = [];
            if (!tab.iframe) return frames;
            let topWin: Window | null = null;
            let topDoc: Document | null = null;
            try { topWin = tab.iframe.contentWindow; } catch { topWin = null; }
            try { topDoc = tab.iframe.contentDocument; } catch { topDoc = null; }
            if (!topWin) return frames;
            frames.push({
                window: topWin,
                document: topDoc,
                url: tab.url,
                frameWindow: topWin,
                frameDocument: topDoc,
            });
            const visited = new Set<Window>([topWin]);
            const walk = (doc: Document | null): void => {
                if (!doc) return;
                let subframes: NodeListOf<HTMLIFrameElement>;
                try {
                    subframes = doc.querySelectorAll<HTMLIFrameElement>("iframe");
                } catch {
                    return;
                }
                for (const el of Array.from(subframes)) {
                    let win: Window | null = null;
                    let childDoc: Document | null = null;
                    try { win = el.contentWindow; } catch { win = null; }
                    if (!win || visited.has(win)) continue;
                    visited.add(win);
                    try { childDoc = el.contentDocument; } catch { childDoc = null; }
                    if (!childDoc) continue;
                    frames.push({
                        window: win,
                        document: childDoc,
                        url: this.subFrameUrl(tab, el, win),
                        frameWindow: win,
                        frameDocument: childDoc,
                    });
                    walk(childDoc);
                }
            };
            walk(topDoc);
            return frames;
        }

        private extensionPatternMatches(value: string, pattern: string, caseInsensitive: boolean): boolean {
            if (!pattern.includes("*")) {
                return caseInsensitive ? value.toLocaleLowerCase() === pattern.toLocaleLowerCase() : value === pattern;
            }
            const source = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
            return new RegExp(`^${source}$`, caseInsensitive ? "i" : "").test(value);
        }

        private async loadMatchPattern(): Promise<((pattern: string, url: string) => boolean) | undefined> {
            if (this.matchPatternFn) return this.matchPatternFn;
            try {
                const mod = await import("./extensions/matchPattern");
                if (typeof mod.matchPattern === "function") {
                    this.matchPatternFn = mod.matchPattern;
                    return this.matchPatternFn;
                }
            } catch {
                // Fall back to the local glob matcher below.
            }
            return undefined;
        }

        private async extensionQueryTabs(info: ExtensionTabQueryInfo): Promise<ChromeTabLike[]> {
            const query = info ?? {};
            // tabs.get() shortcut: only when id is the sole query key.
            if (query.id !== undefined && Object.keys(query).length === 1) {
                const found = this.extensionTabById(query.id);
                return found ? [this.extensionTabInfo(found.tab, found.index)] : [];
            }
            if (query.currentWindow === false) return [];
            if (typeof query.windowId === "number" && query.windowId !== 1) return [];
            let tabs = this.tabs.map((tab, index) => this.extensionTabInfo(tab, index));
            if (query.id !== undefined) {
                const numeric = typeof query.id === "string" ? Number(query.id) : query.id;
                tabs = tabs.filter((tab) => tab.id === numeric);
            }
            if (typeof query.active === "boolean") tabs = tabs.filter((tab) => tab.active === query.active);
            if (typeof query.highlighted === "boolean") tabs = tabs.filter((tab) => tab.active === query.highlighted);
            if (typeof query.selected === "boolean") tabs = tabs.filter((tab) => tab.active === query.selected);
            if (query.lastFocusedWindow === true) tabs = tabs.filter((tab) => tab.active);
            if (typeof query.pinned === "boolean") tabs = tabs.filter((tab) => tab.pinned === query.pinned);
            if (typeof query.muted === "boolean") tabs = tabs.filter((tab) => (tab.mutedInfo?.muted ?? false) === query.muted);
            if (typeof query.discarded === "boolean") tabs = tabs.filter((tab) => tab.discarded === query.discarded);
            if (typeof query.index === "number") tabs = tabs.filter((tab) => tab.index === query.index);
            if (typeof query.status === "string" && query.status) tabs = tabs.filter((tab) => tab.status === query.status);
            if (typeof query.title === "string" && query.title) {
                const titlePattern = query.title as string;
                tabs = tabs.filter((tab) => titlePattern.includes("*")
                    ? this.extensionPatternMatches(tab.title, titlePattern, true)
                    : tab.title.toLocaleLowerCase().includes(titlePattern.toLocaleLowerCase()));
            }
            if (query.url !== undefined) {
                const patterns = (Array.isArray(query.url) ? query.url : [query.url])
                    .filter((pattern): pattern is string => typeof pattern === "string");
                const matcher = await this.loadMatchPattern();
                tabs = tabs.filter((tab) => patterns.some((pattern) => {
                    if (matcher) {
                        try { return matcher(pattern, tab.url); } catch { return false; }
                    }
                    return this.extensionPatternMatches(tab.url, pattern, false);
                }));
            }
            return tabs;
        }

        private extensionValidateUrl(url: unknown): string | undefined {
            if (url === undefined || url === null || url === "") return undefined;
            if (typeof url !== "string") throw new Error(`Invalid url: ${String(url)}`);
            if (url === "about:blank") return url;
            if (!webUrl(url)) throw new Error(`Invalid url: ${url}`);
            return url;
        }

        private async extensionCreateTab(props: ExtensionTabCreateProps): Promise<ChromeTabLike | undefined> {
            if (!this.isConnected) return undefined;
            if (this.tabs.length >= MAX_TABS) throw new Error("Maximum tabs exceeded.");
            const rawUrl = this.extensionValidateUrl(props?.url);
            const discarded = props?.discarded === true;
            const aboutBlank = rawUrl === "about:blank";
            const previousId = this.activeId;
            const tab = this.newTab(props?.index, {
                pinned: props?.pinned === true,
                discarded,
                url: discarded ? (rawUrl ?? "") : aboutBlank ? "about:blank" : "",
            });
            if (!tab) throw new Error("Maximum tabs exceeded.");
            if (!discarded && !aboutBlank && rawUrl) {
                await this.navigate(rawUrl, tab);
            }
            if (props?.active === false && previousId && this.tabs.some((item) => item.id === previousId)) {
                this.select(previousId);
            }
            return this.extensionTabInfo(tab, this.tabs.indexOf(tab));
        }

        private async extensionUpdateTab(id: number, props: ExtensionTabUpdateProps): Promise<ChromeTabLike | undefined> {
            const found = this.extensionTabById(id);
            if (!found) throw new Error(`No tab with id: ${id}.`);
            if (!this.isConnected) return undefined;
            if (typeof props?.pinned === "boolean" && props.pinned !== Boolean(found.tab.pinned)) {
                this.togglePinTab(found.tab.id);
            }
            const groupBeforeForUpdate = typeof props?.groupId === "number" && Number.isFinite(props.groupId)
                ? this.captureTabGroupStates() : undefined;
            if (typeof props?.groupId === "number" && Number.isFinite(props.groupId)) {
                if (props.groupId === -1) {
                    if (found.tab.groupColor) {
                        found.tab.groupColor = undefined;
                        found.tab.groupName = undefined;
                        this.renderTabs();
                        this.broadcastTabGroupUpdate([found.tab]);
                    }
                } else {
                    const target = this.extensionGroupByExtId(props.groupId);
                    if (!target) throw new Error(`No tab group with id: ${props.groupId}.`);
                    if (!found.tab.pinned) {
                        const rep = target.members[0];
                        found.tab.groupColor = rep.groupColor;
                        found.tab.groupName = rep.groupName;
                        this.renderTabs();
                        this.broadcastTabGroupUpdate([found.tab]);
                    }
                }
            }
            if (groupBeforeForUpdate) this.emitTabGroupDiff(groupBeforeForUpdate);
            if (typeof props?.muted === "boolean" && props.muted !== Boolean(found.tab.muted)) {
                this.toggleMuteTab(found.tab.id);
            }
            const rawUrl = props?.url !== undefined ? this.extensionValidateUrl(props.url) : undefined;
            if (props?.discarded === true) {
                this.discardTab(found.tab.id);
            } else if (props?.discarded === false && found.tab.discarded) {
                found.tab.discarded = false;
                if (!rawUrl && (props?.active || this.activeId === found.tab.id)
                    && !found.tab.iframe && !found.tab.panel && found.tab.url) {
                    void this.navigate(this.sfDisplay(found.tab) ?? found.tab.url, found.tab, { skipOmnibox: true });
                }
            }
            if (props?.active) this.select(found.tab.id);
            if (rawUrl === "about:blank") {
                found.tab.url = "about:blank";
                found.tab.loading = false;
                this.renderTabs();
            } else if (rawUrl && !found.tab.discarded) {
                await this.navigate(rawUrl, found.tab);
            } else if (rawUrl && found.tab.discarded) {
                found.tab.url = rawUrl;
            }
            return this.extensionTabInfo(found.tab, this.tabs.indexOf(found.tab));
        }

        private extensionRemoveTab(id: number): void {
            if (!this.isConnected) return;
            const found = this.extensionTabById(id);
            if (!found) return;
            this.dispose(found.tab);
            this.tabs.splice(found.index, 1);
            if (!this.tabs.length) this.newTab();
            else this.select(this.active() ? this.activeId : this.tabs[Math.min(found.index, this.tabs.length - 1)].id);
            this.persist();
        }

        private closeExtensionPopup(): void {
            const hadPopup = !!this.extensionPopup || this.popupFrames.size > 0;
            this.extensionPopupGeneration++;
            this.extensionPopupExtId = "";
            // Unregister popup and embedded-options frames hosted in the panel.
            for (const win of [...this.popupFrames.keys()]) {
                try { this.extensionHost?.unregisterExtFrame?.(win); } catch {}
            }
            this.popupFrames.clear();
            try {
                this.extensionPopupAbort?.abort();
            } catch {
                // Listener teardown is best-effort.
            }
            this.extensionPopupAbort = undefined;
            try {
                this.extensionPopup?.remove();
            } catch {
                // Panel teardown is best-effort.
            }
            this.extensionPopup = undefined;
            if (hadPopup) void this.renderExtensionToolbarButtons();
        }

        private async registerPanelFrame(
            panel: HTMLElement,
            extId: string,
            kind: "popup" | "options" | "sidePanel",
            opts?: { frames?: Map<Window, string>; isCurrent?: () => boolean },
        ): Promise<void> {
            const frames = opts?.frames ?? this.popupFrames;
            for (let attempt = 0; attempt < 5; attempt++) {
                try {
                    const current = opts?.isCurrent ? opts.isCurrent() : this.extensionPopup === panel;
                    if (!panel.isConnected || !current) return;
                    const iframe = panel.querySelector<HTMLIFrameElement>("iframe");
                    let win: Window | null = null;
                    try { win = iframe?.contentWindow ?? null; } catch { win = null; }
                    if (win) {
                        if (!frames.has(win)) frames.set(win, extId);
                        try { this.extensionHost?.registerExtFrame?.(extId, win, kind); } catch {}
                        return;
                    }
                } catch {}
                await new Promise((resolve) => { setTimeout(resolve, 100); });
            }
        }

        private ensureExtensionPopupPanel(): HTMLElement {
            const existing = this.extensionPopup;
            if (existing?.isConnected) return existing;
            if (existing) {
                try { existing.remove(); } catch {}
                this.extensionPopup = undefined;
            }
            const panel = document.createElement("div");
            panel.className = "workspace-ext-popup";
            panel.setAttribute("role", "dialog");
            panel.setAttribute("aria-label", "Extension popup");
            const close = document.createElement("button");
            close.type = "button";
            close.className = "workspace-ext-popup-close";
            close.dataset.action = "close-extension-popup";
            const closePopupLabel = this.isJapanese() ? "拡張機能のポップアップを閉じる" : "Close extension popup";
            close.setAttribute("aria-label", closePopupLabel);
            close.title = closePopupLabel;
            close.append(this.icon("m6 6 12 12M6 18 18 6"));
            close.addEventListener("click", () => {
                try { this.closeExtensionPopup(); } catch {}
            });
            const body = document.createElement("div");
            body.className = "workspace-ext-popup-body";
            panel.append(close, body);
            const toolbar = this.querySelector<HTMLElement>(".workspace-toolbar");
            (toolbar ?? this).append(panel);
            this.extensionPopup = panel;
            try { this.extensionPopupAbort?.abort(); } catch {}
            const controller = new AbortController();
            this.extensionPopupAbort = controller;
            const signal = controller.signal;
            window.addEventListener("click", (event) => {
                try {
                    const target = event.target as Node | null;
                    if (target && panel.contains(target)) return;
                    this.closeExtensionPopup();
                } catch {
                    try { this.closeExtensionPopup(); } catch {}
                }
            }, { signal, capture: true });
            window.addEventListener("keydown", (event) => {
                if (event.key === "Escape") {
                    try { this.closeExtensionPopup(); } catch {}
                }
            }, { signal });
            return panel;
        }

        private extensionPopupFallback(message: string): void {
            try {
                this.status(message);
            } catch {
                // Status is best-effort; the fallback navigation below still runs.
            }
            try {
                void this.navigate("sf://extensions");
            } catch {
                try { this.status(message); } catch {}
            }
        }

        private async extensionOpenPopup(extId: string, popupOverride?: string): Promise<void> {
            let panel: HTMLElement | undefined;
            let generation = -1;
            try {
                if (!this.isConnected) return;
                const id = typeof extId === "string" ? extId.trim() : String(extId ?? "").trim();
                if (id && this.extensionPopup && this.extensionPopupExtId === id) {
                    this.closeExtensionPopup();
                    return;
                }
                if (this.extensionPopup) this.closeExtensionPopup();
                this.closeExtensionSidePanel();
                if (!id) {
                    this.extensionPopupFallback("Extension popup is unavailable. Opening Extensions.");
                    return;
                }
                generation = ++this.extensionPopupGeneration;
                panel = this.ensureExtensionPopupPanel();
                this.extensionPopupExtId = id;
                const body = panel.querySelector<HTMLElement>(".workspace-ext-popup-body") ?? panel;
                try { panel.setAttribute("aria-busy", "true"); } catch {}
                let rendered = false;
                let popupTitle = "";
                try {
                    const [{ renderExtensionPopup }, { getExtension }] = await Promise.all([
                        import("./extensions/popup"),
                        import("./extensions/store"),
                    ]);
                    if (generation !== this.extensionPopupGeneration || this.extensionPopup !== panel || !this.isConnected) return;
                    const ext = typeof getExtension === "function" ? await getExtension(id) : null;
                    if (generation !== this.extensionPopupGeneration || this.extensionPopup !== panel || !this.isConnected) return;
                    if (ext) {
                        const candidate = ext as {
                            name?: unknown;
                            manifest?: { name?: unknown; action?: { default_title?: unknown } };
                        };
                        const title = candidate.manifest?.action?.default_title ?? candidate.name ?? candidate.manifest?.name;
                        if (typeof title === "string" && title.trim()) popupTitle = title;
                        if (popupOverride) {
                            // popup.ts honors opts.popupOverride over the manifest.
                            rendered = await (renderExtensionPopup as unknown as (
                                c: HTMLElement, e: unknown, opts?: Record<string, unknown>,
                            ) => Promise<boolean>)(body, ext, { popupOverride });
                        } else {
                            rendered = await renderExtensionPopup(body, ext);
                        }
                    }
                } catch {
                    rendered = false;
                }
                if (generation !== this.extensionPopupGeneration || this.extensionPopup !== panel || !this.isConnected) return;
                try { panel.removeAttribute("aria-busy"); } catch {}
                if (!rendered) {
                    this.closeExtensionPopup();
                    this.extensionPopupFallback("Extension popup is unavailable. Opening Extensions.");
                    return;
                }
                if (popupTitle) {
                    try { panel.setAttribute("aria-label", popupTitle); } catch {}
                }
                void this.registerPanelFrame(panel, id, "popup");
            } catch {
                try {
                    if ((panel && this.extensionPopup === panel) || (generation >= 0 && generation === this.extensionPopupGeneration && this.extensionPopup)) {
                        this.closeExtensionPopup();
                    }
                    this.extensionPopupFallback("Extension popup is unavailable and could not be opened. Opening Extensions.");
                } catch {
                    // Popup failures must not affect browsing.
                }
            }
        }

        private ensureExtensionSidePanel(): HTMLElement {
            const existing = this.extensionSidePanel;
            if (existing?.isConnected) return existing;
            if (existing) {
                try { existing.remove(); } catch {}
                this.extensionSidePanel = undefined;
            }
            const panel = document.createElement("div");
            panel.className = "workspace-ext-sidepanel";
            panel.setAttribute("data-extension-sidepanel", "");
            panel.setAttribute("role", "complementary");
            panel.setAttribute("aria-label", "Extension side panel");
            const header = document.createElement("div");
            header.className = "workspace-ext-sidepanel-header";
            const title = document.createElement("span");
            title.className = "workspace-ext-sidepanel-title";
            const close = document.createElement("button");
            close.type = "button";
            close.className = "workspace-icon-button";
            close.dataset.action = "close-extension-sidepanel";
            const closeLabel = this.isJapanese() ? "サイドパネルを閉じる" : "Close side panel";
            close.setAttribute("aria-label", closeLabel);
            close.title = closeLabel;
            close.append(this.icon("m6 6 12 12M6 18 18 6"));
            close.addEventListener("click", () => {
                try { this.closeExtensionSidePanel(); } catch {}
            });
            header.append(title, close);
            const body = document.createElement("div");
            body.className = "workspace-ext-sidepanel-body";
            panel.append(header, body);
            this.element("[data-stage]").append(panel);
            this.extensionSidePanel = panel;
            return panel;
        }

        private closeExtensionSidePanel(): void {
            this.extensionSidePanelGeneration++;
            this.extensionSidePanelExtId = "";
            this.extensionSidePanelTabId = undefined;
            this.extensionSidePanelPath = "";
            for (const win of [...this.sidePanelFrames.keys()]) {
                try { this.extensionHost?.unregisterExtFrame?.(win); } catch {}
            }
            this.sidePanelFrames.clear();
            try { this.extensionSidePanel?.remove(); } catch {}
            this.extensionSidePanel = undefined;
            try { this.element("[data-stage]").classList.remove("is-ext-sidepanel-docked"); } catch {}
        }

        private syncExtensionSidePanelVisibility(active: BrowserTab | undefined = this.active()): void {
            const panel = this.extensionSidePanel;
            const stage = this.querySelector<HTMLElement>("[data-stage]");
            if (!panel || !stage) {
                try { stage?.classList.remove("is-ext-sidepanel-docked"); } catch {}
                return;
            }
            let show = active?.panelKind !== "ai" && active?.panelKind !== "connection";
            if (show && this.extensionSidePanelExtId) {
                let fx: { path?: string | null; enabled?: boolean } | null | undefined;
                try { fx = this.extensionHost?.extensionSidePanelFor?.(this.extensionSidePanelExtId, active?.extId); } catch {}
                if (fx) {
                    if (fx.enabled === false || !fx.path) show = false;
                    else if (fx.path !== this.extensionSidePanelPath) {
                        void this.extensionOpenSidePanel(this.extensionSidePanelExtId, active?.extId, true);
                        return;
                    }
                }
            }
            panel.hidden = !show;
            stage.classList.toggle("is-ext-sidepanel-docked", show);
        }

        private async extensionOpenSidePanel(extId: string, tabId?: number, force = false): Promise<void> {
            let panel: HTMLElement | undefined;
            let generation = -1;
            try {
                if (!this.isConnected) return;
                const id = typeof extId === "string" ? extId.trim() : String(extId ?? "").trim();
                if (!id) {
                    this.status2("Extension side panel is unavailable.", "拡張機能のサイドパネルを利用できません。");
                    return;
                }
                let target = this.active();
                if (tabId !== undefined) {
                    const found = this.extensionTabById(tabId);
                    if (!found) {
                        this.status2("Extension side panel is unavailable for that tab.", "そのタブでは拡張機能のサイドパネルを利用できません。");
                        return;
                    }
                    target = found.tab;
                    if (target !== this.active()) this.select(target.id);
                }
                const targetExtId = target?.extId;
                if (!force && this.extensionSidePanel && this.extensionSidePanelExtId === id
                    && this.extensionSidePanelTabId === targetExtId) {
                    this.closeExtensionSidePanel();
                    return;
                }
                let fx: { path?: string | null; enabled?: boolean } | null | undefined;
                try { fx = this.extensionHost?.extensionSidePanelFor?.(id, targetExtId); } catch {}
                if (fx && fx.enabled === false) {
                    this.status2("The extension side panel is not enabled for this tab.", "このタブでは拡張機能のサイドパネルが有効になっていません。");
                    return;
                }
                let path = fx?.path ?? undefined;
                this.closeExtensionPopup();
                this.setLensDocked(false);
                if (this.splitSecondaryId) this.closeSplit();
                generation = ++this.extensionSidePanelGeneration;
                panel = this.ensureExtensionSidePanel();
                this.extensionSidePanelExtId = id;
                this.extensionSidePanelTabId = targetExtId;
                this.extensionSidePanelPath = path ?? "";
                const titleEl = panel.querySelector<HTMLElement>(".workspace-ext-sidepanel-title");
                if (titleEl) titleEl.textContent = this.extensionDisplayName(id);
                try { panel.setAttribute("aria-busy", "true"); } catch {}
                const body = panel.querySelector<HTMLElement>(".workspace-ext-sidepanel-body") ?? panel;
                let rendered = false;
                let extName = "";
                try {
                    const [{ renderExtensionPopup }, { getExtension }] = await Promise.all([
                        import("./extensions/popup"),
                        import("./extensions/store"),
                    ]);
                    if (generation !== this.extensionSidePanelGeneration || this.extensionSidePanel !== panel || !this.isConnected) return;
                    const ext = typeof getExtension === "function" ? await getExtension(id) : null;
                    if (generation !== this.extensionSidePanelGeneration || this.extensionSidePanel !== panel || !this.isConnected) return;
                    if (!ext) {
                        this.closeExtensionSidePanel();
                        this.status2("This extension has no side panel.", "この拡張機能にサイドパネルはありません。");
                        return;
                    }
                    extName = this.extensionDisplayName(id, ext);
                    if (titleEl) titleEl.textContent = extName;
                    if (!path) {
                        const candidate = (ext as { manifest?: { side_panel?: { default_path?: unknown } } }).manifest?.side_panel?.default_path;
                        if (typeof candidate === "string" && candidate.trim()) path = candidate.trim();
                    }
                    if (!path) {
                        this.closeExtensionSidePanel();
                        this.status2("This extension has no side panel.", "この拡張機能にサイドパネルはありません。");
                        return;
                    }
                    this.extensionSidePanelPath = path;
                    rendered = await (renderExtensionPopup as unknown as (
                        c: HTMLElement, e: unknown, opts?: Record<string, unknown>,
                    ) => Promise<boolean>)(body, ext, { popupOverride: path });
                } catch {
                    rendered = false;
                }
                if (generation !== this.extensionSidePanelGeneration || this.extensionSidePanel !== panel || !this.isConnected) return;
                try { panel.removeAttribute("aria-busy"); } catch {}
                if (!rendered) {
                    this.closeExtensionSidePanel();
                    this.status2("Extension side panel is unavailable.", "拡張機能のサイドパネルを利用できません。");
                    return;
                }
                try { panel.setAttribute("aria-label", `${extName || id} side panel`); } catch {}
                this.syncExtensionSidePanelVisibility();
                void this.registerPanelFrame(panel, id, "sidePanel", {
                    frames: this.sidePanelFrames,
                    isCurrent: () => this.extensionSidePanel === panel && this.extensionSidePanelGeneration === generation,
                });
            } catch {
                try {
                    if ((panel && this.extensionSidePanel === panel) || (generation >= 0 && generation === this.extensionSidePanelGeneration && this.extensionSidePanel)) {
                        this.closeExtensionSidePanel();
                    }
                    this.status2("Extension side panel is unavailable.", "拡張機能のサイドパネルを利用できません。");
                } catch {}
            }
        }

        private extensionDisplayName(extId: string, candidate?: unknown): string {
            const record = (candidate ?? {}) as {
                name?: unknown;
                manifest?: { name?: unknown; action?: { default_title?: unknown } };
            };
            const raw = record.manifest?.action?.default_title ?? record.name ?? record.manifest?.name;
            if (typeof raw === "string" && raw.trim() && !/^__MSG_.*__$/.test(raw.trim())) return raw.trim();
            return extId;
        }

        private async extensionConfirmPermissions(
            extId: string,
            permissions: string[],
            hostPatterns: string[],
        ): Promise<boolean> {
            let name = this.extensionNames.get(extId) ?? extId;
            if (!this.extensionNames.has(extId)) {
                try {
                    const { getExtension } = await import("./extensions/store");
                    const ext = typeof getExtension === "function" ? await getExtension(extId) : null;
                    if (ext) name = this.extensionDisplayName(extId, ext);
                } catch {}
            }
            const requested = [
                ...(Array.isArray(permissions) ? permissions.map((entry) => String(entry)) : []),
                ...(Array.isArray(hostPatterns) && hostPatterns.length
                    ? [`host access: ${hostPatterns.map((entry) => String(entry)).join(", ")}`]
                    : []),
            ];
            try {
                return window.confirm(`"${name}" wants additional permissions: ${requested.join(", ")}. Allow?`);
            } catch {
                return false;
            }
        }

        private showExtensionNotification(
            extId: string,
            details: { id: string; title: string; message: string; iconUrl?: string },
        ): void {
            const label = details.title && details.message
                ? `${details.title}: ${details.message}`
                : details.title || details.message || "Extension notification";
            try {
                const Notif = (window as unknown as { Notification?: typeof Notification }).Notification;
                if (typeof Notif === "function") {
                    if (Notif.permission === "granted") {
                        const n = new Notif(details.title || "Extension", {
                            body: details.message || "",
                            icon: details.iconUrl,
                        });
                        n.onclick = () => {
                            try { (this.extensionHost as any)?.dispatchNotificationEvent?.(extId, "clicked", details.id); } catch {}
                        };
                        n.onclose = () => {
                            try { (this.extensionHost as any)?.dispatchNotificationEvent?.(extId, "closed", details.id, { byUser: true }); } catch {}
                        };
                        return;
                    }
                    if (Notif.permission === "default" && typeof Notif.requestPermission === "function") {
                        void Notif.requestPermission().catch(() => {});
                    }
                }
            } catch {}
            this.status(label);
        }

        private async renderExtensionToolbarButtons(): Promise<void> {
            try {
                if (!this.isConnected) return;
                const slot = this.querySelector<HTMLElement>("[data-ext-actions]");
                if (!slot) return;
                let records: unknown[] | undefined;
                const hostAny = this.extensionHost as unknown as {
                    listExtensions?: () => Promise<unknown[]>;
                    extensions?: () => Promise<unknown[]>;
                    actionStateFor?: (extId: string, tabId?: number) => {
                        title?: string; badgeText?: string; enabled?: boolean; isPageAction?: boolean; shown?: boolean;
                    };
                } | undefined;
                if (hostAny && typeof hostAny.listExtensions === "function") {
                    records = await hostAny.listExtensions();
                } else if (hostAny && typeof hostAny.extensions === "function") {
                    records = await hostAny.extensions();
                } else {
                    const { listExtensions } = await import("./extensions/store");
                    records = await listExtensions();
                }
                if (!this.isConnected || this.querySelector("[data-ext-actions]") !== slot) return;
                const activeTabExtId = this.active()?.extId;
                const fragment = document.createDocumentFragment();
                for (const record of Array.isArray(records) ? records : []) {
                    const ext = (record ?? {}) as {
                        id?: unknown; extId?: unknown; enabled?: unknown;
                    };
                    const extId = typeof ext.id === "string" && ext.id ? ext.id
                        : typeof ext.extId === "string" && ext.extId ? ext.extId : "";
                    if (!extId || ext.enabled === false) continue;
                    const state = typeof hostAny?.actionStateFor === "function"
                        ? hostAny.actionStateFor(extId, activeTabExtId)
                        : undefined;
                    const name = (state?.title && state.title.trim()) || this.extensionDisplayName(extId, record);
                    this.extensionNames.set(extId, name);
                    const letterSource = name.replace(/^__MSG_/i, "").replace(/__$/, "").trim();
                    const button = document.createElement("button");
                    button.type = "button";
                    button.className = "workspace-icon-button workspace-ext-action";
                    button.dataset.action = "extension-action";
                    button.dataset.extId = extId;
                    const badge = state?.badgeText ? ` [${state.badgeText}]` : "";
                    button.title = `${name}${badge}`;
                    button.setAttribute("aria-label", `${name}${badge}`);
                    button.textContent = state?.badgeText
                        ? `${(letterSource.slice(0, 1) || "?").toLocaleUpperCase()}·${state.badgeText.slice(0, 4)}`
                        : (letterSource.slice(0, 1) || "?").toLocaleUpperCase();
                    if (state?.enabled === false || (state?.isPageAction && state?.shown === false)) {
                        button.disabled = true;
                        button.style.opacity = "0.45";
                    }
                    fragment.append(button);
                }
                slot.replaceChildren(fragment);
            } catch {
                // Toolbar buttons are best-effort; the extensions page remains.
            }
        }

        private handleExtensionToolbarAction(extId: string): void {
            if (!extId) return;
            const activeTab = this.active();
            // Chrome: openPanelOnActionClick wins over popup and onClicked.
            try {
                const fx = this.extensionHost?.extensionSidePanelFor?.(extId, activeTab?.extId);
                if (fx?.path && fx.enabled !== false
                    && this.extensionHost?.extensionSidePanelOpenOnActionClick?.(extId)) {
                    void this.extensionOpenSidePanel(extId, activeTab?.extId);
                    return;
                }
            } catch {}
            let popupPath: string | undefined | null;
            try {
                popupPath = this.extensionHost?.extensionActionPopupFor?.(extId, activeTab?.extId);
            } catch {
                popupPath = undefined;
            }
            if (popupPath) {
                void this.extensionOpenPopup(extId, typeof popupPath === "string" ? popupPath : undefined);
                return;
            }
            try {
                if (typeof this.extensionHost?.dispatchActionClicked === "function") {
                    const info = activeTab
                        ? this.extensionTabInfo(activeTab, this.tabs.indexOf(activeTab))
                        : undefined;
                    this.extensionHost.dispatchActionClicked(extId, info);
                    return;
                }
            } catch {}
            // Older hosts without dispatch: fall back to rendering the popup.
            void this.extensionOpenPopup(extId);
        }

        private async handleExtReloadMessage(extId?: string): Promise<void> {
            try {
                const hostAny = this.extensionHost as unknown as Record<string, unknown> | undefined;
                const reloadFn = hostAny && typeof hostAny.reload === "function"
                    ? hostAny.reload as (id?: string) => unknown : undefined;
                if (reloadFn) {
                    if (extId) {
                        await reloadFn.call(hostAny, extId);
                    } else {
                        // The landed host reload() is per-extension; an un-scoped
                        // reload request reloads every listed extension.
                        let ids: string[] = [];
                        try {
                            let records: unknown;
                            if (typeof hostAny?.listExtensions === "function") {
                                records = await (hostAny.listExtensions as () => unknown).call(hostAny);
                            } else if (typeof hostAny?.extensions === "function") {
                                records = await (hostAny.extensions as () => unknown).call(hostAny);
                            } else {
                                const store = await import("./extensions/store");
                                records = await store.listExtensions();
                            }
                            if (Array.isArray(records)) {
                                ids = records.flatMap((record) => {
                                    if (!record || typeof record !== "object") return [];
                                    const entry = record as Record<string, unknown>;
                                    const id = [entry.id, entry.extId].find(
                                        (value): value is string => typeof value === "string" && !!value,
                                    );
                                    return id && entry.enabled !== false ? [id] : [];
                                });
                            }
                        } catch {}
                        if (ids.length) {
                            for (const id of ids) {
                                try { await reloadFn.call(hostAny, id); } catch {}
                            }
                        } else {
                            // Spec-shaped fallback for hosts whose reload()
                            // takes no argument (the landed host no-ops).
                            try { await reloadFn.call(hostAny, undefined); } catch {}
                        }
                    }
                }
            } catch {} finally {
                try { await this.renderExtensionToolbarButtons(); } catch {}
            }
        }

        private tabBySourceWindow(source: Window | null): BrowserTab | undefined {
            if (!source) return undefined;
            for (const tab of this.tabs) {
                try {
                    if (tab.iframe?.contentWindow === source) return tab;
                    for (const frame of this.enumerateFrames(tab)) {
                        if (frame.window === source) return tab;
                    }
                } catch {}
            }
            return undefined;
        }

        private async tryOmniboxKeyword(
            input: string,
            target: BrowserTab,
            depth: number,
            opts?: { inPlace?: boolean; depth?: number; skipOmnibox?: boolean },
        ): Promise<boolean> {
            try {
                const hostAny = this.extensionHost as unknown as Record<string, unknown> | undefined;
                if (!hostAny) return false;
                let keywords: unknown;
                if (typeof hostAny.omniboxKeywords === "function") {
                    keywords = (hostAny.omniboxKeywords as () => unknown).call(hostAny);
                } else if (typeof hostAny.listOmniboxKeywords === "function") {
                    keywords = (hostAny.listOmniboxKeywords as () => unknown).call(hostAny);
                } else if (Array.isArray(hostAny.omniboxKeywords)) {
                    keywords = hostAny.omniboxKeywords;
                } else return false;
                const list = await keywords;
                if (!Array.isArray(list)) return false;
                const trimmed = input.trim();
                if (!trimmed) return false;
                const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
                if (!match) return false;
                const first = match[1].toLowerCase();
                // Hosts report keywords either as plain strings or as
                // { extId, keyword } records (the landed host does latter).
                const found = list.flatMap((entry) => {
                    if (typeof entry === "string") return entry.trim() ? [{ keyword: entry.trim(), extId: undefined as string | undefined }] : [];
                    if (!entry || typeof entry !== "object") return [];
                    const record = entry as Record<string, unknown>;
                    const keyword = [record.keyword, record.name, record.text]
                        .find((value): value is string => typeof value === "string" && !!value.trim());
                    if (!keyword) return [];
                    const extId = [record.extId, record.extensionId, record.id]
                        .find((value): value is string => typeof value === "string" && !!value);
                    return [{ keyword: keyword.trim(), extId }];
                }).find((entry) => entry.keyword.toLowerCase() === first);
                if (!found) return false;
                const canonical = found.keyword;
                const rest = (match[2] ?? "").trim();
                try {
                    const dispatchEntered = hostAny.dispatchOmniboxEntered;
                    if (typeof dispatchEntered === "function") {
                        const result = (dispatchEntered as (...args: unknown[]) => unknown).call(
                            hostAny, canonical, rest, this.extensionTabInfo(target, this.tabs.indexOf(target)),
                        );
                        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
                            await Promise.resolve(result as PromiseLike<unknown>).catch(() => {});
                        }
                    } else if (typeof hostAny.dispatchOmnibox === "function" && found.extId) {
                        const result = (hostAny.dispatchOmnibox as (...args: unknown[]) => unknown).call(
                            hostAny, found.extId, "onInputEntered", rest, "currentTab",
                        );
                        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
                            await Promise.resolve(result as PromiseLike<unknown>).catch(() => {});
                        }
                    }
                } catch {}
                if (rest) {
                    await this.navigate(rest, target, { ...opts, depth: depth + 1, skipOmnibox: true });
                } else {
                    this.status(`Entered ${canonical} mode. Type to search.`);
                }
                return true;
            } catch {
                return false;
            }
        }

        private shortcutMatchesEvent(shortcut: string, event: KeyboardEvent): boolean {
            try {
                const parts = shortcut.split("+").map((part) => part.trim()).filter(Boolean);
                if (!parts.length || parts.length > 6) return false;
                let needCtrl = false;
                let needMacCtrl = false;
                let needAlt = false;
                let needShift = false;
                let needMeta = false;
                for (const mod of parts.slice(0, -1)) {
                    const name = mod.toLowerCase();
                    if (name === "ctrl" || name === "control") needCtrl = true;
                    else if (name === "macctrl") needMacCtrl = true;
                    else if (name === "alt" || name === "option") needAlt = true;
                    else if (name === "shift") needShift = true;
                    else if (name === "meta" || name === "command" || name === "cmd" || name === "super" || name === "win") needMeta = true;
                    else return false;
                }
                if (needCtrl && !event.ctrlKey) return false;
                if (needMacCtrl && !(event.ctrlKey || event.metaKey)) return false;
                if (needAlt && !event.altKey) return false;
                if (needShift && !event.shiftKey) return false;
                if (needMeta && !event.metaKey) return false;
                if (!needCtrl && !needMacCtrl && event.ctrlKey) return false;
                if (!needMeta && !needMacCtrl && event.metaKey) return false;
                if (!needAlt && event.altKey) return false;
                const token = parts[parts.length - 1].toLowerCase();
                const rawKey = event.key ?? "";
                if (token === "space") return rawKey === " " || rawKey.toLowerCase() === "spacebar" || rawKey.toLowerCase() === "space";
                if (token === "plus") return rawKey === "+";
                return rawKey.toLowerCase() === token;
            } catch {
                return false;
            }
        }

        private dispatchExtensionCommand(extId: string, name: string): void {
            try {
                if (!extId || !name) return;
                if (name === "_execute_action" || name === "_execute_browser_action") {
                    this.handleExtensionToolbarAction(extId);
                    return;
                }
                const hostAny = this.extensionHost as unknown as Record<string, unknown> | undefined;
                const dispatch = hostAny?.dispatchCommand;
                if (typeof dispatch !== "function") return;
                const activeTab = this.active();
                const info = activeTab ? this.extensionTabInfo(activeTab, this.tabs.indexOf(activeTab)) : undefined;
                const result = (dispatch as (...args: unknown[]) => unknown).call(hostAny, extId, name, info);
                if (result && typeof (result as PromiseLike<unknown>).then === "function") {
                    void Promise.resolve(result as PromiseLike<unknown>).catch(() => {});
                }
            } catch {}
        }

        private tryExtensionCommandShortcut(event: KeyboardEvent): boolean {
            try {
                if (!this.extensionHostReady || !this.extensionHost) return false;
                const hostAny = this.extensionHost as unknown as Record<string, unknown>;
                const listFn = [hostAny.extensionCommands, hostAny.listExtensionCommands, hostAny.listCommands, hostAny.getExtensionCommands]
                    .find((fn) => typeof fn === "function") as ((() => unknown) | undefined);
                if (!listFn) return false;
                const handle = (list: unknown): boolean => {
                    try {
                        if (!Array.isArray(list)) return false;
                        for (const entry of list) {
                            if (!entry || typeof entry !== "object") continue;
                            const record = entry as Record<string, unknown>;
                            const extId = [record.extId, record.extensionId, record.id]
                                .find((value): value is string => typeof value === "string" && !!value);
                            const name = [record.name, record.command, record.commandName]
                                .find((value): value is string => typeof value === "string" && !!value);
                            const shortcut = [record.shortcut, record.keyBinding, record.keybinding, record.keys]
                                .find((value): value is string => typeof value === "string" && !!value);
                            if (!extId || !name || !shortcut) continue;
                            if (this.shortcutMatchesEvent(shortcut, event)) {
                                this.dispatchExtensionCommand(extId, name);
                                return true;
                            }
                        }
                        return false;
                    } catch {
                        return false;
                    }
                };
                const result = listFn.call(hostAny);
                if (Array.isArray(result)) return handle(result);
                if (result && typeof (result as PromiseLike<unknown>).then === "function") {
                    void Promise.resolve(result as PromiseLike<unknown>).then((list) => { try { handle(list); } catch {} }).catch(() => {});
                    return false;
                }
                return false;
            } catch {
                return false;
            }
        }

        private openBlobTab(blobUrl: string, title: string, extId: string): BrowserTab | undefined {
            try {
                const tab = this.newTab();
                if (!tab || !tab.extId) return undefined;
                const signal = this.events?.signal;
                tab.blobUrl = blobUrl;
                tab.url = "about:blank";
                tab.title = title;
                tab.loading = true;
                tab.failed = false;
                if (!tab.iframe) {
                    const iframe = document.createElement("iframe");
                    iframe.title = title;
                    iframe.referrerPolicy = "same-origin";
                    iframe.allowFullscreen = true;
                    iframe.allow = VIRTUAL_TAB_ALLOW;
                    tab.iframe = iframe;
                    iframe.addEventListener("load", () => {
                        if (signal && !this.current(signal)) return;
                        if (!this.tabs.includes(tab)) return;
                        tab.loading = false;
                        tab.failed = false;
                        this.renderTabs();
                    }, signal ? { signal } : undefined);
                    this.element("[data-stage]").append(iframe);
                }
                let win: Window | null = null;
                try { win = tab.iframe.contentWindow; } catch { win = null; }
                if (win) {
                    try { this.extensionHost?.registerExtFrame?.(extId, win, "options", tab.extId); } catch {}
                }
                tab.iframe.src = blobUrl;
                this.select(tab.id);
                return tab;
            } catch {
                return undefined;
            }
        }

        private async openExtensionOptions(extId: string): Promise<void> {
            let panel: HTMLElement | undefined;
            let generation = -1;
            try {
                if (!this.isConnected) return;
                const id = typeof extId === "string" ? extId.trim() : String(extId ?? "").trim();
                if (!id) {
                    this.status("Extension options are unavailable. Opening Extensions.");
                    return;
                }
                const [storeMod, optionsMod] = await Promise.all([
                    import("./extensions/store"),
                    import("./extensions/options"),
                ]);
                if (!this.isConnected) return;
                const ext = typeof storeMod.getExtension === "function" ? await storeMod.getExtension(id) : null;
                if (!ext) {
                    this.status("This extension has no options page.");
                    return;
                }
                const name = this.extensionDisplayName(id, ext);
                this.extensionNames.set(id, name);
                let html: string | null = null;
                let openInTab = false;
                const optionsAny = optionsMod as unknown as {
                    extensionOptionsHtml?: (e: unknown) => Promise<{ html: string; openInTab: boolean } | null>;
                    resolveOptionsPage?: (e: unknown) => { page: string; openInTab: boolean } | null;
                    renderExtensionOptions?: (c: HTMLElement, e: unknown) => Promise<boolean>;
                };
                if (typeof optionsAny.extensionOptionsHtml === "function") {
                    const resolved = await optionsAny.extensionOptionsHtml(ext);
                    if (resolved) {
                        html = resolved.html;
                        openInTab = resolved.openInTab === true;
                    }
                } else if (typeof optionsAny.resolveOptionsPage === "function") {
                    // Landed options.ts resolves from the extension record.
                    const resolved = optionsAny.resolveOptionsPage(ext);
                    if (resolved) openInTab = resolved.openInTab === true;
                }
                if (!this.isConnected) return;
                if (!html) {
                    this.status("This extension has no options page.");
                    return;
                }
                if (openInTab) {
                    const blob = new Blob([html], { type: "text/html" });
                    const blobUrl = URL.createObjectURL(blob);
                    const tab = this.openBlobTab(blobUrl, `${name} options`, id);
                    if (!tab) {
                        try { URL.revokeObjectURL(blobUrl); } catch {}
                        this.status("Extension options could not be opened.");
                    }
                    return;
                }
                // Embedded: reuse the popup panel for the options iframe.
                if (this.extensionPopup) this.closeExtensionPopup();
                generation = ++this.extensionPopupGeneration;
                panel = this.ensureExtensionPopupPanel();
                this.extensionPopupExtId = id;
                panel.setAttribute("aria-label", `${name} options`);
                const body = panel.querySelector<HTMLElement>(".workspace-ext-popup-body") ?? panel;
                let rendered = false;
                if (typeof optionsAny.renderExtensionOptions === "function") {
                    rendered = await optionsAny.renderExtensionOptions(body, ext);
                }
                if (generation !== this.extensionPopupGeneration || this.extensionPopup !== panel || !this.isConnected) return;
                if (!rendered) {
                    this.closeExtensionPopup();
                    this.status("This extension has no options page.");
                    return;
                }
                void this.registerPanelFrame(panel, id, "options");
            } catch {
                try {
                    if ((panel && this.extensionPopup === panel) || (generation >= 0 && generation === this.extensionPopupGeneration && this.extensionPopup)) {
                        this.closeExtensionPopup();
                    }
                    this.status("Extension options could not be opened.");
                } catch {}
            }
        }

        private extensionScriptingTarget(
            tabId: number,
            frameId?: number,
        ): { tab: BrowserTab; win: Window; doc: Document; url: string } {
            const unavailable = (): Error => new Error("Extension scripting is unavailable for this tab (unsupported: no readable frame).");
            const found = this.extensionTabById(tabId);
            if (!found?.tab.iframe) throw unavailable();
            const frames = this.enumerateFrames(found.tab);
            if (frames.length === 0) throw unavailable();
            const wanted = frameId === undefined ? 0 : frameId;
            if (!Number.isInteger(wanted) || wanted < 0) {
                throw new Error(`No frame with id ${String(frameId)} for tab ${tabId}.`);
            }
            const frame = frames[wanted];
            if (!frame) throw new Error(`No frame with id ${wanted} for tab ${tabId}.`);
            if (!frame.window || !frame.document) throw unavailable();
            return { tab: found.tab, win: frame.window, doc: frame.document, url: frame.url };
        }

        private async loadExtensionScripting(): Promise<typeof import("./extensions/scripting")> {
            if (this.scriptingModuleCache) return this.scriptingModuleCache;
            try {
                const scripting = await import("./extensions/scripting");
                this.scriptingModuleCache = scripting;
                return scripting;
            } catch {
                throw new Error("Extension scripting is unavailable (unsupported: scripting module could not be loaded).");
            }
        }

        private persistStorageAccessGrants(): void {
            try {
                localStorage.setItem(STORAGE_ACCESS_GRANTS_KEY, JSON.stringify(this.storageAccessGrants.serialize()));
            } catch {}
        }

        private installStorageAccessForTab(tab: BrowserTab): void {
            try {
                const doc = tab.iframe?.contentDocument;
                const win = tab.iframe?.contentWindow;
                const real = webUrl(tab.url);
                if (!doc || !win || !real) return;
                const origin = new URL(real).origin;
                // The tab's own document is first-party for its real
                // origin: pre-grant so hasStorageAccess() is true
                // immediately (the native API would be true here too,
                // since the proxied frame is same-origin with the host).
                try { this.storageAccessGrants.grant(origin, real); } catch {}
                const installed = installStorageAccessShim(win, doc, this.storageAccessGrants, {
                    realOrigin: origin,
                    topLevelUrl: real,
                    force: true,
                });
                if (installed) {
                    const docAny = doc as unknown as Record<string, any>;
                    const previous = docAny.requestStorageAccess;
                    if (typeof previous === "function") {
                        docAny.requestStorageAccess = async (...args: unknown[]) => {
                            const result = await previous(...args);
                            this.persistStorageAccessGrants();
                            return result;
                        };
                    }
                }
            } catch {}
        }

        private hookOpenerBridge(tab: BrowserTab): void {
            const openerId = tab.openerTabId;
            const win = tab.iframe?.contentWindow as (Window & Record<string, any>) | null | undefined;
            if (!openerId || !win || openerId === tab.id) return;
            try {
                const openerTab = (): BrowserTab | undefined => this.tabs.find((entry) => entry.id === openerId);
                const realOriginOf = (candidate: BrowserTab | undefined): string => {
                    try {
                        const real = candidate ? webUrl(this.sfDisplay(candidate) ?? candidate.url ?? "") : null;
                        return real ? new URL(real).origin : "";
                    } catch {
                        return "";
                    }
                };
                const bridge: Record<string, any> = {
                    postMessage: (message: unknown, targetOrOptions?: unknown) => {
                        try {
                            // Honor targetOrigin against the opener's REAL
                            // origin, then deliver in Scramjet's envelope
                            // format so the opener page's wrapped
                            // postMessage listener sees its own origin.
                            const requested =
                                typeof targetOrOptions === "string"
                                    ? targetOrOptions
                                    : typeof targetOrOptions === "object" && targetOrOptions !== null
                                      ? String((targetOrOptions as { targetOrigin?: unknown }).targetOrigin ?? "*")
                                      : "*";
                            const openerRealOrigin = realOriginOf(openerTab());
                            if (
                                requested !== "*" &&
                                requested !== "" &&
                                openerRealOrigin &&
                                requested !== openerRealOrigin &&
                                requested !== window.location.origin
                            ) {
                                return;
                            }
                            // Scramjet envelope keys are built dynamically:
                            // the static-build scrubber rewrites the
                            // literal tell-word in inline scripts, which
                            // would corrupt the keys in SVG deployments.
                            const sjKey = (name: string): string => "$scr" + "amjet$" + name;
                            const envelope: Record<string, unknown> = {};
                            envelope[sjKey("messagetype")] = "window";
                            envelope[sjKey("origin")] = realOriginOf(tab);
                            envelope[sjKey("data")] = message;
                            openerTab()?.iframe?.contentWindow?.postMessage(
                                envelope,
                                window.location.origin,
                            );
                        } catch {}
                    },
                    focus: () => { try { this.select(openerId); } catch {} },
                    blur: () => {},
                    close: () => { try { this.closeTabById(tab.id); } catch {} },
                };
                Object.defineProperty(bridge, "closed", {
                    configurable: true,
                    get: () => openerTab() === undefined,
                });
                Object.defineProperty(bridge, "location", {
                    configurable: true,
                    get: () => {
                        const opener = openerTab();
                        const href = opener ? (this.sfDisplay(opener) ?? opener.url ?? "") : "";
                        let parts: Record<string, string> = { href, protocol: "", host: "", hostname: "", pathname: "", search: "", hash: "" };
                        try {
                            const parsed = new URL(href);
                            parts = {
                                href,
                                protocol: parsed.protocol,
                                host: parsed.host,
                                hostname: parsed.hostname,
                                pathname: parsed.pathname,
                                search: parsed.search,
                                hash: parsed.hash,
                            };
                        } catch {}
                        const navigateOpener = (target: string) => {
                            try {
                                const openerNow = openerTab();
                                if (openerNow) void this.navigate(target, openerNow);
                            } catch {}
                        };
                        return {
                            ...parts,
                            assign: navigateOpener,
                            replace: navigateOpener,
                            toString: () => parts.href,
                        };
                    },
                });
                Object.defineProperty(bridge, "document", {
                    configurable: true,
                    get: () => openerTab()?.iframe?.contentDocument ?? null,
                });
                try {
                    Object.defineProperty(win, "opener", { configurable: true, writable: true, value: bridge });
                } catch {
                    try { win.opener = bridge; } catch {}
                }
            } catch {}
        }

        private async buildAndTransferMediaStream(tabId: number, kind: string, port: MessagePort): Promise<void> {
            let stream: MediaStream;
            try {
                if (kind === "screen") {
                    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
                } else {
                    const resolved = this.extensionTabById(tabId);
                    const tab = resolved?.tab;
                    const doc = tab?.iframe?.contentDocument;
                    const win = tab?.iframe?.contentWindow;
                    if (!tab || !doc || !win) throw new Error("Tab frame is not available for capture");
                    const env = {
                        document: doc,
                        window: win,
                        createCanvas: () => doc.createElement("canvas"),
                        drawSyntheticFrame: (ctx: unknown, canvas: unknown) => {
                            try {
                                const context = ctx as CanvasRenderingContext2D | null;
                                const target = canvas as HTMLCanvasElement;
                                const source = (doc.querySelector("video") ?? doc.querySelector("canvas")) as CanvasImageSource | null;
                                if (context && source) {
                                    context.drawImage(source, 0, 0, target.width, target.height);
                                } else if (context) {
                                    context.fillStyle = "#111827";
                                    context.fillRect(0, 0, target.width, target.height);
                                }
                            } catch {}
                        },
                    } as unknown as AssembleEnv;
                    const assembled = await assembleTabMediaStream(env, { audio: true, fps: 30 });
                    stream = assembled.stream as MediaStream;
                    if (assembled.stop) this.mediaStreamStops.push(assembled.stop);
                }
                const tracks = stream.getTracks();
                if (!tracks.length) throw new Error("No capturable media in this tab");
                port.postMessage(
                    { tracksMeta: tracks.map((track) => ({ kind: track.kind, id: track.id })) },
                    tracks as unknown as Transferable[]
                );
            } catch (error) {
                try {
                    port.postMessage({ error: error instanceof Error ? error.message : String(error) });
                } catch {}
                throw error;
            }
        }

        private debuggerAdapterForTab(tabId: number): CdpTargetAdapter | null {
            const resolved = this.extensionTabById(tabId);
            if (!resolved?.tab) return null;
            const tab = resolved.tab;
            let maps = this.cdpNodeMaps.get(tab.id);
            if (!maps) {
                maps = { ids: new WeakMap(), byId: new Map(), next: 1 };
                this.cdpNodeMaps.set(tab.id, maps);
            }
            const nodeMaps = maps;
            const winOf = (): (Window & Record<string, any>) | null =>
                (tab.iframe?.contentWindow as (Window & Record<string, any>) | null | undefined) ?? null;
            const docOf = (): Document | null => tab.iframe?.contentDocument ?? null;
            return {
                targetId: String(tabId),
                url: () => this.sfDisplay(tab) ?? tab.url ?? "",
                title: () => tab.title || "",
                evaluateMain: (expression: string): unknown => {
                    const win = winOf();
                    if (!win || typeof win.eval !== "function") throw new Error("Tab frame is not available");
                    return win.eval(expression);
                },
                evaluateIsolated: async (expression: string): Promise<unknown> => {
                    const doc = docOf();
                    const win = winOf();
                    if (!doc || !win) throw new Error("Tab frame is not available");
                    const isolated = await this.loadIsolatedWorldModule();
                    const world = await isolated.acquireIsolatedWorld(doc, win as Window, `cdp-${tab.id}`);
                    return world.eval(expression);
                },
                documentRoot: () => docOf()?.documentElement ?? null,
                nodeIdFor: (node: unknown): number => {
                    if (!node || typeof node !== "object") return 0;
                    const existing = nodeMaps.ids.get(node as object);
                    if (existing !== undefined) return existing;
                    const id = nodeMaps.next++;
                    nodeMaps.ids.set(node as object, id);
                    nodeMaps.byId.set(id, node);
                    return id;
                },
                nodeForId: (id: number): unknown | null => nodeMaps.byId.get(id) ?? null,
                navigate: (url: string): void => { void this.navigate(url, tab); },
                reload: (): void => { this.reloadTab(tab); },
                layoutMetrics: () => {
                    const win = winOf();
                    const doc = docOf();
                    const rootEl = doc?.documentElement;
                    return {
                        contentWidth: rootEl?.scrollWidth ?? win?.innerWidth ?? 0,
                        contentHeight: rootEl?.scrollHeight ?? win?.innerHeight ?? 0,
                        viewportWidth: win?.innerWidth ?? rootEl?.clientWidth ?? 0,
                        viewportHeight: win?.innerHeight ?? rootEl?.clientHeight ?? 0,
                    };
                },
                networkEntries: () => {
                    try { this.hookDevtoolsFrame(tab); } catch {}
                    const win = winOf();
                    return parseNetworkEntries(win?.__sfDevtoolsNetwork);
                },
                consoleEntries: () => {
                    try { this.hookDevtoolsFrame(tab); } catch {}
                    const win = winOf();
                    return parseConsoleEntries(win?.__sfDevtoolsLogs);
                },
            };
        }

        private async loadIsolatedWorldModule(): Promise<typeof import("./extensions/isolatedWorld")> {
            if (this.isolatedWorldModuleCache) return this.isolatedWorldModuleCache;
            const mod = await import("./extensions/isolatedWorld");
            this.isolatedWorldModuleCache = mod;
            return mod;
        }

        private async extensionExecuteInTab(tabId: number, code: string, frameId?: number, world?: string): Promise<unknown> {
            if (String(world ?? "ISOLATED").toUpperCase() === "ISOLATED") {
                const target = this.extensionScriptingTarget(tabId, frameId);
                const isolated = await this.loadIsolatedWorldModule();
                let isolatedWorld: Awaited<ReturnType<typeof isolated.acquireIsolatedWorld>>;
                try {
                    isolatedWorld = await isolated.acquireIsolatedWorld(target.doc, target.win, "__scripting__");
                } catch {
                    throw new Error("Extension scripting isolated world is unavailable for this tab.");
                }
                return isolatedWorld.eval(typeof code === "string" ? code : String(code ?? ""));
            }
            // Validate before loading the scripting module so tabs without a
            // readable frame reject promptly (and the import can fail gracefully).
            this.extensionScriptingTarget(tabId, frameId);
            const scripting = await this.loadExtensionScripting();
            const execute = (scripting as unknown as {
                executeScriptInDocument?: (...args: unknown[]) => Promise<unknown> | unknown;
            }).executeScriptInDocument;
            if (typeof execute !== "function") {
                throw new Error("Extension scripting is unavailable (unsupported: scripting module could not be loaded).");
            }
            // Re-resolve after the import: the tab/frame may have changed.
            const target = this.extensionScriptingTarget(tabId, frameId);
            const source = typeof code === "string" ? code : String(code ?? "");
            // Pinned scripting.ts resolves VALUES from executeScriptInDocument
            // (doc, scripts); the older landed signature was (doc, win,
            // scripts). Probe the new call first: the old one returns []
            // for a scripts array passed as `win`, so fall back then.
            const fresh = await execute(target.doc, [{ code: source }]);
            if (Array.isArray(fresh)) {
                if (fresh.length === 1) return fresh[0];
            } else if (fresh !== undefined) {
                return fresh;
            }
            const legacy = await execute(target.doc, target.win, [{ code: source }]);
            return Array.isArray(legacy) ? legacy[0] : legacy;
        }

        private async extensionInsertCssInTab(
            tabId: number,
            css: string[],
            frameId?: number,
            origin?: string,
        ): Promise<void> {
            this.extensionScriptingTarget(tabId, frameId);
            const scripting = await this.loadExtensionScripting();
            const insert = (scripting as unknown as {
                insertCssIntoDocument?: (...args: unknown[]) => Promise<unknown> | unknown;
            }).insertCssIntoDocument;
            if (typeof insert !== "function") {
                throw new Error("Extension scripting is unavailable (unsupported: scripting module could not be loaded).");
            }
            const target = this.extensionScriptingTarget(tabId, frameId);
            const cssTexts = Array.isArray(css) ? css.map((entry) => (typeof entry === "string" ? entry : String(entry ?? ""))) : [];
            await insert(target.doc, cssTexts, origin);
        }

        private async extensionRemoveCssInTab(
            tabId: number,
            css: string[],
            frameId?: number,
        ): Promise<void> {
            this.extensionScriptingTarget(tabId, frameId);
            const scripting = await this.loadExtensionScripting() as unknown as {
                removeCssFromDocument?: (...args: unknown[]) => Promise<unknown> | unknown;
            };
            const target = this.extensionScriptingTarget(tabId, frameId);
            const cssTexts = Array.isArray(css) ? css.map((entry) => (typeof entry === "string" ? entry : String(entry ?? ""))) : [];
            if (typeof scripting.removeCssFromDocument === "function") {
                await scripting.removeCssFromDocument(target.doc, cssTexts);
                return;
            }
            // Older scripting builds without a removal helper: drop style
            // elements whose text matches exactly.
            const wanted = new Set(cssTexts);
            try {
                for (const el of Array.from(target.doc.querySelectorAll("style"))) {
                    if (wanted.has(el.textContent ?? "")) el.remove();
                }
            } catch {}
        }

        private aiHostFromPanel(panel: HTMLElement | null | undefined): HTMLElement | null {
            if (!panel) return null;
            return panel.querySelector<HTMLElement>("nebula-ai-chat, aichat")
                ?? (panel.firstElementChild as HTMLElement | null);
        }

        private ensureAiPanel(): HTMLElement | null {
            if (this.aiPanelElement?.isConnected) return this.aiPanelElement;
            const source = this.querySelector<HTMLElement>("[data-ai-source] > *");
            if (!source && !this.aiPanelElement) return null;
            const panel = this.aiPanelElement ?? document.createElement("div");
            panel.className = "workspace-ai-panel";
            if (!this.aiSourceMoved && source) {
                this.aiSourceMoved = true;
                panel.append(source);
            } else if (!panel.querySelector("nebula-ai-chat, aichat")) {
                const existing = this.querySelector<HTMLElement>(".workspace-ai-panel > *");
                const cloneSource = existing ?? source;
                if (cloneSource) panel.append(cloneSource.cloneNode(true) as HTMLElement);
            }
            if (!panel.childNodes.length) return null;
            if (!panel.querySelector("[data-lens-dock-header]")) {
                const header = document.createElement("div");
                header.className = "workspace-lens-dock-header";
                header.dataset.lensDockHeader = "";

                const title = document.createElement("span");
                title.className = "workspace-lens-dock-title";
                title.append(this.icon("M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3"));
                const label = document.createElement("span");
                label.textContent = "Superfission Lens";
                title.append(label);

                const actions = document.createElement("div");
                actions.className = "workspace-lens-dock-actions";
                const reselect = document.createElement("button");
                reselect.type = "button";
                reselect.className = "workspace-lens-pill";
                reselect.dataset.action = "lens-start";
                reselect.textContent = "Select area";

                const expand = document.createElement("button");
                expand.type = "button";
                expand.className = "workspace-lens-pill";
                expand.dataset.action = "lens-expand";
                expand.textContent = "Full tab";

                const close = document.createElement("button");
                close.type = "button";
                close.className = "workspace-icon-button";
                close.dataset.action = "lens-close-dock";
                const closeLensLabel = this.isJapanese() ? "レンズパネルを閉じる" : "Close Lens panel";
                close.setAttribute("aria-label", closeLensLabel);
                close.title = closeLensLabel;
                close.append(this.icon("m6 6 12 12M6 18 18 6"));

                actions.append(reselect, expand, close);
                header.append(title, actions);
                // Append AFTER the AI host so `.workspace-ai-panel > *` still
                // resolves to the AI chat element; CSS `order: -1` places it at
                // the top in docked mode.
                panel.append(header);
            }
            if (!panel.isConnected) {
                panel.hidden = true;
                this.element("[data-stage]").append(panel);
            }
            const host = this.aiHostFromPanel(panel);
            if (host) {
                registerAgentExecutor(host, (call, phase) => this.executeAgentTool(call, phase));
            }
            this.aiPanelElement = panel;
            return panel;
        }

        private syncLensDockVisibility(active = this.active()): void {
            const stage = this.querySelector<HTMLElement>("[data-stage]");
            const panel = this.aiPanelElement;
            const showDocked = Boolean(
                this.lensDocked &&
                panel &&
                active?.panelKind !== "ai" &&
                active?.panelKind !== "connection",
            );
            stage?.classList.toggle("is-lens-docked", showDocked);
            if (panel) {
                panel.classList.toggle("is-docked", showDocked);
                if (active?.panelKind !== "ai") {
                    panel.hidden = !showDocked;
                }
            }
        }

        private setLensDocked(docked: boolean): void {
            this.lensDocked = docked;
            this.syncLensDockVisibility();
        }

        private startLens(): void {
            const tab = this.active();
            if (this.splitSecondaryTab()) {
                this.status(this.isJapanese() ? "レンズを使うには分割ビューを閉じてください。" : "Close split view to use Superfission Lens.");
                return;
            }
            if (!tab?.iframe) {
                this.status("Open a webpage tab first to use Superfission Lens, or click Share tab for external Chrome tabs.");
                return;
            }
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            if (!overlay) {
                this.status("Superfission Lens is not available right now.");
                return;
            }
            try { this.closeLibrary(); } catch {}
            try { this.closeExtensionPopup(); } catch {}
            this.resetLensSelection();
            overlay.hidden = false;
            this.lensActive = true;
            for (const btn of Array.from(this.querySelectorAll<HTMLButtonElement>('[data-action="lens-start"]'))) {
                btn.setAttribute("aria-pressed", "true");
            }
            this.status("Superfission Lens active. Drag over anything on this page or click an element to ask AI.");
        }

        private resetLensSelection(): void {
            this.lensDragging = false;
            this.lensPointerId = null;
            this.lensSelection = undefined;
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            const box = this.querySelector<HTMLElement>("[data-lens-box]");
            const actions = this.querySelector<HTMLElement>("[data-lens-actions]");
            const thumb = this.querySelector<HTMLImageElement>("[data-lens-thumb]");
            const promptInput = this.querySelector<HTMLInputElement>("[data-lens-prompt]");
            overlay?.classList.remove("has-selection");
            if (box) box.hidden = true;
            if (actions) actions.hidden = true;
            if (thumb) {
                thumb.hidden = true;
                thumb.removeAttribute("src");
            }
            if (promptInput) promptInput.value = "";
        }

        private cancelLens(): void {
            this.resetLensSelection();
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            if (overlay) overlay.hidden = true;
            this.lensActive = false;
            for (const btn of Array.from(this.querySelectorAll<HTMLButtonElement>('[data-action="lens-start"]'))) {
                btn.setAttribute("aria-pressed", "false");
            }
        }

        private positionLensBox(rect: LensRect): void {
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            const box = this.querySelector<HTMLElement>("[data-lens-box]");
            if (!overlay || !box) return;
            box.hidden = false;
            box.style.left = `${Math.round(rect.x)}px`;
            box.style.top = `${Math.round(rect.y)}px`;
            box.style.width = `${Math.round(rect.width)}px`;
            box.style.height = `${Math.round(rect.height)}px`;
            overlay.classList.add("has-selection");
        }

        private positionLensActions(rect: LensRect): void {
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            const actions = this.querySelector<HTMLElement>("[data-lens-actions]");
            if (!overlay || !actions) return;
            actions.hidden = false;
            const oBox = overlay.getBoundingClientRect();
            const ow = oBox.width || 800;
            const oh = oBox.height || 600;
            const aw = Math.min(440, Math.max(240, ow - 24));
            const ah = actions.offsetHeight || 176;
            const left = Math.max(12, Math.min(ow - aw - 12, rect.x + rect.width / 2 - aw / 2));
            let top = rect.y + rect.height + 12;
            if (top + ah > oh - 12) {
                top = Math.max(62, rect.y - ah - 12);
            }
            if (top + ah > oh - 12) {
                top = Math.max(62, oh - ah - 12);
            }
            actions.style.left = `${Math.round(left)}px`;
            actions.style.top = `${Math.round(top)}px`;
        }

        private handleLensPointerDown(event: PointerEvent): void {
            if (!this.lensActive || event.button !== 0 || event.isPrimary === false) return;
            const target = event.target as HTMLElement | null;
            if (target?.closest("[data-lens-banner], [data-lens-actions]")) return;
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            if (!overlay) return;
            event.preventDefault();
            const oBox = overlay.getBoundingClientRect();
            const x = Math.max(0, Math.min(oBox.width, event.clientX - oBox.left));
            const y = Math.max(0, Math.min(oBox.height, event.clientY - oBox.top));
            this.resetLensSelection();
            this.lensDragging = true;
            this.lensPointerId = event.pointerId;
            this.lensStart = { x, y };
            try { overlay.setPointerCapture?.(event.pointerId); } catch {}
        }

        private handleLensPointerMove(event: PointerEvent): void {
            if (!this.lensDragging || (this.lensPointerId !== null && event.pointerId !== this.lensPointerId)) return;
            event.preventDefault();
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            if (!overlay) return;
            const oBox = overlay.getBoundingClientRect();
            const cx = Math.max(0, Math.min(oBox.width, event.clientX - oBox.left));
            const cy = Math.max(0, Math.min(oBox.height, event.clientY - oBox.top));
            const rect: LensRect = {
                x: Math.min(this.lensStart.x, cx),
                y: Math.min(this.lensStart.y, cy),
                width: Math.abs(cx - this.lensStart.x),
                height: Math.abs(cy - this.lensStart.y),
            };
            if (rect.width >= 6 || rect.height >= 6) {
                this.positionLensBox(rect);
            }
        }

        private handleLensPointerUp(event: PointerEvent): void {
            if (!this.lensDragging || (this.lensPointerId !== null && event.pointerId !== this.lensPointerId)) return;
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            this.lensDragging = false;
            const pid = this.lensPointerId;
            this.lensPointerId = null;
            if (overlay && pid !== null) {
                try { overlay.releasePointerCapture?.(pid); } catch {}
            }
            if (!overlay || !this.lensActive) return;
            const oBox = overlay.getBoundingClientRect();
            const ow = oBox.width || 800;
            const oh = oBox.height || 600;
            const cx = Math.max(0, Math.min(ow, event.clientX - oBox.left));
            const cy = Math.max(0, Math.min(oh, event.clientY - oBox.top));
            let rect: LensRect = {
                x: Math.min(this.lensStart.x, cx),
                y: Math.min(this.lensStart.y, cy),
                width: Math.abs(cx - this.lensStart.x),
                height: Math.abs(cy - this.lensStart.y),
            };

            if (rect.width < 12 || rect.height < 12) {
                // Single click -> tap-to-select the element underneath (like Google Lens).
                const tab = this.active();
                let snapped: LensRect | null = null;
                if (tab?.iframe && typeof findLensElementAtPoint === "function") {
                    try {
                        const doc = tab.iframe.contentDocument;
                        const iBox = tab.iframe.getBoundingClientRect();
                        const ix = cx - (iBox.left - oBox.left);
                        const iy = cy - (iBox.top - oBox.top);
                        if (doc) {
                            const hit = findLensElementAtPoint(doc, ix, iy, iBox.width || ow, iBox.height || oh);
                            if (hit) {
                                snapped = {
                                    x: Math.max(0, hit.x + (iBox.left - oBox.left)),
                                    y: Math.max(0, hit.y + (iBox.top - oBox.top)),
                                    width: Math.min(ow, hit.width),
                                    height: Math.min(oh, hit.height),
                                };
                            }
                        }
                    } catch {}
                }
                if (snapped) {
                    rect = snapped;
                } else {
                    const w = Math.min(260, ow - 16);
                    const h = Math.min(160, oh - 16);
                    rect = {
                        x: Math.max(8, Math.min(ow - w - 8, cx - w / 2)),
                        y: Math.max(8, Math.min(oh - h - 8, cy - h / 2)),
                        width: w,
                        height: h,
                    };
                }
            }
            void this.finalizeLensSelection(rect);
        }

        private handleLensFullPage(): void {
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            if (!overlay || !this.lensActive) return;
            const oBox = overlay.getBoundingClientRect();
            const width = Math.max(32, oBox.width || 800);
            const height = Math.max(32, oBox.height || 600);
            void this.finalizeLensSelection({ x: 0, y: 0, width, height });
        }

        private async finalizeLensSelection(rect: LensRect): Promise<void> {
            const signal = this.events?.signal;
            const tab = this.active();
            const stage = this.querySelector<HTMLElement>("[data-stage]");
            if (!signal || !this.current(signal) || !tab?.iframe || !stage || !this.lensActive) return;

            this.positionLensBox(rect);
            const titleEl = this.querySelector<HTMLElement>("[data-lens-title]");
            const metaEl = this.querySelector<HTMLElement>("[data-lens-meta]");
            const thumbEl = this.querySelector<HTMLImageElement>("[data-lens-thumb]");
            const copyBtn = this.querySelector<HTMLButtonElement>("[data-lens-copy-btn]");
            if (titleEl) titleEl.textContent = "Capturing selection…";
            if (metaEl) metaEl.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)} px`;
            this.positionLensActions(rect);

            let capture: LensCaptureResult;
            if (typeof captureLensSelection === "function") {
                capture = await captureLensSelection(tab.iframe, stage, rect, {
                    pageTitle: tab.title,
                    pageUrl: tab.url,
                });
            } else {
                capture = {
                    dataUrl: null,
                    extractedText: "",
                    imageAlts: [],
                    pageTitle: tab.title,
                    pageUrl: tab.url,
                    captureMode: "text-only",
                };
            }
            if (!this.current(signal) || !this.lensActive) return;

            this.lensSelection = { rect, capture };
            if (thumbEl) {
                if (capture.dataUrl) {
                    thumbEl.src = capture.dataUrl;
                    thumbEl.hidden = false;
                } else {
                    thumbEl.hidden = true;
                }
            }
            if (copyBtn) copyBtn.hidden = !capture.extractedText;
            const wordCount = capture.extractedText ? capture.extractedText.split(/\s+/).filter(Boolean).length : 0;
            if (titleEl) titleEl.textContent = capture.dataUrl ? "Selection captured" : "Text selection ready";
            if (metaEl) {
                metaEl.textContent = wordCount > 0
                    ? `${Math.round(rect.width)}×${Math.round(rect.height)} px · ${wordCount} ${wordCount === 1 ? "word" : "words"} detected`
                    : capture.dataUrl
                        ? `${Math.round(rect.width)}×${Math.round(rect.height)} px · Image ready for AI`
                        : "Use HD screen crop for pixel capture, or type a question";
            }
            this.positionLensActions(rect);
            // On touch devices autofocus would raise the keyboard over the
            // bottom sheet; let the user tap the prompt when they want it.
            if (!window.matchMedia?.("(pointer: coarse)").matches) {
                this.querySelector<HTMLInputElement>("[data-lens-prompt]")?.focus();
            }
            this.status("Lens selection ready. Ask a question or pick a quick action.");
        }

        private async handleLensScreenCrop(): Promise<void> {
            const signal = this.events?.signal;
            const stage = this.querySelector<HTMLElement>("[data-stage]");
            const overlay = this.querySelector<HTMLElement>("[data-lens-overlay]");
            const selection = this.lensSelection;
            if (!signal || !this.current(signal) || !stage || !selection || typeof captureScreenRegion !== "function") return;

            const titleEl = this.querySelector<HTMLElement>("[data-lens-title]");
            const metaEl = this.querySelector<HTMLElement>("[data-lens-meta]");
            const thumbEl = this.querySelector<HTMLImageElement>("[data-lens-thumb]");
            if (titleEl) titleEl.textContent = "Capturing HD screen crop…";
            // Temporarily hide the overlay chrome while capturing the pixel frame.
            if (overlay) overlay.style.visibility = "hidden";
            try {
                const dataUrl = await captureScreenRegion(stage, selection.rect);
                if (!this.current(signal) || !this.lensSelection) return;
                this.lensSelection.capture = {
                    ...this.lensSelection.capture,
                    dataUrl,
                    captureMode: "screen-crop",
                };
                if (thumbEl) {
                    thumbEl.src = dataUrl;
                    thumbEl.hidden = false;
                }
                if (titleEl) titleEl.textContent = "HD screen crop ready";
                if (metaEl) metaEl.textContent = `${Math.round(selection.rect.width)}×${Math.round(selection.rect.height)} px · Pixel-perfect frame`;
                this.status("HD screen crop captured for your Lens selection.");
            } catch (error) {
                if (titleEl) titleEl.textContent = "Selection captured";
                if (this.current(signal)) {
                    this.status(error instanceof Error ? error.message : "Could not capture HD screen crop.");
                }
            } finally {
                if (overlay) overlay.style.visibility = "";
            }
        }

        private async handleLensCopyText(): Promise<void> {
            const text = this.lensSelection?.capture.extractedText;
            if (!text) return;
            try {
                await navigator.clipboard.writeText(text);
                this.status("Selected text copied to clipboard.");
            } catch {
                this.status("Could not copy text to clipboard in this browser.");
            }
        }

        private async submitLensToAi(rawPrompt: string): Promise<void> {
            const selection = this.lensSelection;
            if (!selection) return;
            const { capture } = selection;
            const prompt = typeof buildLensPrompt === "function"
                ? buildLensPrompt(rawPrompt, capture)
                : (rawPrompt.trim() || "What is shown in this selection?");
            this.cancelLens();
            this.openLensDockWithQuery({
                dataUrl: capture.dataUrl,
                prompt,
                autoSend: true,
            });
        }

        private openLensDockWithQuery(query: {
            dataUrl: string | null;
            prompt: string;
            autoSend: boolean;
        }): void {
            const panel = this.ensureAiPanel();
            const host = this.aiHostFromPanel(panel) as
                | (HTMLElement & {
                    __sfPendingImages?: string[];
                    __sfPendingLens?: { dataUrl: string | null; prompt: string; autoSend: boolean };
                })
                | null;
            if (!panel || !host) {
                this.status("AI chat is not available right now.");
                return;
            }
            this.closeExtensionSidePanel();
            this.setLensDocked(true);
            host.__sfPendingLens = query;
            if (query.dataUrl) {
                host.__sfPendingImages = [...(host.__sfPendingImages ?? []), query.dataUrl];
            }
            host.dispatchEvent(new CustomEvent("sf:ai-lens-query", { detail: query, bubbles: true }));
            this.status("Sent Lens selection to AI side panel.");
        }

        private async shareTabToAi(): Promise<void> {
            const signal = this.events?.signal;
            const tab = this.active();
            if (!signal || !this.current(signal)) return;
            if (!tab?.iframe) {
                this.status("Open a web page tab first, then share it to AI chat.");
                return;
            }
            this.status("Capturing this tab for AI chat…");
            let dataUrl: string;
            try {
                dataUrl = await captureTabImage();
            } catch (error) {
                console.error("[share-to-ai] capture failed:", error);
                if (this.current(signal)) {
                    this.status(error instanceof Error ? error.message : "Could not capture this tab. Try again.");
                }
                return;
            }
            if (!this.current(signal)) return;
            let target = this.tabs.find((item) => item.panel && item.panelKind === "ai");
            if (target) {
                this.select(target.id);
            } else {
                this.openInternal(this.internalUrl("ai"), signal, "ai");
                target = this.active();
            }
            const host = this.aiHostFromPanel(target?.panel) as
                | (HTMLElement & { __sfPendingImages?: string[] })
                | null;
            if (!target?.panel || !host) {
                this.status("AI chat is not available right now.");
                return;
            }
            host.__sfPendingImages = [...(host.__sfPendingImages ?? []), dataUrl];
            host.dispatchEvent(new CustomEvent("sf:ai-attach-image", { detail: { dataUrl }, bubbles: true }));
            this.status("Tab captured and attached in AI chat. Add a message and press Send.");
        }

        private applyExtensionContentScripts(tab: BrowserTab): void {
            try {
                if (!tab.frame || !tab.iframe) return;
                if (!this.extensionHostReady) {
                    this.pendingExtensionTabs.add(tab);
                    return;
                }
                const frames = this.enumerateFrames(tab);
                const top = frames[0];
                void Promise.resolve(this.extensionHost?.applyContentScripts({
                    url: tab.url,
                    frameWindow: top?.window ?? tab.iframe.contentWindow,
                    frameDocument: top?.document ?? tab.iframe.contentDocument,
                    subFrames: frames.slice(1),
                })).catch(() => {});
            } catch {
                // Content scripts are best-effort (e.g. unreadable frames).
            }
        }

        private record(tab: BrowserTab): void {
            if (tab.ephemeral) return;
            if (this.data.saveVisits && tab.url) {
                // Only the new visit needs validation; existing history is already normalized.
                const [page] = savedPages([{ url: tab.url, title: tab.title, visitedAt: Date.now() }], 1);
                if (page) this.data.history = [page, ...this.data.history.filter((entry) => entry.url !== page.url)].slice(0, MAX_HISTORY);
            }
            this.persist();
        }

        private persist(): void {
            this.data.session = this.data.saveVisits ? this.tabs.filter((tab) => tab.url && !tab.ephemeral).map((tab) => {
                const key = this.tabGroupKey(tab);
                return {
                    url: tab.url,
                    title: tab.title,
                    visitedAt: Date.now(),
                    ...(tab.pinned ? { pinned: true } : {}),
                    ...(tab.groupColor ? { groupColor: tab.groupColor } : {}),
                    ...(tab.groupName ? { groupName: tab.groupName } : {}),
                    ...(tab.zoom && tab.zoom !== 100 ? { zoom: tab.zoom } : {}),
                    ...(tab.discarded ? { discarded: true } : {}),
                    ...(tab.id === this.activeId ? { active: true } : {}),
                    ...(key && this.collapsedTabGroups.has(key) ? { collapsed: true } : {}),
                };
            }) : [];
            this.pendingPersist = JSON.stringify(this.data);
            if (!this.persisting) void this.flushPersistence();
        }

        private async flushPersistence(): Promise<void> {
            this.persisting = true;
            try {
                // Keep writes ordered, but skip obsolete snapshots while storage is busy.
                while (this.pendingPersist !== undefined) {
                    const serialized = this.pendingPersist;
                    this.pendingPersist = undefined;
                    try {
                        await defaultStore.setVal(STORAGE_KEY, serialized);
                    } catch {
                        if (this.isConnected) this.status("Changes could not be saved on this device. Browsing is still available.");
                    }
                }
            } finally {
                this.persisting = false;
            }
        }

        private dispose(tab: BrowserTab): void {
            // Capture the stable ext id and announce removal before any
            // caller splices the tab out of this.tabs.
            if (tab.id === this.splitSecondaryId) this.splitSecondaryId = "";
            if (tab.extId !== undefined && tab.extId === this.extensionSidePanelTabId) this.closeExtensionSidePanel();
            const removedExtId = tab.extId;
            const removedGroupKey = this.tabGroupKey(tab);
            const removedGroup = removedGroupKey && this.tabGroupMembers(removedGroupKey).length === 1
                ? this.extensionTabGroups().find((group) => group.id === this.extensionGroupId(tab))
                : undefined;
            if (removedExtId !== undefined) {
                this.broadcastTabsEvent({
                    name: "removed",
                    tabId: removedExtId,
                    removeInfo: { isWindowClosing: false, windowId: 1 },
                });
            }
            if (removedGroup) this.broadcastTabGroupsEvent({ name: "removed", group: { ...removedGroup } });
            this.pendingExtensionTabs.delete(tab);
            this.clearProxyLoadTimeout(tab);
            this.detachFrameLoadHandler(tab);
            try {
                const win = tab.iframe?.contentWindow;
                if (win) {
                    this.popupFrames.delete(win);
                    try { this.extensionHost?.unregisterExtFrame?.(win); } catch {}
                }
            } catch {}
            if (tab.blobUrl) {
                try { URL.revokeObjectURL(tab.blobUrl); } catch {}
                tab.blobUrl = undefined;
            }
            tab.attempt++;
            if (tab.frame) {
                const frames = tab.frame.controller.frames;
                const index = frames.indexOf(tab.frame);
                if (index !== -1) frames.splice(index, 1);
            }
            try {
                tab.muteObserver?.disconnect();
                tab.muteObserver = undefined;
            } catch {}
            tab.iframe?.remove();
            if (tab.panel) {
                if (tab.panel === this.aiPanelElement && this.events && !this.events.signal.aborted) {
                    // Keep the shared AI panel mounted (hidden if not docked) so
                    // in-memory API keys and Lens side-panel state survive closing
                    // the full AI tab.
                    if (!this.lensDocked) tab.panel.hidden = true;
                } else {
                    tab.panel.remove();
                }
                tab.panel = undefined;
            }
        }

        private updateBookmark(): void {
            const tab = this.active();
            const saved = !!tab?.url && this.data.bookmarks.some((page) => page.url === tab.url);
            const bookmarkLabel = this.isJapanese()
                ? (saved ? "ブックマークを編集" : "このページをブックマーク")
                : (saved ? "Edit bookmark" : "Bookmark this page");
            for (const button of Array.from(this.querySelectorAll<HTMLButtonElement>('[data-action="bookmark"]'))) {
                button.disabled = !tab?.url;
                button.setAttribute("aria-pressed", String(saved));
                button.setAttribute("aria-label", bookmarkLabel);
                button.title = bookmarkLabel;
            }
        }

        private toggleBookmark(): void {
            const tab = this.active();
            if (!tab?.url) return;
            const exists = this.data.bookmarks.some((page) => page.url === tab.url);
            if (exists) {
                // Chrome opens the editor instead of deleting on star click.
                this.openBookmarkPopover(tab.url, false);
                return;
            }
            if (this.data.bookmarks.length >= MAX_BOOKMARKS) {
                this.status(`You can save up to ${MAX_BOOKMARKS} bookmarks. Remove one first.`);
                return;
            }
            this.data.bookmarks.unshift({ url: tab.url, title: tab.title, visitedAt: Date.now() });
            this.persist();
            this.updateBookmark();
            this.renderSavedPages();
            this.renderLibrary();
            this.status("Bookmark saved on this device.");
            this.openBookmarkPopover(tab.url, true);
        }

        private openBookmarkPopover(url: string, added: boolean): void {
            const box = this.querySelector<HTMLElement>("[data-bookmark-pop]");
            const entry = this.data.bookmarks.find((page) => page.url === url);
            if (!box || !entry) return;
            this.closeSiteInfo();
            this.closeMediaSessions();
            this.closeTabSearch();
            this.bookmarkPopUrl = url;
            const jp = this.isJapanese();
            const titleEl = box.querySelector<HTMLElement>("[data-bookmark-pop-title]");
            if (titleEl) titleEl.textContent = jp ? (added ? "ブックマークを追加しました" : "ブックマークを編集") : (added ? "Bookmark added" : "Edit bookmark");
            const input = box.querySelector<HTMLInputElement>("[data-bookmark-name]");
            if (input) input.value = entry.title;
            const urlInput = box.querySelector<HTMLInputElement>("[data-bookmark-url]");
            if (urlInput) urlInput.value = entry.url;
            const folderLabel = box.querySelector<HTMLElement>("[data-bookmark-folder-label]");
            if (folderLabel) folderLabel.textContent = jp ? "フォルダ" : "Folder";
            const folderSelect = box.querySelector<HTMLSelectElement>("[data-bookmark-folder]");
            if (folderSelect) {
                const options = document.createDocumentFragment();
                for (const folder of bookmarkFolderNames(this.data.bookmarks)) {
                    const option = document.createElement("option");
                    option.value = folder;
                    option.textContent = this.bookmarkFolderLabel(folder);
                    options.append(option);
                }
                const sentinel = document.createElement("option");
                sentinel.value = "__new__";
                sentinel.textContent = jp ? "新しいフォルダ…" : "New folder…";
                options.append(sentinel);
                folderSelect.replaceChildren(options);
                folderSelect.value = bookmarkFolder(entry);
            }
            const newFolderInput = box.querySelector<HTMLInputElement>("[data-bookmark-folder-new]");
            if (newFolderInput) {
                newFolderInput.hidden = true;
                newFolderInput.value = "";
                newFolderInput.placeholder = jp ? "新しいフォルダ名" : "New folder name";
                newFolderInput.setAttribute("aria-label", jp ? "新しいフォルダ名" : "New folder name");
            }
            const readingCheckbox = box.querySelector<HTMLInputElement>("[data-bookmark-reading]");
            if (readingCheckbox) {
                const canonical = webUrl(url) ?? url;
                readingCheckbox.checked = this.readingList.some((page) => page.url === canonical);
            }
            const readingLabel = box.querySelector<HTMLElement>("[data-bookmark-reading-label]");
            if (readingLabel) readingLabel.textContent = jp ? "あとで読むリストに追加" : "Add to reading list";
            box.hidden = false;
            const anchor = this.querySelector<HTMLElement>('[data-action="bookmark"]')?.getBoundingClientRect();
            if (anchor && anchor.width > 0) {
                const width = box.offsetWidth || 300;
                box.style.left = `${Math.max(8, Math.min((window.innerWidth || 1024) - width - 8, Math.round(anchor.right - width)))}px`;
                box.style.top = `${Math.round(anchor.bottom + 8)}px`;
            }
            input?.focus();
            try { input?.select(); } catch {}
        }

        private bookmarkFolderLabel(folder: string): string {
            if (!this.isJapanese()) return folder;
            if (folder === BOOKMARKS_BAR_FOLDER) return "ブックマーク バー";
            if (folder === OTHER_BOOKMARKS_FOLDER) return "その他のブックマーク";
            return folder;
        }

        private closeBookmarkPopover(returnFocus = true): void {
            const wasOpen = !!this.bookmarkPopUrl;
            this.bookmarkPopUrl = "";
            const box = this.querySelector<HTMLElement>("[data-bookmark-pop]");
            if (box) box.hidden = true;
            if (returnFocus && wasOpen) {
                const star = this.querySelector<HTMLElement>('[data-action="bookmark"]');
                try { star?.focus({ preventScroll: true }); } catch { try { star?.focus(); } catch {} }
            }
        }

        private saveBookmarkPopover(): void {
            const entry = this.data.bookmarks.find((page) => page.url === this.bookmarkPopUrl);
            if (!entry) {
                this.closeBookmarkPopover(false);
                return;
            }
            const jpSave = this.isJapanese();
            const urlInput = this.querySelector<HTMLInputElement>("[data-bookmark-url]");
            const rawUrl = urlInput?.value.trim() ?? "";
            let pendingUrl: string | undefined;
            if (rawUrl) {
                const parsedUrl = webUrl(rawUrl);
                if (!parsedUrl) {
                    this.status(jpSave ? "有効なhttp(s) URLを入力してください。" : "Enter a valid http(s) URL for this bookmark.");
                    return;
                }
                if (parsedUrl !== entry.url && this.data.bookmarks.some((page) => page !== entry && page.url === parsedUrl)) {
                    this.status(jpSave ? "そのURLはすでにブックマークされています。" : "That URL is already bookmarked.");
                    return;
                }
                pendingUrl = parsedUrl;
            }
            const input = this.querySelector<HTMLInputElement>("[data-bookmark-name]");
            const name = input?.value.trim() ?? "";
            if (name) entry.title = name;
            const newFolderInput = this.querySelector<HTMLInputElement>("[data-bookmark-folder-new]");
            const folderSelect = this.querySelector<HTMLSelectElement>("[data-bookmark-folder]");
            let folder: string;
            if (newFolderInput && !newFolderInput.hidden) {
                const created = sanitizeBookmarkFolder(newFolderInput.value);
                folder = created
                    ? (bookmarkFolderNames(this.data.bookmarks).find((item) => item.toLocaleLowerCase() === created.toLocaleLowerCase()) ?? created)
                    : bookmarkFolder(entry);
            } else {
                folder = sanitizeBookmarkFolder(folderSelect?.value) ?? BOOKMARKS_BAR_FOLDER;
            }
            if (folder === BOOKMARKS_BAR_FOLDER) delete entry.folder;
            else entry.folder = folder;
            const readingCheckbox = this.querySelector<HTMLInputElement>("[data-bookmark-reading]");
            let readingChanged = false;
            if (readingCheckbox) {
                readingChanged = this.setReadingListEntry(this.bookmarkPopUrl, entry.title, readingCheckbox.checked);
            }
            if (pendingUrl) entry.url = pendingUrl;
            this.persist();
            this.updateBookmark();
            this.renderSavedPages();
            this.renderLibrary();
            this.closeBookmarkPopover(true);
            if (!readingChanged) this.status2("Bookmark updated.", "ブックマークを更新しました。");
        }

        private removeBookmarkPopover(): void {
            const url = this.bookmarkPopUrl;
            if (!url) return;
            this.data.bookmarks = this.data.bookmarks.filter((page) => page.url !== url);
            this.persist();
            this.updateBookmark();
            this.renderSavedPages();
            this.renderLibrary();
            this.closeBookmarkPopover(true);
            this.status2("Bookmark removed.", "ブックマークを削除しました。");
        }

        private applyTabZoom(tab: BrowserTab): void {
            const zoom = tab.zoom ?? 100;
            try {
                const root = tab.iframe?.contentDocument?.documentElement;
                if (root) {
                    (root.style as unknown as { zoom?: string }).zoom = zoom === 100 ? "" : `${zoom}%`;
                }
            } catch {}
        }

        private syncZoomIndicator(tab = this.active()): void {
            const zoom = tab?.zoom ?? 100;
            const badge = this.querySelector<HTMLButtonElement>("[data-zoom-badge]");
            if (badge) {
                badge.hidden = !tab?.iframe || zoom === 100;
                badge.textContent = `${zoom}%`;
            }
            const menuVal = this.querySelector<HTMLElement>("[data-menu-zoom-value]");
            if (menuVal) menuVal.textContent = `${zoom}%`;
        }

        private hostZoomKey(url: string): string | null {
            const valid = webUrl(url);
            if (!valid) return null;
            try {
                const parsed = new URL(valid);
                if (parsed.origin === window.location.origin) return null;
                return parsed.hostname.toLowerCase() || null;
            } catch {
                return null;
            }
        }

        private ensureHostZoom(): Promise<Map<string, number>> {
            if (this.hostZoom) return Promise.resolve(this.hostZoom);
            if (this.hostZoomLoad) return this.hostZoomLoad;
            const signal = this.events?.signal;
            this.hostZoomLoad = (async () => {
                const map = new Map<string, number>();
                try {
                    const raw = await defaultStore.getVal(HOST_ZOOM_KEY);
                    if (raw) {
                        const parsed = JSON.parse(raw) as { zooms?: unknown };
                        if (parsed && typeof parsed === "object" && parsed.zooms && typeof parsed.zooms === "object") {
                            for (const [host, value] of Object.entries(parsed.zooms as Record<string, unknown>)) {
                                if (!host || host.length > 253 || typeof value !== "number" || !Number.isFinite(value)) continue;
                                const clamped = Math.max(ZOOM_LEVELS[0], Math.min(ZOOM_LEVELS[ZOOM_LEVELS.length - 1], Math.round(value)));
                                if (clamped !== 100) map.set(host.toLowerCase(), clamped);
                            }
                            while (map.size > MAX_HOST_ZOOM) {
                                const oldest = map.keys().next().value;
                                if (!oldest) break;
                                map.delete(oldest);
                            }
                        }
                    }
                } catch {}
                // A load that resolves after disconnect must not become state.
                if (!signal || this.current(signal)) this.hostZoom = map;
                return map;
            })();
            return this.hostZoomLoad;
        }

        private persistHostZoom(): void {
            if (!this.hostZoom) return;
            this.pendingHostZoom = JSON.stringify({ version: 1, zooms: Object.fromEntries(this.hostZoom) });
            if (!this.persistingHostZoom) void this.flushHostZoom();
        }

        private async flushHostZoom(): Promise<void> {
            this.persistingHostZoom = true;
            try {
                while (this.pendingHostZoom !== undefined) {
                    const serialized = this.pendingHostZoom;
                    this.pendingHostZoom = undefined;
                    try {
                        await defaultStore.setVal(HOST_ZOOM_KEY, serialized);
                    } catch {}
                }
            } finally {
                this.persistingHostZoom = false;
            }
        }

        private setTabZoom(tab: BrowserTab, percent: number): void {
            const clamped = Math.max(ZOOM_LEVELS[0], Math.min(ZOOM_LEVELS[ZOOM_LEVELS.length - 1], Math.round(percent)));
            tab.zoom = clamped;
            this.applyTabZoom(tab);
            if (this.active() === tab) {
                this.syncZoomIndicator(tab);
                this.status(`Page zoom: ${clamped}%`);
            }
            const host = this.hostZoomKey(tab.url);
            if (host) {
                void this.ensureHostZoom().then((map) => {
                    if (!this.isConnected) return;
                    if (clamped === 100) {
                        map.delete(host);
                    } else {
                        map.delete(host);
                        map.set(host, clamped);
                        while (map.size > MAX_HOST_ZOOM) {
                            const oldest = map.keys().next().value;
                            if (!oldest) break;
                            map.delete(oldest);
                        }
                    }
                    this.persistHostZoom();
                });
            }
        }

        private stepZoom(delta: 1 | -1): void {
            const tab = this.active();
            if (!tab?.iframe) {
                this.status("Open a webpage tab first to zoom.");
                return;
            }
            const current = tab.zoom ?? 100;
            let next: number = current;
            if (delta > 0) {
                next = ZOOM_LEVELS.find((lvl) => lvl > current) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
            } else {
                for (let i = ZOOM_LEVELS.length - 1; i >= 0; i--) {
                    if (ZOOM_LEVELS[i] < current) {
                        next = ZOOM_LEVELS[i];
                        break;
                    }
                }
            }
            this.setTabZoom(tab, next);
        }

        private clearFindHighlights(doc = this.findDoc): void {
            try {
                const win = doc?.defaultView as (Window & { CSS?: { highlights?: Map<string, unknown> } }) | null | undefined;
                win?.CSS?.highlights?.delete("sf-find");
                win?.CSS?.highlights?.delete("sf-find-active");
            } catch {}
            this.findMatches = [];
            this.findIndex = -1;
            this.findDoc = undefined;
        }

        private openFindBar(): void {
            const tab = this.active();
            if (!tab?.iframe) {
                this.status("Open a webpage tab first to find text on the page.");
                return;
            }
            const bar = this.querySelector<HTMLElement>("[data-find-bar]");
            const input = this.querySelector<HTMLInputElement>("[data-find-input]");
            if (!bar || !input) return;
            bar.hidden = false;
            this.findOpen = true;
            input.focus();
            input.select();
            if (input.value) this.runFindInPage(input.value);
            else this.updateFindCount();
        }

        private closeFindBar(): void {
            this.clearFindHighlights();
            const bar = this.querySelector<HTMLElement>("[data-find-bar]");
            if (bar) bar.hidden = true;
            this.findOpen = false;
            this.updateFindCount();
        }

        private updateFindCount(): void {
            const el = this.querySelector<HTMLElement>("[data-find-count]");
            if (!el) return;
            const total = this.findMatches.length;
            const current = total > 0 && this.findIndex >= 0 ? this.findIndex + 1 : 0;
            el.textContent = `${current} / ${total}`;
        }

        private highlightFindMatches(): void {
            const doc = this.findDoc;
            if (!doc) return;
            const activeRange = this.findIndex >= 0 ? this.findMatches[this.findIndex] : undefined;
            try {
                const win = doc.defaultView as (Window & {
                    CSS?: { highlights?: Map<string, unknown> };
                    Highlight?: new (...ranges: Range[]) => unknown;
                }) | null;
                if (win?.CSS?.highlights && typeof win.Highlight === "function") {
                    if (!doc.getElementById("sf-find-highlight-style")) {
                        const style = doc.createElement("style");
                        style.id = "sf-find-highlight-style";
                        style.textContent = "::highlight(sf-find){background-color:#fde047;color:#111}::highlight(sf-find-active){background-color:#fb923c;color:#111}";
                        (doc.head ?? doc.documentElement)?.append(style);
                    }
                    win.CSS.highlights.set("sf-find", new win.Highlight(...this.findMatches));
                    if (activeRange) {
                        win.CSS.highlights.set("sf-find-active", new win.Highlight(activeRange));
                    } else {
                        win.CSS.highlights.delete("sf-find-active");
                    }
                } else if (activeRange) {
                    const sel = doc.defaultView?.getSelection?.();
                    if (sel) {
                        sel.removeAllRanges();
                        sel.addRange(activeRange);
                    }
                }
            } catch {}
            if (activeRange) {
                try {
                    const parentEl = activeRange.startContainer.nodeType === 1
                        ? (activeRange.startContainer as Element)
                        : activeRange.startContainer.parentElement;
                    parentEl?.scrollIntoView?.({ block: "center", inline: "nearest" });
                } catch {}
            }
            this.updateFindCount();
        }

        private runFindInPage(rawQuery: string): void {
            this.clearFindHighlights();
            const query = rawQuery;
            const tab = this.active();
            if (!query || !tab?.iframe) {
                this.updateFindCount();
                return;
            }
            let doc: Document | null = null;
            try { doc = tab.iframe.contentDocument; } catch { doc = null; }
            const root = doc?.body ?? doc?.documentElement;
            if (!doc || !root) {
                this.updateFindCount();
                return;
            }
            const needle = this.findCaseSensitive ? query : query.toLocaleLowerCase();
            const skipTags = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "INPUT", "SELECT"]);
            const matches: Range[] = [];
            try {
                const walker = doc.createTreeWalker(root, 4 /* SHOW_TEXT */);
                let node: Node | null;
                while ((node = walker.nextNode()) && matches.length < 500) {
                    const text = node.nodeValue ?? "";
                    if (!text) continue;
                    const parent = node.parentElement;
                    if (!parent || skipTags.has(parent.tagName.toUpperCase())) continue;
                    const hay = this.findCaseSensitive ? text : text.toLocaleLowerCase();
                    let pos = 0;
                    while (matches.length < 500) {
                        const hit = hay.indexOf(needle, pos);
                        if (hit < 0) break;
                        const range = doc.createRange();
                        range.setStart(node, hit);
                        range.setEnd(node, hit + query.length);
                        matches.push(range);
                        pos = hit + Math.max(1, query.length);
                    }
                }
            } catch {}
            this.findDoc = doc;
            this.findMatches = matches;
            this.findIndex = matches.length > 0 ? 0 : -1;
            this.highlightFindMatches();
        }

        private stepFind(delta: 1 | -1): void {
            if (!this.findMatches.length) {
                const val = this.querySelector<HTMLInputElement>("[data-find-input]")?.value ?? "";
                if (val) this.runFindInPage(val);
                return;
            }
            this.findIndex = (this.findIndex + delta + this.findMatches.length) % this.findMatches.length;
            this.highlightFindMatches();
        }

        private hideOmniboxSuggestions(): void {
            this.omniboxRemoteGeneration++;
            if (this.omniboxRemoteTimer) {
                clearTimeout(this.omniboxRemoteTimer);
                this.omniboxRemoteTimer = undefined;
            }
            this.omniboxItems = [];
            this.omniboxIndex = -1;
            const list = this.querySelector<HTMLElement>("[data-omnibox-list]");
            if (list) {
                list.hidden = true;
                list.replaceChildren();
            }
        }

        private highlightOmniboxSelection(): void {
            const list = this.querySelector<HTMLElement>("[data-omnibox-list]");
            if (!list) return;
            for (const btn of Array.from(list.querySelectorAll<HTMLElement>("[data-omnibox-index]"))) {
                btn.classList.toggle("is-selected", Number(btn.dataset.omniboxIndex) === this.omniboxIndex);
            }
        }

        private activateOmniboxSuggestion(item: OmniboxSuggestion): void {
            this.hideOmniboxSuggestions();
            if (item.kind === "tab" && item.tabId) {
                this.select(item.tabId);
                return;
            }
            this.element<HTMLInputElement>("[data-address]").value = item.value;
            void this.navigate(item.value);
        }

        private renderOmniboxSuggestions(rawInput: string): void {
            const list = this.querySelector<HTMLElement>("[data-omnibox-list]");
            if (!list) return;
            const q = rawInput.trim().toLocaleLowerCase();
            const items: OmniboxSuggestion[] = [];
            const seenValues = new Set<string>();
            const push = (item: OmniboxSuggestion) => {
                if (items.length >= 7) return;
                const key = item.kind === "tab" ? `tab:${item.tabId}` : item.value.toLocaleLowerCase();
                if (seenValues.has(key)) return;
                seenValues.add(key);
                items.push(item);
            };
            if (!q) {
                // Empty query (e.g. on focus): Chrome offers recents first —
                // bookmarks, history, default sites, then internal pages.
                for (const bm of this.data.bookmarks) {
                    push({ kind: "bookmark", label: bm.title || bm.url, sub: bm.url, value: bm.url });
                }
                for (const h of this.data.history) {
                    push({ kind: "history", label: h.title || h.url, sub: h.url, value: h.url });
                }
                for (const sc of DEFAULT_SHORTCUTS) {
                    push({ kind: "shortcut", label: sc.title, sub: sc.url, value: sc.url });
                }
                for (const sf of SF_OMNIBOX_PAGES) {
                    push({ kind: "sf", label: sf.title, sub: sf.value, value: sf.value });
                }
            } else {
            // 1. Matching open tabs (Chrome "Switch to tab")
            for (const t of this.tabs) {
                if (t.id === this.activeId || !t.url) continue;
                const display = this.sfDisplay(t) ?? t.url;
                if (`${t.title} ${display}`.toLocaleLowerCase().includes(q)) {
                    push({ kind: "tab", label: t.title || display, sub: display, value: display, tabId: t.id });
                }
            }
            // 2. Internal sf:// pages
            for (const sf of SF_OMNIBOX_PAGES) {
                if (`${sf.value} ${sf.title}`.toLocaleLowerCase().includes(q)) {
                    push({ kind: "sf", label: sf.title, sub: sf.value, value: sf.value });
                }
            }
            // 3. Bookmarks
            for (const bm of this.data.bookmarks) {
                if (`${bm.title} ${bm.url}`.toLocaleLowerCase().includes(q)) {
                    push({ kind: "bookmark", label: bm.title || bm.url, sub: bm.url, value: bm.url });
                }
            }
            // 4. History
            for (const h of this.data.history) {
                if (`${h.title} ${h.url}`.toLocaleLowerCase().includes(q)) {
                    push({ kind: "history", label: h.title || h.url, sub: h.url, value: h.url });
                }
            }
            // 5. Default shortcuts
            for (const sc of DEFAULT_SHORTCUTS) {
                if (`${sc.title} ${sc.url}`.toLocaleLowerCase().includes(q)) {
                    push({ kind: "shortcut", label: sc.title, sub: sc.url, value: sc.url });
                }
            }
            }

            this.omniboxItems = items;
            this.omniboxIndex = -1;
            if (!items.length) {
                this.hideOmniboxSuggestions();
                if (q) this.scheduleRemoteOmniboxSuggestions(rawInput.trim());
                return;
            }
            this.renderOmniboxList();
            if (q) this.scheduleRemoteOmniboxSuggestions(rawInput.trim());
        }

        private renderOmniboxList(): void {
            const list = this.querySelector<HTMLElement>("[data-omnibox-list]");
            if (!list) return;
            const badges: Record<OmniboxSuggestion["kind"], string> = {
                tab: "Switch to tab",
                sf: "Superfission",
                bookmark: "Bookmark",
                history: "History",
                shortcut: "Site",
                search: "Search",
            };
            const fragment = document.createDocumentFragment();
            this.omniboxItems.forEach((item, index) => {
                const li = document.createElement("li");
                li.setAttribute("role", "option");
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "workspace-omnibox-item";
                btn.dataset.omniboxIndex = String(index);
                const kind = document.createElement("span");
                kind.className = "workspace-omnibox-kind";
                kind.textContent = badges[item.kind];
                const text = document.createElement("span");
                text.className = "workspace-omnibox-text";
                text.textContent = item.label;
                const sub = document.createElement("span");
                sub.className = "workspace-omnibox-sub";
                sub.textContent = item.sub;
                btn.append(kind, text, sub);
                li.append(btn);
                fragment.append(li);
            });
            list.replaceChildren(fragment);
            list.hidden = false;
        }

        private scheduleRemoteOmniboxSuggestions(query: string): void {
            const generation = ++this.omniboxRemoteGeneration;
            if (this.omniboxRemoteTimer) clearTimeout(this.omniboxRemoteTimer);
            this.omniboxRemoteTimer = undefined;
            if (query.length < 2 || webUrl(query) || this.isDirectHostAddress(query)) return;
            const signal = this.events?.signal;
            if (!signal || !this.current(signal)) return;
            this.omniboxRemoteTimer = setTimeout(() => {
                void this.fetchRemoteOmniboxSuggestions(query, generation);
            }, 300);
        }

        private async fetchRemoteOmniboxSuggestions(query: string, generation: number): Promise<void> {
            const signal = this.events?.signal;
            if (!signal || !this.current(signal) || generation !== this.omniboxRemoteGeneration) return;
            const client = (window as unknown as { client?: { fetch?: (u: string) => Promise<Response> } }).client;
            if (!client || typeof client.fetch !== "function") return;
            try {
                let timer: ReturnType<typeof setTimeout> | undefined;
                const response = await Promise.race([
                    client.fetch(`https://duckduckgo.com/ac/?q=${encodeURIComponent(query)}&type=list`),
                    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 3000); }),
                ]).finally(() => clearTimeout(timer));
                if (!this.current(signal) || generation !== this.omniboxRemoteGeneration) return;
                if (!response?.ok) return;
                const data = await response.json().catch(() => null) as unknown;
                if (!this.current(signal) || generation !== this.omniboxRemoteGeneration) return;
                const suggestions = Array.isArray((data as { 1?: unknown } | null)?.[1])
                    ? ((data as { 1: unknown[] })[1] as unknown[])
                    : [];
                if (!suggestions.length) return;
                const seen = new Set(this.omniboxItems.map((item) => item.value.toLocaleLowerCase()));
                let added = false;
                for (const suggestion of suggestions) {
                    if (typeof suggestion !== "string" || !suggestion.trim()) continue;
                    if (this.omniboxItems.length >= 10) break;
                    const key = suggestion.toLocaleLowerCase();
                    if (seen.has(key)) continue;
                    seen.add(key);
                    this.omniboxItems.push({
                        kind: "search",
                        label: suggestion,
                        sub: this.isJapanese() ? "検索" : "Search",
                        value: suggestion,
                    });
                    added = true;
                }
                if (added) this.renderOmniboxList();
            } catch {}
        }

        private toggleTabSearch(): void {
            if (this.tabSearchOpen) this.closeTabSearch();
            else this.openTabSearch();
        }

        private openTabSearch(): void {
            const box = this.querySelector<HTMLElement>("[data-tab-search]");
            const input = this.querySelector<HTMLInputElement>("[data-tab-search-input]");
            if (!box || !input) return;
            this.closeSiteInfo();
            this.closeMediaSessions();
            this.closeTabContextMenu();
            box.hidden = false;
            this.tabSearchOpen = true;
            this.querySelector<HTMLButtonElement>('[data-action="toggle-tab-search"]')?.setAttribute("aria-expanded", "true");
            input.value = "";
            this.renderTabSearch();
            input.focus();
        }

        private highlightTabSearchSelection(): void {
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>("[data-tab-search-index]"))) {
                const selected = Number(btn.dataset.tabSearchIndex) === this.tabSearchIndex;
                btn.classList.toggle("is-selected", selected);
                if (selected) {
                    try { btn.scrollIntoView?.({ block: "nearest" }); } catch {}
                }
            }
        }

        private closeTabSearch(): void {
            const box = this.querySelector<HTMLElement>("[data-tab-search]");
            if (box) box.hidden = true;
            this.tabSearchOpen = false;
            this.tabSearchIndex = -1;
            this.querySelector<HTMLButtonElement>('[data-action="toggle-tab-search"]')?.setAttribute("aria-expanded", "false");
        }

        private renderTabSearch(): void {
            const list = this.querySelector<HTMLElement>("[data-tab-search-list]");
            if (!list) return;
            const q = (this.querySelector<HTMLInputElement>("[data-tab-search-input]")?.value ?? "").trim().toLocaleLowerCase();
            this.tabSearchIndex = -1;
            let rowIndex = 0;
            const frag = document.createDocumentFragment();
            const openMatches = this.tabs.filter((t) => !q || `${t.title} ${this.sfDisplay(t) ?? t.url} ${t.groupColor ?? ""} ${t.groupName ?? ""}`.toLocaleLowerCase().includes(q));
            const openHead = document.createElement("p");
            openHead.className = "workspace-tab-search-section";
            openHead.textContent = `Open tabs (${openMatches.length})`;
            frag.append(openHead);
            for (const t of openMatches) {
                const row = document.createElement("div");
                row.className = "workspace-tab-search-row";
                const btn = document.createElement("button");
                btn.type = "button";
                btn.dataset.action = "tab-search-select";
                btn.dataset.tabSearchIndex = String(rowIndex++);
                btn.dataset.id = t.id;
                const labelWrap = document.createElement("div");
                labelWrap.style.minWidth = "0";
                const title = document.createElement("span");
                title.textContent = `${t.pinned ? "📌 " : ""}${t.muted ? "🔇 " : ""}${t.title}`;
                const sub = document.createElement("small");
                sub.textContent = t.groupColor
                    ? `${this.tabGroupLabel(t)} · ${this.sfDisplay(t) ?? (t.url || "New tab")}`
                    : (this.sfDisplay(t) ?? (t.url || "New tab"));
                labelWrap.append(title, sub);
                btn.append(labelWrap);
                row.append(btn);
                if (!t.pinned) {
                    const closeBtn = document.createElement("button");
                    closeBtn.type = "button";
                    closeBtn.className = "workspace-icon-button";
                    closeBtn.dataset.action = "tab-search-close";
                    closeBtn.dataset.id = t.id;
                    closeBtn.setAttribute("aria-label", `Close ${t.title}`);
                    closeBtn.append(this.icon("m6 6 12 12M6 18 18 6"));
                    row.append(closeBtn);
                }
                frag.append(row);
            }
            const closedMatches = [...this.closedTabs].reverse().filter((c) => !q || `${c.title} ${c.url} ${c.groupName ?? ""}`.toLocaleLowerCase().includes(q));
            if (closedMatches.length) {
                const closedHead = document.createElement("p");
                closedHead.className = "workspace-tab-search-section";
                closedHead.textContent = `Recently closed (${closedMatches.length})`;
                frag.append(closedHead);
                closedMatches.forEach((entry, revIdx) => {
                    const origIdx = this.closedTabs.length - 1 - revIdx;
                    const row = document.createElement("div");
                    row.className = "workspace-tab-search-row";
                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.dataset.action = "tab-search-reopen";
                    btn.dataset.tabSearchIndex = String(rowIndex++);
                    btn.dataset.index = String(origIdx);
                    const labelWrap = document.createElement("div");
                    labelWrap.style.minWidth = "0";
                    const title = document.createElement("span");
                    title.textContent = entry.title || entry.url;
                    const sub = document.createElement("small");
                    sub.textContent = entry.url;
                    labelWrap.append(title, sub);
                    btn.append(labelWrap);
                    row.append(btn);
                    frag.append(row);
                });
            }
            list.replaceChildren(frag);
        }

        private toggleSiteInfo(): void {
            if (this.siteInfoOpen) this.closeSiteInfo();
            else this.openSiteInfo();
        }

        private openSiteInfo(): void {
            const box = this.querySelector<HTMLElement>("[data-site-info]");
            if (!box) return;
            this.closeTabSearch();
            this.closeMediaSessions();
            this.closeTabContextMenu();
            const tab = this.active();
            const sf = tab ? this.sfDisplay(tab) : null;
            const hostEl = box.querySelector<HTMLElement>("[data-site-info-host]");
            const descEl = box.querySelector<HTMLElement>("[data-site-info-desc]");
            const muteBtn = box.querySelector<HTMLButtonElement>("[data-site-mute-btn]");
            const copyBtn = box.querySelector<HTMLButtonElement>('[data-action="site-copy-url"]');
            const translateBtn = box.querySelector<HTMLButtonElement>("[data-site-translate-btn]");
            if (sf) {
                if (hostEl) hostEl.textContent = sf;
                if (descEl) descEl.textContent = "Built-in Superfission page running locally in your workspace.";
            } else if (tab?.url) {
                let host = tab.url;
                let secure = false;
                try {
                    const parsed = new URL(tab.url);
                    host = parsed.hostname;
                    secure = parsed.protocol === "https:";
                } catch {}
                if (hostEl) hostEl.textContent = host;
                if (descEl) {
                    descEl.textContent = secure
                        ? "HTTPS page proxied through your Superfission Wisp connection."
                        : "HTTP page proxied through your Superfission Wisp connection.";
                }
            } else {
                if (hostEl) hostEl.textContent = "Superfission";
                if (descEl) descEl.textContent = "New tab page — enter any web address or search query.";
            }
            if (muteBtn) {
                muteBtn.hidden = !tab?.iframe;
                muteBtn.textContent = tab?.muted ? "Unmute site" : "Mute site";
            }
            if (copyBtn) copyBtn.disabled = !tab?.url;
            if (translateBtn) {
                const jp = this.isJapanese();
                translateBtn.textContent = jp ? "ページを翻訳" : "Translate page";
                translateBtn.disabled = !tab || !!tab.panelKind || !!tab.sfRoute || !!tab.blobUrl || !webUrl(tab.url);
            }
            const anchor = this.querySelector<HTMLElement>("[data-site-icon]")?.getBoundingClientRect();
            if (anchor && anchor.width > 0) {
                box.style.left = `${Math.max(8, Math.min((window.innerWidth || 1024) - 310, Math.round(anchor.left)))}px`;
                box.style.top = `${Math.round(anchor.bottom + 8)}px`;
            }
            box.hidden = false;
            this.siteInfoOpen = true;
            this.querySelector<HTMLElement>("[data-site-icon]")?.setAttribute("aria-expanded", "true");
        }

        private closeSiteInfo(): void {
            const box = this.querySelector<HTMLElement>("[data-site-info]");
            if (box) box.hidden = true;
            this.siteInfoOpen = false;
            this.querySelector<HTMLElement>("[data-site-icon]")?.setAttribute("aria-expanded", "false");
        }

        private openShortcutsPopover(): void {
            const box = this.querySelector<HTMLElement>("[data-shortcuts-pop]");
            const list = box?.querySelector<HTMLElement>("[data-shortcuts-list]");
            if (!box || !list) return;
            this.closeSiteInfo();
            this.closeMediaSessions();
            this.closeTabSearch();
            this.closeTabContextMenu();
            this.closeGroupContextMenu();
            this.closeBookmarkPopover(false);
            const jp = this.isJapanese();
            const titleEl = box.querySelector<HTMLElement>("[data-shortcuts-title]");
            if (titleEl) titleEl.textContent = jp ? "キーボードショートカット" : "Keyboard shortcuts";
            box.setAttribute("aria-label", jp ? "キーボードショートカット" : "Keyboard shortcuts");
            const rows: Array<[string, string]> = jp ? [
                ["Ctrl+T", "新しいタブ"],
                ["Ctrl+W", "現在のタブを閉じる"],
                ["Ctrl+Tab / Ctrl+PageDown", "次のタブ"],
                ["Ctrl+Shift+Tab / Ctrl+PageUp", "前のタブ"],
                ["Ctrl+Shift+PageDown / PageUp", "タブを移動"],
                ["Ctrl+1–9", "タブ番号に移動"],
                ["Ctrl+L / Ctrl+K", "アドレスバーにフォーカス"],
                ["Ctrl+F / Ctrl+G", "ページ内検索 / 次の一致"],
                ["Ctrl+R / F5", "再読み込み"],
                ["Ctrl+D", "ブックマーク"],
                ["Ctrl+= / Ctrl+- / Ctrl+0", "ズームイン / アウト / リセット"],
                ["Ctrl+S", "ページを保存"],
                ["Ctrl+Shift+S", "スクリーンショット"],
                ["Ctrl+Shift+C", "ページのURLをコピー"],
                ["Ctrl+Shift+K", "クロークを切り替え"],
                ["Ctrl+Shift+T", "閉じたタブを再度開く"],
                ["Ctrl+Shift+A", "タブを検索"],
                ["Ctrl+Shift+V", "垂直タブを切り替え"],
                ["Ctrl+Shift+L", "Superfission Lens"],
                ["Ctrl+Shift+P", "コマンドパレット"],
                ["Ctrl+Shift+I / F12", "DevTools（コンソール・要素・ネットワーク）"],
                ["Ctrl+J / Ctrl+H / Ctrl+Shift+O", "ダウンロード / 履歴 / ブックマーク"],
                ["F11", "全画面表示"],
                ["Esc", "ポップオーバーを閉じる"],
                ["矢印キー（タブ上）", "タブを移動"],
            ] : [
                ["Ctrl+T", "New tab"],
                ["Ctrl+W", "Close current tab"],
                ["Ctrl+Tab / Ctrl+PageDown", "Next tab"],
                ["Ctrl+Shift+Tab / Ctrl+PageUp", "Previous tab"],
                ["Ctrl+Shift+PageDown / PageUp", "Move tab"],
                ["Ctrl+1–9", "Go to tab number"],
                ["Ctrl+L / Ctrl+K", "Focus address bar"],
                ["Ctrl+F / Ctrl+G", "Find in page / next match"],
                ["Ctrl+R / F5", "Reload"],
                ["Ctrl+D", "Bookmark this page"],
                ["Ctrl+= / Ctrl+- / Ctrl+0", "Zoom in / out / reset"],
                ["Ctrl+S", "Save page"],
                ["Ctrl+Shift+S", "Screenshot"],
                ["Ctrl+Shift+C", "Copy page URL"],
                ["Ctrl+Shift+K", "Toggle cloak"],
                ["Ctrl+Shift+T", "Reopen closed tab"],
                ["Ctrl+Shift+A", "Search tabs"],
                ["Ctrl+Shift+V", "Toggle vertical tabs"],
                ["Ctrl+Shift+L", "Superfission Lens"],
                ["Ctrl+Shift+P", "Command palette"],
                ["Ctrl+Shift+I / F12", "DevTools (console, elements, network)"],
                ["Ctrl+J / Ctrl+H / Ctrl+Shift+O", "Downloads / History / Bookmarks"],
                ["F11", "Toggle fullscreen"],
                ["Esc", "Close popover"],
                ["Arrow keys (on a tab)", "Move between tabs"],
            ];
            const frag = document.createDocumentFragment();
            for (const [keys, label] of rows) {
                const row = document.createElement("div");
                row.className = "workspace-shortcut-row";
                const kbd = document.createElement("kbd");
                kbd.textContent = keys;
                const desc = document.createElement("span");
                desc.textContent = label;
                row.append(kbd, desc);
                frag.append(row);
            }
            list.replaceChildren(frag);
            this.shortcutsPopOpen = true;
            box.hidden = false;
        }

        private closeShortcutsPopover(): void {
            const box = this.querySelector<HTMLElement>("[data-shortcuts-pop]");
            if (box) box.hidden = true;
            this.shortcutsPopOpen = false;
        }

        private toggleMediaSessions(): void {
            if (this.mediaSessionsOpen) this.closeMediaSessions();
            else this.openMediaSessions();
        }

        private openMediaSessions(): void {
            const box = this.querySelector<HTMLElement>("[data-media-sessions]");
            if (!box) return;
            if (!this.tabs.some((tab) => tab.audible)) return;
            this.closeSiteInfo();
            this.closeTabSearch();
            this.closeBookmarkPopover(false);
            this.closeTabContextMenu();
            this.mediaSessionsOpen = true;
            this.renderMediaSessions();
            if (!this.mediaSessionsOpen) return;
            box.hidden = false;
            const anchor = this.querySelector<HTMLElement>("[data-media-btn]")?.getBoundingClientRect();
            if (anchor && anchor.width > 0) {
                const width = box.offsetWidth || 320;
                box.style.right = "auto";
                box.style.left = `${Math.max(8, Math.min((window.innerWidth || 1024) - width - 8, Math.round(anchor.right - width)))}px`;
                box.style.top = `${Math.round(anchor.bottom + 8)}px`;
            }
            this.querySelector<HTMLElement>("[data-media-btn]")?.setAttribute("aria-expanded", "true");
        }

        private closeMediaSessions(): void {
            const box = this.querySelector<HTMLElement>("[data-media-sessions]");
            if (box) box.hidden = true;
            this.mediaSessionsOpen = false;
            this.querySelector<HTMLElement>("[data-media-btn]")?.setAttribute("aria-expanded", "false");
        }

        private renderMediaSessions(): void {
            const box = this.querySelector<HTMLElement>("[data-media-sessions]");
            const list = box?.querySelector<HTMLElement>("[data-media-list]");
            if (!box || !list) return;
            const jp = this.isJapanese();
            const titleEl = box.querySelector<HTMLElement>("[data-media-title]");
            if (titleEl) titleEl.textContent = jp ? "再生中のメディア" : "Playing media";
            box.setAttribute("aria-label", jp ? "再生中のメディア" : "Playing media");
            const rows = this.tabs.filter((tab) => tab.audible || tab.muted || this.tabHasMediaElements(tab));
            if (!rows.length) {
                this.closeMediaSessions();
                return;
            }
            const activeEl = document.activeElement as HTMLElement | null;
            const focusedAction = activeEl && box.contains(activeEl) ? activeEl.dataset?.action : undefined;
            const focusedId = focusedAction ? activeEl?.dataset.id : undefined;
            const focusedSliderKind = activeEl && box.contains(activeEl)
                ? (activeEl.dataset?.mediaSeek !== undefined ? "mediaSeek" : activeEl.dataset?.mediaVolume !== undefined ? "mediaVolume" : undefined)
                : undefined;
            const focusedSliderId = focusedSliderKind ? activeEl?.dataset.id : undefined;
            const focusedSliderIndex = focusedSliderKind ? activeEl?.dataset.mediaIndex : undefined;
            const frag = document.createDocumentFragment();
            for (const tab of rows) {
                const row = document.createElement("div");
                row.className = "workspace-media-row";
                row.setAttribute("role", "listitem");
                let host = tab.url;
                try { host = new URL(tab.url).hostname || tab.url; } catch {}
                const select = document.createElement("button");
                select.type = "button";
                select.dataset.action = "media-select";
                select.dataset.id = tab.id;
                select.setAttribute("aria-label", tab.title);
                const name = document.createElement("span");
                name.className = "workspace-media-row-title";
                name.textContent = tab.title;
                const sub = document.createElement("small");
                sub.className = "workspace-media-row-host";
                sub.textContent = this.sfDisplay(tab) ?? (host || tab.title || "New tab");
                select.append(name, sub);
                const mute = document.createElement("button");
                mute.type = "button";
                mute.dataset.action = "media-toggle-mute";
                mute.dataset.id = tab.id;
                const label = tab.muted
                    ? (jp ? `${tab.title} のミュートを解除` : `Unmute ${tab.title}`)
                    : (jp ? `${tab.title} をミュート` : `Mute ${tab.title}`);
                mute.setAttribute("aria-label", label);
                mute.title = label;
                mute.textContent = tab.muted ? (jp ? "ミュート解除" : "Unmute") : (jp ? "ミュート" : "Mute");
                row.append(select, mute);
                frag.append(row);
                let mediaElements: HTMLMediaElement[] = [];
                try {
                    mediaElements = Array.from(tab.iframe?.contentDocument?.querySelectorAll<HTMLMediaElement>("audio, video") ?? []).slice(0, 5);
                } catch {}
                mediaElements.forEach((media, mediaIndex) => {
                  try {
                    const subRow = document.createElement("div");
                    subRow.className = "workspace-media-subrow";
                    const tag = typeof media.tagName === "string" ? media.tagName.toLowerCase() : "";
                    const isVideo = tag === "video";
                    const kind = isVideo ? (jp ? "動画" : "Video") : (jp ? "音声" : "Audio");
                    let durationSeconds = 0;
                    try {
                        if (Number.isFinite(media.duration) && media.duration > 0) durationSeconds = media.duration;
                    } catch {}
                    let duration = "";
                    if (durationSeconds > 0) {
                        const total = Math.round(durationSeconds);
                        duration = ` · ${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
                    }
                    const head = document.createElement("div");
                    head.className = "workspace-media-subrow-head";
                    const label = document.createElement("span");
                    label.className = "workspace-media-subrow-label";
                    label.textContent = `${kind}${duration}${media.paused ? (jp ? " · 一時停止中" : " · paused") : ""}`;
                    const actions = document.createElement("span");
                    actions.className = "workspace-media-subrow-actions";
                    const toggle = document.createElement("button");
                    toggle.type = "button";
                    toggle.className = "workspace-media-element-toggle";
                    toggle.dataset.action = "media-element-toggle";
                    toggle.dataset.id = tab.id;
                    toggle.dataset.mediaIndex = String(mediaIndex);
                    toggle.textContent = media.paused ? (jp ? "再生" : "Play") : (jp ? "一時停止" : "Pause");
                    toggle.setAttribute("aria-label", media.paused ? `Play ${tab.title}` : `Pause ${tab.title}`);
                    actions.append(toggle);
                    if (isVideo) {
                        const pip = document.createElement("button");
                        pip.type = "button";
                        pip.className = "workspace-media-pip";
                        pip.dataset.action = "media-element-pip";
                        pip.dataset.id = tab.id;
                        pip.dataset.mediaIndex = String(mediaIndex);
                        pip.textContent = jp ? "小窓" : "PiP";
                        pip.setAttribute("aria-label", jp ? `${tab.title} を小窓表示` : `Picture-in-picture ${tab.title}`);
                        pip.title = jp ? "小窓表示（ピクチャーインピクチャー）" : "Picture-in-picture";
                        actions.append(pip);
                    }
                    head.append(label, actions);
                    subRow.append(head);
                    if (durationSeconds > 0) {
                        const seekRow = document.createElement("div");
                        seekRow.className = "workspace-media-slider-row";
                        const seekLabel = document.createElement("span");
                        seekLabel.textContent = jp ? "位置" : "Seek";
                        const seek = document.createElement("input");
                        seek.type = "range";
                        seek.className = "workspace-media-slider";
                        seek.min = "0";
                        seek.max = String(durationSeconds);
                        seek.step = "0.1";
                        let current = 0;
                        try { if (Number.isFinite(media.currentTime)) current = media.currentTime; } catch {}
                        seek.value = String(Math.max(0, Math.min(durationSeconds, current)));
                        seek.dataset.mediaSeek = "";
                        seek.dataset.id = tab.id;
                        seek.dataset.mediaIndex = String(mediaIndex);
                        seek.setAttribute("aria-label", jp ? `${tab.title} の再生位置` : `Seek ${tab.title}`);
                        seekRow.append(seekLabel, seek);
                        subRow.append(seekRow);
                    }
                    const volumeRow = document.createElement("div");
                    volumeRow.className = "workspace-media-slider-row";
                    const volumeLabel = document.createElement("span");
                    volumeLabel.textContent = jp ? "音量" : "Volume";
                    const volume = document.createElement("input");
                    volume.type = "range";
                    volume.className = "workspace-media-slider";
                    volume.min = "0";
                    volume.max = "1";
                    volume.step = "0.05";
                    let vol = 1;
                    try { if (Number.isFinite(media.volume)) vol = media.volume; } catch {}
                    volume.value = String(Math.max(0, Math.min(1, vol)));
                    volume.dataset.mediaVolume = "";
                    volume.dataset.id = tab.id;
                    volume.dataset.mediaIndex = String(mediaIndex);
                    volume.setAttribute("aria-label", jp ? `${tab.title} の音量` : `Volume ${tab.title}`);
                    volumeRow.append(volumeLabel, volume);
                    subRow.append(volumeRow);
                    frag.append(subRow);
                  } catch {}
                });
            }
            list.replaceChildren(frag);
            if (focusedAction && focusedId) {
                try { list.querySelector<HTMLElement>(`[data-action="${focusedAction}"][data-id="${focusedId}"]`)?.focus({ preventScroll: true }); } catch {}
            } else if (focusedSliderKind && focusedSliderId && focusedSliderIndex !== undefined) {
                try {
                    const attr = focusedSliderKind === "mediaSeek" ? "data-media-seek" : "data-media-volume";
                    list.querySelector<HTMLElement>(`[${attr}][data-id="${focusedSliderId}"][data-media-index="${focusedSliderIndex}"]`)?.focus({ preventScroll: true });
                } catch {}
            }
        }

        private async takeScreenshot(): Promise<void> {
            const signal = this.events?.signal;
            if (!signal || !this.current(signal)) return;
            const tab = this.active();
            const jp = this.isJapanese();
            if (!tab?.iframe || tab.panelKind || tab.discarded) {
                this.status(jp ? "ウェブページのタブを開いてからスクリーンショットを撮影してください。" : "Open a webpage tab first, then take a screenshot.");
                return;
            }
            if (typeof captureLensSelection !== "function") {
                this.status(jp ? "このタブではスクリーンショットを利用できません。" : "Screenshot capture is unavailable for this tab.");
                return;
            }
            const stage = this.element("[data-stage]");
            if (!stage) return;
            const sBox = stage.getBoundingClientRect();
            const iBox = tab.iframe.getBoundingClientRect();
            if (iBox.width < 48 || iBox.height < 48 || sBox.width < 48 || sBox.height < 48) {
                this.status(jp ? "このタブではスクリーンショットを利用できません。" : "Screenshot capture is unavailable for this tab.");
                return;
            }
            let dataUrl: string | null = null;
            try {
                const capture = await captureLensSelection(tab.iframe, stage, {
                    x: iBox.left - sBox.left,
                    y: iBox.top - sBox.top,
                    width: iBox.width,
                    height: iBox.height,
                }, { pageTitle: tab.title, pageUrl: tab.url });
                dataUrl = capture?.dataUrl ?? null;
            } catch {}
            if (!this.current(signal) || this.active() !== tab) return;
            if (!dataUrl) {
                this.status(jp ? "スクリーンショットを撮影できませんでした。レンズの高精細スクリーンキャプチャをお試しください。" : "Could not capture this tab. Try the Lens HD screen crop instead.");
                return;
            }
            const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
            const base = tab.title || tab.url || "tab";
            const filename = this.sanitizeDownloadName(`${base}-screenshot-${stamp}.jpg`);
            try {
                const link = document.createElement("a");
                link.href = dataUrl;
                link.download = filename;
                link.click();
            } catch {}
            this.recordDownload(filename, tab.url || filename);
            this.status(jp ? `スクリーンショットを保存しました: ${filename}` : `Screenshot saved as ${filename}.`);
        }

        private saveActivePage(): void {
            const tab = this.active();
            if (!tab?.iframe?.contentWindow) {
                this.status("Open a webpage tab first to save it.");
                return;
            }
            let html = "";
            try {
                html = tab.iframe.contentDocument?.documentElement?.outerHTML ?? "";
            } catch {
                this.status("Page source is not readable for this tab.");
                return;
            }
            if (!html) {
                this.status("Page source is not readable for this tab.");
                return;
            }
            let host = "";
            try { host = new URL(tab.url).hostname; } catch {}
            const base = tab.title?.trim() || host || "page";
            const filename = this.sanitizeDownloadName(`${base.replace(/\.(?:html?|xhtml)$/i, "")}.html`);
            let objectUrl: string | undefined;
            try {
                if (typeof URL.createObjectURL !== "function") throw new Error("downloads unavailable");
                objectUrl = URL.createObjectURL(new Blob([`<!doctype html>\n${html}`], { type: "text/html;charset=utf-8" }));
                const link = document.createElement("a");
                link.href = objectUrl;
                link.download = filename;
                link.click();
                this.recordDownload(filename, tab.url || filename);
                this.status2(`Saving ${filename}.`, `保存中: ${filename}`);
            } catch {
                this.status("Could not save this page.");
            } finally {
                if (objectUrl) setTimeout(() => { try { URL.revokeObjectURL(objectUrl!); } catch {} }, 1000);
            }
        }

        private printActiveTab(): void {
            const tab = this.active();
            if (!tab?.iframe?.contentWindow) {
                this.status("Open a webpage tab first to print it.");
                return;
            }
            try {
                tab.iframe.contentWindow.focus();
                tab.iframe.contentWindow.print();
            } catch {
                this.status("Could not open the print dialog for this page.");
            }
        }

        private readingMinutesForText(text: string): number {
            const cleaned = text.replace(/\s+/g, " ").trim();
            if (!cleaned) return 0;
            const minutes = this.isJapanese()
                ? cleaned.replace(/\s/g, "").length / 400
                : cleaned.split(" ").filter(Boolean).length / 200;
            return Math.max(1, Math.min(999, Math.round(minutes) || 1));
        }

        private readingMinutesForDoc(doc: Document | null | undefined): number | undefined {
            try {
                const root = doc?.querySelector("article") ?? doc?.querySelector("main") ?? doc?.body;
                if (!root) return undefined;
                const texts: string[] = [];
                for (const el of Array.from(root.querySelectorAll("p"))) {
                    const text = (el.textContent ?? "").trim();
                    if (text.length >= 40) texts.push(text);
                }
                const minutes = this.readingMinutesForText(texts.join("\n"));
                return minutes > 0 ? minutes : undefined;
            } catch {
                return undefined;
            }
        }

        private detectLanguageFromText(text: string): { isReliable: boolean; languages: Array<{ language: string; percentage: number }> } {
            const fallback = this.isJapanese() ? "ja" : "en";
            const result = { isReliable: false, languages: [{ language: fallback, percentage: 100 }] };
            const sample = String(text || "").slice(0, 6000);
            if (!sample.trim()) return result;
            const counts: Record<string, number> = { ja: 0, ko: 0, zh: 0, ru: 0, ar: 0, he: 0, hi: 0, th: 0, en: 0 };
            let han = 0;
            for (let i = 0; i < sample.length; i++) {
                const code = sample.charCodeAt(i);
                if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x31f0 && code <= 0x31ff)) counts.ja += 2;
                else if (code >= 0xac00 && code <= 0xd7af) counts.ko += 1;
                else if (code >= 0x0400 && code <= 0x04ff) counts.ru += 1;
                else if (code >= 0x0600 && code <= 0x06ff) counts.ar += 1;
                else if (code >= 0x0590 && code <= 0x05ff) counts.he += 1;
                else if (code >= 0x0900 && code <= 0x097f) counts.hi += 1;
                else if (code >= 0x0e00 && code <= 0x0e7f) counts.th += 1;
                else if (code >= 0x4e00 && code <= 0x9fff) han += 1;
                else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) counts.en += 1;
            }
            if (han > 0) {
                if (counts.ja > 0) counts.ja += han;
                else counts.zh += han;
            }
            const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
            if (!total) return result;
            const ranked = Object.entries(counts)
                .filter(([, value]) => value > 0)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([language, value]) => ({ language, percentage: Math.max(1, Math.round((value / total) * 100)) }));
            return {
                isReliable: ranked.length > 0 && ranked[0].percentage >= 60,
                languages: ranked,
            };
        }

        private detectLanguageInTab(tabId?: number): { isReliable: boolean; languages: Array<{ language: string; percentage: number }> } {
            let tab: BrowserTab | undefined;
            if (tabId !== undefined) {
                const found = this.extensionTabById(tabId);
                if (!found) throw new Error(`No tab with id: ${tabId}.`);
                tab = found.tab;
            } else {
                tab = this.active();
            }
            if (!tab?.iframe) throw new Error("No tab available to detect language.");
            let doc: Document | null = null;
            try { doc = tab.iframe.contentDocument; } catch {}
            if (!doc) throw new Error("Cannot read this tab.");
            const texts: string[] = [];
            try {
                for (const el of Array.from(doc.querySelectorAll("p, h1, h2, h3, li"))) {
                    const text = (el.textContent ?? "").trim();
                    if (text) texts.push(text);
                }
            } catch {}
            const sample = texts.length ? texts.join("\n") : String(doc.body?.textContent ?? "");
            return this.detectLanguageFromText(sample);
        }

        private readerHeuristic(doc: Document | null | undefined): boolean {
            try {
                const root = doc?.querySelector("article") ?? doc?.querySelector("main") ?? doc?.body;
                if (!root) return false;
                let paragraphs = 0;
                let chars = 0;
                for (const el of Array.from(root.querySelectorAll("p"))) {
                    const text = (el.textContent ?? "").trim();
                    if (text.length >= 40) {
                        paragraphs++;
                        chars += text.length;
                    }
                    if (paragraphs >= 3 && chars >= 800) return true;
                }
                return false;
            } catch {
                return false;
            }
        }

        private openReader(): void {
            const tab = this.active();
            if (!tab?.iframe || tab.isReader) return;
            let doc: Document | null = null;
            try { doc = tab.iframe.contentDocument; } catch {}
            const root = doc?.querySelector?.("article") ?? doc?.querySelector?.("main") ?? doc?.body;
            if (!doc || !root) {
                this.status("Reader mode isn't available for this page.");
                return;
            }
            const escapeText = (value: string) => value
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;");
            const blocks: string[] = [];
            const rawTexts: string[] = [];
            let chars = 0;
            try {
                for (const el of Array.from(root.querySelectorAll("h1, h2, h3, h4, p, li, blockquote, pre"))) {
                    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
                    if (text.length < 2) continue;
                    const tag = el.tagName.toLowerCase();
                    const isHeading = /^h[1-4]$/.test(tag);
                    if (!isHeading && text.length < 40) continue;
                    if (blocks.length && blocks[blocks.length - 1] === text) continue;
                    blocks.push(isHeading ? `<h2>${escapeText(text)}</h2>` : `<p>${escapeText(text)}</p>`);
                    if (!isHeading) rawTexts.push(text);
                    chars += text.length;
                    if (blocks.length >= 200 || chars >= 100_000) break;
                }
            } catch {}
            if (chars < 200) {
                this.status("Reader mode isn't available for this page.");
                return;
            }
            const title = (doc.title || tab.title || "Reader").trim().slice(0, 200);
            const sourceUrl = this.sfDisplay(tab) ?? tab.url;
            const readingMinutes = this.readingMinutesForText(rawTexts.join("\n"));
            if (readingMinutes > 0) tab.readingMinutes = readingMinutes;
            const closeStyle = "</" + "style>";
            const docHtml = [
                "<!doctype html><html><head><meta charset=\"utf-8\">",
                `<title>${escapeText(title)}</title>`,
                `<style>body{margin:0 auto;max-width:680px;padding:40px 20px 64px;background:#14171f;color:#edf2ff;font:18px/1.7 Georgia,serif}h1{font-size:28px;line-height:1.3}h2{margin-top:1.4em;font-size:22px}p{margin:1em 0}.sf-reading-meta{color:#9aa3b8;font-size:14px;margin:0 0 1.5em}${closeStyle}</head>`,
                `<body><h1>${escapeText(title)}</h1>`,
                readingMinutes > 0 ? `<p class="sf-reading-meta">${this.isJapanese() ? `約${readingMinutes}分で読めます` : `${readingMinutes} min read`}</p>` : "",
                ...blocks,
                "</" + "body></" + "html>",
            ].join("");
            let blobUrl: string | undefined;
            try {
                if (typeof URL.createObjectURL === "function") {
                    blobUrl = URL.createObjectURL(new Blob([docHtml], { type: "text/html;charset=utf-8" }));
                }
            } catch {}
            const created = this.newTab(Math.max(this.pinnedCount(), this.tabs.indexOf(tab) + 1));
            if (!created) {
                if (blobUrl) try { URL.revokeObjectURL(blobUrl); } catch {}
                return;
            }
            const iframe = document.createElement("iframe");
            iframe.title = `Reader: ${title}`;
            if (blobUrl) iframe.src = blobUrl;
            else iframe.srcdoc = docHtml;
            created.iframe = iframe;
            created.blobUrl = blobUrl;
            created.isReader = true;
            created.url = `reader:${sourceUrl}`;
            created.title = title;
            this.element("[data-stage]").append(iframe);
            this.select(created.id);
        }

        private viewPageSource(): void {
            const tab = this.active();
            if (!tab?.iframe?.contentDocument?.documentElement) {
                this.status("Open a webpage tab first to view its page source.");
                return;
            }
            let html = "";
            try {
                html = tab.iframe.contentDocument.documentElement.outerHTML;
            } catch {
                this.status("Page source is not readable for this tab.");
                return;
            }
            const escaped = html
                .slice(0, 500_000)
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;");
            const sourceUrl = this.sfDisplay(tab) ?? tab.url;
            const safeTitle = `view-source:${sourceUrl.replace(/[<>&"]/g, "")}`;
            const docHtml = [
                "<!doctype html>",
                "<" + "html>",
                "<" + "head><meta charset=\"utf-8\"><" + "title>", safeTitle, "</" + "title>",
                "<" + "style>body{margin:0;padding:16px 20px;background:#14171f;color:#e2e8f0;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;}</" + "style>",
                "</" + "head>",
                "<" + "body><pre>", escaped, "</pre></" + "body>",
                "</" + "html>",
            ].join("");
            let blobUrl: string | undefined;
            try {
                if (typeof URL.createObjectURL === "function") {
                    blobUrl = URL.createObjectURL(new Blob([docHtml], { type: "text/html;charset=utf-8" }));
                }
            } catch {
                blobUrl = undefined;
            }
            const created = this.newTab(Math.max(this.pinnedCount(), this.tabs.indexOf(tab) + 1));
            if (!created) {
                if (blobUrl) try { URL.revokeObjectURL(blobUrl); } catch {}
                return;
            }
            const iframe = document.createElement("iframe");
            iframe.title = `view-source:${sourceUrl}`;
            if (blobUrl) iframe.src = blobUrl;
            else iframe.srcdoc = docHtml;
            created.iframe = iframe;
            created.blobUrl = blobUrl;
            created.url = `view-source:${sourceUrl}`;
            created.title = `view-source:${tab.title || sourceUrl}`;
            this.element("[data-stage]").append(iframe);
            this.select(created.id);
            this.status(`Viewing source of ${sourceUrl}.`);
        }

        private toggleCloak(): void {
            const jp = this.isJapanese();
            try {
                let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
                if (!this.cloakActive) {
                    this.cloakSavedTitle = document.title;
                    this.cloakSavedIconHref = link?.getAttribute("href") ?? null;
                    this.cloakCreatedIcon = false;
                    if (!link) {
                        link = document.createElement("link");
                        link.rel = "icon";
                        document.head.append(link);
                        this.cloakCreatedIcon = true;
                    }
                    link.type = "image/svg+xml";
                    link.setAttribute("href", "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='5' fill='%234285f4'/%3E%3Cpath d='M7 4h8l4 4v12H7z' fill='%23fff'/%3E%3C/svg%3E");
                    document.title = jp ? "Google ドキュメント" : "Google Docs";
                    this.cloakActive = true;
                    this.status(jp ? "クロークを有効にしました。Ctrl+Shift+Kで戻ります。" : "Cloak on. Press Ctrl+Shift+K to restore.");
                } else {
                    document.title = this.cloakSavedTitle;
                    if (link) {
                        if (this.cloakCreatedIcon) link.remove();
                        else if (this.cloakSavedIconHref !== null) link.setAttribute("href", this.cloakSavedIconHref);
                    }
                    this.cloakActive = false;
                    this.cloakCreatedIcon = false;
                    this.status(jp ? "クロークを解除しました。" : "Cloak off.");
                }
            } catch {
                this.status(jp ? "クロークを利用できません。" : "Cloak is unavailable right now.");
            }
        }

        private async toggleFullscreen(): Promise<void> {
            try {
                if (document.fullscreenElement) {
                    await document.exitFullscreen();
                } else if (document.documentElement.requestFullscreen) {
                    await document.documentElement.requestFullscreen();
                }
            } catch {
                this.status2("Fullscreen mode is not available in this browser.", "このブラウザでは全画面表示を利用できません。");
            }
        }

        private decodeProxiedDownloadUrl(raw: string): string | null {
            try {
                const parsed = new URL(raw, window.location.href);
                if (parsed.origin !== window.location.origin) return null;
                let bestFrame: Frame | undefined;
                let bestPrefix = "";
                for (const tab of this.tabs) {
                    const prefix = tab.frame?.prefix;
                    const codec = tab.frame?.controller?.config?.codec;
                    if (prefix && typeof codec?.decode === "function"
                        && parsed.pathname.startsWith(prefix) && prefix.length > bestPrefix.length) {
                        bestPrefix = prefix;
                        bestFrame = tab.frame;
                    }
                }
                if (bestFrame) {
                    return webUrl(bestFrame.controller.config.codec.decode(parsed.pathname.slice(bestPrefix.length)) + parsed.search + parsed.hash);
                }
                const ctrl = (window as unknown as { controller?: { prefix?: string; config?: { codec?: { decode?: (value: string) => string } } } }).controller;
                if (ctrl?.prefix && typeof ctrl.config?.codec?.decode === "function" && parsed.pathname.startsWith(ctrl.prefix)) {
                    const rest = parsed.pathname.slice(ctrl.prefix.length);
                    const slash = rest.indexOf("/");
                    if (slash > 0) {
                        return webUrl(ctrl.config.codec.decode(rest.slice(slash + 1)) + parsed.search + parsed.hash);
                    }
                }
                return null;
            } catch {
                return null;
            }
        }

        private handleProxiedDownload(proxiedUrl: string, filenameHint: string | null): void {
            const decodedUrl = this.decodeProxiedDownloadUrl(proxiedUrl);
            if (!decodedUrl) return;
            let filename = filenameHint ? this.sanitizeDownloadName(filenameHint) : "";
            if (!filename) {
                try {
                    const segment = decodeURIComponent(new URL(decodedUrl).pathname.split("/").filter(Boolean).pop() ?? "");
                    filename = segment ? this.sanitizeDownloadName(segment) : "";
                } catch {}
            }
            if (!filename) {
                try { filename = `${new URL(decodedUrl).hostname}.download`; } catch { filename = "download"; }
            }
            const key = `${decodedUrl}\n${filename}`;
            const now = Date.now();
            if (this.lastProxiedDownload?.key === key && now - this.lastProxiedDownload.at < 3000) return;
            this.lastProxiedDownload = { key, at: now };
            this.recordDownload(filename, decodedUrl);
            this.status2(`Saving ${filename}.`, `保存中: ${filename}`);
        }

        private recordDownload(filename: string, url: string): void {
            const cleanName = uniqueFilename(sanitizeFilename(filename), this.downloads.map((item) => item.filename));
            this.downloads.unshift({
                id: crypto.randomUUID(),
                filename: cleanName,
                url,
                visitedAt: Date.now(),
            });
            try {
                let feature = createFeatureDownload({ filename: cleanName, url });
                const started = transitionFeatureDownload(feature, "start");
                if (started) feature = started;
                const completed = transitionFeatureDownload(feature, "complete");
                if (completed) feature = completed;
                this.toolkitDownloads = [feature, ...this.toolkitDownloads].slice(0, 200);
                localStorage.setItem(TOOLKIT_DOWNLOADS_KEY, JSON.stringify(this.toolkitDownloads));
            } catch {}
            if (this.downloads.length > 100) this.downloads.length = 100;
            if (this.library === "downloads" && !this.element("[data-library]").hidden) {
                this.renderLibrary();
            }
        }

        private showLibrary(kind: "bookmarks" | "history" | "downloads" | "reading"): void {
            this.library = kind;
            this.libraryFolder = "";
            this.element("[data-library]").hidden = false;
            this.element<HTMLInputElement>("[data-filter]").value = "";
            this.renderLibrary();
            this.element<HTMLInputElement>("[data-filter]").focus();
            this.libraryExpanded();
        }

        private closeLibrary(): void {
            this.element("[data-library]").hidden = true;
            this.libraryExpanded();
            const compact = window.matchMedia?.("(max-width: 480px)").matches;
            const fallback = this.library === "downloads" || this.library === "reading" || (compact && this.library === "history") ? "bookmarks" : this.library;
            this.querySelector<HTMLElement>(`[data-action="${fallback}"]`)?.focus();
        }

        private libraryExpanded(): void {
            const open = !this.element("[data-library]").hidden;
            for (const kind of ["bookmarks", "history"]) {
                this.element(`[data-action="${kind}"]`).setAttribute("aria-expanded", String(open && kind === this.library));
            }
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>("[data-library-tab]"))) {
                btn.setAttribute("aria-selected", String(btn.dataset.libraryTab === this.library));
            }
        }

        private renderLibrary(): void {
            const jpTitles = this.isJapanese();
            const titles = jpTitles ? {
                bookmarks: "ブックマーク", history: "履歴", downloads: "ダウンロード",
                reading: "あとで読むリスト",
            } : {
                bookmarks: "Bookmarks", history: "History", downloads: "Downloads",
                reading: "Reading list",
            };
            this.element("[data-library-title]").textContent = titles[this.library];
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>("[data-library-tab]"))) {
                btn.setAttribute("aria-selected", String(btn.dataset.libraryTab === this.library));
            }
            const query = this.element<HTMLInputElement>("[data-filter]").value.trim().toLocaleLowerCase();
            const folderSelect = this.querySelector<HTMLSelectElement>("[data-library-folder]");
            if (folderSelect) {
                const jp = this.isJapanese();
                const names = bookmarkFolderNames(this.data.bookmarks);
                if (!this.libraryFolder || !names.includes(this.libraryFolder)) this.libraryFolder = "";
                const options = document.createDocumentFragment();
                const all = document.createElement("option");
                all.value = "";
                all.textContent = jp ? "すべてのフォルダ" : "All folders";
                options.append(all);
                for (const folder of names) {
                    const option = document.createElement("option");
                    option.value = folder;
                    option.textContent = this.bookmarkFolderLabel(folder);
                    options.append(option);
                }
                folderSelect.replaceChildren(options);
                folderSelect.value = this.libraryFolder;
                folderSelect.hidden = this.library !== "bookmarks";
            }
            const folderActions = this.querySelector<HTMLElement>("[data-folder-actions]");
            const folderForm = this.querySelector<HTMLElement>("[data-folder-form]");
            const customFolder = this.library === "bookmarks" && !!this.libraryFolder
                && this.libraryFolder !== BOOKMARKS_BAR_FOLDER && this.libraryFolder !== OTHER_BOOKMARKS_FOLDER;
            if (folderActions) folderActions.hidden = !customFolder;
            if (folderForm && !customFolder) folderForm.hidden = true;
            const renameLabel = this.querySelector<HTMLElement>("[data-folder-rename-label]");
            if (renameLabel) renameLabel.textContent = jpTitles ? "フォルダ名を変更" : "Rename folder";
            const deleteLabel = this.querySelector<HTMLElement>("[data-folder-delete-label]");
            if (deleteLabel) deleteLabel.textContent = jpTitles ? "フォルダを削除" : "Delete folder";
            const folderSaveLabel = this.querySelector<HTMLElement>("[data-folder-save-label]");
            if (folderSaveLabel) folderSaveLabel.textContent = jpTitles ? "保存" : "Save";
            const folderCancelLabel = this.querySelector<HTMLElement>("[data-folder-cancel-label]");
            if (folderCancelLabel) folderCancelLabel.textContent = jpTitles ? "キャンセル" : "Cancel";
            const rangeSelect = this.querySelector<HTMLSelectElement>("[data-history-range]");
            if (rangeSelect) {
                rangeSelect.disabled = this.library !== "history";
                const optionLabels: Record<string, [string, string]> = {
                    hour: ["Last hour", "過去1時間"],
                    day: ["Last day", "過去1日"],
                    week: ["Last week", "過去1週間"],
                    all: ["All time", "すべての期間"],
                };
                for (const option of Array.from(rangeSelect.options)) {
                    const labels = optionLabels[option.value];
                    if (labels) option.textContent = jpTitles ? labels[1] : labels[0];
                }
            }
            const rangeLabel = this.querySelector<HTMLElement>("[data-history-range-label]");
            if (rangeLabel) rangeLabel.textContent = jpTitles ? "履歴の削除範囲" : "Delete history from";
            const rangeDeleteLabel = this.querySelector<HTMLElement>("[data-history-range-delete-label]");
            if (rangeDeleteLabel) rangeDeleteLabel.textContent = jpTitles ? "該当する履歴を削除" : "Delete matching history";
            const root = this.element("[data-library-items]");
            const focusInList = root.contains(document.activeElement);
            const fragment = document.createDocumentFragment();
            if (this.library === "downloads") {
                const items = query
                    ? this.downloads.filter((d) => `${d.filename} ${d.url}`.toLocaleLowerCase().includes(query))
                    : this.downloads;
                if (!items.length) {
                    const empty = document.createElement("li");
                    empty.textContent = query
                        ? (jpTitles ? "一致するダウンロードがありません。" : "No matching downloads.")
                        : (jpTitles ? "このセッションではまだダウンロードがありません。" : "No downloads in this session yet.");
                    fragment.append(empty);
                }
                for (const dl of items) {
                    const item = document.createElement("li");
                    const open = document.createElement("button");
                    open.type = "button";
                    open.dataset.action = "open-page";
                    open.dataset.url = dl.url;
                    const title = document.createElement("span");
                    title.textContent = dl.filename;
                    const url = document.createElement("small");
                    url.textContent = dl.url;
                    open.append(title, url);
                    item.append(open);
                    const remove = document.createElement("button");
                    remove.type = "button";
                    remove.dataset.action = "remove-download";
                    remove.dataset.id = dl.id;
                    remove.append(this.icon("m6 6 12 12M6 18 18 6"));
                    remove.setAttribute("aria-label", `Remove ${dl.filename}`);
                    item.append(remove);
                    fragment.append(item);
                }
                root.replaceChildren(fragment);
                if (focusInList && !root.contains(document.activeElement)) {
                    this.element<HTMLInputElement>("[data-filter]").focus();
                }
                return;
            }
            const source: SavedPage[] = this.library === "reading"
                ? this.readingList
                : this.data[this.library as "bookmarks" | "history"];
            let pages = query ? source.filter((page) => `${page.title} ${page.url}`.toLocaleLowerCase().includes(query)) : source;
            if (this.library === "bookmarks" && this.libraryFolder) {
                pages = pages.filter((page) => bookmarkFolder(page) === this.libraryFolder);
            }
            if (!pages.length) {
                const empty = document.createElement("li");
                empty.textContent = query
                    ? (jpTitles ? "一致するページがありません。" : "No matching saved pages.")
                    : this.library === "reading"
                        ? (jpTitles ? "あとで読むページはまだありません。" : "No pages saved for reading yet.")
                        : this.library === "history" && !this.data.saveVisits
                            ? (jpTitles ? "履歴の保存はオフです。" : "History saving is off.")
                            : (jpTitles ? "保存されたページはまだありません。" : "No saved pages yet.");
                fragment.append(empty);
            }
            for (const page of pages) {
                const item = document.createElement("li");
                const open = document.createElement("button");
                open.type = "button";
                open.dataset.action = "open-page";
                open.dataset.url = page.url;
                if (this.library === "reading") {
                    const readingPage = page as ReadingPage;
                    open.dataset.read = String(readingPage.read);
                    if (!readingPage.read) {
                        open.setAttribute("aria-label", jpTitles
                            ? `${page.title}（未読）`
                            : `${page.title} (unread)`);
                    }
                }
                const title = document.createElement("span");
                title.textContent = page.title || new URL(page.url).hostname;
                const url = document.createElement("small");
                url.textContent = page.url;
                open.append(title, url);
                item.append(open);
                const remove = document.createElement("button");
                remove.type = "button";
                remove.dataset.action = "remove-page";
                remove.dataset.url = page.url;
                remove.append(this.icon("m6 6 12 12M6 18 18 6"));
                remove.setAttribute("aria-label", `Remove ${page.title || page.url}`);
                item.append(remove);
                fragment.append(item);
            }
            if (this.library === "history" && this.closedTabs.length) {
                const closedMatches = [...this.closedTabs].reverse()
                    .filter((entry) => !query || `${entry.title} ${entry.url}`.toLocaleLowerCase().includes(query));
                if (closedMatches.length) {
                    const section = document.createElement("li");
                    section.className = "workspace-library-section";
                    const sectionLabel = document.createElement("span");
                    sectionLabel.textContent = jpTitles ? "最近閉じたタブ" : "Recently closed";
                    const clearBtn = document.createElement("button");
                    clearBtn.type = "button";
                    clearBtn.className = "workspace-library-section-clear";
                    clearBtn.dataset.action = "closed-clear";
                    clearBtn.textContent = jpTitles ? "消去" : "Clear";
                    section.append(sectionLabel, clearBtn);
                    fragment.append(section);
                    for (const entry of closedMatches) {
                        const item = document.createElement("li");
                        const open = document.createElement("button");
                        open.type = "button";
                        open.dataset.action = "closed-reopen";
                        open.dataset.closedId = entry.id;
                        const title = document.createElement("span");
                        title.textContent = entry.title || entry.url;
                        const url = document.createElement("small");
                        url.textContent = entry.url;
                        open.append(title, url);
                        item.append(open);
                        const remove = document.createElement("button");
                        remove.type = "button";
                        remove.dataset.action = "closed-remove";
                        remove.dataset.closedId = entry.id;
                        remove.append(this.icon("m6 6 12 12M6 18 18 6"));
                        remove.setAttribute("aria-label", jpTitles ? `${entry.title} を削除` : `Remove ${entry.title || entry.url}`);
                        item.append(remove);
                        fragment.append(item);
                    }
                }
            }
            root.replaceChildren(fragment);
            if (focusInList && !root.contains(document.activeElement)) {
                this.element<HTMLInputElement>("[data-filter]").focus();
            }
        }

        private async importBookmarks(input: HTMLInputElement): Promise<void> {
            const signal = this.events?.signal;
            if (!signal || !this.current(signal)) return;
            try {
                const file = input.files?.[0];
                if (!file) return;
                if (file.size > 1_000_000) throw new Error("Choose a bookmark JSON file smaller than 1 MB.");
                const value = JSON.parse(await file.text());
                if (!this.current(signal)) return;
                if (!value || value.version !== 1 || !Array.isArray(value.bookmarks)) throw new Error("This is not a supported Superfission bookmark export.");
                const imported = savedPages(value.bookmarks, MAX_BOOKMARKS, true);
                if (!imported.length) throw new Error("No valid HTTP(S) bookmarks were found in this file.");
                this.data.bookmarks = savedPages([...this.data.bookmarks, ...imported], MAX_BOOKMARKS, true);
                this.persist();
                this.updateBookmark();
                this.renderSavedPages();
                this.renderLibrary();
                this.status(`Bookmarks imported. ${this.data.bookmarks.length} saved in total (limit ${MAX_BOOKMARKS}).`);
            } catch (error) {
                if (this.current(signal)) this.status(error instanceof Error ? error.message : "Bookmarks could not be imported.");
            } finally {
                input.value = "";
            }
        }

        private exportBookmarks(): void {
            const blob = new Blob([JSON.stringify({ version: 1, bookmarks: this.data.bookmarks.map((page) => ({ ...page, folder: bookmarkFolder(page) })) }, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = "superfission-bookmarks.json";
            link.click();
            this.recordDownload("superfission-bookmarks.json", "sf://bookmarks");
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            this.status("Bookmark export prepared. It includes saved page addresses; share it carefully.");
        }

        // Google Translate's proxied hostname form: dots in the origin host
        // become dashes under -translate.goog, with _x_tr_* query params.
        private translateUrlFor(rawUrl: string): string | null {
            const url = webUrl(rawUrl);
            if (!url) return null;
            try {
                const parsed = new URL(url);
                const tl = this.isJapanese() ? "ja" : "en";
                const host = `${parsed.hostname.replace(/\./g, "-")}-translate.goog`;
                const query = new URLSearchParams(parsed.search);
                query.set("_x_tr_sl", "auto");
                query.set("_x_tr_tl", tl);
                query.set("_x_tr_hl", tl);
                query.set("_x_tr_pto", "wapp");
                return `https://${host}${parsed.pathname}?${query.toString()}${parsed.hash}`;
            } catch {
                return null;
            }
        }

        private toolkitRead(key: string): string | null {
            try { return localStorage.getItem(key); } catch { return null; }
        }

        private toolkitReadJson(key: string): unknown {
            const raw = this.toolkitRead(key);
            if (!raw) return null;
            try { return JSON.parse(raw); } catch { return null; }
        }

        private toolkitStore(key: string, value: string): void {
            try { localStorage.setItem(key, value); } catch {}
        }

        private loadToolkitStores(): void {
            this.toolkitNotes = parseNotes(this.toolkitReadJson(TOOLKIT_NOTES_KEY));
            this.toolkitCollections = parseCollections(this.toolkitReadJson(TOOLKIT_COLLECTIONS_KEY));
            this.toolkitSnapshots = parseSessionSnapshots(this.toolkitReadJson(TOOLKIT_SNAPSHOTS_KEY));
            this.toolkitOneTabLists = parseOneTabLists(this.toolkitReadJson(TOOLKIT_ONETAB_KEY));
            this.toolkitDownloads = parseDownloads(this.toolkitReadJson(TOOLKIT_DOWNLOADS_KEY));
            this.toolkitPermissions = parseSitePermissionSets(this.toolkitReadJson(TOOLKIT_PERMISSIONS_KEY));
            this.toolkitWorkspaces = parseWorkspaceState(this.toolkitRead(TOOLKIT_WORKSPACES_KEY));
            const containers = parseContainerState(this.toolkitRead(TOOLKIT_CONTAINERS_KEY));
            this.toolkitContainers = { containers: ensureDefaultContainer(containers.containers), rules: containers.rules };
            this.toolkitProfiles = parseProfiles(this.toolkitReadJson(TOOLKIT_PROFILES_KEY));
            if (!this.toolkitProfiles.length) {
                const created = createProfile([], "Default");
                if (created) this.toolkitProfiles = [created];
            }
            const savedProfile = this.toolkitRead(TOOLKIT_ACTIVE_PROFILE_KEY) ?? "";
            this.toolkitActiveProfileId = this.toolkitProfiles.some((profile) => profile.id === savedProfile)
                ? savedProfile
                : (this.toolkitProfiles.find((profile) => profile.isDefault)?.id ?? this.toolkitProfiles[0]?.id ?? "");
            this.toolkitSearchEngines = parseSearchEngines(this.toolkitReadJson(TOOLKIT_SEARCH_ENGINES_KEY));
            this.toolkitAutofill = parseAutofillProfiles(this.toolkitReadJson(TOOLKIT_AUTOFILL_KEY));
            this.toolkitTranslateRules = parseTranslateRules(this.toolkitReadJson(TOOLKIT_TRANSLATE_RULES_KEY));
            this.toolkitTranslatePrefs = parseTranslatePrefs(this.toolkitReadJson(TOOLKIT_TRANSLATE_PREFS_KEY));
            this.toolkitReadingProgress = parseReadingProgressList(this.toolkitReadJson(TOOLKIT_READING_PROGRESS_KEY));
            const gestures = parseGestureBindings(this.toolkitReadJson(TOOLKIT_GESTURES_KEY));
            this.toolkitGestureBindings = gestures.length ? gestures : [...DEFAULT_GESTURES];
            this.gesturesEnabled = this.toolkitRead(TOOLKIT_GESTURES_ENABLED_KEY) === "1";
            this.toolkitNativeHosts = parseNativeHostRegistry(this.toolkitReadJson(TOOLKIT_NATIVE_HOSTS_KEY));
            this.storageAccessGrants = StorageAccessGrants.deserialize(this.toolkitReadJson(STORAGE_ACCESS_GRANTS_KEY));
        }

        private saveToolkitStores(): void {
            this.toolkitStore(TOOLKIT_NOTES_KEY, serializeNotes(this.toolkitNotes));
            this.toolkitStore(TOOLKIT_COLLECTIONS_KEY, serializeCollections(this.toolkitCollections));
            this.toolkitStore(TOOLKIT_SNAPSHOTS_KEY, serializeSessionSnapshots(this.toolkitSnapshots));
            this.toolkitStore(TOOLKIT_ONETAB_KEY, serializeOneTabLists(this.toolkitOneTabLists));
            this.toolkitStore(TOOLKIT_DOWNLOADS_KEY, JSON.stringify(this.toolkitDownloads));
            this.toolkitStore(TOOLKIT_PERMISSIONS_KEY, serializeSitePermissionSets(this.toolkitPermissions));
            this.toolkitStore(TOOLKIT_WORKSPACES_KEY, serializeWorkspaces(this.toolkitWorkspaces));
            this.toolkitStore(TOOLKIT_CONTAINERS_KEY, serializeContainerState(this.toolkitContainers));
            this.toolkitStore(TOOLKIT_PROFILES_KEY, serializeProfiles(this.toolkitProfiles));
            this.toolkitStore(TOOLKIT_ACTIVE_PROFILE_KEY, this.toolkitActiveProfileId);
            this.toolkitStore(TOOLKIT_SEARCH_ENGINES_KEY, JSON.stringify(this.toolkitSearchEngines));
            this.toolkitStore(TOOLKIT_AUTOFILL_KEY, serializeAutofillProfiles(this.toolkitAutofill));
            this.toolkitStore(TOOLKIT_TRANSLATE_RULES_KEY, JSON.stringify(this.toolkitTranslateRules));
            this.toolkitStore(TOOLKIT_TRANSLATE_PREFS_KEY, JSON.stringify(this.toolkitTranslatePrefs));
            this.toolkitStore(TOOLKIT_READING_PROGRESS_KEY, serializeReadingProgress(this.toolkitReadingProgress));
            this.toolkitStore(TOOLKIT_GESTURES_KEY, JSON.stringify(this.toolkitGestureBindings));
            this.toolkitStore(TOOLKIT_GESTURES_ENABLED_KEY, this.gesturesEnabled ? "1" : "0");
            this.toolkitStore(TOOLKIT_NATIVE_HOSTS_KEY, serializeNativeHostRegistry(this.toolkitNativeHosts));
            this.persistStorageAccessGrants();
        }

        private buildPaletteItems(): PaletteItem[] {
            const jp = this.isJapanese();
            const items: PaletteItem[] = [
                { id: "cmd:new-tab", kind: "command", title: jp ? "新しいタブ" : "New tab", hint: "Ctrl+T", keywords: ["tab", "add", "create", "blank"] },
                { id: "cmd:close-tab", kind: "command", title: jp ? "現在のタブを閉じる" : "Close current tab", hint: "Ctrl+W", keywords: ["tab", "close"] },
                { id: "cmd:reopen-tab", kind: "command", title: jp ? "閉じたタブを再度開く" : "Reopen closed tab", hint: "Ctrl+Shift+T", keywords: ["tab", "restore", "closed"] },
                { id: "cmd:find", kind: "command", title: jp ? "ページ内検索" : "Find in page", hint: "Ctrl+F", keywords: ["find", "search", "page"] },
                { id: "cmd:screenshot", kind: "command", title: "Screenshot", hint: "Ctrl+Shift+S", keywords: ["capture", "image", "png"] },
                { id: "cmd:print", kind: "command", title: jp ? "印刷" : "Print", hint: "Ctrl+P", keywords: ["print"] },
                { id: "cmd:save-page", kind: "command", title: jp ? "ページを保存" : "Save page", hint: "Ctrl+S", keywords: ["save", "download", "file"] },
                { id: "cmd:view-source", kind: "command", title: jp ? "ページのソースを表示" : "View page source", hint: "Ctrl+U", keywords: ["source", "html", "code"] },
                { id: "cmd:translate", kind: "command", title: jp ? "ページを翻訳" : "Translate page", keywords: ["translate", "language"] },
                { id: "cmd:reader", kind: "command", title: jp ? "リーダーモード" : "Reader mode", keywords: ["reader", "read"] },
                { id: "cmd:toggle-vertical", kind: "command", title: jp ? "垂直タブを切り替え" : "Toggle vertical tabs", hint: "Ctrl+Shift+V", keywords: ["vertical", "sidebar", "tabs"] },
                { id: "cmd:tab-search", kind: "command", title: jp ? "タブを検索" : "Search tabs", hint: "Ctrl+Shift+A", keywords: ["tab", "search", "find"] },
                { id: "cmd:shortcuts", kind: "command", title: jp ? "キーボードショートカット" : "Keyboard shortcuts", keywords: ["shortcuts", "keys", "help"] },
                { id: "cmd:lens", kind: "command", title: "Superfission Lens", hint: "Ctrl+Shift+L", keywords: ["lens", "ask ai", "capture"] },
                { id: "cmd:bookmark", kind: "command", title: jp ? "このページをブックマーク" : "Bookmark this page", hint: "Ctrl+D", keywords: ["bookmark", "save"] },
                { id: "cmd:copy-url", kind: "command", title: jp ? "ページのURLをコピー" : "Copy page URL", hint: "Ctrl+Shift+C", keywords: ["copy", "url", "link"] },
                { id: "cmd:show-bookmarks", kind: "command", title: jp ? "ブックマークを表示" : "Show bookmarks", hint: "Ctrl+Shift+O", keywords: ["bookmarks", "library"] },
                { id: "cmd:show-history", kind: "command", title: jp ? "履歴を表示" : "Show history", hint: "Ctrl+H", keywords: ["history", "library"] },
                { id: "cmd:show-downloads", kind: "command", title: jp ? "ダウンロードを表示" : "Show downloads", hint: "Ctrl+J", keywords: ["downloads", "files"] },
                { id: "cmd:show-reading", kind: "command", title: jp ? "あとで読むリスト" : "Reading list", keywords: ["reading", "later", "library"] },
                { id: "cmd:toolkit", kind: "command", title: jp ? "Toolkit を開く" : "Open Toolkit", keywords: ["notes", "collections", "tasks", "snapshots", "workspaces", "gestures"] },
                { id: "cmd:devtools", kind: "command", title: jp ? "DevTools を開く" : "Open DevTools", hint: "Ctrl+Shift+I", keywords: ["devtools", "console", "inspect", "element", "network", "debug"] },
                { id: "cmd:discard-inactive", kind: "command", title: jp ? "作業中ではないタブを破棄" : "Discard inactive tabs now", keywords: ["memory", "discard", "unload", "sleep"] },
                { id: "cmd:collapse-onetab", kind: "command", title: jp ? "すべてのタブをOneTabリストにまとめる" : "Collapse all tabs into a OneTab list", keywords: ["onetab", "collapse", "stash"] },
                { id: "cmd:snapshot-save", kind: "command", title: jp ? "セッションスナップショットを保存" : "Save session snapshot", keywords: ["snapshot", "session", "save tabs"] },
                { id: "cmd:tile-columns-2", kind: "command", title: jp ? "タブを2カラムに並べる" : "Tile tabs in 2 columns", keywords: ["tiling", "split", "layout"] },
                { id: "cmd:tile-grid", kind: "command", title: jp ? "タブをグリッドに並べる" : "Tile tabs in a grid", keywords: ["tiling", "split", "layout"] },
                { id: "cmd:tile-off", kind: "command", title: jp ? "タイリングを解除" : "Turn off tiling", keywords: ["tiling", "split", "layout"] },
                { id: "cmd:gestures-toggle", kind: "command", title: jp ? "マウスジェスチャーを切り替え" : "Toggle mouse gestures", keywords: ["gestures", "mouse", "stroke"] },
                { id: "cmd:sf-ai", kind: "command", title: jp ? "AIチャット" : "AI chat", keywords: ["ai", "chat", "sf"] },
                { id: "cmd:sf-games", kind: "command", title: "Games", keywords: ["games", "sf"] },
                { id: "cmd:sf-catalog", kind: "command", title: "Catalog", keywords: ["catalog", "themes", "plugins", "sf"] },
                { id: "cmd:sf-extensions", kind: "command", title: jp ? "拡張機能" : "Extensions", keywords: ["extensions", "sf"] },
                { id: "cmd:sf-connection", kind: "command", title: jp ? "接続設定" : "Connection settings", keywords: ["connection", "wisp", "sf"] },
                { id: "cmd:sf-settings", kind: "command", title: jp ? "外観設定" : "Appearance settings", keywords: ["settings", "appearance", "theme", "sf"] },
            ];
            for (const tab of this.tabs) {
                items.push({
                    id: `tab:${tab.id}`,
                    kind: "tab",
                    title: tab.title || "New tab",
                    subtitle: this.sfDisplay(tab) ?? tab.url ?? "",
                    hint: tab.groupColor ? this.tabGroupLabel(tab) : undefined,
                });
            }
            for (const page of this.data.bookmarks) {
                items.push({ id: `bookmark:${page.url}`, kind: "bookmark", title: page.title, subtitle: page.folder ?? page.url });
            }
            for (const page of this.data.history) {
                items.push({ id: `history:${page.url}`, kind: "history", title: page.title, subtitle: page.url });
            }
            return items;
        }

        private openCommandPalette(): void {
            const box = this.querySelector<HTMLElement>("[data-command-palette]");
            if (!box) return;
            this.closeSiteInfo();
            this.closeMediaSessions();
            this.closeShortcutsPopover();
            this.closeToolkit();
            this.closeDevTools();
            this.paletteOpen = true;
            this.paletteIndex = -1;
            box.hidden = false;
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>('[data-action="open-command-palette"]'))) {
                btn.setAttribute("aria-expanded", "true");
            }
            const input = this.querySelector<HTMLInputElement>("[data-command-input]");
            this.renderCommandPalette(input?.value ?? "");
            input?.focus();
            input?.select();
        }

        private closeCommandPalette(): void {
            const box = this.querySelector<HTMLElement>("[data-command-palette]");
            if (box) box.hidden = true;
            this.paletteOpen = false;
            this.paletteIndex = -1;
            this.paletteRanked = [];
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>('[data-action="open-command-palette"]'))) {
                btn.setAttribute("aria-expanded", "false");
            }
        }

        private renderCommandPalette(query: string, opts?: { keepQuery?: boolean }): void {
            const box = this.querySelector<HTMLElement>("[data-command-palette]");
            const list = this.querySelector<HTMLElement>("[data-command-list]");
            const input = this.querySelector<HTMLInputElement>("[data-command-input]");
            if (!box || !list) return;
            const jp = this.isJapanese();
            if (input) {
                input.placeholder = jp ? "コマンド、タブ、ブックマーク、履歴を入力…" : "Type a command, tab, bookmark or history…";
                if (!opts?.keepQuery) input.value = query;
            }
            const items = sanitizePaletteItems(this.buildPaletteItems());
            this.paletteRanked = rankPaletteItems(query, items, 30);
            if (this.paletteIndex < 0 || this.paletteIndex >= this.paletteRanked.length) {
                this.paletteIndex = this.paletteRanked.length ? 0 : -1;
            }
            const frag = document.createDocumentFragment();
            if (!this.paletteRanked.length) {
                const empty = document.createElement("p");
                empty.className = "workspace-toolkit-row-main";
                empty.textContent = jp ? "一致する項目がありません。" : "No matches. Try a command like “new tab”.";
                frag.append(empty);
            }
            this.paletteRanked.forEach((ranked, index) => {
                const row = document.createElement("button");
                row.type = "button";
                row.className = "workspace-palette-row";
                row.id = `workspace-palette-item-${index}`;
                row.dataset.action = "palette-select";
                row.dataset.paletteId = ranked.item.id;
                row.dataset.selected = String(index === this.paletteIndex);
                row.setAttribute("role", "option");
                row.setAttribute("aria-selected", String(index === this.paletteIndex));
                const main = document.createElement("span");
                main.className = "workspace-palette-row-main";
                const title = document.createElement("strong");
                title.textContent = ranked.item.title;
                main.append(title);
                if (ranked.item.subtitle) {
                    const sub = document.createElement("small");
                    sub.textContent = ranked.item.subtitle;
                    main.append(sub);
                }
                const kind = document.createElement("span");
                kind.className = "workspace-palette-kind";
                kind.textContent = ranked.item.hint ?? ranked.item.kind;
                row.append(main, kind);
                frag.append(row);
            });
            list.replaceChildren(frag);
            if (input) {
                input.setAttribute("aria-activedescendant", this.paletteIndex >= 0 ? `workspace-palette-item-${this.paletteIndex}` : "");
            }
        }

        private discardInactiveNow(): void {
            const options = sanitizeMemorySaverOptions({ enabled: true, inactiveMinutes: 30 });
            const now = Date.now();
            const candidates = this.tabs.map((tab) => ({
                id: tab.id,
                lastActiveAt: tab.lastActivatedAt ?? 0,
                audible: !!tab.audible,
                pinned: !!tab.pinned,
                discarded: !!tab.discarded,
                isActive: tab.id === this.activeId || tab.id === this.splitSecondaryId,
                loading: !!tab.loading,
                ephemeral: !!tab.ephemeral,
            }));
            const selected = selectDiscardCandidates(candidates, now, options);
            for (const candidate of selected) this.discardTab(candidate.id, { silent: true });
            this.status2(
                selected.length ? `Discarded ${selected.length} inactive tab${selected.length === 1 ? "" : "s"}.` : "No inactive tabs to discard.",
                selected.length ? `30分以上操作のないタブを${selected.length}件破棄しました。` : "破棄するタブはありません。",
            );
        }

        private executePaletteItem(item: PaletteItem): void {
            this.closeCommandPalette();
            const separator = item.id.indexOf(":");
            const prefix = separator >= 0 ? item.id.slice(0, separator) : item.kind;
            const value = separator >= 0 ? item.id.slice(separator + 1) : "";
            const tab = this.active();
            if (prefix === "tab") {
                this.select(value);
                return;
            }
            if (prefix === "bookmark" || prefix === "history" || prefix === "page") {
                void this.navigate(value);
                return;
            }
            switch (value) {
                case "new-tab": this.newTab(); this.element<HTMLInputElement>("[data-address]").focus(); break;
                case "close-tab": if (tab) this.closeTabById(tab.id); break;
                case "reopen-tab": this.reopenClosedTab(); break;
                case "find": this.openFindBar(); break;
                case "screenshot": void this.takeScreenshot(); break;
                case "print": this.printActiveTab(); break;
                case "save-page": this.saveActivePage(); break;
                case "view-source": this.viewPageSource(); break;
                case "translate": this.translateTab(tab); break;
                case "reader": this.openReader(); break;
                case "toggle-vertical": this.applyVerticalTabs(!this.verticalTabs, true); break;
                case "tab-search": this.toggleTabSearch(); break;
                case "shortcuts": this.openShortcutsPopover(); break;
                case "lens": this.startLens(); break;
                case "bookmark": this.toggleBookmark(); break;
                case "copy-url": {
                    const url = tab ? (this.sfDisplay(tab) ?? tab.url) : "";
                    if (url) void this.copyTextToClipboard(url, "Page URL");
                    break;
                }
                case "show-bookmarks": this.showLibrary("bookmarks"); break;
                case "show-history": this.showLibrary("history"); break;
                case "show-downloads": this.showLibrary("downloads"); break;
                case "show-reading": this.showLibrary("reading"); break;
                case "toolkit": this.openToolkit(); break;
                case "devtools": this.openDevTools(); break;
                case "discard-inactive": this.discardInactiveNow(); break;
                case "collapse-onetab": if (this.collapseAllToOneTab()) this.openToolkit(); break;
                case "snapshot-save": this.saveCurrentSnapshot(); this.openToolkit(); break;
                case "tile-columns-2": this.setTilingLayout("columns-2"); break;
                case "tile-grid": this.setTilingLayout("grid"); break;
                case "tile-off": this.setTilingLayout(null); break;
                case "gestures-toggle":
                    this.gesturesEnabled = !this.gesturesEnabled;
                    this.saveToolkitStores();
                    this.status2(this.gesturesEnabled ? "Mouse gestures on: hold right button and draw (e.g. right then down = new tab)." : "Mouse gestures off.", this.gesturesEnabled ? "マウスジェスチャー: 右ボタンを押しながら描いてください。" : "マウスジェスチャーをオフにしました。");
                    break;
                case "sf-ai": void this.navigate("sf://ai"); break;
                case "sf-games": void this.navigate("sf://games"); break;
                case "sf-catalog": void this.navigate("sf://catalog"); break;
                case "sf-extensions": void this.navigate("sf://extensions"); break;
                case "sf-connection": void this.navigate("sf://connection"); break;
                case "sf-settings": void this.navigate("sf://settings"); break;
                default: break;
            }
        }

        private tkSection(title: string): { section: HTMLElement; body: HTMLElement } {
            const section = document.createElement("section");
            section.className = "workspace-toolkit-section";
            const heading = document.createElement("h3");
            heading.textContent = title;
            const body = document.createElement("div");
            section.append(heading, body);
            return { section, body };
        }

        private tkPara(parent: HTMLElement, text: string): void {
            const p = document.createElement("p");
            p.textContent = text;
            parent.append(p);
        }

        private tkBtn(label: string, action: string, data: Record<string, string> = {}): HTMLButtonElement {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "workspace-toolkit-btn";
            btn.dataset.action = action;
            for (const [key, value] of Object.entries(data)) btn.dataset[key] = value;
            btn.textContent = label;
            return btn;
        }

        private tkRow(parent: HTMLElement, mainText: string, subText?: string, buttons: HTMLButtonElement[] = []): void {
            const row = document.createElement("div");
            row.className = "workspace-toolkit-row";
            const main = document.createElement("span");
            main.className = "workspace-toolkit-row-main";
            main.textContent = mainText;
            if (subText) {
                const small = document.createElement("small");
                small.textContent = subText;
                main.append(document.createElement("br"), small);
            }
            row.append(main, ...buttons);
            parent.append(row);
        }

        private tkForm(parent: HTMLElement, kind: string, submitLabel: string, fields: Array<[string, string]>): void {
            const form = document.createElement("form");
            form.className = "workspace-toolkit-form";
            form.dataset.tkForm = kind;
            for (const [name, placeholder] of fields) {
                const input = document.createElement("input");
                input.name = name;
                input.type = "text";
                input.placeholder = placeholder;
                input.autocomplete = "off";
                if (name === "body") {
                    const area = document.createElement("textarea");
                    area.name = name;
                    area.placeholder = placeholder;
                    area.rows = 2;
                    form.append(area);
                } else {
                    form.append(input);
                }
            }
            const btn = document.createElement("button");
            btn.type = "submit";
            btn.textContent = submitLabel;
            form.append(btn);
            parent.append(form);
        }

        private hostOf(url: string | undefined): string {
            if (!url) return "";
            try { return new URL(url).hostname; } catch { return ""; }
        }

        private toggleToolkit(): void {
            if (this.toolkitOpen) this.closeToolkit();
            else this.openToolkit();
        }

        private openToolkit(): void {
            const box = this.querySelector<HTMLElement>("[data-toolkit]");
            if (!box) return;
            this.closeSiteInfo();
            this.closeMediaSessions();
            this.closeShortcutsPopover();
            this.closeCommandPalette();
            this.closeDevTools();
            this.toolkitOpen = true;
            box.hidden = false;
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>('[data-action="open-toolkit"]'))) {
                btn.setAttribute("aria-expanded", "true");
            }
            this.renderToolkit();
        }

        private closeToolkit(): void {
            const box = this.querySelector<HTMLElement>("[data-toolkit]");
            if (box) box.hidden = true;
            this.toolkitOpen = false;
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>('[data-action="open-toolkit"]'))) {
                btn.setAttribute("aria-expanded", "false");
            }
        }

        private saveCurrentSnapshot(): boolean {
            const now = Date.now();
            const activeIndex = Math.max(0, this.tabs.findIndex((tab) => tab.id === this.activeId));
            const pages = this.tabs
                .filter((tab) => webUrl(tab.url))
                .map((tab) => ({
                    url: tab.url,
                    title: tab.title,
                    visitedAt: tab.lastActivatedAt ?? now,
                    ...(tab.pinned ? { pinned: true } : {}),
                    ...(tab.groupColor ? { groupColor: tab.groupColor } : {}),
                    ...(tab.groupName ? { groupName: tab.groupName } : {}),
                    ...(tab.zoom ? { zoom: tab.zoom } : {}),
                    ...(tab.discarded ? { discarded: true } : {}),
                }));
            const snapshot = createSnapshot(`Session ${new Date(now).toLocaleString()}`, pages, { now, activeIndex });
            if (!snapshot) {
                this.status2("No web tabs to snapshot yet.", "保存できるウェブタブがまだありません。");
                return false;
            }
            this.toolkitSnapshots = [snapshot, ...this.toolkitSnapshots].slice(0, 20);
            this.saveToolkitStores();
            this.status2(`Saved snapshot “${snapshot.name}”.`, `スナップショット「${snapshot.name}」を保存しました。`);
            return true;
        }

        private collapseAllToOneTab(): boolean {
            const now = Date.now();
            const list = collapseTabsToList(
                this.tabs.filter((tab) => webUrl(tab.url)).map((tab) => ({
                    url: tab.url,
                    title: tab.title,
                    visitedAt: tab.lastActivatedAt ?? now,
                })),
                { now },
            );
            if (!list) {
                this.status2("No web tabs to collapse.", "まとめるタブがありません。");
                return false;
            }
            this.toolkitOneTabLists = [list, ...this.toolkitOneTabLists].slice(0, 100);
            this.saveToolkitStores();
            for (const id of this.tabs.map((tab) => tab.id)) this.closeTabById(id);
            if (!this.tabs.length) this.newTab();
            this.status2(`Stashed ${list.pages.length} tabs to OneTab list “${list.title}”.`, `タブを${list.pages.length}件OneTabリストにまとめました。`);
            return true;
        }

        private restorePagesToTabs(pages: Array<{ url: string; title?: string }>, activeIndex = 0): void {
            const created: string[] = [];
            for (const page of pages) {
                const createdTab = this.newTab();
                if (!createdTab) break;
                created.push(createdTab.id);
                void this.navigate(page.url, createdTab);
            }
            const target = created[Math.min(Math.max(0, activeIndex), Math.max(0, created.length - 1))];
            if (target) this.select(target);
        }

        private collectPrivacyResources(): Array<{ url: string; type: "script" | "image" | "stylesheet" | "other" }> {
            const tab = this.active();
            const refs: Array<{ url: string; type: "script" | "image" | "stylesheet" | "other" }> = [];
            try {
                const doc = tab?.iframe?.contentDocument;
                if (!doc) return refs;
                const nodes = doc.querySelectorAll("script[src], img[src], link[href], iframe[src], source[src]");
                nodes.forEach((node) => {
                    const el = node as HTMLElement & { src?: string };
                    const url = typeof el.src === "string" && el.src ? el.src : node.getAttribute("href") ?? "";
                    if (!url || refs.length >= 200) return;
                    const tag = node.tagName.toLowerCase();
                    refs.push({ url, type: tag === "script" ? "script" : tag === "img" ? "image" : tag === "link" ? "stylesheet" : "other" });
                });
            } catch {}
            return refs;
        }

        private saveReadingProgressNow(): void {
            const tab = this.active();
            const jp = this.isJapanese();
            if (!tab?.url || !tab.iframe) {
                this.status(jp ? "ウェブページのタブで読んでいるときに保存できます。" : "Open a webpage tab to save reading progress.");
                return;
            }
            try {
                const doc = tab.iframe.contentDocument;
                const win = doc?.defaultView;
                if (!doc || !win) throw new Error("unavailable");
                const text = doc.body?.innerText?.slice(0, 200_000) ?? "";
                const entry = recordReadingProgress(
                    resumeEntryFor(tab.url, this.toolkitReadingProgress),
                    {
                        url: tab.url,
                        scrollTop: doc.documentElement?.scrollTop ?? win.scrollY ?? 0,
                        scrollHeight: doc.documentElement?.scrollHeight ?? 0,
                        viewportHeight: win.innerHeight ?? 0,
                        totalWords: countWords(text),
                    },
                    Date.now(),
                );
                this.toolkitReadingProgress = upsertProgress(this.toolkitReadingProgress, entry);
                this.saveToolkitStores();
                this.status2(
                    `Reading progress saved (${Math.round(entry.progress * 100)}%, ~${minutesLeft(entry)} min left).`,
                    `読書進捗を保存しました（${Math.round(entry.progress * 100)}%、残り約${minutesLeft(entry)}分）。`,
                );
            } catch {
                this.status(jp ? "このページの進捗を保存できませんでした。" : "Could not save progress for this page.");
            }
            this.renderToolkit();
        }

        private clearTilingStyles(): void {
            for (const tab of this.tabs) {
                const el = tab.iframe ?? tab.panel;
                if (!el) continue;
                el.style.removeProperty("left");
                el.style.removeProperty("top");
                el.style.removeProperty("width");
                el.style.removeProperty("height");
                el.style.removeProperty("position");
                el.style.removeProperty("z-index");
            }
        }

        private applyTilingStyles(): void {
            if (!this.tilingLayout) {
                this.clearTilingStyles();
                return;
            }
            const visible = this.tabs.filter((tab) => tab.iframe || tab.panel);
            const rects = computeTiling(visible.length, this.tilingLayout);
            visible.forEach((tab, index) => {
                const el = tab.iframe ?? tab.panel;
                const rect = rects[index];
                if (!el || !rect) return;
                el.hidden = false;
                el.style.position = "absolute";
                el.style.left = `${rect.x}%`;
                el.style.top = `${rect.y}%`;
                el.style.width = `${rect.width}%`;
                el.style.height = `${rect.height}%`;
                el.style.zIndex = tab.id === this.activeId ? "3" : "2";
            });
        }

        private setTilingLayout(layout: TilingLayout | null): void {
            this.clearTilingStyles();
            this.tilingLayout = layout;
            if (layout) this.splitSecondaryId = "";
            const jp = this.isJapanese();
            if (this.tabs.length) this.select(this.activeId || this.tabs[0].id);
            if (layout) this.renderTabs();
            this.status(jp
                ? (layout ? `タブを並べて表示中（${layout}）。タブバーのタブを選ぶと前面になります。` : "タイリングを解除しました。")
                : (layout ? `Tiling tabs (${layout}). Pick a tab in the tab bar to bring it forward.` : "Tiling off."));
            if (this.toolkitOpen) this.renderToolkit();
        }

        private scrollActiveFrame(top: number | "bottom"): void {
            try {
                const doc = this.active()?.iframe?.contentDocument;
                const win = doc?.defaultView;
                if (!win) return;
                const y = top === "bottom" ? (doc?.documentElement?.scrollHeight ?? 0) : 0;
                win.scrollTo({ top: y, behavior: "smooth" });
            } catch {}
        }

        private executeGestureAction(action: string, sequence: string): void {
            const tab = this.active();
            switch (action) {
                case "scroll-top": this.scrollActiveFrame(0); break;
                case "scroll-bottom": this.scrollActiveFrame("bottom"); break;
                case "back": this.traverseNav(tab, "back"); break;
                case "forward": this.traverseNav(tab, "forward"); break;
                case "new-tab": this.newTab(); this.element<HTMLInputElement>("[data-address]").focus(); break;
                case "reopen-tab": this.reopenClosedTab(); break;
                case "reload": this.reloadTab(tab); break;
                case "close-tab": if (tab) this.closeTabById(tab.id); break;
                default:
                    this.status2(`Gesture “${sequence}” has no action here.`, `ジェスチャー「${sequence}」に対応する操作はありません。`);
                    break;
            }
        }

        private renderToolkit(): void {
            const body = this.querySelector<HTMLElement>("[data-toolkit-body]");
            const titleEl = this.querySelector<HTMLElement>("[data-toolkit-title]");
            if (!body) return;
            const jp = this.isJapanese();
            if (titleEl) titleEl.textContent = jp ? "Superfission Toolkit" : "Superfission Toolkit";
            const frag = document.createDocumentFragment();
            const tab = this.active();
            const currentUrl = tab ? (this.sfDisplay(tab) ?? tab.url) : "";

            // Current page + collections quick-save
            {
                const { section, body: sec } = this.tkSection(jp ? "現在のページ" : "Current page");
                this.tkPara(sec, tab ? `${tab.title} — ${currentUrl || (jp ? "新しいタブ" : "New tab")}` : (jp ? "タブがありません。" : "No tabs."));
                const container = tab?.containerId ? this.toolkitContainers.containers.find((item) => item.id === tab.containerId) : undefined;
                if (container) this.tkPara(sec, `${jp ? "コンテナ" : "Container"}: ${container.name}`);
                if (tab?.workspaceId) {
                    const ws = this.toolkitWorkspaces.workspaces.find((item) => item.id === tab.workspaceId);
                    if (ws) this.tkPara(sec, `${jp ? "ワークスペース" : "Workspace"}: ${ws.name}`);
                }
                for (const collection of this.toolkitCollections.slice(0, 6)) {
                    sec.append(this.tkBtn(jp ? `保存先: ${collection.name}` : `Save to ${collection.name}`, "tk-coll-save", { collectionId: collection.id }));
                }
                frag.append(section);
            }

            // Notes
            {
                const { section, body: sec } = this.tkSection(jp ? "ノート" : "Notes");
                const notes = sortNotes(this.toolkitNotes).slice(0, 20);
                if (!notes.length) this.tkPara(sec, jp ? "ノートはまだありません。" : "No notes yet. Write one below.");
                for (const note of notes) {
                    const buttons: HTMLButtonElement[] = [
                        this.tkBtn(note.pinned ? (jp ? "固定解除" : "Unpin") : (jp ? "固定" : "Pin"), "tk-note-pin", { id: note.id }),
                        this.tkBtn(jp ? "削除" : "Delete", "tk-note-delete", { id: note.id }),
                    ];
                    if (note.url) buttons.unshift(this.tkBtn(jp ? "開く" : "Open", "tk-note-open", { id: note.id }));
                    this.tkRow(sec, `${note.pinned ? "★ " : ""}${note.title}`, note.body.slice(0, 80), buttons);
                }
                this.tkForm(sec, "note", jp ? "ノートを追加" : "Add note", [["title", jp ? "タイトル" : "Title"], ["body", jp ? "メモ…" : "Note…"], ["tags", jp ? "タグ（カンマ区切り）" : "Tags (comma-separated)"]]);
                frag.append(section);
            }

            // Collections
            {
                const { section, body: sec } = this.tkSection(jp ? "コレクション" : "Collections");
                if (!this.toolkitCollections.length) this.tkPara(sec, jp ? "コレクションはまだありません。" : "No collections yet.");
                for (const collection of this.toolkitCollections.slice(0, 10)) {
                    this.tkRow(sec, `${collection.name} (${collection.items.length})`, undefined, [
                        this.tkBtn(jp ? "削除" : "Delete", "tk-coll-delete", { collectionId: collection.id }),
                    ]);
                    for (const item of collection.items.slice(0, 8)) {
                        this.tkRow(sec, `　${item.title}`, item.url, [
                            this.tkBtn(jp ? "開く" : "Open", "tk-coll-open", { url: item.url }),
                            this.tkBtn(jp ? "削除" : "Remove", "tk-coll-remove", { collectionId: collection.id, url: item.url }),
                        ]);
                    }
                }
                this.tkForm(sec, "collection", jp ? "コレクションを作成" : "Create collection", [["name", jp ? "名前" : "Name"]]);
                frag.append(section);
            }

            // Session snapshots
            {
                const { section, body: sec } = this.tkSection(jp ? "セッションスナップショット" : "Session snapshots");
                sec.append(this.tkBtn(jp ? "現在のタブを保存" : "Save current tabs", "tk-snap-save"));
                if (!this.toolkitSnapshots.length) this.tkPara(sec, jp ? "スナップショットはまだありません。" : "No snapshots yet.");
                for (const snapshot of this.toolkitSnapshots.slice(0, 10)) {
                    this.tkRow(sec, snapshot.name, `${snapshot.pages.length} tabs`, [
                        this.tkBtn(jp ? "復元" : "Restore", "tk-snap-restore", { id: snapshot.id }),
                        this.tkBtn(jp ? "削除" : "Delete", "tk-snap-delete", { id: snapshot.id }),
                    ]);
                }
                frag.append(section);
            }

            // OneTab
            {
                const { section, body: sec } = this.tkSection(jp ? "OneTab" : "OneTab");
                sec.append(this.tkBtn(jp ? "すべてのタブをまとめる" : "Collapse all tabs", "tk-onetab-collapse"));
                if (!this.toolkitOneTabLists.length) this.tkPara(sec, jp ? "まとめたタブはありません。" : "Nothing stashed yet.");
                for (const list of this.toolkitOneTabLists.slice(0, 8)) {
                    this.tkRow(sec, list.title, `${list.pages.length} tabs`, [
                        this.tkBtn(jp ? "復元" : "Restore", "tk-onetab-restore", { id: list.id }),
                        this.tkBtn(jp ? "コピー" : "Copy", "tk-onetab-copy", { id: list.id }),
                        this.tkBtn(jp ? "削除" : "Delete", "tk-onetab-delete", { id: list.id }),
                    ]);
                }
                frag.append(section);
            }

            // Firefox View
            {
                const { section, body: sec } = this.tkSection(jp ? "最近閉じたタブと履歴" : "Recently closed & visited");
                const entries = parseViewEntries([
                    ...this.closedTabs.map((entry) => ({ id: entry.id, url: entry.url, title: entry.title, visitedAt: entry.closedAt ?? Date.now(), kind: "closed-tab" as const })),
                    ...this.data.history.map((page) => ({ url: page.url, title: page.title, visitedAt: page.visitedAt, kind: "history" as const })),
                ]);
                const groups = groupViewEntries(entries, Date.now());
                if (!groups.length) this.tkPara(sec, jp ? "最近の項目はありません（履歴保存がオフの場合も空です）。" : "Nothing recent (empty when history saving is off).");
                for (const group of groups) {
                    this.tkPara(sec, group.label === "Today" ? (jp ? "今日" : "Today") : group.label === "Yesterday" ? (jp ? "昨日" : "Yesterday") : group.label === "Last 7 days" ? (jp ? "過去7日間" : "Last 7 days") : (jp ? "それ以前" : "Older"));
                    for (const entry of group.entries.slice(0, 8)) {
                        const buttons: HTMLButtonElement[] = [];
                        if (entry.kind === "closed-tab" && entry.id) {
                            const btn = this.tkBtn(jp ? "再度開く" : "Reopen", "closed-reopen", { closedId: entry.id });
                            buttons.push(btn);
                        } else {
                            buttons.push(this.tkBtn(jp ? "開く" : "Open", "tk-view-open", { url: entry.url }));
                        }
                        this.tkRow(sec, entry.title, entry.url, buttons);
                    }
                }
                frag.append(section);
            }

            // Task manager
            {
                const { section, body: sec } = this.tkSection(jp ? "タスクマネージャー（推定）" : "Task manager (estimates)");
                const rows = sanitizeTaskRows(this.tabs.map((item) => ({
                    id: item.id,
                    kind: "tab" as const,
                    title: item.title,
                    host: this.hostOf(item.url),
                    audible: !!item.audible,
                    pinned: !!item.pinned,
                    discarded: !!item.discarded,
                    loading: !!item.loading,
                    lastActiveAt: item.lastActivatedAt,
                })));
                const summary = summarizeTasks(rows);
                this.tkPara(sec, `${summary.count} tasks · ~${formatMemoryMb(summary.totalMemoryMb)} · ${summary.audibleCount} audible · ${summary.discardedCount} discarded`);
                for (const row of sortTaskRows(rows, "memoryMb", "desc").slice(0, 12)) {
                    const decision = canEndTask(row);
                    const buttons = decision.ok ? [this.tkBtn(jp ? "破棄" : "Discard", "tk-task-discard", { id: row.id })] : [];
                    this.tkRow(sec, row.title, `${formatMemoryMb(row.memoryMb)} · ${Math.round(row.cpuPercent)}% CPU${decision.ok ? "" : ` · ${decision.reason ?? ""}`}`, buttons);
                }
                frag.append(section);
            }

            // Site permissions for current origin
            {
                const { section, body: sec } = this.tkSection(jp ? "サイトの許可（現在のサイト）" : "Site permissions (current site)");
                const origin = tab?.url ? (() => { try { const parsed = new URL(tab.url); return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null; } catch { return null; } })() : null;
                if (!origin) {
                    this.tkPara(sec, jp ? "ウェブページのタブを開くと許可を設定できます（記録のみで、ページの要求を自動で許可/拒否しません）。" : "Open a webpage tab to record permissions (records your choice; it does not auto-grant page requests).");
                } else {
                    this.tkPara(sec, origin);
                    for (const name of PERMISSIONS) {
                        const state = getPermission(this.toolkitPermissions, origin, name);
                        this.tkRow(sec, name, state, [this.tkBtn(jp ? "切り替え" : "Cycle", "tk-perm-cycle", { name })]);
                    }
                }
                frag.append(section);
            }

            // Workspaces
            {
                const { section, body: sec } = this.tkSection(jp ? "ワークスペース" : "Workspaces");
                if (!this.toolkitWorkspaces.workspaces.length) {
                    this.tkPara(sec, jp ? "ワークスペースはまだありません。作成すると現在のタブを割り当てられます。" : "No workspaces yet. Create one to assign the current tab.");
                }
                for (const workspace of this.toolkitWorkspaces.workspaces) {
                    const isActive = workspace.id === this.toolkitWorkspaces.activeId;
                    const btn = this.tkBtn(isActive ? `● ${workspace.name}` : workspace.name, "tk-ws-switch", { id: workspace.id });
                    btn.setAttribute("aria-pressed", String(isActive));
                    this.tkRow(sec, workspace.name, workspace.pinnedHosts.join(", "), [btn]);
                }
                this.tkForm(sec, "workspace", jp ? "ワークスペースを作成" : "Create workspace", [["name", jp ? "名前" : "Name"]]);
                frag.append(section);
            }

            // Containers
            {
                const { section, body: sec } = this.tkSection(jp ? "コンテナ" : "Containers");
                this.tkPara(sec, jp ? "現在のタブのコンテナ:" : "Current tab container:");
                for (const container of this.toolkitContainers.containers.slice(0, 12)) {
                    const isCurrent = tab?.containerId === container.id || (!tab?.containerId && container.id === "default");
                    const btn = this.tkBtn(isCurrent ? `● ${container.name}` : container.name, "tk-container-set", { id: container.id });
                    btn.setAttribute("aria-pressed", String(isCurrent));
                    this.tkRow(sec, container.name, container.color, [btn]);
                }
                frag.append(section);
            }

            // Profiles
            {
                const { section, body: sec } = this.tkSection(jp ? "プロファイル" : "Profiles");
                this.tkPara(sec, jp ? "新しいタブに現在のプロファイル名が付きます（Toolkitのデータはこの端末に保存されます）。" : "New tabs are tagged with the active profile (toolkit data stays on this device).");
                for (const profile of this.toolkitProfiles) {
                    const isActive = profile.id === this.toolkitActiveProfileId;
                    this.tkRow(sec, `${profile.initial} ${profile.name}${profile.isDefault ? " ★" : ""}`, profile.color, [
                        this.tkBtn(isActive ? `● ${jp ? "使用中" : "Active"}` : (jp ? "切り替え" : "Switch"), "tk-profile-switch", { id: profile.id }),
                        this.tkBtn(jp ? "既定にする" : "Set default", "tk-profile-default", { id: profile.id }),
                    ]);
                }
                this.tkForm(sec, "profile", jp ? "プロファイルを作成" : "Create profile", [["name", jp ? "名前" : "Name"]]);
                frag.append(section);
            }

            // Native messaging hosts (chrome.runtime.connectNative)
            {
                const { section, body: sec } = this.tkSection(jp ? "ネイティブメッセージングホスト" : "Native messaging hosts");
                this.tkPara(sec, jp
                    ? "ローカルのWebSocketデーモン (ws://127.0.0.1:…) またはWASMコンパニオンを登録すると、拡張機能の connectNative が接続できます。"
                    : "Register a local WebSocket daemon (ws://127.0.0.1:…) or a WASM companion URL; extensions then reach it via connectNative(application).");
                if (!this.toolkitNativeHosts.length) {
                    this.tkPara(sec, jp ? "登録されたネイティブホストはありません。" : "No native hosts registered.");
                }
                for (const reg of this.toolkitNativeHosts) {
                    this.tkRow(sec, reg.application, reg.wsUrl ?? reg.wasmUrl ?? "", [
                        this.tkBtn(jp ? "削除" : "Delete", "tk-native-delete", { application: reg.application }),
                    ]);
                }
                this.tkForm(sec, "native", jp ? "ホストを追加" : "Add host", [
                    ["application", "com.example.host"],
                    ["wsUrl", "ws://127.0.0.1:11400"],
                    ["wasmUrl", "https://example.com/companion.wasm"],
                ]);
                frag.append(section);
            }

            // Search engine keywords
            {
                const { section, body: sec } = this.tkSection(jp ? "検索キーワード（アドレスバー）" : "Omnibox search keywords");
                this.tkPara(sec, jp ? "「yt ねこ」のようにキーワード＋検索語で検索できます。" : "Type e.g. “yt cats” in the address bar to search with that engine.");
                for (const engine of mergeWithBuiltIns(this.toolkitSearchEngines).slice(0, 14)) {
                    const isCustom = this.toolkitSearchEngines.some((item) => item.keyword === engine.keyword);
                    const buttons = isCustom ? [this.tkBtn(jp ? "削除" : "Delete", "tk-engine-delete", { keyword: engine.keyword })] : [];
                    this.tkRow(sec, `${engine.keyword} — ${engine.name}`, engine.urlTemplate, buttons);
                }
                this.tkForm(sec, "engine", jp ? "キーワードを追加" : "Add keyword", [["keyword", "yt"], ["name", jp ? "名前" : "Name"], ["template", "https://example.com/?q=%s"]]);
                frag.append(section);
            }

            // Autofill (addresses only)
            {
                const { section, body: sec } = this.tkSection(jp ? "入力情報（住所のみ）" : "Autofill profiles (addresses only)");
                this.tkPara(sec, jp ? "パスワードやカード情報は保存しません。" : "Passwords and payment cards are never stored here.");
                if (!this.toolkitAutofill.length) this.tkPara(sec, jp ? "住所プロファイルはまだありません。" : "No address profiles yet.");
                for (const profile of this.toolkitAutofill.slice(0, 8)) {
                    this.tkRow(sec, `${profile.label} — ${profile.fullName ?? profile.email ?? ""}`, [profile.city, profile.postalCode].filter(Boolean).join(" "), [
                        this.tkBtn(jp ? "項目をコピー" : "Copy fields", "tk-autofill-copy", { id: profile.id }),
                        this.tkBtn(jp ? "削除" : "Delete", "tk-autofill-delete", { id: profile.id }),
                    ]);
                }
                this.tkForm(sec, "autofill", jp ? "住所を追加" : "Add address", [["label", jp ? "ラベル" : "Label"], ["fullName", jp ? "氏名" : "Full name"], ["email", "Email"], ["city", jp ? "市区町村" : "City"], ["postalCode", jp ? "郵便番号" : "Postal code"]]);
                frag.append(section);
            }

            // Translate rules
            {
                const { section, body: sec } = this.tkSection(jp ? "翻訳ルール（サイトごと）" : "Translate rules (per site)");
                const host = this.hostOf(tab?.url);
                if (host && tab?.url && webUrl(tab.url)) {
                    const decision = decideTranslate({ url: tab.url, uiLang: jp ? "ja" : "en" }, this.toolkitTranslateRules, this.toolkitTranslatePrefs);
                    this.tkPara(sec, `${host}: ${decision.reason} → ${decision.translate ? (jp ? "翻訳する" : "translate") : (jp ? "翻訳しない" : "do not translate")}`);
                    sec.append(
                        this.tkBtn(jp ? "常に翻訳" : "Always translate", "tk-translate-set", { mode: "always" }),
                        this.tkBtn(jp ? "翻訳しない" : "Never translate", "tk-translate-set", { mode: "never" }),
                        this.tkBtn(jp ? "ルールを削除" : "Clear rule", "tk-translate-set", { mode: "clear" }),
                    );
                } else {
                    this.tkPara(sec, jp ? "ウェブページのタブを開くとサイトルールを設定できます。" : "Open a webpage tab to set a site rule.");
                }
                frag.append(section);
            }

            // Privacy report
            {
                const { section, body: sec } = this.tkSection(jp ? "プライバシーレポート（現在のページ）" : "Privacy report (current page)");
                if (tab?.url && webUrl(tab.url)) {
                    const report = analyzePrivacy(tab.url, this.collectPrivacyResources());
                    this.tkPara(sec, summarizePrivacy(report, jp ? "jp" : "en"));
                    for (const host of report.trackerHosts.slice(0, 6)) {
                        this.tkPara(sec, `tracker: ${host}`);
                    }
                    sec.append(this.tkBtn(jp ? "再計測" : "Re-measure", "tk-privacy-refresh"));
                } else {
                    this.tkPara(sec, jp ? "ウェブページのタブで計測できます。" : "Open a webpage tab to measure its third-party requests.");
                }
                frag.append(section);
            }

            // Reading progress
            {
                const { section, body: sec } = this.tkSection(jp ? "読書の進捗" : "Reading progress");
                const current = tab?.url ? resumeEntryFor(tab.url, this.toolkitReadingProgress) : null;
                const words = (() => {
                    try { return countWords(tab?.iframe?.contentDocument?.body?.innerText?.slice(0, 200_000) ?? ""); } catch { return 0; }
                })();
                if (current) {
                    this.tkPara(sec, `${Math.round(current.progress * 100)}% · ~${minutesLeft(current)} ${jp ? "分残り" : "min left"}${current.finished ? ` · ${jp ? "完了" : "finished"}` : ""}`);
                } else if (words) {
                    this.tkPara(sec, `~${estimateReadingMinutes(words)} ${jp ? "分の記事です。スクロール位置を保存できます。" : "min read. Save your scroll position to resume."}`);
                } else {
                    this.tkPara(sec, jp ? "ウェブページのタブで進捗を保存できます。" : "Open a webpage tab to save progress.");
                }
                sec.append(this.tkBtn(jp ? "現在の位置を保存" : "Save current position", "tk-reading-save"));
                frag.append(section);
            }

            // Downloads (feature records)
            {
                const { section, body: sec } = this.tkSection(jp ? "ダウンロード記録" : "Download records");
                if (!this.toolkitDownloads.length) this.tkPara(sec, jp ? "記録はまだありません。" : "No download records yet.");
                for (const item of this.toolkitDownloads.slice(0, 8)) {
                    this.tkRow(sec, item.filename, `${item.state}${item.dangerous ? " · !" : ""}`, [
                        this.tkBtn(jp ? "削除" : "Remove", "tk-download-remove", { id: item.id }),
                    ]);
                }
                frag.append(section);
            }

            // Gestures & tiling
            {
                const { section, body: sec } = this.tkSection(jp ? "ジェスチャーとタイリング" : "Gestures & tiling");
                const gestureBtn = this.tkBtn(jp ? "マウスジェスチャー" : "Mouse gestures", "tk-gestures-toggle");
                gestureBtn.setAttribute("aria-pressed", String(this.gesturesEnabled));
                sec.append(gestureBtn);
                this.tkPara(sec, this.toolkitGestureBindings.slice(0, 8).map((binding) => `${binding.sequence} → ${binding.action}`).join(" · "));
                const tilingRow = document.createElement("div");
                tilingRow.className = "workspace-toolkit-chips";
                for (const layout of ["columns-2", "columns-3", "grid", "rows", "main-secondary"] as TilingLayout[]) {
                    const btn = this.tkBtn(layout, "tk-tiling", { layout });
                    btn.setAttribute("aria-pressed", String(this.tilingLayout === layout));
                    tilingRow.append(btn);
                }
                const offBtn = this.tkBtn(jp ? "オフ" : "Off", "tk-tiling", { layout: "off" });
                offBtn.setAttribute("aria-pressed", String(this.tilingLayout === null));
                tilingRow.append(offBtn);
                sec.append(tilingRow);
                frag.append(section);
            }

            body.replaceChildren(frag);
        }

        private handleToolkitAction(action: string, target: HTMLElement): void {
            const tab = this.active();
            const jp = this.isJapanese();
            const rerender = (): void => { this.saveToolkitStores(); this.renderToolkit(); };
            switch (action) {
                case "tk-note-pin": {
                    const note = this.toolkitNotes.find((item) => item.id === target.dataset.id);
                    if (note) this.toolkitNotes = this.toolkitNotes.map((item) => item.id === note.id ? toggleNotePinned(item) : item);
                    rerender();
                    break;
                }
                case "tk-note-delete":
                    this.toolkitNotes = this.toolkitNotes.filter((item) => item.id !== target.dataset.id);
                    rerender();
                    break;
                case "tk-note-open": {
                    const note = this.toolkitNotes.find((item) => item.id === target.dataset.id);
                    if (note?.url) { this.closeToolkit(); void this.navigate(note.url); }
                    break;
                }
                case "tk-coll-save": {
                    if (!tab?.url || !webUrl(tab.url)) { this.status(jp ? "ウェブページのタブで保存できます。" : "Open a webpage first to save it."); break; }
                    const updated = addToCollection(this.toolkitCollections, target.dataset.collectionId ?? "", { url: tab.url, title: tab.title });
                    if (updated) this.toolkitCollections = updated;
                    rerender();
                    this.status2(`Saved to collection.`, `コレクションに保存しました。`);
                    break;
                }
                case "tk-coll-remove": {
                    const id = target.dataset.collectionId ?? "";
                    const collection = this.toolkitCollections.find((item) => item.id === id);
                    if (collection && target.dataset.url) {
                        this.toolkitCollections = this.toolkitCollections.map((item) => item.id === id
                            ? { ...item, items: item.items.filter((entry) => entry.url !== target.dataset.url) }
                            : item);
                    }
                    rerender();
                    break;
                }
                case "tk-coll-delete": {
                    const updated = deleteCollection(this.toolkitCollections, target.dataset.collectionId ?? "");
                    if (updated) this.toolkitCollections = updated;
                    rerender();
                    break;
                }
                case "tk-coll-open":
                    if (target.dataset.url) { this.closeToolkit(); void this.navigate(target.dataset.url); }
                    break;
                case "tk-snap-save":
                    if (this.saveCurrentSnapshot()) rerender();
                    break;
                case "tk-snap-restore": {
                    const snapshot = this.toolkitSnapshots.find((item) => item.id === target.dataset.id);
                    if (snapshot) {
                        const plan = restorePlan(snapshot);
                        this.closeToolkit();
                        this.restorePagesToTabs(plan.pages, plan.activeIndex);
                    }
                    break;
                }
                case "tk-snap-delete":
                    this.toolkitSnapshots = this.toolkitSnapshots.filter((item) => item.id !== target.dataset.id);
                    rerender();
                    break;
                case "tk-onetab-collapse":
                    if (this.collapseAllToOneTab()) rerender();
                    break;
                case "tk-onetab-restore": {
                    const list = this.toolkitOneTabLists.find((item) => item.id === target.dataset.id);
                    if (list) {
                        this.closeToolkit();
                        this.restorePagesToTabs(restorePages(list));
                    }
                    break;
                }
                case "tk-onetab-copy": {
                    const list = this.toolkitOneTabLists.find((item) => item.id === target.dataset.id);
                    if (list) {
                        void this.copyTextToClipboard(exportListAsText(list), "OneTab list");
                    }
                    break;
                }
                case "tk-onetab-delete":
                    this.toolkitOneTabLists = this.toolkitOneTabLists.filter((item) => item.id !== target.dataset.id);
                    rerender();
                    break;
                case "tk-view-open":
                    if (target.dataset.url) { this.closeToolkit(); void this.navigate(target.dataset.url); }
                    break;
                case "tk-task-discard":
                    if (target.dataset.id && this.discardTab(target.dataset.id)) rerender();
                    break;
                case "tk-perm-cycle": {
                    const name = target.dataset.name as PermissionName | undefined;
                    if (!tab?.url || !name) break;
                    const current = getPermission(this.toolkitPermissions, tab.url, name);
                    const next = current === "ask" ? "allow" : current === "allow" ? "block" : "ask";
                    this.toolkitPermissions = setPermission(this.toolkitPermissions, tab.url, name, next, Date.now());
                    rerender();
                    break;
                }
                case "tk-ws-switch": {
                    const id = target.dataset.id ?? "";
                    if (!this.toolkitWorkspaces.workspaces.some((item) => item.id === id)) break;
                    let state: WorkspaceState = { ...this.toolkitWorkspaces, activeId: id };
                    if (tab) state = assignTabWorkspace(state, tab.id, id);
                    this.toolkitWorkspaces = state;
                    rerender();
                    this.renderTabs();
                    break;
                }
                case "tk-container-set": {
                    if (tab) {
                        tab.containerId = target.dataset.id ?? "default";
                        this.renderTabs();
                    }
                    rerender();
                    break;
                }
                case "tk-profile-switch": {
                    const id = target.dataset.id ?? "";
                    if (!this.toolkitProfiles.some((item) => item.id === id)) break;
                    this.toolkitActiveProfileId = id;
                    if (tab) tab.profileId = id;
                    rerender();
                    break;
                }
                case "tk-profile-default": {
                    const id = target.dataset.id ?? "";
                    this.toolkitProfiles = this.toolkitProfiles.map((item) => ({ ...item, isDefault: item.id === id }));
                    rerender();
                    break;
                }
                case "tk-engine-delete":
                    this.toolkitSearchEngines = this.toolkitSearchEngines.filter((item) => item.keyword !== target.dataset.keyword);
                    rerender();
                    break;
                case "tk-autofill-copy": {
                    const profile = this.toolkitAutofill.find((item) => item.id === target.dataset.id);
                    if (profile) {
                        const lines = Object.entries(autocompleteFieldMap(profile)).map(([key, value]) => `${key}: ${value}`);
                        void this.copyTextToClipboard(lines.join("\n"), "Autofill fields");
                    }
                    break;
                }
                case "tk-autofill-delete":
                    this.toolkitAutofill = this.toolkitAutofill.filter((item) => item.id !== target.dataset.id);
                    rerender();
                    break;
                case "tk-native-delete":
                    this.toolkitNativeHosts = this.toolkitNativeHosts.filter((item) => item.application !== target.dataset.application);
                    rerender();
                    break;
                case "tk-translate-set": {
                    const host = this.hostOf(tab?.url);
                    if (!host) break;
                    if (target.dataset.mode === "clear") {
                        this.toolkitTranslateRules = this.toolkitTranslateRules.filter((item) => item.hostSuffix !== host);
                    } else if (target.dataset.mode === "always" || target.dataset.mode === "never") {
                        this.toolkitTranslateRules = addOrReplaceRule(this.toolkitTranslateRules, { hostSuffix: host, mode: target.dataset.mode }, Date.now());
                    }
                    rerender();
                    break;
                }
                case "tk-privacy-refresh":
                    this.renderToolkit();
                    break;
                case "tk-reading-save":
                    this.saveReadingProgressNow();
                    break;
                case "tk-download-remove":
                    this.toolkitDownloads = this.toolkitDownloads.filter((item) => item.id !== target.dataset.id);
                    rerender();
                    break;
                case "tk-gestures-toggle":
                    this.gesturesEnabled = !this.gesturesEnabled;
                    rerender();
                    this.status2(this.gesturesEnabled ? "Mouse gestures on: hold right button and draw." : "Mouse gestures off.", this.gesturesEnabled ? "マウスジェスチャーをオンにしました。" : "マウスジェスチャーをオフにしました。");
                    break;
                case "tk-tiling": {
                    const layout = target.dataset.layout;
                    this.setTilingLayout(layout === "off" || !layout ? null : (layout as TilingLayout));
                    break;
                }
                default:
                    break;
            }
        }

        private handleToolkitFormSubmit(event: SubmitEvent): void {
            const form = event.target as HTMLFormElement | null;
            const kind = form?.dataset.tkForm;
            if (!form || !kind) return;
            event.preventDefault();
            const value = (name: string): string => {
                const field = form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement | null;
                return field?.value ?? "";
            };
            const tab = this.active();
            switch (kind) {
                case "note": {
                    const body = value("body").trim();
                    if (body) {
                        const note = createToolkitNote({ title: value("title"), body, tags: value("tags").split(",").map((tag) => tag.trim()).filter(Boolean), url: tab?.url && webUrl(tab.url) ? tab.url : null });
                        this.toolkitNotes = [note, ...this.toolkitNotes].slice(0, 500);
                    }
                    break;
                }
                case "collection": {
                    const created = createCollection(value("name"));
                    if (created) this.toolkitCollections = [created, ...this.toolkitCollections];
                    break;
                }
                case "engine": {
                    const parsed = parseSearchEngines([{ keyword: value("keyword"), name: value("name"), urlTemplate: value("template") }]);
                    if (parsed.length) {
                        const [engine] = parsed;
                        this.toolkitSearchEngines = [engine, ...this.toolkitSearchEngines.filter((item) => item.keyword !== engine.keyword)];
                    }
                    break;
                }
                case "autofill": {
                    const created = createAutofillProfile({
                        label: value("label"), fullName: value("fullName"), email: value("email"),
                        city: value("city"), postalCode: value("postalCode"),
                    });
                    if (created) this.toolkitAutofill = [...this.toolkitAutofill, created];
                    break;
                }
                case "native": {
                    const entry: Record<string, string> = { application: value("application") };
                    if (value("wsUrl")) entry.wsUrl = value("wsUrl");
                    if (value("wasmUrl")) entry.wasmUrl = value("wasmUrl");
                    const parsed = parseNativeHostRegistry([entry]);
                    if (parsed.length) {
                        const [registration] = parsed;
                        this.toolkitNativeHosts = [
                            registration,
                            ...this.toolkitNativeHosts.filter((item) => item.application !== registration.application),
                        ];
                    }
                    break;
                }
                case "workspace": {
                    const created = createWorkspace(value("name"), undefined, this.toolkitWorkspaces.workspaces);
                    if (created) {
                        this.toolkitWorkspaces = {
                            ...this.toolkitWorkspaces,
                            workspaces: [...this.toolkitWorkspaces.workspaces, created],
                            activeId: created.id,
                        };
                    }
                    break;
                }
                case "profile": {
                    const created = createProfile(this.toolkitProfiles, value("name"));
                    if (created) {
                        this.toolkitProfiles = [...this.toolkitProfiles, created];
                        this.toolkitActiveProfileId = created.id;
                    }
                    break;
                }
                default:
                    break;
            }
            form.reset();
            this.saveToolkitStores();
            this.renderToolkit();
        }

        private devtoolsHookCode(): string {
            return [
                "(function(){",
                "if(window.__sfDevtoolsHooked) return; window.__sfDevtoolsHooked=true;",
                "window.__sfDevtoolsLogs=[]; window.__sfDevtoolsNetwork=[];",
                "function fmt(a){ if(typeof a==='string') return a; try{ return JSON.stringify(a); }catch(e){ try{ return String(a); }catch(_){ return '[value]'; } } }",
                "function pushLog(level,args){ try{ var parts=[]; for(var i=0;i<args.length;i++) parts.push(fmt(args[i])); window.__sfDevtoolsLogs.push({level:level,text:parts.join(' '),time:Date.now()}); if(window.__sfDevtoolsLogs.length>500) window.__sfDevtoolsLogs.splice(0,window.__sfDevtoolsLogs.length-500); }catch(e){} }",
                "['log','info','warn','error','debug'].forEach(function(k){ var orig=window.console&&window.console[k] ? window.console[k].bind(window.console) : function(){}; window.console[k]=function(){ pushLog(k,arguments); return orig.apply(null,arguments); }; });",
                "window.addEventListener('error',function(e){ pushLog('error',[e.message||String(e)]); });",
                "window.addEventListener('unhandledrejection',function(e){ pushLog('error',[(e.reason&&(e.reason.stack||e.reason.message))||String(e.reason)]); });",
                "function pushNet(entry){ try{ window.__sfDevtoolsNetwork.push(entry); if(window.__sfDevtoolsNetwork.length>500) window.__sfDevtoolsNetwork.splice(0,window.__sfDevtoolsNetwork.length-500); }catch(e){} }",
                "if(window.fetch){ var origFetch=window.fetch.bind(window); window.fetch=function(input,init){ var url=typeof input==='string'?input:(input&&input.url)||''; var method=String((init&&init.method)||(input&&input.method)||'GET').toUpperCase(); var start=Date.now(); var entry={url:url,method:method,status:null,type:'fetch',durationMs:null,sizeBytes:null,time:start}; pushNet(entry); return origFetch.apply(this,arguments).then(function(r){ entry.status=r.status; entry.durationMs=Date.now()-start; try{ var len=parseInt(r.headers.get('content-length')||'',10); entry.sizeBytes=isNaN(len)?null:len; }catch(e){} return r; },function(err){ entry.status=0; entry.durationMs=Date.now()-start; throw err; }); }; }",
                "if(window.XMLHttpRequest){ var _open=XMLHttpRequest.prototype.open; var _send=XMLHttpRequest.prototype.send; XMLHttpRequest.prototype.open=function(m,u){ this.__sfDtMethod=String(m||'GET').toUpperCase(); this.__sfDtUrl=String(u||''); return _open.apply(this,arguments); }; XMLHttpRequest.prototype.send=function(){ var self=this; var start=Date.now(); var entry={url:self.__sfDtUrl||'',method:self.__sfDtMethod||'GET',status:null,type:'xhr',durationMs:null,sizeBytes:null,time:start}; pushNet(entry); this.addEventListener('loadend',function(){ entry.status=self.status||null; entry.durationMs=Date.now()-start; }); return _send.apply(this,arguments); }; }",
                "})();",
            ].join("\n");
        }

        private hookDevtoolsFrame(tab: BrowserTab): boolean {
            try {
                if (tab.panelKind || tab.sfRoute || tab.blobUrl || !tab.frame) return false;
                const frameWin = tab.iframe?.contentWindow as (Window & Record<string, any>) | null | undefined;
                const doc = tab.iframe?.contentDocument;
                if (!frameWin || !doc) return false;
                if (frameWin.__sfDevtoolsHooked) return true;
                try {
                    frameWin.eval(this.devtoolsHookCode());
                    return Boolean(frameWin.__sfDevtoolsHooked);
                } catch {
                    const script = doc.createElement("script");
                    script.textContent = this.devtoolsHookCode();
                    (doc.head ?? doc.documentElement)?.append(script);
                    script.remove();
                    return Boolean(frameWin.__sfDevtoolsHooked);
                }
            } catch {
                return false;
            }
        }

        private pushDevtoolsLocal(level: DevConsoleLevel, text: string): void {
            this.devtoolsLocalLogs.push({ level, text: text.slice(0, 4000), time: Date.now() });
            if (this.devtoolsLocalLogs.length > 500) {
                this.devtoolsLocalLogs.splice(0, this.devtoolsLocalLogs.length - 500);
            }
        }

        private syncDevtoolsData(): void {
            const tab = this.active();
            if (!tab) return;
            try { this.hookDevtoolsFrame(tab); } catch {}
            const win = tab.iframe?.contentWindow as (Window & Record<string, any>) | null | undefined;
            if (!win) return;
            try {
                if (Array.isArray(win.__sfDevtoolsLogs)) {
                    this.devtoolsPageLogs = parseConsoleEntries(win.__sfDevtoolsLogs);
                }
            } catch {}
            try {
                const hooked = Array.isArray(win.__sfDevtoolsNetwork) ? parseNetworkEntries(win.__sfDevtoolsNetwork) : [];
                let timing: DevNetworkEntry[] = [];
                const perf = win.performance as { getEntriesByType?: (kind: string) => unknown; timeOrigin?: unknown } | undefined;
                if (perf && typeof perf.getEntriesByType === "function") {
                    const origin = typeof perf.timeOrigin === "number" && Number.isFinite(perf.timeOrigin) ? perf.timeOrigin : Date.now();
                    const rawEntries = perf.getEntriesByType("resource");
                    if (Array.isArray(rawEntries)) {
                        timing = parseNetworkEntries(rawEntries.slice(-300).map((entry) => {
                            const row = entry as Record<string, unknown>;
                            return {
                                url: typeof row.name === "string" ? row.name : "",
                                method: "GET",
                                status: null,
                                type: typeof row.initiatorType === "string" && row.initiatorType ? row.initiatorType : "resource",
                                durationMs: typeof row.duration === "number" ? row.duration : null,
                                sizeBytes: typeof row.transferSize === "number" && row.transferSize > 0 ? row.transferSize
                                    : typeof row.encodedBodySize === "number" && row.encodedBodySize > 0 ? row.encodedBodySize : null,
                                time: (typeof row.startTime === "number" ? row.startTime : 0) + origin,
                            };
                        }));
                    }
                }
                const merged = [...hooked];
                for (const entry of timing) {
                    const duplicate = merged.some((existing) => existing.url === entry.url && Math.abs(existing.time - entry.time) < 1500);
                    if (!duplicate) merged.push(entry);
                }
                merged.sort((a, b) => a.time - b.time);
                this.devtoolsNetworkEntries = merged.slice(-500);
            } catch {}
        }

        private toggleDevTools(): void {
            if (this.devtoolsOpen) this.closeDevTools();
            else this.openDevTools();
        }

        private openDevTools(): void {
            const box = this.querySelector<HTMLElement>("[data-devtools]");
            if (!box) return;
            this.closeSiteInfo();
            this.closeMediaSessions();
            this.closeShortcutsPopover();
            this.closeCommandPalette();
            this.closeToolkit();
            this.devtoolsOpen = true;
            box.hidden = false;
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>('[data-action="toggle-devtools"]'))) {
                btn.setAttribute("aria-expanded", "true");
            }
            const tab = this.active();
            if (tab) this.hookDevtoolsFrame(tab);
            this.refreshDevtoolsElements();
            this.renderDevTools();
            if (this.devtoolsTabKind === "console") {
                this.querySelector<HTMLInputElement>("[data-devtools-console-input]")?.focus();
            }
        }

        private closeDevTools(): void {
            const box = this.querySelector<HTMLElement>("[data-devtools]");
            if (box) box.hidden = true;
            this.devtoolsOpen = false;
            this.devtoolsPickerActive = false;
            this.clearDevtoolsHighlight();
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>('[data-action="toggle-devtools"]'))) {
                btn.setAttribute("aria-expanded", "false");
            }
        }

        private setDevtoolsTab(kind: string): void {
            if (kind !== "console" && kind !== "elements" && kind !== "network") return;
            this.devtoolsTabKind = kind;
            if (kind === "elements") this.refreshDevtoolsElements();
            this.renderDevTools();
            if (kind === "console") this.querySelector<HTMLInputElement>("[data-devtools-console-input]")?.focus();
        }

        private syncDevtoolsHeader(): void {
            const jp = this.isJapanese();
            const titleEl = this.querySelector<HTMLElement>("[data-devtools-title]");
            if (titleEl) titleEl.textContent = jp ? "DevTools" : "DevTools";
            for (const btn of Array.from(this.querySelectorAll<HTMLElement>("[data-devtools-tab-btn]"))) {
                btn.setAttribute("aria-pressed", String(btn.dataset.devtoolsTabBtn === this.devtoolsTabKind));
            }
            for (const pane of Array.from(this.querySelectorAll<HTMLElement>("[data-devtools-pane]"))) {
                pane.hidden = pane.dataset.devtoolsPane !== this.devtoolsTabKind;
            }
            const pickerBtn = this.querySelector<HTMLElement>("[data-devtools-picker-btn]");
            pickerBtn?.setAttribute("aria-pressed", String(this.devtoolsPickerActive));
            const note = this.querySelector<HTMLElement>("[data-devtools-console-note]");
            if (note) {
                note.textContent = jp
                    ? "このフレームを開いた後に発生したページのコンソール/ネットワークを記録します。"
                    : "Captures this frame's console and network from when DevTools hooked it.";
            }
        }

        private renderDevTools(): void {
            if (!this.devtoolsOpen) return;
            this.syncDevtoolsData();
            this.syncDevtoolsHeader();
            if (this.devtoolsTabKind === "console") this.renderDevtoolsConsole();
            else if (this.devtoolsTabKind === "elements") this.renderDevtoolsElements();
            else this.renderDevtoolsNetwork();
        }

        private renderDevtoolsConsole(): void {
            const list = this.querySelector<HTMLElement>("[data-devtools-logs]");
            if (!list) return;
            this.syncDevtoolsData();
            const merged = [
                ...this.devtoolsPageLogs.map((entry) => ({ entry, origin: 0 })),
                ...this.devtoolsLocalLogs.map((entry) => ({ entry, origin: 1 })),
            ].sort((a, b) => (a.entry.time - b.entry.time) || (a.origin - b.origin));
            const frag = document.createDocumentFragment();
            for (const { entry } of merged.slice(-250)) {
                const row = document.createElement("div");
                row.className = "workspace-devtools-log";
                row.dataset.level = entry.level;
                if (entry.time > 0) row.title = new Date(entry.time).toLocaleTimeString();
                row.textContent = entry.text;
                frag.append(row);
            }
            if (!merged.length) {
                const empty = document.createElement("div");
                empty.className = "workspace-devtools-log workspace-devtools-note";
                empty.textContent = this.isJapanese() ? "ログはまだありません。JavaScriptを実行してみてください。" : "No logs yet. Run some JavaScript below.";
                frag.append(empty);
            }
            list.replaceChildren(frag);
            list.scrollTop = list.scrollHeight;
        }

        private async executeDevtoolsConsole(code: string, world?: string): Promise<void> {
            const jp = this.isJapanese();
            this.pushDevtoolsLocal("command", `> ${code}`);
            const tab = this.active();
            if (world === "isolated") {
                const doc = tab?.iframe?.contentDocument;
                const winForWorld = tab?.iframe?.contentWindow as Window | null | undefined;
                if (!tab || !doc || !winForWorld) {
                    this.pushDevtoolsLocal("system", jp
                        ? "分離ワールドを実行できるページフレームがありません。"
                        : "No page frame to run an isolated world in.");
                    this.renderDevtoolsConsole();
                    return;
                }
                try {
                    const isolated = await this.loadIsolatedWorldModule();
                    const isolatedWorld = await isolated.acquireIsolatedWorld(doc, winForWorld, "devtools-console");
                    const result = await isolatedWorld.eval(code);
                    this.pushDevtoolsLocal("result", serializeConsoleValue(result));
                } catch (error) {
                    this.pushDevtoolsLocal("error", serializeConsoleValue(error));
                }
                this.renderDevtoolsConsole();
                return;
            }
            const win = tab?.iframe?.contentWindow as (Window & Record<string, any>) | null | undefined;
            if (!win || typeof win.eval !== "function") {
                this.pushDevtoolsLocal("system", jp
                    ? "実行できるページフレームがありません。ウェブページのタブを開いてください。"
                    : "No page frame to run JavaScript in. Open a webpage tab first.");
                this.renderDevtoolsConsole();
                return;
            }
            try {
                if (this.devtoolsSelectedElement) {
                    try { win["$0"] = this.devtoolsSelectedElement; } catch {}
                }
                const result = win.eval(code);
                try { win["$_"] = result; } catch {}
                this.pushDevtoolsLocal("result", serializeConsoleValue(result));
            } catch (error) {
                this.pushDevtoolsLocal("error", serializeConsoleValue(error));
            }
            this.renderDevtoolsConsole();
        }

        private handleDevtoolsFormSubmit(event: SubmitEvent): void {
            const form = event.target as HTMLFormElement | null;
            if (!form) return;
            if (form.hasAttribute("data-devtools-console-form")) {
                event.preventDefault();
                const input = this.querySelector<HTMLInputElement>("[data-devtools-console-input]");
                const code = input?.value ?? "";
                if (!code.trim()) return;
                if (this.devtoolsConsoleHistory[0] !== code) {
                    this.devtoolsConsoleHistory.unshift(code);
                    if (this.devtoolsConsoleHistory.length > 100) this.devtoolsConsoleHistory.length = 100;
                }
                this.devtoolsConsoleHistoryIndex = -1;
                if (input) input.value = "";
                const worldSelect = this.querySelector<HTMLSelectElement>("[data-devtools-console-world]");
                void this.executeDevtoolsConsole(code, worldSelect?.value === "isolated" ? "isolated" : "main");
                return;
            }
            if (form.hasAttribute("data-devtools-attr-form")) {
                event.preventDefault();
                const field = (name: string): string => {
                    const el = form.elements.namedItem(name) as HTMLInputElement | null;
                    return el?.value ?? "";
                };
                const name = field("attrName").trim();
                const el = this.devtoolsSelectedElement;
                if (el && name) {
                    try { el.setAttribute(name, field("attrValue")); } catch {}
                }
                this.refreshDevtoolsElements();
                this.renderDevtoolsElements();
            }
        }

        private collectDevtoolsElementRefs(root: Element): Element[] {
            const refs: Element[] = [];
            const walk = (node: Element): void => {
                if (refs.length >= 400) return;
                refs.push(node);
                const children = node.children;
                if (children) {
                    for (let i = 0; i < children.length; i += 1) {
                        const child = children[i];
                        if (child) walk(child);
                        if (refs.length >= 400) return;
                    }
                }
            };
            walk(root);
            return refs;
        }

        private refreshDevtoolsElements(): void {
            const doc = this.active()?.iframe?.contentDocument;
            const rootEl = doc?.documentElement;
            if (!rootEl) {
                this.devtoolsSnapshots = [];
                this.devtoolsElements = [];
                this.devtoolsSelectedIndex = -1;
                return;
            }
            this.devtoolsSnapshots = flattenDomTree(rootEl);
            this.devtoolsElements = this.collectDevtoolsElementRefs(rootEl);
            this.devtoolsSelectedIndex = this.devtoolsSelectedElement
                ? this.devtoolsElements.indexOf(this.devtoolsSelectedElement)
                : -1;
        }

        private clearDevtoolsHighlight(): void {
            try { this.devtoolsSelectedElement?.classList?.remove("sf-devtools-selected"); } catch {}
        }

        private highlightDevtoolsElement(el: Element): void {
            try {
                const doc = el.ownerDocument;
                if (!doc) return;
                if (!doc.getElementById("sf-devtools-highlight-style")) {
                    const style = doc.createElement("style");
                    style.id = "sf-devtools-highlight-style";
                    style.textContent = ".sf-devtools-selected{outline:3px solid #38bdf8!important;outline-offset:2px}";
                    (doc.head ?? doc.documentElement)?.append(style);
                }
                el.classList.add("sf-devtools-selected");
            } catch {}
        }

        private selectDevtoolsElement(el: Element): void {
            this.clearDevtoolsHighlight();
            this.devtoolsSelectedElement = el;
            this.highlightDevtoolsElement(el);
            this.devtoolsTabKind = "elements";
            this.refreshDevtoolsElements();
            this.renderDevTools();
        }

        private devtoolsKvRow(parent: HTMLElement, name: string, value: string): void {
            const row = document.createElement("div");
            row.className = "workspace-devtools-kv";
            const key = document.createElement("span");
            key.textContent = name;
            const val = document.createElement("span");
            val.textContent = value;
            row.append(key, val);
            parent.append(row);
        }

        private renderDevtoolsDetail(): void {
            const detail = this.querySelector<HTMLElement>("[data-devtools-detail]");
            if (!detail) return;
            const jp = this.isJapanese();
            const el = this.devtoolsSelectedElement;
            detail.replaceChildren();
            if (!el) {
                const p = document.createElement("p");
                p.className = "workspace-devtools-note";
                p.textContent = jp
                    ? "要素を選ぶか、Inspectを押してページ上をクリックしてください。"
                    : "Select an element in the tree, or press Inspect and click the page.";
                detail.append(p);
                return;
            }
            let connected = true;
            try { connected = el.isConnected; } catch { connected = false; }
            const classes = Array.from(el.classList ?? []);
            const heading = document.createElement("h4");
            heading.textContent = elementPathSegment(el.tagName, el.id || "", classes);
            detail.append(heading);
            if (!connected) {
                const p = document.createElement("p");
                p.className = "workspace-devtools-note";
                p.textContent = jp ? "この要素は現在のページにもう存在しません。" : "This element is no longer in the current page.";
                detail.append(p);
            }
            const actions = document.createElement("div");
            actions.className = "workspace-toolkit-chips";
            actions.append(
                this.tkBtn(jp ? "outerHTMLをコピー" : "Copy outerHTML", "devtools-copy-html"),
                this.tkBtn(jp ? "CSSパスをコピー" : "Copy CSS path", "devtools-copy-path"),
                this.tkBtn(jp ? "表示位置へスクロール" : "Scroll into view", "devtools-scroll-element"),
            );
            detail.append(actions);

            const attrHeading = document.createElement("h4");
            attrHeading.textContent = jp ? "属性" : "Attributes";
            detail.append(attrHeading);
            const attrs = el.attributes;
            if (attrs && attrs.length) {
                for (let i = 0; i < Math.min(attrs.length, 32); i += 1) {
                    const attr = attrs[i];
                    if (attr) this.devtoolsKvRow(detail, attr.name, attr.value);
                }
            } else {
                this.devtoolsKvRow(detail, "—", jp ? "なし" : "none");
            }
            const form = document.createElement("form");
            form.className = "workspace-toolkit-form";
            form.dataset.devtoolsAttrForm = "1";
            form.setAttribute("data-devtools-attr-form", "");
            for (const [name, placeholder] of [["attrName", jp ? "属性名" : "Attribute name"], ["attrValue", jp ? "値" : "Value"]] as Array<[string, string]>) {
                const input = document.createElement("input");
                input.name = name;
                input.placeholder = placeholder;
                input.autocomplete = "off";
                form.append(input);
            }
            const submit = document.createElement("button");
            submit.type = "submit";
            submit.textContent = jp ? "属性を設定" : "Set attribute";
            form.append(submit);
            detail.append(form);

            const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
            if (text) {
                const textHeading = document.createElement("h4");
                textHeading.textContent = jp ? "テキスト" : "Text";
                detail.append(textHeading);
                const p = document.createElement("p");
                p.className = "workspace-devtools-note";
                p.textContent = text;
                detail.append(p);
            }

            const winOfDoc = el.ownerDocument?.defaultView as (Window & Record<string, any>) | null;
            try {
                const computed = winOfDoc && typeof winOfDoc.getComputedStyle === "function"
                    ? winOfDoc.getComputedStyle(el)
                    : null;
                if (computed) {
                    const styleHeading = document.createElement("h4");
                    styleHeading.textContent = jp ? "計算済みスタイル" : "Computed style";
                    detail.append(styleHeading);
                    let shown = 0;
                    for (let i = 0; i < (computed.length ?? 0) && shown < 48; i += 1) {
                        const prop = computed.item(i);
                        if (!prop || prop.startsWith("--")) continue;
                        const value = computed.getPropertyValue(prop);
                        if (!value) continue;
                        this.devtoolsKvRow(detail, prop, value);
                        shown += 1;
                    }
                    if (!shown) this.devtoolsKvRow(detail, "—", jp ? "なし" : "none");
                }
            } catch {}
        }

        private renderDevtoolsElements(): void {
            const tree = this.querySelector<HTMLElement>("[data-devtools-tree]");
            if (!tree) return;
            const query = this.querySelector<HTMLInputElement>("[data-devtools-element-search]")?.value ?? "";
            const rows = searchElementSnapshots(this.devtoolsSnapshots, query);
            const frag = document.createDocumentFragment();
            for (const node of rows.slice(0, 400)) {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "workspace-devtools-tree-row";
                btn.dataset.action = "devtools-select-element";
                btn.dataset.index = String(node.index);
                btn.dataset.selected = String(node.index === this.devtoolsSelectedIndex);
                btn.style.paddingLeft = `${8 + node.depth * 14}px`;
                btn.setAttribute("role", "treeitem");
                btn.textContent = `${elementPathSegment(node.tag, node.id, node.classes)}${node.text ? ` "${node.text}"` : ""}`;
                frag.append(btn);
            }
            if (!rows.length) {
                const empty = document.createElement("p");
                empty.className = "workspace-devtools-note";
                empty.textContent = this.isJapanese() ? "要素が見つかりません。" : "No elements match.";
                frag.append(empty);
            }
            tree.replaceChildren(frag);
            this.renderDevtoolsDetail();
        }

        private renderDevtoolsNetwork(): void {
            const list = this.querySelector<HTMLElement>("[data-devtools-network-list]");
            const summaryEl = this.querySelector<HTMLElement>("[data-devtools-network-summary]");
            const detail = this.querySelector<HTMLElement>("[data-devtools-network-detail]");
            if (!list || !summaryEl || !detail) return;
            this.syncDevtoolsData();
            const jp = this.isJapanese();
            const query = this.querySelector<HTMLInputElement>("[data-devtools-network-filter]")?.value ?? "";
            const filtered = filterNetworkEntries(this.devtoolsNetworkEntries, query);
            if (this.devtoolsSelectedNetworkIndex >= filtered.length) this.devtoolsSelectedNetworkIndex = -1;
            const summary = summarizeNetwork(this.devtoolsNetworkEntries);
            const byType = Object.entries(summary.byType).map(([type, count]) => `${type}: ${count}`).join(" · ");
            summaryEl.textContent = `${summary.total} ${jp ? "件のリクエスト" : "requests"} · ${summary.errors} ${jp ? "エラー" : "errors"} · ${summary.pending} ${jp ? "保留中" : "pending"}${byType ? ` · ${byType}` : ""}`;
            const tab = this.active();
            const frameWin = tab?.iframe?.contentWindow ?? null;
            const frag = document.createDocumentFragment();
            const visibleEntries = filtered.slice(-250);
            const visibleOffset = filtered.length - visibleEntries.length;
            visibleEntries.forEach((entry, visibleIndex) => {
                const filteredIndex = visibleOffset + visibleIndex;
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "workspace-devtools-net-row";
                btn.dataset.action = "devtools-select-network";
                btn.dataset.index = String(filteredIndex);
                btn.dataset.selected = String(filteredIndex === this.devtoolsSelectedNetworkIndex);
                if (entry.status !== null && entry.status >= 400) btn.dataset.error = "true";
                const decoded = tab ? this.unproxyFrameUrl(tab, entry.url, frameWin) : null;
                const main = document.createElement("span");
                main.textContent = `${entry.method} ${entry.status ?? "…"} ${entry.type} · ${formatDevDuration(entry.durationMs)}${entry.sizeBytes !== null ? ` · ${formatBytes(entry.sizeBytes)}` : ""}`;
                const small = document.createElement("small");
                small.textContent = decoded ?? entry.url;
                btn.append(main, small);
                frag.append(btn);
            });
            if (!filtered.length) {
                const empty = document.createElement("p");
                empty.className = "workspace-devtools-note";
                empty.textContent = jp ? "ネットワークエントリはまだありません。" : "No network entries yet. Reload or interact with the page, then Refresh.";
                frag.append(empty);
            }
            list.replaceChildren(frag);

            detail.replaceChildren();
            const selected = filtered[this.devtoolsSelectedNetworkIndex];
            if (selected) {
                const heading = document.createElement("h4");
                heading.textContent = selected.url;
                detail.append(heading);
                const decoded = tab ? this.unproxyFrameUrl(tab, selected.url, frameWin) : null;
                if (decoded && decoded !== selected.url) this.devtoolsKvRow(detail, jp ? "復号URL" : "Decoded URL", decoded);
                this.devtoolsKvRow(detail, "Method", selected.method);
                this.devtoolsKvRow(detail, "Status", selected.status === null ? "…" : String(selected.status));
                this.devtoolsKvRow(detail, "Type", selected.type);
                this.devtoolsKvRow(detail, jp ? "開始時刻" : "Started", selected.time > 0 ? new Date(selected.time).toISOString() : "—");
                this.devtoolsKvRow(detail, jp ? "時間" : "Duration", formatDevDuration(selected.durationMs));
                this.devtoolsKvRow(detail, jp ? "サイズ" : "Size", selected.sizeBytes !== null ? formatBytes(selected.sizeBytes) : "—");
            }
        }

        private handleDevtoolsAction(action: string, target: HTMLElement): void {
            const jp = this.isJapanese();
            switch (action) {
                case "devtools-tab":
                    this.setDevtoolsTab(target.dataset.devtoolsTabBtn ?? "");
                    break;
                case "devtools-picker":
                    this.devtoolsPickerActive = !this.devtoolsPickerActive;
                    this.syncDevtoolsHeader();
                    this.status2(
                        this.devtoolsPickerActive ? "Inspect: click any part of the page to select it." : "Inspect off.",
                        this.devtoolsPickerActive ? "要素をクリックして選択してください。" : "要素の選択を終了しました。",
                    );
                    break;
                case "devtools-clear-console": {
                    this.devtoolsLocalLogs = [];
                    this.devtoolsPageLogs = [];
                    try {
                        const win = this.active()?.iframe?.contentWindow as (Window & Record<string, any>) | null;
                        if (Array.isArray(win?.__sfDevtoolsLogs)) win.__sfDevtoolsLogs.length = 0;
                    } catch {}
                    this.renderDevtoolsConsole();
                    break;
                }
                case "devtools-refresh-elements":
                    this.refreshDevtoolsElements();
                    this.renderDevtoolsElements();
                    break;
                case "devtools-select-element": {
                    const el = this.devtoolsElements[Number(target.dataset.index)];
                    if (el) this.selectDevtoolsElement(el);
                    break;
                }
                case "devtools-copy-html": {
                    const el = this.devtoolsSelectedElement;
                    if (el) void this.copyTextToClipboard((el.outerHTML ?? "").slice(0, 100_000), "Element HTML");
                    break;
                }
                case "devtools-copy-path": {
                    const snapshot = this.devtoolsSnapshots[this.devtoolsSelectedIndex];
                    const el = this.devtoolsSelectedElement;
                    const path = snapshot?.path ?? (el ? elementPathSegment(el.tagName, el.id || "", Array.from(el.classList ?? [])) : "");
                    if (path) void this.copyTextToClipboard(path, "CSS path");
                    break;
                }
                case "devtools-scroll-element":
                    try { this.devtoolsSelectedElement?.scrollIntoView({ block: "center" }); } catch {}
                    this.status(jp ? "要素へスクロールしました。" : "Scrolled the element into view.");
                    break;
                case "devtools-refresh-network":
                    this.renderDevtoolsNetwork();
                    break;
                case "devtools-clear-network":
                    try {
                        const win = this.active()?.iframe?.contentWindow as (Window & Record<string, any>) | null;
                        if (Array.isArray(win?.__sfDevtoolsNetwork)) win.__sfDevtoolsNetwork.length = 0;
                    } catch {}
                    this.devtoolsNetworkEntries = [];
                    this.devtoolsSelectedNetworkIndex = -1;
                    this.renderDevtoolsNetwork();
                    break;
                case "devtools-select-network":
                    this.devtoolsSelectedNetworkIndex = Number(target.dataset.index);
                    this.renderDevtoolsNetwork();
                    break;
                default:
                    break;
            }
        }

        private translateTab(tab: BrowserTab | undefined): void {
            const jp = this.isJapanese();
            const dest = tab && !tab.panelKind && !tab.sfRoute && !tab.blobUrl
                ? this.translateUrlFor(tab.url)
                : null;
            if (!tab || !dest) {
                this.status(jp ? "翻訳するにはウェブページのタブを開いてください。" : "Open a webpage tab to translate it.");
                return;
            }
            try {
                const decision = decideTranslate({ url: tab.url, uiLang: jp ? "ja" : "en" }, this.toolkitTranslateRules, this.toolkitTranslatePrefs);
                if (decision.reason === "site-never") {
                    this.status(jp ? "このサイトは翻訳しない設定です（Toolkitの翻訳ルール）。" : "This site is set to never translate (Toolkit translate rules).");
                    return;
                }
            } catch {}
            this.openWorkspaceTab(dest);
            this.status(jp ? "新しいタブで翻訳を開きました。" : "Opened the translated page in a new tab.");
        }

        private openWorkspaceTab(destination: string, openerTabId?: string): void {
            try {
                const internal = this.internalRouteForDestination(destination);
                if (internal) {
                    const existing = this.findExistingInternalTab(internal.url, internal.route);
                    if (existing) {
                        this.select(existing.id);
                        return;
                    }
                }
            } catch {}
            const tab = this.newTab() ?? this.active();
            if (tab && openerTabId && openerTabId !== tab.id) tab.openerTabId = openerTabId;
            if (tab) void this.navigate(destination, tab);
        }

        private handleLinkClick(event: MouseEvent): void {
            try {
                if (event.defaultPrevented) return;
                const target = event.target as Element | null;
                const anchor = target?.closest?.<HTMLAnchorElement>("a[href]");
                if (!anchor || !this.contains(anchor) || anchor.hasAttribute("download")) return;
                const href = anchor.href;
                if (!href) return;
                let dest = browserLinkDestination(href, window.location.origin);
                let internalDest = false;
                if (!dest) {
                    // Same-origin first-party app links (settings subpages,
                    // home, catalog, …) in panel/toolbar DOM: intercept them
                    // too instead of falling through to a top-level reload.
                    // Links inside internal tab iframes do not bubble here;
                    // those are handled in-frame (browserLinks/Layout).
                    let parsed: URL;
                    try { parsed = new URL(href); } catch { return; }
                    if (parsed.origin !== window.location.origin) return;
                    try {
                        const current = new URL(window.location.href);
                        current.hash = "";
                        const destNoHash = new URL(parsed.href);
                        destNoHash.hash = "";
                        if (destNoHash.href === current.href && parsed.hash) return;
                    } catch {}
                    if (!(this.firstPartyInternal(parsed.href) || this.ownAppUrl(parsed.href) || this.isBrowserPath(parsed.href))) return;
                    dest = parsed.href;
                    internalDest = true;
                } else {
                    internalDest = this.isInternalDestination(dest);
                }
                event.preventDefault();
                event.stopPropagation();
                try {
                    const menu = this.querySelector<HTMLDetailsElement>(".workspace-menu[open]");
                    if (menu) menu.open = false;
                } catch {}
                const newTabIntent = (!!anchor.target && anchor.target.toLowerCase() === "_blank")
                    || event.ctrlKey || event.metaKey || event.shiftKey
                    || (typeof event.button === "number" && event.button !== 0);
                if (newTabIntent) {
                    this.openWorkspaceTab(dest, this.activeId || undefined);
                    return;
                }
                if (internalDest) {
                    const activeTab = this.active();
                    // Never convert the AI panel tab in place (that would
                    // destroy chat state); navigate() reuse/creation handles
                    // it. Plain internal clicks otherwise navigate the
                    // current tab internally.
                    void this.navigate(dest, activeTab, activeTab?.panel ? undefined : { inPlace: true });
                    return;
                }
                this.openWorkspaceTab(dest, this.activeId || undefined);
            } catch {
                // Link interception failures must not break the workspace.
            }
        }

        private handleClick(event: MouseEvent): void {
            const rawTarget = event.target as HTMLElement;
            const target = rawTarget.closest<HTMLElement>("[data-action]");
            const openMenu = this.querySelector<HTMLDetailsElement>(".workspace-menu[open]");
            if (openMenu && !rawTarget.closest(".workspace-menu")) openMenu.open = false;
            if (this.tabMenuTargetId && !rawTarget.closest("[data-tab-menu]")) this.closeTabContextMenu();
            if (this.groupMenuKey && !rawTarget.closest('[data-group-menu], .workspace-tab-group-chip')) this.closeGroupContextMenu();
            if (this.shortcutsPopOpen && !rawTarget.closest('[data-shortcuts-pop], [data-action="open-shortcuts-pop"]')) this.closeShortcutsPopover();
            if (this.paletteOpen && !rawTarget.closest('[data-command-palette], [data-action="open-command-palette"]')) this.closeCommandPalette();
            if (this.toolkitOpen && !rawTarget.closest('[data-toolkit], [data-action="open-toolkit"]')) this.closeToolkit();
            if (this.devtoolsOpen && !rawTarget.closest('[data-devtools], [data-action="toggle-devtools"]')) this.closeDevTools();
            if (this.pageMenuTarget && !rawTarget.closest("[data-page-menu]")) this.closePageContextMenu();
            if (this.tabSearchOpen && !rawTarget.closest('[data-tab-search], [data-action="toggle-tab-search"]')) this.closeTabSearch();
            if (this.siteInfoOpen && !rawTarget.closest('[data-site-info], [data-action="toggle-site-info"]')) this.closeSiteInfo();
            if (this.mediaSessionsOpen && !rawTarget.closest('[data-media-sessions], [data-action="toggle-media-sessions"]')) this.closeMediaSessions();
            if (this.bookmarkPopUrl && !rawTarget.closest('[data-bookmark-pop], [data-action="bookmark"]')) this.closeBookmarkPopover(false);
            if (!target || !this.contains(target)) return;
            const menu = target.closest<HTMLDetailsElement>(".workspace-menu");
            const keepMenuOpen = target.dataset.action === "zoom-in" || target.dataset.action === "zoom-out" || target.dataset.action === "zoom-reset";
            if (menu && !keepMenuOpen) menu.open = false;
            const action = target.dataset.action;
            const tab = this.active();
            if (action === "open-command-palette") {
                this.openCommandPalette();
                return;
            }
            if (action === "close-command-palette") {
                this.closeCommandPalette();
                return;
            }
            if (action === "open-toolkit") {
                this.toggleToolkit();
                return;
            }
            if (action === "close-toolkit") {
                this.closeToolkit();
                return;
            }
            if (action === "palette-select" && target.dataset.paletteId) {
                const ranked = this.paletteRanked.find((item) => item.item.id === target.dataset.paletteId);
                if (ranked) this.executePaletteItem(ranked.item);
                return;
            }
            if (action?.startsWith("tk-")) {
                this.handleToolkitAction(action, target);
                return;
            }
            if (action === "toggle-devtools") {
                this.toggleDevTools();
                return;
            }
            if (action === "close-devtools") {
                this.closeDevTools();
                return;
            }
            if (action?.startsWith("devtools-")) {
                this.handleDevtoolsAction(action, target);
                return;
            }
            if (action?.startsWith("tab-ctx-")) {
                const ctxId = this.tabMenuTargetId;
                this.closeTabContextMenu();
                if (!ctxId) return;
                const ctxIndex = this.tabs.findIndex((item) => item.id === ctxId);
                const ctxTab = ctxIndex >= 0 ? this.tabs[ctxIndex] : undefined;
                if (action === "tab-ctx-new-right") {
                    this.newTab(Math.max(this.pinnedCount(), ctxIndex + 1));
                    this.element<HTMLInputElement>("[data-address]").focus();
                } else if (action === "tab-ctx-reload" && ctxTab) {
                    this.reloadTab(ctxTab);
                } else if (action === "tab-ctx-duplicate") this.duplicateTab(ctxId);
                else if (action === "tab-ctx-split") this.toggleSplitTab(ctxId);
                else if (action === "tab-ctx-discard") this.discardTab(ctxId);
                else if (action === "tab-ctx-pin") this.togglePinTab(ctxId);
                else if (action === "tab-ctx-mute") this.toggleMuteTab(ctxId);
                else if (action === "tab-ctx-reading") this.toggleReadingForTab(ctxId);
                else if (action === "tab-ctx-translate") this.translateTab(ctxTab);
                else if (action === "tab-ctx-group") this.setTabGroup(ctxId, target.dataset.color ?? "");
                else if (action === "tab-ctx-group-rename") {
                    const input = this.querySelector<HTMLInputElement>("[data-tab-group-name]");
                    this.renameTabGroup(ctxId, input?.value ?? "");
                }
                else if (action === "tab-ctx-reopen") this.reopenClosedTab();
                else if (action === "tab-ctx-close") this.closeTabById(ctxId);
                else if (action === "tab-ctx-close-others") this.closeOtherTabs(ctxId);
                else if (action === "tab-ctx-close-right") this.closeTabsAfter(ctxId);
                else if (action === "tab-ctx-close-duplicates") this.closeDuplicateTabs(ctxId);
                else if (action === "tab-ctx-ephemeral") this.toggleEphemeralTab(ctxId);
                return;
            }
            if (action?.startsWith("page-ctx-")) {
                const ctx = this.pageMenuTarget;
                this.closePageContextMenu();
                if (!ctx) return;
                const ctxTab = this.tabs.find((item) => item.id === ctx.tabId);
                if (action === "page-ctx-open-link" && ctx.linkUrl) this.openWorkspaceTab(ctx.linkUrl, ctx.tabId);
                else if (action === "page-ctx-open-image" && ctx.imageUrl) this.openWorkspaceTab(ctx.imageUrl, ctx.tabId);
                else if (action === "page-ctx-copy-link" && ctx.linkUrl) void this.copyTextToClipboard(ctx.linkUrl, "Link address");
                else if (action === "page-ctx-copy-image" && ctx.imageUrl) void this.copyTextToClipboard(ctx.imageUrl, "Image address");
                else if (action === "page-ctx-save-link" && ctx.linkUrl) void this.savePageMenuTarget(ctx.linkUrl, ctx.linkProxyUrl, ctx.downloadName);
                else if (action === "page-ctx-save-image" && ctx.imageUrl) void this.savePageMenuTarget(ctx.imageUrl, ctx.imageProxyUrl, undefined);
                else if (action === "page-ctx-copy-selection" && ctx.selectionText) void this.copyTextToClipboard(ctx.selectionText, "Selected text");
                else if (action === "page-ctx-reload" && ctxTab) this.reloadTab(ctxTab);
                else if ((action === "page-ctx-back" || action === "page-ctx-forward") && ctxTab) {
                    this.traverseNav(ctxTab, action === "page-ctx-back" ? "back" : "forward");
                }
                return;
            }
            if (action === "toggle-vertical-tabs") {
                this.closeTabContextMenu();
                this.applyVerticalTabs(!this.verticalTabs, true);
                return;
            }
            if (action === "toggle-rail-collapse") {
                this.toggleRailCollapse();
                return;
            }
            if (action === "reopen-tab") {
                this.reopenClosedTab();
                return;
            }
            if (action === "toggle-mute-tab") {
                if (target.dataset.id) this.toggleMuteTab(target.dataset.id);
                return;
            }
            if (action === "new-tab") {
                this.newTab();
                this.element<HTMLInputElement>("[data-address]").focus();
            } else if (action === "close-split") {
                this.closeSplit();
            } else if (action === "toggle-tab-group") {
                if (target.dataset.groupKey) this.toggleTabGroup(target.dataset.groupKey);
            } else if (action?.startsWith("group-ctx-")) {
                const key = this.groupMenuKey;
                this.closeGroupContextMenu();
                if (key) {
                    if (action === "group-ctx-toggle") this.toggleTabGroup(key);
                    else if (action === "group-ctx-ungroup") this.ungroupTabGroup(key);
                    else if (action === "group-ctx-close") this.closeTabGroup(key);
                }
            } else if (action === "home") {
                const empty = this.tabs.find((item) => !item.url && !item.iframe && !item.panel && !item.frame);
                if (empty) this.select(empty.id);
                else this.newTab();
                this.element<HTMLInputElement>("[data-newtab-address]").focus();
            } else if (action === "select-tab") this.select(target.dataset.id!);
            else if (action === "close-tab") {
                if (!target.dataset.id) return;
                this.closeTabById(target.dataset.id);
                this.element<HTMLElement>('[role="tab"][aria-selected="true"]').focus();
            } else if (action === "reload") {
                if (tab?.loading) this.stopTab(tab);
                else this.reloadTab(tab);
            } else if (action === "back" || action === "forward") {
                this.traverseNav(tab, action);
            } else if (action === "retry-navigation") {
                if (tab?.url) void this.navigate(this.sfDisplay(tab) ?? tab.url, tab, { skipOmnibox: true });
            } else if (action === "focus-address") this.element<HTMLInputElement>("[data-address]").focus();
            else if (action === "bookmark") this.toggleBookmark();
            else if (action === "bookmark-remove") this.removeBookmarkPopover();
            else if (action === "bookmark-pop-close") this.closeBookmarkPopover(true);
            else if (action === "open-extensions") void this.navigate("sf://extensions");
            else if (action === "extension-action") this.handleExtensionToolbarAction(target.dataset.extId ?? "");
            else if (action === "lens-start") this.startLens();
            else if (action === "lens-cancel") this.cancelLens();
            else if (action === "lens-full-page") this.handleLensFullPage();
            else if (action === "lens-reselect") {
                this.resetLensSelection();
                this.status("Drag over a new area or click an element.");
            } else if (action === "lens-preset") {
                const presetKey = target.dataset.preset ?? "explain";
                const preset = LENS_PRESETS?.[presetKey];
                void this.submitLensToAi(preset?.prompt ?? "Explain what is shown in this selection.");
            } else if (action === "lens-screen-crop") void this.handleLensScreenCrop();
            else if (action === "lens-copy-text") void this.handleLensCopyText();
            else if (action === "lens-close-dock") {
                this.setLensDocked(false);
                this.status("Closed Lens side panel.");
            } else if (action === "lens-expand") {
                this.setLensDocked(false);
                void this.navigate("sf://ai");
            } else if (action === "share-to-ai") void this.shareTabToAi();
            else if (action === "bookmarks" || action === "history") {
                if (!this.element("[data-library]").hidden && this.library === action) this.closeLibrary();
                else this.showLibrary(action);
            }
            else if (action === "show-bookmarks") this.showLibrary("bookmarks");
            else if (action === "show-history") this.showLibrary("history");
            else if (action === "show-downloads") this.showLibrary("downloads");
            else if (action === "show-reading") this.showLibrary("reading");
            else if (action === "close-library") this.closeLibrary();
            else if (action === "open-find") this.openFindBar();
            else if (action === "find-next") this.stepFind(1);
            else if (action === "find-prev") this.stepFind(-1);
            else if (action === "find-close") this.closeFindBar();
            else if (action === "find-case") {
                this.findCaseSensitive = !this.findCaseSensitive;
                target.setAttribute("aria-pressed", String(this.findCaseSensitive));
                const val = this.querySelector<HTMLInputElement>("[data-find-input]")?.value ?? "";
                this.runFindInPage(val);
            } else if (action === "zoom-in") this.stepZoom(1);
            else if (action === "zoom-out") this.stepZoom(-1);
            else if (action === "zoom-reset") {
                if (tab) this.setTabZoom(tab, 100);
            } else if (action === "toggle-fullscreen") void this.toggleFullscreen();
            else if (action === "save-page") this.saveActivePage();
            else if (action === "screenshot") void this.takeScreenshot();
            else if (action === "toggle-cloak") this.toggleCloak();
            else if (action === "translate-page") this.translateTab(tab);
            else if (action === "open-shortcuts-pop") this.openShortcutsPopover();
            else if (action === "close-shortcuts-pop") this.closeShortcutsPopover();
            else if (action === "remove-shortcut" && target.dataset.url) this.removeCustomShortcut(target.dataset.url);
            else if (action === "print-page") this.printActiveTab();
            else if (action === "reader") this.openReader();
            else if (action === "view-source") this.viewPageSource();
            else if (action === "toggle-tab-search") this.toggleTabSearch();
            else if (action === "close-tab-search") this.closeTabSearch();
            else if (action === "tab-search-select" && target.dataset.id) {
                this.select(target.dataset.id);
                this.closeTabSearch();
            } else if (action === "tab-search-close" && target.dataset.id) {
                this.closeTabById(target.dataset.id);
                this.renderTabSearch();
            } else if (action === "tab-search-reopen") {
                const idx = Number(target.dataset.index);
                if (Number.isInteger(idx) && idx >= 0 && idx < this.closedTabs.length) {
                    const [entry] = this.closedTabs.splice(idx, 1);
                    const created = this.reopenClosedEntry(entry);
                    if (!created) this.closedTabs.splice(idx, 0, entry);
                    this.persistClosedTabs();
                }
                this.closeTabSearch();
            } else if (action === "closed-reopen" && target.dataset.closedId) {
                const entry = this.closedTabs.find((item) => item.id === target.dataset.closedId);
                if (entry) {
                    this.closedTabs = this.closedTabs.filter((item) => item.id !== entry.id);
                    const created = this.reopenClosedEntry(entry);
                    if (!created) this.closedTabs.push(entry);
                    this.persistClosedTabs();
                    this.renderLibrary();
                }
            } else if (action === "closed-remove" && target.dataset.closedId) {
                this.closedTabs = this.closedTabs.filter((item) => item.id !== target.dataset.closedId);
                this.persistClosedTabs();
                this.renderLibrary();
            } else if (action === "closed-clear") {
                this.closedTabs = [];
                this.persistClosedTabs();
                try { localStorage.removeItem(CLOSED_TABS_KEY); } catch {}
                this.renderLibrary();
                this.status(this.isJapanese() ? "最近閉じたタブを消去しました。" : "Recently closed tabs cleared.");
            } else if (action === "toggle-media-sessions") this.toggleMediaSessions();
            else if (action === "close-media-sessions") this.closeMediaSessions();
            else if (action === "media-select" && target.dataset.id) {
                this.closeMediaSessions();
                this.select(target.dataset.id);
            } else if (action === "media-toggle-mute" && target.dataset.id) {
                this.toggleMuteTab(target.dataset.id);
            } else if (action === "media-element-toggle" && target.dataset.id) {
                const mediaTab = this.tabs.find((item) => item.id === target.dataset.id);
                try {
                    const elements = Array.from(mediaTab?.iframe?.contentDocument?.querySelectorAll<HTMLMediaElement>("audio, video") ?? []);
                    const media = elements[Number(target.dataset.mediaIndex)];
                    if (media) {
                        if (media.paused) void media.play?.()?.catch?.(() => {});
                        else media.pause?.();
                    }
                } catch {}
                if (mediaTab) this.syncTabAudible(mediaTab);
                this.renderTabs();
            } else if (action === "media-element-pip" && target.dataset.id) {
                const mediaTab = this.tabs.find((item) => item.id === target.dataset.id);
                try {
                    const elements = Array.from(mediaTab?.iframe?.contentDocument?.querySelectorAll<HTMLMediaElement>("audio, video") ?? []);
                    const media = elements[Number(target.dataset.mediaIndex)] as (HTMLMediaElement & {
                        requestPictureInPicture?: () => Promise<unknown>;
                    }) | undefined;
                    const doc = (media?.ownerDocument ?? mediaTab?.iframe?.contentDocument) as (Document & {
                        pictureInPictureElement?: Element | null;
                        exitPictureInPicture?: () => Promise<void>;
                    }) | undefined;
                    if (media && doc) {
                        if (doc.pictureInPictureElement === media && doc.exitPictureInPicture) {
                            void doc.exitPictureInPicture();
                        } else if (typeof media.requestPictureInPicture === "function") {
                            void media.requestPictureInPicture().catch(() => {
                                this.status(this.isJapanese() ? "この動画は小窓表示できません。" : "Picture-in-picture is not available for this video.");
                            });
                        } else {
                            this.status(this.isJapanese() ? "この動画は小窓表示できません。" : "Picture-in-picture is not available for this video.");
                        }
                    }
                } catch {
                    this.status(this.isJapanese() ? "この動画は小窓表示できません。" : "Picture-in-picture is not available for this video.");
                }
            } else if (action === "toggle-site-info") this.toggleSiteInfo();
            else if (action === "close-site-info") this.closeSiteInfo();
            else if (action === "site-copy-url") {
                const url = tab ? (this.sfDisplay(tab) ?? tab.url) : "";
                if (url) {
                    void navigator.clipboard?.writeText?.(url)
                        .then(() => this.status("URL copied to clipboard."))
                        .catch(() => this.status("Could not copy URL."));
                }
                this.closeSiteInfo();
            } else if (action === "site-translate") {
                this.closeSiteInfo();
                this.translateTab(tab);
            } else if (action === "site-toggle-mute" && tab) {
                this.toggleMuteTab(tab.id);
                this.closeSiteInfo();
            } else if (action === "remove-download" && target.dataset.id) {
                this.downloads = this.downloads.filter((d) => d.id !== target.dataset.id);
                this.renderLibrary();
            } else if (action === "close-extension-popup") this.closeExtensionPopup();
            else if (action === "close-extension-sidepanel") this.closeExtensionSidePanel();
            else if (action === "open-app") {
                this.closeSiteInfo();
                void this.navigate(target.dataset.sf ? `sf://${target.dataset.sf}` : new URL(target.dataset.path!, window.location.href).href);
            } else if (action === "open-page" || action === "open-shortcut" || action === "open-bookmark") {
                if (action === "open-page" && this.library === "reading") this.markReadingPageRead(target.dataset.url!);
                void this.navigate(target.dataset.url!);
                this.element("[data-library]").hidden = true;
                this.libraryExpanded();
                this.element<HTMLInputElement>("[data-address]").focus();
            } else if (action === "remove-page") {
                if (this.library === "reading") {
                    this.readingList = this.readingList.filter((page) => page.url !== target.dataset.url);
                    this.saveReadingList();
                    this.renderLibrary();
                } else if (this.library === "bookmarks" || this.library === "history") {
                    this.data[this.library] = this.data[this.library].filter((page) => page.url !== target.dataset.url);
                    this.persist();
                    this.updateBookmark();
                    this.renderSavedPages();
                    this.renderLibrary();
                }
            } else if (action === "folder-rename-open") {
                const form = this.querySelector<HTMLElement>("[data-folder-form]");
                const input = this.querySelector<HTMLInputElement>("[data-folder-rename-input]");
                if (form) form.hidden = false;
                if (input) {
                    input.value = this.libraryFolder;
                    input.focus();
                    try { input.select(); } catch {}
                }
            } else if (action === "folder-rename-cancel") {
                const form = this.querySelector<HTMLElement>("[data-folder-form]");
                if (form) form.hidden = true;
            } else if (action === "folder-delete") {
                this.deleteActiveFolder();
            } else if (action === "clear-history-range") {
                const jp = this.isJapanese();
                const range = this.querySelector<HTMLSelectElement>("[data-history-range]")?.value ?? "day";
                if (range === "all") {
                    this.data.history = [];
                    this.persist();
                    this.renderLibrary();
                    this.status(jp ? "保存された履歴を消去しました。開いているタブとブックマークは保持されます。" : "Saved history cleared. Open tabs and bookmarks were kept.");
                } else {
                    const span = range === "hour" ? 3_600_000 : range === "week" ? 7 * 86_400_000 : 86_400_000;
                    const cutoff = Date.now() - span;
                    const before = this.data.history.length;
                    this.data.history = this.data.history.filter((entry) => entry.visitedAt < cutoff);
                    const removed = before - this.data.history.length;
                    this.persist();
                    this.renderLibrary();
                    this.status(jp
                        ? `${removed}件の履歴を削除しました。`
                        : `Deleted ${removed} history ${removed === 1 ? "entry" : "entries"}.`);
                }
            } else if (action === "clear-history") {
                this.data.history = [];
                this.persist();
                this.renderLibrary();
                this.status2("Saved history cleared. Open tabs and bookmarks were kept.", "保存された履歴を消去しました。開いているタブとブックマークは保持されます。");
            } else if (action === "restore") {
                const pages = this.restorable;
                this.restorable = [];
                this.element("[data-restore]").hidden = true;
                const activeIndex = Math.max(0, pages.findIndex((page) => page.active));
                let activeDest: BrowserTab | undefined;
                const reuseEmpty = this.tabs.length === 1 && !this.active()?.url;
                pages.forEach((page, pageIndex) => {
                    const isActivePage = pageIndex === activeIndex;
                    const discarded = !isActivePage || page.discarded === true;
                    const groupColor = page.groupColor && TAB_GROUP_COLORS.has(page.groupColor as TabGroupColor)
                        ? (page.groupColor as TabGroupColor)
                        : undefined;
                    let created: BrowserTab | undefined;
                    if (pageIndex === 0 && reuseEmpty) {
                        created = this.active();
                        if (created) {
                            created.url = page.url;
                            created.title = page.title || created.title;
                            created.pinned = page.pinned === true;
                            created.groupColor = groupColor;
                            created.groupName = groupColor ? page.groupName : undefined;
                            created.zoom = page.zoom;
                            created.zoomSeeded = page.zoom !== undefined;
                            created.discarded = discarded;
                        }
                    } else {
                        created = this.newTab(undefined, {
                            pinned: page.pinned === true,
                            groupColor,
                            groupName: groupColor ? page.groupName : undefined,
                            zoom: page.zoom,
                            discarded,
                            url: page.url,
                        });
                        if (created) created.title = page.title || created.title;
                    }
                    if (!created) return;
                    if (page.collapsed && groupColor) {
                        const key = this.tabGroupKey(created);
                        if (key) this.collapsedTabGroups.add(key);
                    }
                    if (isActivePage) {
                        activeDest = created;
                        if (!discarded) void this.navigate(page.url, created);
                    }
                });
                if (pages.length > 0) this.saveCollapsedTabGroups();
                if (activeDest) this.select(activeDest.id);
                if (activeDest?.discarded && this.active() === activeDest) {
                    // Single-page session: select() was a reaffirm, so load it now.
                    activeDest.discarded = false;
                    const dest = this.sfDisplay(activeDest) ?? activeDest.url;
                    if (dest) void this.navigate(dest, activeDest, { skipOmnibox: true });
                }
                this.renderTabs();
            } else if (action === "dismiss-restore") {
                this.restorable = [];
                this.element("[data-restore]").hidden = true;
                this.persist();
            } else if (action === "export") this.exportBookmarks();
        }
    }

    customElements.define("nebula-browser", BrowserWorkspace);
}
