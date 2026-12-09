/**
 * Pure host-side routing core for long-lived extension ports
 * (`chrome.runtime.connect` / `onConnect`).
 *
 * This module knows nothing about DOM, windows, workers, or `postMessage`:
 * it only creates client/server port pairs, remembers which port belongs to
 * which extension, and maps a message sent on one port to its peer. The host
 * owns the actual transport and uses the values returned here to deliver
 * messages and to fire `onMessage` / `onDisconnect` in the right contexts.
 *
 * Each {@link PortRegistry.connect} call creates a pair:
 * - `client` — the initiating end (for example a content script), and
 * - `server` — the receiving end (for example the background context).
 *
 * Both ends share the extension id, the port name, and the sender info, and
 * each end's `peerPortId` points at the other end. Disconnecting either end
 * removes the whole pair, exactly once.
 */

export interface PortInfo {
    portId: string;
    extId: string;
    name: string;
    sender: { id: string; tabId?: number; url?: string };
    peerPortId: string;
}

let fallbackCounter = 0;

function randomId(): string {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
        try {
            const id = cryptoObj.randomUUID();
            if (typeof id === "string" && id) return id;
        } catch {
            // Fall through to the fallback below.
        }
    }
    fallbackCounter += 1;
    return `${Date.now().toString(36)}-${fallbackCounter.toString(36)}-${Math.random()
        .toString(36)
        .slice(2)}`;
}

function clonePortInfo(info: PortInfo): PortInfo {
    return {
        portId: info.portId,
        extId: info.extId,
        name: info.name,
        sender: { ...info.sender },
        peerPortId: info.peerPortId
    };
}

/** Host-side registry of extension port pairs. See the module docstring. */
export class PortRegistry {
    #ports = new Map<string, PortInfo>();

    /**
     * Create a connected client/server pair for `args.extId`.
     *
     * `name` defaults to `""`. `senderTabId`/`senderUrl`, when provided
     * (including a tab id of `0`), become `sender.tabId`/`sender.url` on both
     * ends; when omitted those keys are absent rather than `undefined`.
     */
    connect(args: {
        extId: string;
        name?: string;
        senderTabId?: number;
        senderUrl?: string;
    }): { client: PortInfo; server: PortInfo } {
        const name = args.name ?? "";
        const makeSender = (): PortInfo["sender"] => {
            const sender: PortInfo["sender"] = { id: args.extId };
            if (args.senderTabId !== undefined) sender.tabId = args.senderTabId;
            if (args.senderUrl !== undefined) sender.url = args.senderUrl;
            return sender;
        };
        const clientId = this.#newId();
        const serverId = this.#newId(clientId);
        const client: PortInfo = {
            portId: clientId,
            extId: args.extId,
            name,
            sender: makeSender(),
            peerPortId: serverId
        };
        const server: PortInfo = {
            portId: serverId,
            extId: args.extId,
            name,
            sender: makeSender(),
            peerPortId: clientId
        };
        this.#ports.set(client.portId, client);
        this.#ports.set(server.portId, server);
        // Hand out copies so callers cannot corrupt routing by mutating the
        // objects they received.
        return { client: clonePortInfo(client), server: clonePortInfo(server) };
    }

    /**
     * Route `message` from `fromPortId` to its peer. The message is passed
     * through by reference, unmodified. Returns null when `fromPortId` (or
     * its peer) is unknown, for example after disconnect or clear.
     */
    routeMessage(
        fromPortId: string,
        message: unknown
    ): { toPortId: string; message: unknown } | null {
        const from = this.#ports.get(fromPortId);
        if (!from) return null;
        if (!this.#ports.has(from.peerPortId)) return null;
        return { toPortId: from.peerPortId, message };
    }

    /**
     * Remove the pair containing `portId` (both ends) and return the peer's
     * port id, for the host to notify that the connection is gone. Returns
     * null for an unknown port, so a given disconnect is reported only once.
     */
    disconnect(portId: string): string | null {
        const info = this.#ports.get(portId);
        if (!info) return null;
        const peerPortId = info.peerPortId;
        this.#ports.delete(portId);
        this.#ports.delete(peerPortId);
        return peerPortId;
    }

    /** Whether `portId` currently belongs to a live pair. */
    has(portId: string): boolean {
        return this.#ports.has(portId);
    }

    /**
     * Remove every pair belonging to `extId`. Returns the peer port id of
     * each removed port, in the order the ports were created (client end
     * before server end within a pair) — that is, the ids the host should
     * notify about the disconnect. Pairs of other extensions are untouched.
     */
    clearExtension(extId: string): string[] {
        const peerIds: string[] = [];
        const seen = new Set<string>();
        const toRemove: string[] = [];
        for (const info of this.#ports.values()) {
            if (info.extId !== extId) continue;
            toRemove.push(info.portId);
            if (!seen.has(info.peerPortId)) {
                seen.add(info.peerPortId);
                peerIds.push(info.peerPortId);
            }
        }
        for (const portId of toRemove) {
            this.#ports.delete(portId);
        }
        return peerIds;
    }

    #newId(avoid?: string): string {
        let id = randomId();
        while (!id || id === avoid || this.#ports.has(id)) {
            id = randomId();
        }
        return id;
    }
}
