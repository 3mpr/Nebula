const STORAGE_KEY = "superfission-ext-alarms";
const MINUTE_MS = 60000;
// chrome.alarms MV3 minimum period: periods below 30s are clamped up.
const MIN_PERIOD_MS = 30000;
// Scheduler polls at most this often even when the next alarm is far away
// (and timers can be throttled); the next-due setTimeout still fires sooner
// for alarms due within the cap.
const MAX_POLL_MS = 5000;
const KEY_SEPARATOR = "\u0000";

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

interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

// ---------------------------------------------------------------------------
// Persistence: in-memory mirror over localStorage.
//
// The mirror is loaded once (at module init / scheduler init / first use)
// and then stays authoritative for the session:
// - If localStorage throws on read or write (or is unavailable while real
//   session data exists), the mirror is latched authoritative and storage
//   is never consulted again this session; in-memory alarms keep working.
// - Corrupt/unparseable JSON loads as [] but is NOT overwritten until the
//   next mutation (load guard): loads never write back.
// - While storage stays healthy, a changed raw value (another context or
//   test reseeding storage) is re-ingested; an unchanged raw value is not
//   re-parsed.
// Every mutation updates the mirror first, then makes a best-effort
// localStorage write.
// ---------------------------------------------------------------------------

const mirror = new Map<string, StoredAlarm>();
const liveSchedulers = new Set<{ reschedule(): void }>();
let mirrorLoaded = false;
let mirrorAuthoritative = false;
let corruptLoad = false;
let lastRaw: string | null | undefined = undefined;
let lastStorage: unknown = undefined;

function alarmKey(extId: string, name: string): string {
    return `${extId}${KEY_SEPARATOR}${name}`;
}

// Only true JS numbers count as finite; strings/NaN/Infinity are invalid and
// the caller falls back to the next valid field.
function finiteNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sanitizeStoredAlarm(entry: unknown): StoredAlarm | undefined {
    if (!entry || typeof entry !== "object") return undefined;
    const { extId, name, scheduledTime, periodMs } = entry as Partial<StoredAlarm>;
    if (typeof extId !== "string" || typeof name !== "string") return undefined;
    // Drop entries whose scheduledTime is not a finite number.
    if (typeof scheduledTime !== "number" || !Number.isFinite(scheduledTime)) return undefined;
    const alarm: StoredAlarm = { extId, name, scheduledTime };
    if (periodMs !== undefined) {
        if (typeof periodMs !== "number" || !Number.isFinite(periodMs)) {
            // Non-finite period: ignore the field, keep the one-shot entry.
        } else if (periodMs < 0) {
            // Negative period marks a corrupt entry: drop it entirely.
            return undefined;
        } else if (periodMs > 0) {
            alarm.periodMs = periodMs;
        }
        // periodMs === 0: one-shot; the field is stripped.
    }
    return alarm;
}

function storageRef(): StorageLike | undefined {
    try {
        const storage = (globalThis as { localStorage?: unknown }).localStorage;
        return storage && typeof storage === "object" ? (storage as StorageLike) : undefined;
    } catch {
        mirrorAuthoritative = true;
        return undefined;
    }
}

function replaceMirror(alarms: StoredAlarm[]): void {
    mirror.clear();
    for (const alarm of alarms) {
        const key = alarmKey(alarm.extId, alarm.name);
        // Later duplicates win and move to the end, matching array replace.
        mirror.delete(key);
        mirror.set(key, { ...alarm });
    }
}

function mirrorList(): StoredAlarm[] {
    return Array.from(mirror.values()).map((alarm) => ({ ...alarm }));
}

function ingestRaw(raw: string | null, storage: unknown): void {
    lastRaw = raw;
    lastStorage = storage;
    mirrorLoaded = true;
    if (!raw) {
        replaceMirror([]);
        corruptLoad = false;
        return;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        // Corrupt JSON loads as [] and is left in place until a mutation.
        replaceMirror([]);
        corruptLoad = true;
        return;
    }
    if (!Array.isArray(parsed)) {
        replaceMirror([]);
        corruptLoad = true;
        return;
    }
    const valid: StoredAlarm[] = [];
    for (const entry of parsed) {
        const alarm = sanitizeStoredAlarm(entry);
        if (alarm) valid.push(alarm);
    }
    replaceMirror(valid);
    corruptLoad = false;
}

function ensureMirrorLoaded(): void {
    if (mirrorAuthoritative) {
        mirrorLoaded = true;
        return;
    }
    const storage = storageRef();
    if (!storage) {
        // No storage (yet): keep any session mirror data authoritative, but
        // do not latch "loaded" while the mirror is still empty so a storage
        // backend installed later can still be picked up before mutation.
        if (mirror.size > 0) mirrorAuthoritative = true;
        return;
    }
    if (!mirrorLoaded) {
        try {
            const raw = storage.getItem(STORAGE_KEY);
            ingestRaw(typeof raw === "string" ? raw : (raw ?? null), storage);
        } catch {
            mirrorAuthoritative = true;
            mirrorLoaded = true;
        }
        return;
    }
    // Healthy and already loaded: only re-ingest when storage changed
    // underneath us (identity or raw value), never re-parse unchanged data.
    try {
        if (storage !== lastStorage) {
            const raw = storage.getItem(STORAGE_KEY);
            ingestRaw(typeof raw === "string" ? raw : (raw ?? null), storage);
            return;
        }
        const raw = storage.getItem(STORAGE_KEY);
        const normalized = typeof raw === "string" ? raw : (raw ?? null);
        if (normalized !== lastRaw) ingestRaw(normalized, storage);
    } catch {
        mirrorAuthoritative = true;
    }
}

function loadAlarms(): StoredAlarm[] {
    ensureMirrorLoaded();
    return mirrorList();
}

function saveAlarms(alarms: StoredAlarm[]): void {
    const valid: StoredAlarm[] = [];
    for (const alarm of alarms) {
        const sanitized = sanitizeStoredAlarm(alarm);
        if (sanitized) valid.push(sanitized);
    }
    // Mirror first: it is the session-authoritative copy when storage fails.
    replaceMirror(valid);
    // This is a mutation, so any corrupt previously-loaded raw may be
    // overwritten now (and only now).
    corruptLoad = false;
    const storage = storageRef();
    if (!storage) {
        if (valid.length > 0) mirrorAuthoritative = true;
        lastRaw = undefined;
        lastStorage = undefined;
        mirrorLoaded = true;
        return;
    }
    try {
        const raw = JSON.stringify(mirrorList());
        storage.setItem(STORAGE_KEY, raw);
        lastRaw = raw;
        lastStorage = storage;
        mirrorLoaded = true;
    } catch {
        // Storage unavailable/full: keep the mirror authoritative.
        mirrorAuthoritative = true;
        mirrorLoaded = true;
        lastRaw = undefined;
        lastStorage = storage;
    }
}

function notifySchedulersChanged(): void {
    for (const scheduler of Array.from(liveSchedulers)) {
        try {
            scheduler.reschedule();
        } catch {
            // A scheduler re-arm failure must not break the mutation.
        }
    }
}

function toAlarm(alarm: StoredAlarm): Alarm {
    const result: Alarm = { name: alarm.name, scheduledTime: alarm.scheduledTime };
    if (alarm.periodMs !== undefined && Number.isFinite(alarm.periodMs) && alarm.periodMs > 0) {
        result.periodInMinutes = alarm.periodMs / MINUTE_MS;
    }
    return result;
}

export async function createAlarm(
    extId: string,
    name: string,
    info: AlarmCreateInfo = {}
): Promise<void> {
    if (typeof extId !== "string" || typeof name !== "string") return;
    const safeInfo: AlarmCreateInfo = info && typeof info === "object" ? info : {};

    // Period: only a finite positive periodInMinutes is periodic. Tiny
    // positives clamp to the MV3 minimum (30s); zero/negative periods are
    // one-shot; non-finite values are ignored (treated as no period).
    const rawPeriod = finiteNumber(safeInfo.periodInMinutes);
    let periodMs: number | undefined;
    if (rawPeriod !== undefined && rawPeriod > 0) {
        const rawPeriodMs = rawPeriod * MINUTE_MS;
        if (Number.isFinite(rawPeriodMs)) {
            periodMs = Math.max(rawPeriodMs, MIN_PERIOD_MS);
        }
    }

    // Scheduled time, in Chrome precedence order, ignoring invalid fields:
    // finite `when` wins; else finite `delayInMinutes` (negatives clamp to
    // 0); else a finite period (period-only alarms first fire after one
    // period); else now. Invalid/non-finite when/delay fall back instead
    // of throwing, so the host never surfaces a NaN alarm.
    const now = Date.now();
    let scheduledTime: number;
    const rawWhen = finiteNumber(safeInfo.when);
    if (rawWhen !== undefined) {
        scheduledTime = rawWhen;
    } else {
        const rawDelay = finiteNumber(safeInfo.delayInMinutes);
        if (rawDelay !== undefined) {
            scheduledTime = now + Math.max(rawDelay, 0) * MINUTE_MS;
        } else if (rawPeriod !== undefined && rawPeriod > 0 && periodMs !== undefined) {
            scheduledTime = now + periodMs;
        } else if (rawPeriod !== undefined) {
            scheduledTime = now + Math.max(rawPeriod, 0) * MINUTE_MS;
        } else {
            scheduledTime = now;
        }
    }
    // Never store NaN/Infinity (e.g. huge finite inputs overflowing a
    // date): a non-finite scheduledTime is a no-op create.
    if (!Number.isFinite(scheduledTime)) return;

    const alarms = loadAlarms().filter((alarm) => !(alarm.extId === extId && alarm.name === name));
    const alarm: StoredAlarm = { extId, name, scheduledTime };
    if (periodMs !== undefined) {
        alarm.periodMs = periodMs;
    }
    alarms.push(alarm);
    saveAlarms(alarms);
    notifySchedulersChanged();
}

export async function getAlarm(extId: string, name: string): Promise<Alarm | undefined> {
    const found = loadAlarms().find((alarm) => alarm.extId === extId && alarm.name === name);
    return found ? toAlarm(found) : undefined;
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
    notifySchedulersChanged();
    return true;
}

function removeAlarmsForExtIds(extIds: ReadonlySet<string>): boolean {
    const alarms = loadAlarms();
    const remaining = alarms.filter((alarm) => !extIds.has(alarm.extId));
    saveAlarms(remaining);
    notifySchedulersChanged();
    return remaining.length !== alarms.length;
}

export async function clearAllAlarms(extId: string): Promise<void> {
    if (typeof extId !== "string") return;
    removeAlarmsForExtIds(new Set([extId]));
}

/**
 * Synchronously purge every alarm belonging to one extension. Intended for
 * the host on extension uninstall/disable. Unlike clearAlarm (single named
 * alarm, async) this is a fire-and-forget sync purge.
 */
export function clearAlarmsForExtension(extId: string): void {
    if (typeof extId !== "string" || extId.length === 0) return;
    removeAlarmsForExtIds(new Set([extId]));
}

/** Alias of clearAlarmsForExtension. */
export const clearAlarmsFor: (extId: string) => void = clearAlarmsForExtension;

/** Purge alarms for several extensions at once (single save). */
export function clearAlarmsForExtensions(extIds: Iterable<string>): void {
    const set = new Set<string>();
    for (const extId of extIds ?? []) {
        if (typeof extId === "string" && extId.length > 0) set.add(extId);
    }
    if (set.size === 0) return;
    removeAlarmsForExtIds(set);
}

function unrefTimer(timer: unknown): void {
    try {
        (timer as { unref?: () => void } | null)?.unref?.();
    } catch {
        // Non-Node timers (or stubs) may not support unref; that is fine.
    }
}

export class AlarmScheduler {
    #onFire: (extId: string, alarm: any) => void;
    #timeout: ReturnType<typeof setTimeout> | null = null;
    #interval: ReturnType<typeof setInterval> | null = null;
    #running = false;
    #ticking = false;

    constructor(onFire: (extId: string, alarm: any) => void) {
        this.#onFire = onFire;
        ensureMirrorLoaded();
    }

    start(): void {
        if (this.#running) return;
        this.#running = true;
        liveSchedulers.add(this);
        ensureMirrorLoaded();
        // Tick immediately so already-due (or overdue) alarms fire now
        // instead of waiting for the first poll. #tick also arms the
        // next-due timeout.
        this.#tick();
        if (!this.#running) return;
        // Interval fallback: keeps polling every 5s even if a timeout was
        // throttled/lost. #tick is idempotent (due alarms are consumed
        // and rescheduled before handlers run), so overlap is harmless.
        this.#interval = setInterval(() => this.#tick(), MAX_POLL_MS);
        unrefTimer(this.#interval);
    }

    stop(): void {
        this.#running = false;
        liveSchedulers.delete(this);
        if (this.#timeout !== null) {
            clearTimeout(this.#timeout);
            this.#timeout = null;
        }
        if (this.#interval !== null) {
            clearInterval(this.#interval);
            this.#interval = null;
        }
    }

    /**
     * Re-arm the next-due timeout from current storage. Called automatically
     * after create/clear mutations; the host may also call it after any
     * external change. No-op while stopped.
     */
    reschedule(): void {
        if (!this.#running) return;
        this.#arm();
    }

    #arm(): void {
        if (!this.#running) return;
        if (this.#timeout !== null) {
            clearTimeout(this.#timeout);
            this.#timeout = null;
        }
        const now = Date.now();
        let earliest = Number.POSITIVE_INFINITY;
        for (const alarm of loadAlarms()) {
            if (alarm.scheduledTime < earliest) earliest = alarm.scheduledTime;
        }
        // Cap the wait at MAX_POLL_MS so a far-future (or no) alarm still
        // gets polled (covering throttled timers and external edits),
        // while a soon-due alarm gets an exact deadline.
        const wait = Number.isFinite(earliest)
            ? Math.min(MAX_POLL_MS, Math.max(0, earliest - now))
            : MAX_POLL_MS;
        this.#timeout = setTimeout(() => {
            this.#timeout = null;
            this.#tick();
        }, wait);
        unrefTimer(this.#timeout);
    }

    #tick(): void {
        if (!this.#running || this.#ticking) return;
        this.#ticking = true;
        try {
            const now = Date.now();
            const due: StoredAlarm[] = [];
            const remaining: StoredAlarm[] = [];
            for (const alarm of loadAlarms()) {
                if (alarm.scheduledTime > now) {
                    remaining.push(alarm);
                    continue;
                }
                due.push(alarm);
                if (
                    alarm.periodMs !== undefined &&
                    Number.isFinite(alarm.periodMs) &&
                    alarm.periodMs > 0
                ) {
                    // Anchor to the original schedule: the next run is
                    // scheduledTime + k*period, the smallest such time
                    // strictly after now. Missed occurrences are skipped
                    // (the alarm fires once per tick, never a burst).
                    const elapsed = now - alarm.scheduledTime;
                    const periods = Math.floor(elapsed / alarm.periodMs) + 1;
                    let next = alarm.scheduledTime + periods * alarm.periodMs;
                    // Guard against floating-point rounding landing on/before now.
                    while (Number.isFinite(next) && next <= now) {
                        next += alarm.periodMs;
                    }
                    if (Number.isFinite(next) && next > now) {
                        remaining.push({ ...alarm, scheduledTime: next });
                    }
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
        } finally {
            this.#ticking = false;
            this.#arm();
        }
    }
}

// Load the mirror once at module init (a no-op latch when storage is absent
// and the mirror is empty; see ensureMirrorLoaded).
ensureMirrorLoaded();
