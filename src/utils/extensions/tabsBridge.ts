export type WorkspaceTabInfo = {
  id: number;
  url: string;
  title: string;
  active: boolean;
  index: number;
};

type TabsEventMessage = {
  kind: 'tabs-event';
  payload: {
    name: string;
    tab?: WorkspaceTabInfo;
    activeInfo?: { tabId: number; windowId: number };
  };
};

type TabChangeInfo = {
  url?: string;
  title?: string;
  active?: boolean;
  index?: number;
  status?: string;
  [key: string]: unknown;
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

function normalizeTab(tab: unknown, changeInfo?: unknown): WorkspaceTabInfo {
  const source = isRecord(tab) ? tab : {};
  const changes = isRecord(changeInfo) ? changeInfo : {};
  return {
    id: numberValue(source.id) ?? 0,
    url: stringValue(changes.url) ?? stringValue(source.url) ?? '',
    title: stringValue(changes.title) ?? stringValue(source.title) ?? '',
    active: booleanValue(changes.active) ?? booleanValue(source.active) ?? false,
    index: numberValue(changes.index) ?? numberValue(source.index) ?? 0,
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
    emit(this.forward, { name: 'onCreated', tab: normalizeTab(tab) });
  }

  onUpdated(tab: Partial<WorkspaceTabInfo>, changeInfo?: TabChangeInfo): void {
    emit(this.forward, { name: 'onUpdated', tab: normalizeTab(tab, changeInfo) });
  }

  onRemoved(
    tabId: number,
    removeInfo: { windowId: number; isWindowClosing: boolean },
  ): void {
    const resolvedTabId = numberValue(tabId) ?? 0;
    const windowId = numberValue(isRecord(removeInfo) ? removeInfo.windowId : undefined) ?? 1;
    emit(this.forward, {
      name: 'onRemoved',
      tab: normalizeTab({ id: resolvedTabId }),
      activeInfo: { tabId: resolvedTabId, windowId },
    });
  }

  onActivated(tabId: number, windowId: number): void {
    emit(this.forward, {
      name: 'onActivated',
      activeInfo: {
        tabId: numberValue(tabId) ?? 0,
        windowId: numberValue(windowId) ?? 1,
      },
    });
  }
}

export function toChromeTab(info: WorkspaceTabInfo): Record<string, unknown> {
  const tab = normalizeTab(info);
  return {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    active: tab.active,
    index: tab.index,
    windowId: 1,
    status: 'complete',
  };
}
