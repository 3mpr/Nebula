import { matchPattern } from "./matchPattern";
import type { InstalledExtension } from "./types";

const PERMISSION_LABELS: ReadonlyMap<string, string> = new Map<string, string>([
    ["storage", "Access local storage"],
    ["tabs", "Access browser tabs"],
    ["scripting", "Inject scripts into pages"],
    ["alarms", "Schedule alarms"],
    ["notifications", "Show notifications"],
    ["cookies", "Read cookies"],
    ["webRequest", "Observe network requests"],
    ["declarativeNetRequest", "Modify network requests"],
    ["activeTab", "Act on the current tab"]
]);

export function hostPatternsFor(ext: InstalledExtension): string[] {
    const patterns: string[] = [
        ...(ext.manifest?.host_permissions ?? []),
        ...(ext.manifest?.content_scripts ?? []).flatMap((script) => script.matches ?? [])
    ];
    return [...new Set(patterns)];
}

export function permissionLabels(ext: InstalledExtension): string[] {
    return (ext.manifest?.permissions ?? []).map(
        (permission) => PERMISSION_LABELS.get(permission) ?? permission
    );
}

export function extensionHostAccess(ext: InstalledExtension, url: string): boolean {
    return hostPatternsFor(ext).some((pattern) => matchPattern(pattern, url));
}
