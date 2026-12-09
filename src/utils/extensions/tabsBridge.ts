export type WorkspaceTabInfo = {
  id: number;
  url: string;
  title: string;
  active: boolean;
  index: number;
  windowId?: number;
  status?: string;
  pinned?: boolean;
  discarded?: boolean;
  selected?: boolean;
};

export type TabRemoveInfo = {
  windowId: number;
  isWindowClosing: boolean;
};

export type TabChangeInfo = {
  url?: string;
  title?: string;
  active?: boolean;
  index?: number;
  status?: string;
  pinned?: boolean;
  discarded?: boolean;
  [key: string]: unknown;
};

export type TabsEventMessage = {
  kind?: 'tabs-event';
  ns?: string;
  extId?: string;
  payload: {
    name: string;
    tab?: WorkspaceTabInfo;
    tabId?: number;
    windowId?: number;
    changeInfo?: TabChangeInfo;
    activeInfo?: { tabId: number; windowId: number };
    removeInfo?: TabRemoveInfo;
    ns?: string;
    extId?: string;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 'true') return true;
  if (value === 0 || value === 'false') return false;
  return undefined;
}

export function normalizeTab(tab: unknown, changeInfo?: unknown): WorkspaceTabInfo {
  const source = isRecord(tab) ? tab : {};
  const changes = isRecord(changeInfo) ? changeInfo : {};
  const url = stringValue(changes.url) ?? stringValue(source.url) ?? '';
  const exactStatus = stringValue(changes.status) ?? stringValue(source.status);
  const discarded = booleanValue(changes.discarded) ?? booleanValue(source.discarded) ?? false;
  const active = booleanValue(changes.active) ?? booleanValue(source.active) ?? false;
  return {
    id: numberValue(source.id) ?? numberValue(changes.tabId) ?? numberValue(changes.id) ?? 0,
    url,
    title: stringValue(changes.title) ?? stringValue(source.title) ?? '',
    active,
    index: numberValue(changes.index) ?? numberValue(source.index) ?? 0,
    windowId: numberValue(changes.windowId) ?? numberValue(source.windowId) ?? 1,
    status: exactStatus ?? (discarded ? 'unloaded' : 'complete'),
    pinned: booleanValue(changes.pinned) ?? booleanValue(source.pinned) ?? false,
    discarded,
    selected: booleanValue(changes.selected) ?? booleanValue(source.selected) ?? active,
  };
}

type TabsEventMessageForward = (msg: TabsEventMessage) => void;

function emit(
  forward: TabsEventMessageForward | undefined,
  payload: TabsEventMessage['payload'],
): void {
  if (typeof forward !== 'function') return;
  forward({ kind: 'tabs-event', payload });
}

export class TabsEventBridge {
  private readonly forward: TabsEventMessageForward;

  constructor(forward: (msg: TabsEventMessage) => void) {
    this.forward = forward;
  }

  onCreated(tab: Partial<WorkspaceTabInfo>): void {
    const normalized = normalizeTab(tab);
    emit(this.forward, { name: 'created', tabId: normalized.id, tab: normalized });
  }

  onUpdated(tab: Partial<WorkspaceTabInfo>, changeInfo?: TabChangeInfo): void {
    const normalized = normalizeTab(tab, changeInfo);
    emit(this.forward, {
      name: 'updated',
      tabId: normalized.id,
      changeInfo: {
        ...(isRecord(changeInfo) ? changeInfo : {}),
        status: stringValue(isRecord(changeInfo) ? changeInfo.status : undefined)
          ?? normalized.status
          ?? 'complete',
        url: normalized.url,
        title: normalized.title,
      },
      tab: normalized,
    });
  }

  onRemoved(tabId: number, removeInfo: TabRemoveInfo): void {
    const resolvedTabId = numberValue(tabId) ?? 0;
    const info: TabRemoveInfo = {
      windowId: numberValue(isRecord(removeInfo) ? removeInfo.windowId : undefined) ?? 1,
      isWindowClosing: booleanValue(isRecord(removeInfo) ? removeInfo.isWindowClosing : undefined) ?? false,
    };
    // Chrome's onRemoved carries only ids: no fabricated tab object.
    emit(this.forward, {
      name: 'removed',
      tabId: resolvedTabId,
      windowId: info.windowId,
      removeInfo: info,
    });
  }

  onActivated(tabId: number, windowId: number): void {
    const resolvedTabId = numberValue(tabId) ?? 0;
    const resolvedWindowId = numberValue(windowId) ?? 1;
    emit(this.forward, {
      name: 'activated',
      tabId: resolvedTabId,
      windowId: resolvedWindowId,
      activeInfo: { tabId: resolvedTabId, windowId: resolvedWindowId },
    });
  }
}

export function toChromeTab(info: WorkspaceTabInfo | Partial<WorkspaceTabInfo>): Record<string, unknown> {
  const tab = normalizeTab(info);
  return {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    active: tab.active,
    selected: tab.selected ?? tab.active,
    pinned: tab.pinned ?? false,
    discarded: tab.discarded ?? false,
    index: tab.index,
    windowId: tab.windowId ?? 1,
    status: tab.status ?? (tab.discarded ? 'unloaded' : 'complete'),
  };
}
