const STORAGE_KEY = "superfission-ext-alarms";
const MINUTE_MS = 60000;

interface StoredAlarm {
    extId: string;
    name: string;
    scheduledTime: number;
    periodMs?: number;
}

export interface AlarmCreateInfo {
    when?: number;
    delayInMinutes?: number;
    periodInMinutes?: number;
}

export interface Alarm {
    name: string;
    scheduledTime: number;
    periodInMinutes?: number;
}

function loadAlarms(): StoredAlarm[] {
    try {
        if (typeof localStorage === "undefined") return [];
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const alarms: StoredAlarm[] = [];
        for (const entry of parsed) {
            if (!entry || typeof entry !== "object") continue;
            const { extId, name, scheduledTime, periodMs } = entry as Partial<StoredAlarm>;
            if (typeof extId !== "string" || typeof name !== "string") continue;
            if (typeof scheduledTime !== "number" || !Number.isFinite(scheduledTime)) continue;
            const alarm: StoredAlarm = { extId, name, scheduledTime };
            if (typeof periodMs === "number" && Number.isFinite(periodMs)) {
                alarm.periodMs = periodMs;
            }
            alarms.push(alarm);
        }
        return alarms;
    } catch {
        return [];
    }
}

function saveAlarms(alarms: StoredAlarm[]): void {
    try {
        if (typeof localStorage === "undefined") return;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(alarms));
    } catch {
        // Storage may be unavailable or full; persistence is best-effort.
    }
}

function toAlarm(alarm: StoredAlarm): Alarm {
    const result: Alarm = { name: alarm.name, scheduledTime: alarm.scheduledTime };
    if (alarm.periodMs !== undefined) {
        result.periodInMinutes = alarm.periodMs / MINUTE_MS;
    }
    return result;
}

export async function createAlarm(
    extId: string,
    name: string,
    info: AlarmCreateInfo = {}
): Promise<void> {
    const safeInfo: AlarmCreateInfo = info ?? {};
    const scheduledTime = safeInfo.when ?? Date.now() + (safeInfo.delayInMinutes ?? 0) * MINUTE_MS;
    const periodMs =
        safeInfo.periodInMinutes !== undefined ? safeInfo.periodInMinutes * MINUTE_MS : undefined;
    const alarms = loadAlarms().filter((alarm) => !(alarm.extId === extId && alarm.name === name));
    const alarm: StoredAlarm = { extId, name, scheduledTime };
    if (periodMs !== undefined) {
        alarm.periodMs = periodMs;
    }
    alarms.push(alarm);
    saveAlarms(alarms);
}

export async function getAlarm(extId: string, name: string): Promise<Alarm | null> {
    const found = loadAlarms().find((alarm) => alarm.extId === extId && alarm.name === name);
    return found ? toAlarm(found) : null;
}

export async function getAllAlarms(extId: string): Promise<Alarm[]> {
    return loadAlarms()
        .filter((alarm) => alarm.extId === extId)
        .map((alarm) => toAlarm(alarm));
}

export async function clearAlarm(extId: string, name: string): Promise<boolean> {
    const alarms = loadAlarms();
    const remaining = alarms.filter((alarm) => !(alarm.extId === extId && alarm.name === name));
    if (remaining.length === alarms.length) return false;
    saveAlarms(remaining);
    return true;
}

export async function clearAllAlarms(extId: string): Promise<void> {
    saveAlarms(loadAlarms().filter((alarm) => alarm.extId !== extId));
}

export class AlarmScheduler {
    #onFire: (extId: string, alarm: any) => void;
    #timer: ReturnType<typeof setInterval> | null = null;
    #running = false;

    constructor(onFire: (extId: string, alarm: any) => void) {
        this.#onFire = onFire;
    }

    start(): void {
        if (this.#running) return;
        this.#running = true;
        this.#timer = setInterval(() => this.#tick(), 5000);
        try {
            const timer = this.#timer as unknown as { unref?: () => void } | null;
            timer?.unref?.();
        } catch {
            // Non-Node timers (or stubs) may not support unref; that is fine.
        }
    }

    stop(): void {
        if (this.#timer !== null) {
            clearInterval(this.#timer);
            this.#timer = null;
        }
        this.#running = false;
    }

    #tick(): void {
        const now = Date.now();
        const due: StoredAlarm[] = [];
        const remaining: StoredAlarm[] = [];
        for (const alarm of loadAlarms()) {
            if (alarm.scheduledTime > now) {
                remaining.push(alarm);
                continue;
            }
            due.push(alarm);
            if (alarm.periodMs !== undefined && alarm.periodMs > 0) {
                remaining.push({ ...alarm, scheduledTime: now + alarm.periodMs });
            }
        }
        if (due.length > 0) {
            saveAlarms(remaining);
        }
        for (const alarm of due) {
            try {
                this.#onFire(alarm.extId, toAlarm(alarm));
            } catch {
                // A throwing handler must not prevent other due alarms from firing.
            }
        }
    }
}
