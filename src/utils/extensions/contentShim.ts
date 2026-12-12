/**
 * Source of the content-script `chrome.*` shim injected into extension pages.
 *
 * Protocol (envelope: { ns, extId, kind, id, payload }):
 * - ns is EXT_MESSAGE_NS ("superfission-ext"); extId is the extension id.
 * - Requests from the shim carry a generated id: runtime.sendMessage uses
 *   kind "runtime-message" with the message as payload; storage calls use
 *   kind "storage" with payload { area, op, keys/key/items }.
 * - Host replies settle promises by correlation id, in either style:
 *   { kind: "reply", id, payload } (or a top-level `error`), or the
 *   messaging.ts ExtResponse { kind: <request kind>, id: <new>,
 *   responseFor: <request id>, ok, payload/error }.
 * - Host-to-content messages: { kind: "runtime-message", id?, payload },
 *   where payload is the message (or { message, sender }). sendResponse
 *   posts a "reply" correlated by the host id when one is present.
 * - Ports: runtime.connect() posts kind "port-connect" with payload
 *   { name, portId }; the host assigns the peer port and replies with kind
 *   "port-connected", payload { portId, peerPortId }. Port traffic uses
 *   kinds "port-message" ({ portId, peerPortId, localPortId, message }) and
 *   "port-disconnect" ({ portId, peerPortId, localPortId }); messages queued
 *   before the peer is assigned flush on "port-connected". A host-delivered
 *   "port-connect" ({ portId, name, sender }) creates an inbound port and
 *   fires runtime.onConnect listeners.
 * - Native messaging: runtime.connectNative(application) posts kind
 *   "native-port-connect" ({ application, portId }) with a local portId
 *   "native-<n>"; port traffic uses kinds "native-port-post"
 *   ({ portId, data }) and "native-port-disconnect" ({ portId }). Inbound
 *   kinds "native-port-message" ({ portId, data }) and
 *   "native-port-disconnect" ({ portId, error }) drive the local port.
 * - Media capture (content realm): tabCapture.getMediaStreamId bridges
 *   kind "tabCapture-getMediaStreamId", desktopCapture bridges kinds
 *   "desktopCapture-choose" / "desktopCapture-getMediaStreamId", and the
 *   patched getUserMedia asks the host via "mediaStream-describe"
 *   ({ streamId }) -> { kind, tabId } before capturing locally.
 */
export const EXT_MESSAGE_NS = "superfission-ext";

export const EXT_CONTENT_SHIM_MARKER = "__superfissionExtShim";

export interface ContentShimI18nOptions {
    messages?: Record<string, unknown>;
    uiLanguage?: string;
    [key: string]: unknown;
}

export interface ContentShimOptions {
    manifest?: unknown;
    i18n?: ContentShimI18nOptions;
    resources?: Record<string, string>;
    privileged?: boolean;
    /**
     * Package-relative directory of the privileged page (popup/options), used
     * to resolve relative `fetch()` URLs against the extension package.
     */
    pageDir?: string;
}

export type ContentShimSourceOptions = ContentShimOptions;

function safeJsonForEmbed(value: unknown, fallback: string): string {
    try {
        const json = JSON.stringify(value);
        if (json === undefined) return fallback;
        return json
            .replace(/</g, "\\u003c")
            .replace(/>/g, "\\u003e")
            .replace(/&/g, "\\u0026");
    } catch {
        return fallback;
    }
}

export function contentScriptShimSource(extId: string, opts?: ContentShimOptions): string {
    const idJson = JSON.stringify(extId || "");
    const nsJson = JSON.stringify(EXT_MESSAGE_NS);
    const markerJson = JSON.stringify(EXT_CONTENT_SHIM_MARKER);
    const manifestJson = safeJsonForEmbed(opts?.manifest ?? {}, "{}");
    const i18nJson = safeJsonForEmbed(opts?.i18n ?? {}, "{}");
    const resourcesJson = safeJsonForEmbed(opts?.resources ?? {}, "{}");
    const pageDirJson = safeJsonForEmbed(opts?.pageDir ?? "", '""');
    const privilegedJson = opts?.privileged ? "true" : "false";
    return `(function () {
  'use strict';
  var EXT_ID = ${idJson};
  var NS = ${nsJson};
  var MARKER = ${markerJson};
  var OPTS = { manifest: ${manifestJson}, i18n: ${i18nJson}, resources: ${resourcesJson}, pageDir: ${pageDirJson}, privileged: ${privilegedJson} };
  var PRIVILEGED = !!(OPTS && OPTS.privileged);
  var MANIFEST = OPTS && OPTS.manifest && typeof OPTS.manifest === 'object' && !Array.isArray(OPTS.manifest) ? OPTS.manifest : {};
  var I18N_OPTS = OPTS && OPTS.i18n && typeof OPTS.i18n === 'object' && !Array.isArray(OPTS.i18n) ? OPTS.i18n : {};
  var RESOURCES = OPTS && OPTS.resources && typeof OPTS.resources === 'object' && !Array.isArray(OPTS.resources) ? OPTS.resources : {};
  var UI_LANGUAGE = (typeof I18N_OPTS.uiLanguage === 'string' && I18N_OPTS.uiLanguage) || (typeof I18N_OPTS.ui_language === 'string' && I18N_OPTS.ui_language) || (typeof I18N_OPTS.locale === 'string' && I18N_OPTS.locale) || (typeof I18N_OPTS.language === 'string' && I18N_OPTS.language) || 'en';
  var runtimeRef = null;
  if (typeof window === 'undefined') return;
  try {
    if (window[MARKER] === EXT_ID) return;
    window[MARKER] = EXT_ID || true;
  } catch (e) {}
  var pending = new Map();
  var pendingIncoming = new Map();
  var listeners = [];
  var externalMessageListeners = [];
  var storageTopListeners = [];
  var storageAreaListeners = { local: [], session: [], sync: [] };
  var tabsUpdatedListeners = [];
  var tabsActivatedListeners = [];
  var tabsCreatedListeners = [];
  var tabsRemovedListeners = [];
  var tabsHighlightedListeners = [];
  var tabsMovedListeners = [];
  var tabsAttachedListeners = [];
  var tabsDetachedListeners = [];
  var tabsReplacedListeners = [];
  var tabsZoomChangeListeners = [];
  var tabGroupsCreatedListeners = [];
  var tabGroupsUpdatedListeners = [];
  var tabGroupsRemovedListeners = [];
  var tabGroupsMovedListeners = [];
  var actionClickedListeners = [];
  var alarmListeners = [];
  var permissionsAddedListeners = [];
  var permissionsRemovedListeners = [];
  var contextMenuClickedListeners = [];
  var contextMenuShownListeners = [];
  var commandListeners = [];
  var notificationClickedListeners = [];
  var notificationClosedListeners = [];
  var notificationButtonClickedListeners = [];
  var notificationShowSettingsListeners = [];
  var portsById = new Map();
  var portsByPeerId = new Map();
  var connectListeners = [];
  var sentPortIds = new Set();
  var nativePortsById = new Map();
  var nativePortSeq = 0;
  var seq = 0;
  function nextId() {
    seq += 1;
    return (
      'shim-' +
      seq +
      '-' +
      Date.now().toString(36) +
      '-' +
      Math.floor(Math.random() * 1000000000).toString(36)
    );
  }
  function targetWindow() {
    try {
      if (window.parent && window.parent !== window) return window.parent;
    } catch (e) {}
    try {
      if (window.top && window.top !== window) return window.top;
    } catch (e) {}
    return window;
  }
  function targetOrigin() {
    try {
      var origin = window.location && window.location.origin;
      return origin && origin !== 'null' ? origin : '*';
    } catch (e) {
      return '*';
    }
  }
  function postToHost(envelope) {
    targetWindow().postMessage(envelope, targetOrigin());
  }
  function toError(value) {
    if (value instanceof Error) return value;
    if (value && typeof value === 'object' && typeof value.message === 'string') {
      var err = new Error(value.message);
      if (typeof value.name === 'string' && value.name) err.name = value.name;
      return err;
    }
    return new Error(String(value));
  }
  function unsupportedError(api) {
    var err = new Error('unsupported-api: ' + api);
    err.name = 'ExtensionError';
    return err;
  }
  function request(kind, payload) {
    var id = nextId();
    return new Promise(function (resolve, reject) {
      var timer = null;
      try {
        timer = setTimeout(function () {
          if (pending.delete(id)) {
            reject(new Error('Extension host request timed out after 30000ms (' + kind + ')'));
          }
        }, 30000);
      } catch (e) {}
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      try {
        postToHost({ ns: NS, extId: EXT_ID, kind: kind, id: id, payload: payload });
      } catch (e) {
        pending.delete(id);
        try { if (timer) clearTimeout(timer); } catch (err) {}
        reject(e instanceof Error ? e : toError(e));
      }
    });
  }
  function setRuntimeLastError(err) {
    try {
      if (!runtimeRef) return;
      runtimeRef.lastError = { message: err && err.message ? String(err.message) : String(err) };
    } catch (e) {}
  }
  function clearRuntimeLastError() {
    try {
      if (runtimeRef) runtimeRef.lastError = undefined;
    } catch (e) {}
  }
  function withCallback(promise, callback) {
    if (typeof callback !== 'function') return promise;
    try {
      promise.then(
        function (value) {
          clearRuntimeLastError();
          try {
            callback(value);
          } catch (e) {}
          clearRuntimeLastError();
        },
        function (err) {
          setRuntimeLastError(err);
          try {
            callback(undefined);
          } catch (e) {}
          clearRuntimeLastError();
        }
      );
    } catch (e) {}
    try {
      if (promise && typeof promise.catch === 'function') promise.catch(function () {});
    } catch (e) {}
    return undefined;
  }
  function takeCallback(args) {
    var copy = Array.prototype.slice.call(args || []);
    var callback = null;
    if (copy.length && typeof copy[copy.length - 1] === 'function') callback = copy.pop();
    return { args: copy, callback: callback };
  }
  function dualReject(api, callback) {
    return withCallback(Promise.reject(unsupportedError(api)), callback);
  }
  function isThenable(value) {
    return (
      !!value &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof value.then === 'function'
    );
  }
  function unsupportedEvent(api) {
    var warned = false;
    function warnOnce() {
      if (warned) return;
      warned = true;
      try {
        if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
          console.warn('unsupported-api: ' + api + ' listener registered but will not fire in Superfission');
        }
      } catch (e) {}
    }
    return {
      addListener: function () {
        warnOnce();
      },
      removeListener: function () {
        warnOnce();
      },
      hasListener: function () {
        warnOnce();
        return false;
      }
    };
  }
  function unsupportedApi(api, methods, events) {
    var target = {};
    var cache = {};
    methods.forEach(function (method) {
      target[method] = function () {
        var split = takeCallback(arguments);
        return dualReject(api + '.' + method, split.callback);
      };
    });
    events.forEach(function (eventName) {
      target[eventName] = unsupportedEvent(api + '.' + eventName);
    });
    if (typeof Proxy === 'undefined') return target;
    return new Proxy(target, {
      get: function (obj, prop, receiver) {
        if (prop === 'then' || prop === 'toJSON') return undefined;
        if (prop in obj) return Reflect.get(obj, prop, receiver);
        if (typeof prop !== 'string') return undefined;
        if (prop === 'length' || prop === 'name' || prop === 'prototype' || prop === 'inspect') {
          return undefined;
        }
        if (!cache[prop]) {
          cache[prop] = function () {
            var split = takeCallback(arguments);
            return dualReject(api + '.' + prop, split.callback);
          };
        }
        return cache[prop];
      }
    });
  }
  function fireListeners(list, argsArray) {
    var snapshot = (list || []).slice();
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i].apply(undefined, argsArray || []);
      } catch (e) {}
    }
  }
  function storageArea(area) {
    if (!storageAreaListeners[area]) storageAreaListeners[area] = [];
    var areaObject = {
      get: function (keys, callback) {
        var cb = callback;
        var normalizedKeys = keys;
        if (typeof keys === 'function') {
          cb = keys;
          normalizedKeys = null;
        }
        if (normalizedKeys === undefined) normalizedKeys = null;
        return withCallback(
          request('storage', {
            area: area,
            op: 'get',
            key: normalizedKeys,
            keys: normalizedKeys
          }),
          cb
        );
      },
      set: function (items, callback) {
        return withCallback(
          request('storage', { area: area, op: 'set', items: items }).then(function () {
            return undefined;
          }),
          callback
        );
      },
      remove: function (keys, callback) {
        return withCallback(
          request('storage', { area: area, op: 'remove', key: keys, keys: keys }).then(
            function () {
              return undefined;
            }
          ),
          callback
        );
      },
      clear: function (callback) {
        return withCallback(
          request('storage', { area: area, op: 'clear' }).then(function () {
            return undefined;
          }),
          callback
        );
      },
      onChanged: listenerRegistry(storageAreaListeners[area]),
      getBytesInUse: function () {
        var split = takeCallback(arguments);
        var keysArg = split.args.length ? split.args[0] : null;
        return withCallback(
          request('storage', { area: area, op: 'getBytesInUse', keys: keysArg }).then(
            function (v) { return typeof v === 'number' ? v : Number(v || 0); },
            function () { return 0; }
          ),
          split.callback
        );
      }
    };
    if (area === 'session') {
      areaObject.setAccessLevel = function () {
        var split = takeCallback(arguments);
        var details = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        var level = typeof details.accessLevel === 'string' ? details.accessLevel : (typeof split.args[0] === 'string' ? split.args[0] : 'TRUSTED_CONTEXTS');
        return withCallback(
          request('storage', { area: 'session', op: 'setAccessLevel', accessLevel: level, details: details }).then(function () { return undefined; }),
          split.callback
        );
      };
    }
    return areaObject;
  }
  function listenerRegistry(list) {
    return {
      addListener: function (listener) {
        if (typeof listener === 'function' && list.indexOf(listener) === -1) list.push(listener);
      },
      removeListener: function (listener) {
        var index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      },
      hasListener: function (listener) {
        return list.indexOf(listener) >= 0;
      }
    };
  }
  var runtimeOnConnect = listenerRegistry(connectListeners);
  function normalizePortSender(value, fallbackId) {
    var fallback = fallbackId || EXT_ID;
    if (typeof value === 'string' && value) return { id: value };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      var out = {};
      Object.keys(value).forEach(function (key) {
        out[key] = value[key];
      });
      if (!out.id) out.id = out.extId || out.extensionId || fallback;
      return out;
    }
    return { id: fallback };
  }
  function trackSentPortId(id) {
    if (id === undefined || id === null) return;
    sentPortIds.add(id);
    if (sentPortIds.size > 512) {
      var oldest = sentPortIds.values().next();
      if (oldest && !oldest.done) sentPortIds.delete(oldest.value);
    }
  }
  function postPortEnvelope(kind, payload, preferredId) {
    var id = preferredId || nextId();
    trackSentPortId(id);
    postToHost({ ns: NS, extId: EXT_ID, kind: kind, id: id, payload: payload });
    return id;
  }
  function portWirePayload(record, message, includeMessage) {
    var peerId = record.peerPortId || record.localPortId;
    var payload = { portId: peerId, peerPortId: peerId, localPortId: record.localPortId };
    if (includeMessage) payload.message = message;
    return payload;
  }
  function registerPort(record) {
    if (record.localPortId) portsById.set(record.localPortId, record);
    if (record.peerPortId) portsByPeerId.set(String(record.peerPortId), record);
  }
  function unregisterPort(record) {
    if (portsById.get(record.localPortId) === record) portsById.delete(record.localPortId);
    if (
      record.peerPortId &&
      portsByPeerId.get(String(record.peerPortId)) === record
    ) {
      portsByPeerId.delete(String(record.peerPortId));
    }
  }
  function sendPortMessageNow(record, message) {
    postPortEnvelope('port-message', portWirePayload(record, message, true));
  }
  function flushPortQueue(record) {
    if (record.disconnected || !record.peerPortId) return;
    while (record.pendingQueue.length > 0) {
      var queued = record.pendingQueue.shift();
      try {
        sendPortMessageNow(record, queued);
      } catch (e) {}
    }
  }
  function postPortMessage(record, message) {
    if (record.disconnected) {
      var rejected = Promise.reject(new Error('Attempting to use a disconnected port object'));
      rejected.catch(function () {});
      return rejected;
    }
    if (record.peerPortId) {
      try {
        sendPortMessageNow(record, message);
      } catch (e) {
        var cloneRejected = Promise.reject(e instanceof Error ? e : toError(e));
        cloneRejected.catch(function () {});
        return cloneRejected;
      }
    } else {
      record.pendingQueue.push(message);
    }
    return Promise.resolve(undefined);
  }
  function firePortDisconnect(record) {
    if (record.disconnectFired) return false;
    record.disconnectFired = true;
    record.disconnected = true;
    record.pendingQueue.length = 0;
    unregisterPort(record);
    var snapshot = record.disconnectListeners.slice();
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i](record.port);
      } catch (e) {}
    }
    return true;
  }
  function disconnectLocalPort(record) {
    if (!record || record.disconnected) return;
    var payload = portWirePayload(record, undefined, false);
    if (firePortDisconnect(record)) {
      try {
        postPortEnvelope('port-disconnect', payload);
      } catch (e) {}
    }
  }
  function createPortRecord(options) {
    var sender = normalizePortSender(options.sender, options.targetExtId || EXT_ID);
    var record = {
      localPortId: options.portId || nextId(),
      peerPortId: options.peerPortId || null,
      name: typeof options.name === 'string' ? options.name : '',
      targetExtId: options.targetExtId || EXT_ID,
      connectId: options.connectId || null,
      inbound: !!options.inbound,
      disconnected: false,
      disconnectFired: false,
      pendingQueue: [],
      messageListeners: [],
      disconnectListeners: [],
      sender: sender,
      port: null
    };
    var port = {
      name: record.name,
      id: sender.id,
      sender: sender,
      portId: record.localPortId,
      localPortId: record.localPortId,
      peerPortId: record.peerPortId,
      onMessage: listenerRegistry(record.messageListeners),
      onDisconnect: listenerRegistry(record.disconnectListeners),
      postMessage: function (message) {
        return postPortMessage(record, message);
      },
      disconnect: function () {
        disconnectLocalPort(record);
      }
    };
    record.port = port;
    registerPort(record);
    return record;
  }
  function bindPortPeer(record, peerPortId) {
    if (!record || record.disconnected) return false;
    if (peerPortId === undefined || peerPortId === null || peerPortId === '') return false;
    var peer = String(peerPortId);
    if (
      record.peerPortId &&
      String(record.peerPortId) !== peer &&
      portsByPeerId.get(String(record.peerPortId)) === record
    ) {
      portsByPeerId.delete(String(record.peerPortId));
    }
    record.peerPortId = peer;
    portsByPeerId.set(peer, record);
    if (record.port) record.port.peerPortId = peer;
    flushPortQueue(record);
    return true;
  }
  function findPortByKeys(keys) {
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      if (key === undefined || key === null || key === '') continue;
      var record = portsById.get(key) || portsByPeerId.get(key);
      if (record) return record;
      var textKey = String(key);
      if (textKey !== key) {
        record = portsById.get(textKey) || portsByPeerId.get(textKey);
        if (record) return record;
      }
    }
    return null;
  }
  function findPortByConnectId(id) {
    if (id === undefined || id === null || id === '') return null;
    var found = null;
    portsById.forEach(function (record) {
      if (!found && record.connectId && String(record.connectId) === String(id)) found = record;
    });
    return found;
  }
  function soleActivePort() {
    var found = null;
    var count = 0;
    portsById.forEach(function (record) {
      count += 1;
      found = record;
    });
    return count === 1 ? found : null;
  }
  function portPayloadOf(data) {
    if (data && data.payload && typeof data.payload === 'object') return data.payload;
    return {};
  }
  function portKeysFrom(payload, data) {
    var extra = data && data.payload !== undefined && data.payload !== null &&
      typeof data.payload !== 'object'
      ? [data.payload]
      : [];
    return extra.concat([
      payload.portId,
      payload.peerPortId,
      payload.localPortId,
      payload.peerId,
      payload.sourcePortId,
      payload.fromPortId,
      payload.toPortId,
      payload.destinationPortId,
      payload.serverPortId,
      payload.remotePortId,
      payload.senderPortId
    ]);
  }
  function hasAnyPortKey(keys) {
    for (var i = 0; i < keys.length; i += 1) {
      if (keys[i] !== undefined && keys[i] !== null && keys[i] !== '') return true;
    }
    return false;
  }
  function handlePortConnected(data) {
    var payload = portPayloadOf(data);
    var correlationId =
      data.responseFor !== undefined && data.responseFor !== null
        ? data.responseFor
        : data.requestId !== undefined && data.requestId !== null
          ? data.requestId
          : null;
    var keys = portKeysFrom(payload, data);
    var record =
      findPortByConnectId(correlationId) ||
      findPortByConnectId(data.id) ||
      findPortByKeys(keys);
    if (!record && !hasAnyPortKey(keys)) record = soleActivePort();
    if (!record) return false;
    if (data.ok === false || (data.error !== undefined && data.error !== null)) {
      firePortDisconnect(record);
      return true;
    }
    var candidates = [
      payload.peerPortId,
      payload.peerId,
      payload.remotePortId,
      payload.serverPortId,
      payload.portId,
      payload.toPortId,
      payload.destinationPortId
    ];
    var peerPortId = null;
    for (var i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      if (candidate === undefined || candidate === null || candidate === '') continue;
      if (String(candidate) === String(record.localPortId)) continue;
      if (record.connectId && String(candidate) === String(record.connectId)) continue;
      peerPortId = candidate;
      break;
    }
    if (peerPortId !== null) {
      bindPortPeer(record, peerPortId);
    } else if (record.peerPortId) {
      flushPortQueue(record);
    }
    return true;
  }
  function tryPortConnectedReply(data) {
    var payload = portPayloadOf(data);
    var hasBinding =
      payload.peerPortId !== undefined ||
      payload.peerId !== undefined ||
      payload.remotePortId !== undefined ||
      payload.serverPortId !== undefined ||
      payload.portId !== undefined;
    if (!hasBinding) return false;
    var record =
      findPortByConnectId(data.responseFor) ||
      findPortByConnectId(data.requestId) ||
      findPortByConnectId(data.id);
    if (!record) return false;
    return handlePortConnected(data);
  }
  function dispatchPortMessage(record, message, senderHint) {
    if (!record || record.disconnected) return;
    var sender = senderHint
      ? normalizePortSender(senderHint, record.sender && record.sender.id)
      : normalizePortSender(record.sender, EXT_ID);
    var snapshot = record.messageListeners.slice();
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i](message, record.port, sender);
      } catch (e) {}
    }
  }
  function handlePortMessage(data) {
    var payloadRaw = data ? data.payload : undefined;
    var payload =
      payloadRaw && typeof payloadRaw === 'object' && !Array.isArray(payloadRaw) ? payloadRaw : {};
    var message;
    if (Object.prototype.hasOwnProperty.call(payload, 'message')) message = payload.message;
    else if (Object.prototype.hasOwnProperty.call(payload, 'msg')) message = payload.msg;
    else if (data && Object.prototype.hasOwnProperty.call(data, 'message')) message = data.message;
    else if (Object.prototype.hasOwnProperty.call(payload, 'data')) message = payload.data;
    else message = payloadRaw;
    var keys = portKeysFrom(payload, data);
    var record = findPortByKeys(keys);
    if (!record && !hasAnyPortKey(keys)) record = soleActivePort();
    if (!record || record.disconnected) return false;
    var senderHint =
      (payload && payload.sender) ||
      (data && data.sender) ||
      (payload && payload.senderId ? { id: payload.senderId } : undefined);
    dispatchPortMessage(record, message, senderHint);
    return true;
  }
  function handlePortDisconnect(data) {
    var payload = portPayloadOf(data);
    var keys = portKeysFrom(payload, data);
    var record = findPortByKeys(keys);
    if (!record && !hasAnyPortKey(keys)) record = soleActivePort();
    if (!record) return false;
    firePortDisconnect(record);
    return true;
  }
  function handleInboundPortConnect(data) {
    var payload = portPayloadOf(data);
    var localValue =
      payload.portId !== undefined && payload.portId !== null && payload.portId !== ''
        ? payload.portId
        : payload.localPortId !== undefined && payload.localPortId !== null && payload.localPortId !== ''
          ? payload.localPortId
          : payload.id !== undefined && payload.id !== null && payload.id !== ''
            ? payload.id
            : null;
    var localPortId = localValue !== null ? String(localValue) : nextId();
    var peerValue =
      payload.peerPortId || payload.peerId || payload.remotePortId || payload.serverPortId ||
      payload.fromPortId || payload.sourcePortId || payload.senderPortId || null;
    var senderValue =
      payload.sender ||
      (data && data.sender) ||
      (payload.senderId ? { id: payload.senderId } : undefined) ||
      (payload.senderExtId ? { id: payload.senderExtId } : undefined);
    var record = portsById.get(localPortId) || null;
    if (record && !record.disconnected) {
      if (peerValue && String(peerValue) !== localPortId) bindPortPeer(record, peerValue);
    } else {
      record = createPortRecord({
        portId: localPortId,
        peerPortId: peerValue ? String(peerValue) : localPortId,
        name: typeof payload.name === 'string' ? payload.name : '',
        sender: senderValue,
        targetExtId:
          payload.targetExtId ||
          (senderValue && typeof senderValue === 'object' && senderValue.id) ||
          EXT_ID,
        inbound: true
      });
    }
    var snapshot = connectListeners.slice();
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i](record.port);
      } catch (e) {}
    }
    return record;
  }
  function handlePortConnectKind(data) {
    var payload = portPayloadOf(data);
    var hasPeerBinding =
      payload.peerPortId !== undefined ||
      payload.peerId !== undefined ||
      payload.remotePortId !== undefined ||
      payload.serverPortId !== undefined;
    var correlated =
      findPortByConnectId(data.responseFor) ||
      findPortByConnectId(data.requestId) ||
      findPortByConnectId(data.id);
    var hasCorrelation =
      data.responseFor !== undefined && data.responseFor !== null
        ? true
        : data.requestId !== undefined && data.requestId !== null;
    if (correlated && (hasPeerBinding || hasCorrelation)) {
      if (handlePortConnected(data)) return true;
    }
    var keyed = findPortByKeys(portKeysFrom(payload, data));
    if (keyed && hasPeerBinding && !payload.sender && !data.sender) {
      if (handlePortConnected(data)) return true;
    }
    if (data.id !== undefined && data.id !== null && sentPortIds.has(data.id)) return true;
    handleInboundPortConnect(data);
    return true;
  }
  function portNameFromConnectInfo(info) {
    if (typeof info === 'string') return info;
    if (info && typeof info === 'object' && typeof info.name === 'string') return info.name;
    return '';
  }
  function connectPort(firstArg, secondArg) {
    var targetExtId = EXT_ID;
    var name = '';
    var first = arguments.length > 0 ? arguments[0] : undefined;
    var second = arguments.length > 1 ? arguments[1] : undefined;
    if (first !== undefined && first !== null) {
      if (typeof first === 'string') {
        targetExtId = first;
        if (second !== undefined && second !== null) name = portNameFromConnectInfo(second);
      } else if (typeof first === 'object') {
        name = portNameFromConnectInfo(first);
      }
    } else if (second !== undefined && second !== null) {
      name = portNameFromConnectInfo(second);
    }
    if (typeof name !== 'string') name = String(name || '');
    var portId = nextId();
    var connectId = nextId();
    var payload = { name: name, portId: portId };
    if (targetExtId && targetExtId !== EXT_ID) {
      payload.targetExtId = targetExtId;
      payload.extensionId = targetExtId;
      payload.toExtId = targetExtId;
      payload.destinationExtId = targetExtId;
    }
    var record = createPortRecord({
      portId: portId,
      peerPortId: null,
      name: name,
      targetExtId: targetExtId,
      connectId: connectId
    });
    try {
      postPortEnvelope('port-connect', payload, connectId);
    } catch (e) {}
    return record.port;
  }
  function nextNativePortId() {
    nativePortSeq += 1;
    return 'native-' + nativePortSeq;
  }
  function fireNativePortDisconnect(record) {
    if (!record || record.disconnectFired) return false;
    record.disconnectFired = true;
    record.disconnected = true;
    if (nativePortsById.get(record.portId) === record) nativePortsById.delete(record.portId);
    var snapshot = record.disconnectListeners.slice();
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i](record.port);
      } catch (e) {}
    }
    return true;
  }
  function disconnectNativePortRecord(record, notifyHost) {
    if (!record || record.disconnected) return;
    var portId = record.portId;
    if (fireNativePortDisconnect(record) && notifyHost) {
      try {
        postPortEnvelope('native-port-disconnect', { portId: portId });
      } catch (e) {}
    }
  }
  function postNativePortMessage(record, message) {
    if (record.disconnected) {
      var rejected = Promise.reject(new Error('Attempting to use a disconnected port object'));
      rejected.catch(function () {});
      return rejected;
    }
    try {
      postPortEnvelope('native-port-post', { portId: record.portId, data: message });
    } catch (e) {
      var cloneRejected = Promise.reject(e instanceof Error ? e : toError(e));
      cloneRejected.catch(function () {});
      return cloneRejected;
    }
    return Promise.resolve(undefined);
  }
  function createNativePortRecord(application) {
    var app = typeof application === 'string' ? application : application === undefined || application === null ? '' : String(application);
    var portId = nextNativePortId();
    var record = {
      portId: portId,
      application: app,
      name: app,
      disconnected: false,
      disconnectFired: false,
      disconnectError: undefined,
      messageListeners: [],
      disconnectListeners: [],
      sender: { id: EXT_ID },
      port: null
    };
    var port = {
      name: app,
      id: EXT_ID,
      sender: record.sender,
      portId: portId,
      localPortId: portId,
      peerPortId: portId,
      application: app,
      onMessage: listenerRegistry(record.messageListeners),
      onDisconnect: listenerRegistry(record.disconnectListeners),
      postMessage: function (message) {
        return postNativePortMessage(record, message);
      },
      disconnect: function () {
        disconnectNativePortRecord(record, true);
      }
    };
    record.port = port;
    nativePortsById.set(portId, record);
    return record;
  }
  function connectNativePort(application) {
    var app = typeof application === 'string' ? application : application === undefined || application === null ? '' : String(application);
    var record = createNativePortRecord(app);
    try {
      postPortEnvelope('native-port-connect', { application: app, portId: record.portId });
    } catch (e) {}
    return record.port;
  }
  function sendNativeMessage(application, message, callback) {
    var cb = typeof callback === 'function' ? callback : null;
    var promise = new Promise(function (resolve, reject) {
      var settled = false;
      var record = null;
      function finishOk(data) {
        if (settled) return;
        settled = true;
        try {
          if (record && record.port) record.port.disconnect();
        } catch (e) {}
        resolve(data);
      }
      function finishErr(err) {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : toError(err));
      }
      try {
        record = createNativePortRecord(application);
        record.port.onMessage.addListener(function (data) {
          finishOk(data);
        });
        record.port.onDisconnect.addListener(function () {
          if (settled) return;
          var err = record.disconnectError;
          if (err instanceof Error) finishErr(err);
          else if (typeof err === 'string' && err) finishErr(new Error(err));
          else if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) finishErr(new Error(err.message));
          else finishErr(new Error('Native messaging host disconnected'));
        });
        try {
          postPortEnvelope('native-port-connect', { application: record.application, portId: record.portId });
        } catch (e) {}
        // Host queues posts that arrive before it finishes opening the
        // native port, so post the one-shot message immediately.
        try {
          postNativePortMessage(record, message);
        } catch (e) {
          finishErr(e);
        }
      } catch (e) {
        finishErr(e);
      }
    });
    return withCallback(promise, cb);
  }
  function nativePortPayloadOf(data) {
    if (data && data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload)) return data.payload;
    return {};
  }
  function findNativePortRecord(payload, data) {
    var candidates = [
      payload.portId,
      payload.localPortId,
      payload.peerPortId,
      data && data.portId,
      data && data.localPortId
    ];
    for (var i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      if (candidate === undefined || candidate === null || candidate === '') continue;
      var record = nativePortsById.get(candidate) || nativePortsById.get(String(candidate));
      if (record) return record;
    }
    return null;
  }
  function handleNativePortMessage(data) {
    var payload = nativePortPayloadOf(data);
    var record = findNativePortRecord(payload, data);
    if (!record || record.disconnected) return false;
    var message;
    if (Object.prototype.hasOwnProperty.call(payload, 'data')) message = payload.data;
    else if (Object.prototype.hasOwnProperty.call(payload, 'message')) message = payload.message;
    else if (data && Object.prototype.hasOwnProperty.call(data, 'data')) message = data.data;
    else message = payload;
    var snapshot = record.messageListeners.slice();
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i](message, record.port, record.sender);
      } catch (e) {}
    }
    return true;
  }
  function handleNativePortDisconnect(data) {
    var payload = nativePortPayloadOf(data);
    var record = findNativePortRecord(payload, data);
    if (!record) return false;
    if (payload.error !== undefined && payload.error !== null) record.disconnectError = payload.error;
    else if (data && data.error !== undefined && data.error !== null) record.disconnectError = data.error;
    fireNativePortDisconnect(record);
    return true;
  }
  function dispatchRuntimeMessage(data, targetListeners) {
    var payload = data.payload;
    var message = payload;
    var sender = data.sender && typeof data.sender === 'object' ? data.sender : undefined;
    if (
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      'message' in payload &&
      'sender' in payload
    ) {
      message = payload.message;
      if (!sender) sender = payload.sender;
    }
    if (!sender || typeof sender !== 'object') sender = { id: EXT_ID };
    var hostId = data.id === undefined || data.id === null ? null : data.id;
    var responded = false;
    var resolveDispatch = null;
    var dispatchPromise = new Promise(function (resolve) {
      resolveDispatch = resolve;
    });
    if (hostId !== null) pendingIncoming.set(hostId, dispatchPromise);
    function sendResponse(value) {
      if (responded) return;
      responded = true;
      if (hostId !== null) {
        pendingIncoming.delete(hostId);
        var envelope = {
          ns: NS,
          extId: EXT_ID,
          kind: 'reply',
          id: hostId,
          responseFor: hostId,
          ok: true,
          payload: value
        };
        try {
          postToHost(envelope);
        } catch (e) {
          try {
            envelope.payload = undefined;
            postToHost(envelope);
          } catch (err) {}
        }
      }
      if (resolveDispatch) resolveDispatch(value);
    }
    var target = Array.isArray(targetListeners) ? targetListeners : listeners;
    var snapshot = target.slice();
    var collected = [];
    for (var i = 0; i < snapshot.length; i += 1) {
      var result;
      try {
        result = snapshot[i](message, sender, sendResponse);
      } catch (e) {
        result = undefined;
      }
      collected.push(result);
    }
    var keepOpen = false;
    collected.forEach(function (item) {
      if (item === true) {
        keepOpen = true;
      } else if (isThenable(item)) {
        keepOpen = true;
        try {
          item.then(
            function (value) {
              sendResponse(value);
            },
            function () {
              sendResponse(undefined);
            }
          );
        } catch (e) {
          sendResponse(undefined);
        }
      }
    });
    if (!responded && !keepOpen) sendResponse(undefined);
    return dispatchPromise;
  }
  function dispatchStorageEvent(data) {
    var payload = data && data.payload && typeof data.payload === 'object' ? data.payload : data;
    if (!payload || typeof payload !== 'object') return;
    var area =
      typeof payload.area === 'string'
        ? payload.area
        : typeof payload.areaName === 'string'
          ? payload.areaName
          : data && typeof data.area === 'string'
            ? data.area
            : 'local';
    var changes = payload.changes && typeof payload.changes === 'object' ? payload.changes : {};
    fireListeners(storageTopListeners, [changes, area]);
    var areaList = storageAreaListeners[area];
    if (areaList) fireListeners(areaList, [changes, area]);
  }
  function normalizeTabsEventName(raw) {
    var text = String(raw === undefined || raw === null ? '' : raw);
    text = text.replace(/^on/i, '');
    text = text.replace(/^tabs[-_.]/i, '');
    return text.toLowerCase();
  }
  function dispatchTabsEvent(data) {
    var payload = data && data.payload && typeof data.payload === 'object' ? data.payload : data;
    if (!payload || typeof payload !== 'object') payload = {};
    var rawName = payload.name || payload.event || payload.type || payload.op || data.name || data.event || data.type || '';
    var name = normalizeTabsEventName(rawName);
    var tab = payload.tab && typeof payload.tab === 'object' ? payload.tab : undefined;
    if (!tab && payload.clickedTab && typeof payload.clickedTab === 'object') tab = payload.clickedTab;
    var tabId = undefined;
    if (payload.tabId !== undefined && payload.tabId !== null) tabId = payload.tabId;
    else if (tab && tab.id !== undefined) tabId = tab.id;
    else if (payload.activeInfo && payload.activeInfo.tabId !== undefined) tabId = payload.activeInfo.tabId;
    else if (payload.removeInfo && payload.removeInfo.tabId !== undefined) tabId = payload.removeInfo.tabId;
    if (typeof tabId === 'string' && tabId.trim() !== '' && Number.isFinite(Number(tabId))) tabId = Number(tabId);
    var changeInfo = null;
    if (payload.changeInfo && typeof payload.changeInfo === 'object') changeInfo = payload.changeInfo;
    else if (payload.changes && typeof payload.changes === 'object') changeInfo = payload.changes;
    if (!changeInfo) changeInfo = {};
    var windowId = 1;
    if (payload.windowId !== undefined && payload.windowId !== null) windowId = payload.windowId;
    else if (payload.activeInfo && payload.activeInfo.windowId !== undefined) windowId = payload.activeInfo.windowId;
    else if (payload.removeInfo && payload.removeInfo.windowId !== undefined) windowId = payload.removeInfo.windowId;
    else if (tab && tab.windowId !== undefined) windowId = tab.windowId;
    var activeInfo = null;
    if (payload.activeInfo && typeof payload.activeInfo === 'object') {
      activeInfo = {};
      Object.keys(payload.activeInfo).forEach(function (key) { activeInfo[key] = payload.activeInfo[key]; });
    } else {
      activeInfo = { windowId: windowId };
    }
    if (activeInfo.tabId === undefined && tabId !== undefined) activeInfo.tabId = tabId;
    if (activeInfo.windowId === undefined) activeInfo.windowId = windowId;
    var removeInfo = null;
    if (payload.removeInfo && typeof payload.removeInfo === 'object') {
      removeInfo = {};
      Object.keys(payload.removeInfo).forEach(function (key) { removeInfo[key] = payload.removeInfo[key]; });
    } else {
      removeInfo = { windowId: windowId, isWindowClosing: typeof payload.isWindowClosing === 'boolean' ? payload.isWindowClosing : false };
    }
    if (removeInfo.windowId === undefined) removeInfo.windowId = windowId;
    if (removeInfo.isWindowClosing === undefined) removeInfo.isWindowClosing = false;
    var highlightInfo = null;
    if (payload.highlightInfo && typeof payload.highlightInfo === 'object') {
      highlightInfo = payload.highlightInfo;
    } else {
      highlightInfo = {
        tabIds: Array.isArray(payload.tabIds) ? payload.tabIds : tabId !== undefined ? [tabId] : [],
        windowId: windowId
      };
    }
    if (!tab && tabId !== undefined && (name === 'created' || name === 'create' || name === 'updated')) tab = { id: tabId };
    if (name === 'updated') fireListeners(tabsUpdatedListeners, [tabId, changeInfo, tab]);
    else if (name === 'activated' || name === 'active' || name === 'activate') fireListeners(tabsActivatedListeners, [activeInfo]);
    else if (name === 'created' || name === 'create') fireListeners(tabsCreatedListeners, [tab]);
    else if (name === 'removed' || name === 'remove') fireListeners(tabsRemovedListeners, [tabId, removeInfo]);
    else if (name === 'highlighted' || name === 'highlight') fireListeners(tabsHighlightedListeners, [highlightInfo]);
    else if (name === 'moved' || name === 'move') fireListeners(tabsMovedListeners, [tabId, payload.moveInfo && typeof payload.moveInfo === 'object' ? payload.moveInfo : payload]);
    else if (name === 'attached' || name === 'attach') fireListeners(tabsAttachedListeners, [tabId, payload.attachInfo && typeof payload.attachInfo === 'object' ? payload.attachInfo : payload]);
    else if (name === 'detached' || name === 'detach') fireListeners(tabsDetachedListeners, [tabId, payload.detachInfo && typeof payload.detachInfo === 'object' ? payload.detachInfo : payload]);
    else if (name === 'replaced' || name === 'replace') fireListeners(tabsReplacedListeners, [payload.addedTabId !== undefined ? payload.addedTabId : tabId, payload.removedTabId]);
    else if (name === 'zoomchange' || name === 'zoom-change') fireListeners(tabsZoomChangeListeners, [payload.zoomChangeInfo && typeof payload.zoomChangeInfo === 'object' ? payload.zoomChangeInfo : payload.zoomInfo && typeof payload.zoomInfo === 'object' ? payload.zoomInfo : payload]);
  }
  function detectLanguageFromText(text) {
    var result = { isReliable: false, languages: [{ language: UI_LANGUAGE, percentage: 100 }] };
    try {
      var sample = String(text || '').slice(0, 6000);
      if (!sample.trim()) return result;
      var counts = { ja: 0, ko: 0, zh: 0, ru: 0, ar: 0, he: 0, hi: 0, th: 0, en: 0 };
      var han = 0;
      for (var i = 0; i < sample.length; i++) {
        var code = sample.charCodeAt(i);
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
      var total = 0;
      for (var key in counts) total += counts[key];
      if (total > 0) {
        var ranked = Object.keys(counts)
          .filter(function (language) { return counts[language] > 0; })
          .sort(function (a, b) { return counts[b] - counts[a]; })
          .slice(0, 3)
          .map(function (language) {
            return { language: language, percentage: Math.max(1, Math.round((counts[language] / total) * 100)) };
          });
        result = { isReliable: ranked.length > 0 && ranked[0].percentage >= 60, languages: ranked };
      }
    } catch (e) {}
    return result;
  }
  function documentBodyText() {
    try {
      var body = document.body;
      if (!body) return '';
      var clone = body.cloneNode(true);
      var junk = clone.querySelectorAll('script, style, noscript');
      for (var i = 0; i < junk.length; i++) junk[i].remove();
      return String(clone.innerText || clone.textContent || '');
    } catch (e) {
      return '';
    }
  }
  function dispatchTabGroupsEvent(data) {
    var payload = data && data.payload && typeof data.payload === 'object' ? data.payload : data;
    if (!payload || typeof payload !== 'object') payload = {};
    var rawName = payload.name || (data && data.name) || '';
    var name = String(rawName).replace(/^on/i, '').replace(/^tab-?groups?[-_.]/i, '').toLowerCase();
    var group = payload.group && typeof payload.group === 'object' ? payload.group : payload;
    if (name === 'created') fireListeners(tabGroupsCreatedListeners, [group]);
    else if (name === 'updated') fireListeners(tabGroupsUpdatedListeners, [group]);
    else if (name === 'removed') fireListeners(tabGroupsRemovedListeners, [group]);
    else if (name === 'moved') fireListeners(tabGroupsMovedListeners, [group]);
  }
  function dispatchAlarmEvent(data) {
    var payload = data && data.payload && typeof data.payload === 'object' ? data.payload : data;
    var alarm = undefined;
    if (payload && typeof payload === 'object' && payload.alarm && typeof payload.alarm === 'object') alarm = payload.alarm;
    else if (payload && typeof payload === 'object') alarm = payload;
    else if (data && data.alarm) alarm = data.alarm;
    else alarm = payload;
    fireListeners(alarmListeners, [alarm]);
  }
  function dispatchActionEvent(data) {
    var payload = data && data.payload && typeof data.payload === 'object' ? data.payload : data;
    if (!payload || typeof payload !== 'object') payload = {};
    var tab = payload.tab && typeof payload.tab === 'object' ? payload.tab : undefined;
    if (!tab && payload.clickedTab && typeof payload.clickedTab === 'object') tab = payload.clickedTab;
    if (!tab && payload.tabId !== undefined && payload.tabId !== null) tab = { id: payload.tabId };
    if (!tab && data && data.tabId !== undefined && data.tabId !== null) tab = { id: data.tabId };
    if (!tab && payload.id !== undefined && payload.name === undefined) tab = payload;
    fireListeners(actionClickedListeners, [tab]);
  }
  function dispatchPermissionsEvent(data) {
    var payload = data && data.payload && typeof data.payload === 'object' ? data.payload : data;
    if (!payload || typeof payload !== 'object') payload = {};
    var rawName = payload.name || payload.event || payload.type || payload.op || data.name || '';
    var name = normalizeTabsEventName(rawName);
    var permissions = payload.permissions || payload.perms || {};
    if (name === 'added' || name === 'add') fireListeners(permissionsAddedListeners, [permissions]);
    else if (name === 'removed' || name === 'remove') fireListeners(permissionsRemovedListeners, [permissions]);
  }
  function isReplyKind(kind, event) {
    if (kind === 'reply' || kind === 'response') return true;
    if (
      typeof kind === 'string' &&
      (kind.slice(-6) === '-reply' || kind.slice(-9) === '-response')
    ) {
      return true;
    }
    if (kind === undefined || kind === null) return true;
    // Direct/fake dispatch without a source cannot be a self-echo from a
    // real MessageEvent (those carry source === window), so accept it.
    if (!event || event.source === undefined || event.source === null) return true;
    try {
      if (event.source && event.source !== window) return true;
    } catch (e) {}
    return false;
  }
  function handleReply(data, correlationId) {
    var entry = pending.get(correlationId);
    if (!entry) return;
    pending.delete(correlationId);
    try { if (entry.timer) clearTimeout(entry.timer); } catch (e) {}
    if (data.ok === false) {
      var failure =
        data.error !== undefined && data.error !== null
          ? data.error
          : data.payload && typeof data.payload === 'object' && data.payload.error
            ? data.payload.error
            : 'extension host request failed';
      entry.reject(toError(failure));
      return;
    }
    if (data.error !== undefined && data.error !== null) {
      entry.reject(toError(data.error));
      return;
    }
    var payload = data.payload;
    if (
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      typeof payload.error === 'string' &&
      Object.keys(payload).length === 1
    ) {
      entry.reject(new Error(payload.error));
      return;
    }
    entry.resolve(payload);
  }
  function onWindowMessage(event) {
    if (event && event.isTrusted === false) return;
    var data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.ns !== NS) return;
    if (data.extId !== undefined && data.extId !== null && data.extId !== EXT_ID) return;
    var portKind =
      typeof data.kind === 'string' && data.kind
        ? data.kind
        : typeof data.type === 'string'
          ? data.type
          : '';
    if (portKind === 'port-connected') {
      handlePortConnected(data);
      return;
    }
    if (portKind === 'port-message') {
      if (data.id !== undefined && data.id !== null && sentPortIds.has(data.id)) return;
      handlePortMessage(data);
      return;
    }
    if (portKind === 'port-disconnect') {
      if (data.id !== undefined && data.id !== null && sentPortIds.has(data.id)) return;
      handlePortDisconnect(data);
      return;
    }
    if (portKind === 'port-connect') {
      handlePortConnectKind(data);
      return;
    }
    if (portKind === 'native-port-message') {
      if (data.id !== undefined && data.id !== null && sentPortIds.has(data.id)) return;
      handleNativePortMessage(data);
      return;
    }
    if (portKind === 'native-port-disconnect') {
      if (data.id !== undefined && data.id !== null && sentPortIds.has(data.id)) return;
      handleNativePortDisconnect(data);
      return;
    }
    if (portKind === 'runtime-external-message') {
      dispatchRuntimeMessage(data, externalMessageListeners);
      return;
    }
    if (portKind === 'runtime-external-connect') {
      handlePortConnectKind(data);
      return;
    }
    // ExtResponse-style replies correlate via responseFor and must never be
    // dispatched as new host messages, even when kind is "runtime-message".
    if (data.responseFor !== undefined && data.responseFor !== null) {
      if (tryPortConnectedReply(data)) return;
      if (pending.has(data.responseFor)) handleReply(data, data.responseFor);
      return;
    }
    if (
      portKind === 'storage-event' ||
      portKind === 'storage-changed'
    ) {
      dispatchStorageEvent(data);
      return;
    }
    if (portKind === 'tabs-event') {
      dispatchTabsEvent(data);
      return;
    }
    if (portKind === 'tab-groups-event' || portKind === 'tabGroups-event') {
      dispatchTabGroupsEvent(data);
      return;
    }
    if (portKind === 'alarm-event' || portKind === 'alarms-event') {
      dispatchAlarmEvent(data);
      return;
    }
    if (portKind === 'action-event' || portKind === 'action-clicked') {
      dispatchActionEvent(data);
      return;
    }
    if (portKind === 'permissions-event') {
      dispatchPermissionsEvent(data);
      return;
    }
    if (portKind === 'context-menu-clicked' || portKind === 'contextmenus-event' || portKind === 'context-menus-event') {
      var cmPayload = data.payload && typeof data.payload === 'object' ? data.payload : data;
      var cmInfo = cmPayload.info && typeof cmPayload.info === 'object' ? cmPayload.info : cmPayload;
      fireListeners(contextMenuClickedListeners, [cmInfo, cmPayload.tab]);
      return;
    }
    if (portKind === 'command' || portKind === 'commands-event' || portKind === 'on-command') {
      var cmdPayload = data.payload && typeof data.payload === 'object' ? data.payload : data;
      var cmdName = cmdPayload.command || cmdPayload.name || cmdPayload;
      fireListeners(commandListeners, [cmdName, cmdPayload.tab]);
      return;
    }
    if (data.kind === 'runtime-message') {
      if (data.id !== undefined && data.id !== null && pending.has(data.id)) {
        // Our own outgoing request echoed back to this window, or a
        // cross-window reply echoing the request id/kind.
        var external = false;
        try {
          external = !!(event && event.source && event.source !== window);
        } catch (e) {}
        if (external) handleReply(data, data.id);
        return;
      }
      dispatchRuntimeMessage(data);
      return;
    }
    if (
      (data.kind === 'tabs' || data.kind === 'action' || data.kind === 'alarms' || data.kind === 'storage') &&
      data.payload &&
      typeof data.payload === 'object' &&
      !(data.id !== undefined && data.id !== null && pending.has(data.id))
    ) {
      var fallbackPayload = data.payload;
      var fallbackName = normalizeTabsEventName(fallbackPayload.name || fallbackPayload.event || fallbackPayload.op || '');
      if (data.kind === 'tabs' && (fallbackPayload.name || fallbackPayload.event) && ['updated', 'activated', 'active', 'created', 'create', 'removed', 'remove', 'highlighted', 'highlight'].indexOf(fallbackName) !== -1) {
        dispatchTabsEvent(data);
        return;
      }
      if (data.kind === 'action' && fallbackName.indexOf('clicked') !== -1) {
        dispatchActionEvent(data);
        return;
      }
      if (data.kind === 'alarms' && (fallbackPayload.op === 'alarm' || fallbackPayload.alarm)) {
        dispatchAlarmEvent(data);
        return;
      }
      if (data.kind === 'storage' && (fallbackPayload.changes || fallbackPayload.areaName)) {
        dispatchStorageEvent(data);
        return;
      }
    }
    if (tryPortConnectedReply(data)) return;
    if (data.id === undefined || data.id === null) return;
    if (!isReplyKind(data.kind, event)) return;
    handleReply(data, data.id);
  }
  function cloneManifestValue(value) {
    try {
      if (value === undefined) return {};
      return JSON.parse(JSON.stringify(value));
    } catch (e) {}
    try {
      if (Array.isArray(value)) return value.slice();
      if (value && typeof value === 'object') {
        var copy = {};
        Object.keys(value).forEach(function (key) { copy[key] = value[key]; });
        return copy;
      }
    } catch (err) {}
    return {};
  }
  function normalizeExtPath(path) {
    var text = path === undefined || path === null ? '' : String(path);
    text = text.split(String.fromCharCode(92)).join('/');
    var parts = text.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i += 1) {
      var segment = parts[i];
      if (segment === '' || segment === '.') continue;
      if (segment === '..') {
        out.pop();
        continue;
      }
      out.push(segment);
    }
    return out.join('/');
  }
  function resourceMimeForPath(path) {
    var lower = String(path || '').toLowerCase();
    if (lower.slice(-5) === '.html' || lower.slice(-4) === '.htm') return 'text/html';
    if (lower.slice(-4) === '.css') return 'text/css';
    if (lower.slice(-3) === '.js' || lower.slice(-4) === '.mjs') return 'text/javascript';
    if (lower.slice(-5) === '.json') return 'application/json';
    if (lower.slice(-4) === '.png') return 'image/png';
    if (lower.slice(-4) === '.jpg' || lower.slice(-5) === '.jpeg') return 'image/jpeg';
    if (lower.slice(-4) === '.gif') return 'image/gif';
    if (lower.slice(-4) === '.svg') return 'image/svg+xml';
    if (lower.slice(-5) === '.webp') return 'image/webp';
    if (lower.slice(-4) === '.txt') return 'text/plain';
    return 'text/plain';
  }
  var PAGE_DIR = (OPTS && typeof OPTS.pageDir === 'string' && OPTS.pageDir) || '';
  var blobUrlCache = {};
  function isResourceUrlValue(value) {
    return typeof value === 'string' && /^(blob:|data:|https?:\\/\\/|chrome-extension:\\/\\/)/i.test(value);
  }
  function resourceCandidatesForPath(rawPath, usePageDir) {
    var raw = rawPath === undefined || rawPath === null ? '' : String(rawPath);
    var clean = raw.split(/[?#]/)[0];
    var normalized = normalizeExtPath(clean);
    var list = [];
    function push(candidate) {
      if (candidate && list.indexOf(candidate) === -1) list.push(candidate);
    }
    if (usePageDir && PAGE_DIR && clean.charAt(0) !== '/') {
      push(normalizeExtPath(PAGE_DIR + '/' + clean));
    }
    push(normalized);
    try {
      push(normalized.split('/').map(function (segment) {
        try { return decodeURIComponent(segment); } catch (e) { return segment; }
      }).join('/'));
    } catch (e) {}
    push(clean);
    push(clean.replace(/^\\//, ''));
    push('./' + normalized);
    push('/' + normalized);
    return list;
  }
  function lookupResource(candidates) {
    if (!RESOURCES || typeof RESOURCES !== 'object') return null;
    for (var i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      if (candidate && Object.prototype.hasOwnProperty.call(RESOURCES, candidate)) {
        return { key: candidate, value: RESOURCES[candidate] };
      }
    }
    return null;
  }
  function getExtensionURL(path) {
    var normalized = normalizeExtPath(path);
    var hit = lookupResource(resourceCandidatesForPath(path, false));
    if (hit) {
      // Host-supplied resource maps value files by blob:/data:/http(s): URL;
      // return it directly instead of blobbing the URL text itself.
      if (isResourceUrlValue(hit.value)) return hit.value;
      if (blobUrlCache[hit.key]) return blobUrlCache[hit.key];
      try {
        if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          var blob = new Blob([String(hit.value)], { type: resourceMimeForPath(hit.key) });
          var blobUrl = URL.createObjectURL(blob);
          if (blobUrl) {
            blobUrlCache[hit.key] = blobUrl;
            return blobUrl;
          }
        }
      } catch (e) {}
    }
    return 'chrome-extension://' + EXT_ID + '/' + normalized;
  }
  function fetchInputUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input === 'object') {
      if (typeof input.href === 'string' && input.href) return input.href;
      if (typeof input.url === 'string' && input.url) return input.url;
    }
    return null;
  }
  function resourceHitForFetchUrl(urlText) {
    if (!urlText || typeof urlText !== 'string') return null;
    var clean = urlText.split(/[?#]/)[0];
    var chromeExt = /^chrome-extension:\\/\\/([^\\/]*)([\\s\\S]*)$/i.exec(clean);
    if (chromeExt) {
      var host = chromeExt[1];
      if (host && EXT_ID && host !== EXT_ID) return null;
      return lookupResource(resourceCandidatesForPath(chromeExt[2] || '', false));
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) return null;
    if (clean.indexOf('//') === 0) return null;
    return lookupResource(resourceCandidatesForPath(clean, true));
  }
  function decodeDataUrl(value) {
    var comma = value.indexOf(',');
    if (comma === -1) return null;
    var meta = value.slice(0, comma);
    var data = value.slice(comma + 1);
    try {
      if (/;base64/i.test(meta) && typeof atob === 'function') return { body: atob(data), binary: true };
      return { body: decodeURIComponent(data), binary: false };
    } catch (e) {
      return null;
    }
  }
  function responseForResourceHit(hit, nativeFetch, init) {
    var value = hit.value;
    var mime = resourceMimeForPath(hit.key);
    var ResponseCtor = typeof Response !== 'undefined' ? Response : (typeof window !== 'undefined' ? window.Response : undefined);
    if (isResourceUrlValue(value)) {
      if (nativeFetch) {
        try { return init ? nativeFetch(value, init) : nativeFetch(value); } catch (e) { return null; }
      }
      if (/^data:/i.test(value)) {
        var decoded = decodeDataUrl(value);
        if (decoded && ResponseCtor) {
          try {
            return Promise.resolve(new ResponseCtor(decoded.body, { status: 200, headers: { 'Content-Type': mime } }));
          } catch (e) {}
        }
      }
      return null;
    }
    if (ResponseCtor) {
      try {
        return Promise.resolve(new ResponseCtor(String(value), { status: 200, headers: { 'Content-Type': mime } }));
      } catch (e) {}
    }
    if (nativeFetch && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        var blob = new Blob([String(value)], { type: mime });
        var blobUrl = URL.createObjectURL(blob);
        if (blobUrl) return init ? nativeFetch(blobUrl, init) : nativeFetch(blobUrl);
      } catch (e) {}
    }
    return null;
  }
  function installExtensionFetchWrapper() {
    try {
      if (typeof window === 'undefined') return;
      if (window.fetch && window.fetch.__sfExtFetchWrapper) return;
      var nativeFetch = null;
      try {
        if (typeof window.fetch === 'function') nativeFetch = window.fetch.bind(window);
      } catch (e) {}
      if (!nativeFetch) {
        try {
          if (typeof fetch === 'function') nativeFetch = fetch;
        } catch (e) {}
      }
      var hasResources = false;
      try { hasResources = !!(RESOURCES && Object.keys(RESOURCES).length > 0); } catch (e) {}
      if (!nativeFetch && !hasResources) return;
      var wrapper = function (input, init) {
        try {
          var method = '';
          if (init && typeof init.method === 'string') method = init.method;
          else if (input && typeof input === 'object' && typeof input.method === 'string') method = input.method;
          var hasBody = !!(init && init.body !== undefined && init.body !== null);
          var methodAllows = !method || /^GET$/i.test(method) || /^HEAD$/i.test(method);
          if (methodAllows && !hasBody) {
            var urlText = fetchInputUrl(input);
            var hit = urlText ? resourceHitForFetchUrl(urlText) : null;
            if (hit) {
              var synthesized = responseForResourceHit(hit, nativeFetch, init);
              if (synthesized) return synthesized;
            }
          }
        } catch (e) {}
        if (nativeFetch) return nativeFetch.apply(window, arguments);
        return Promise.reject(new TypeError('Failed to fetch'));
      };
      wrapper.__sfExtFetchWrapper = true;
      window.fetch = wrapper;
    } catch (e) {}
  }
  installExtensionFetchWrapper();
  installMediaDevicesGetUserMediaPatch();
  var i18nMessages = {};
  try {
    var rawMessages = I18N_OPTS.messages && typeof I18N_OPTS.messages === 'object' ? I18N_OPTS.messages : {};
    Object.keys(rawMessages).forEach(function (key) {
      i18nMessages[String(key).toLowerCase()] = rawMessages[key];
    });
  } catch (e) {}
  function i18nEntryTemplate(entry) {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') {
      if (typeof entry.message === 'string') return entry.message;
      if (typeof entry.content === 'string') return entry.content;
      if (typeof entry.text === 'string') return entry.text;
    }
    return '';
  }
  function i18nPlaceholders(entry) {
    var map = {};
    if (entry && typeof entry === 'object' && entry.placeholders && typeof entry.placeholders === 'object') {
      Object.keys(entry.placeholders).forEach(function (name) {
        var def = entry.placeholders[name];
        var content = '';
        if (typeof def === 'string') content = def;
        else if (def && typeof def.content === 'string') content = def.content;
        else if (def && typeof def.message === 'string') content = def.message;
        else if (def && typeof def.text === 'string') content = def.text;
        map[String(name).toLowerCase()] = content;
      });
    }
    return map;
  }
  function escapeI18nSub(value, escapeLt) {
    var text = value === undefined || value === null ? '' : String(value);
    if (escapeLt === false) return text;
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function expandI18nTemplate(template, subs, escapeLt, placeholders, depth) {
    if (depth > 10) return '';
    var text = String(template);
    var out = '';
    var i = 0;
    while (i < text.length) {
      var ch = text.charAt(i);
      if (ch !== '$') {
        out += ch;
        i += 1;
        continue;
      }
      var next = text.charAt(i + 1);
      if (next === '$') {
        out += '$';
        i += 2;
        continue;
      }
      if (next >= '1' && next <= '9') {
        var subIndex = Number(next) - 1;
        out += subIndex >= 0 && subIndex < subs.length ? escapeI18nSub(subs[subIndex], escapeLt) : '';
        i += 2;
        continue;
      }
      if (/[A-Za-z_]/.test(next)) {
        var end = i + 1;
        while (end < text.length && /[A-Za-z0-9_]/.test(text.charAt(end))) end += 1;
        var placeholderName = text.slice(i + 1, end);
        var placeholderKey = String(placeholderName).toLowerCase();
        if (Object.prototype.hasOwnProperty.call(placeholders, placeholderKey)) {
          out += expandI18nTemplate(placeholders[placeholderKey], subs, escapeLt, placeholders, depth + 1);
          if (text.charAt(end) === '$') end += 1;
        } else {
          out += '$' + placeholderName;
        }
        i = end;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  }
  function i18nGetMessage(messageName, substitutions, escapeLt) {
    var escapeFlag = escapeLt;
    if (escapeFlag && typeof escapeFlag === 'object') escapeFlag = escapeFlag.escapeLt;
    if (substitutions && typeof substitutions === 'object' && !Array.isArray(substitutions) && escapeLt === undefined && Object.prototype.hasOwnProperty.call(substitutions, 'escapeLt')) {
      escapeFlag = substitutions.escapeLt;
      substitutions = undefined;
    }
    var rawName = messageName === undefined || messageName === null ? '' : String(messageName);
    var lower = rawName.toLowerCase();
    if (lower === '@@extension_id') return EXT_ID;
    if (lower === '@@ui_locale') return UI_LANGUAGE;
    if (lower === '@@bidi_dir') return 'ltr';
    if (lower === '@@bidi_dir_ltr') return 'ltr';
    if (lower === '@@bidi_dir_rtl') return 'rtl';
    if (lower === '@@bidi_reversed') return 'false';
    if (lower === '@@extension_name') return typeof MANIFEST.name === 'string' ? MANIFEST.name : '';
    var entry = i18nMessages[lower];
    if (entry === undefined) return '';
    var template = i18nEntryTemplate(entry);
    if (!template) return '';
    var subs = [];
    if (Array.isArray(substitutions)) {
      subs = substitutions.map(function (value) { return value === undefined || value === null ? '' : String(value); });
    } else if (substitutions !== undefined && substitutions !== null) {
      subs = [String(substitutions)];
    }
    return expandI18nTemplate(template, subs, escapeFlag, i18nPlaceholders(entry), 0);
  }
  function unwrapTabsResponse(raw) {
    if (raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'response')) return raw.response;
    return raw;
  }
  function makeTabsNamespace() {
    if (!PRIVILEGED) {
      return unsupportedApi(
        'chrome.tabs',
        ['captureVisibleTab', 'connect', 'create', 'detectLanguage', 'discard', 'duplicate', 'executeScript', 'get', 'getAll', 'getCurrent', 'getZoom', 'getZoomSettings', 'goBack', 'goForward', 'highlight', 'insertCSS', 'move', 'query', 'reload', 'remove', 'removeCSS', 'sendMessage', 'setZoom', 'setZoomSettings', 'update'],
        ['onActivated', 'onAttached', 'onCreated', 'onDetached', 'onHighlighted', 'onMoved', 'onReplaced', 'onRemoved', 'onUpdated', 'onZoomChange']
      );
    }
    var tabs = {
      query: function () {
        var split = takeCallback(arguments);
        var queryInfo = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        return withCallback(request('tabs', { op: 'query', queryInfo: queryInfo }), split.callback);
      },
      get: function () {
        var split = takeCallback(arguments);
        return withCallback(request('tabs', { op: 'get', tabId: split.args[0] }), split.callback);
      },
      getCurrent: function () {
        var split = takeCallback(arguments);
        return withCallback(request('tabs', { op: 'getCurrent' }), split.callback);
      },
      create: function () {
        var split = takeCallback(arguments);
        var createProperties = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        return withCallback(request('tabs', { op: 'create', createProperties: createProperties }), split.callback);
      },
      update: function () {
        var split = takeCallback(arguments);
        var tabId = null;
        var updateProperties = {};
        if (split.args[0] && typeof split.args[0] === 'object') {
          updateProperties = split.args[0];
          if (updateProperties.tabId !== undefined) tabId = updateProperties.tabId;
        } else {
          tabId = split.args[0];
          if (split.args[1] && typeof split.args[1] === 'object') updateProperties = split.args[1];
        }
        return withCallback(request('tabs', { op: 'update', tabId: tabId, updateProperties: updateProperties }), split.callback);
      },
      remove: function () {
        var split = takeCallback(arguments);
        var tabIds = split.args[0];
        return withCallback(
          request('tabs', { op: 'remove', tabIds: tabIds, tabId: tabIds }).then(function () { return undefined; }),
          split.callback
        );
      },
      sendMessage: function () {
        var split = takeCallback(arguments);
        var payload = { op: 'sendMessage', tabId: split.args[0], message: split.args[1] };
        if (split.args[2] && typeof split.args[2] === 'object') payload.options = split.args[2];
        return withCallback(request('tabs', payload).then(unwrapTabsResponse), split.callback);
      },
      getAll: function () {
        var split = takeCallback(arguments);
        return withCallback(request('tabs', { op: 'query', queryInfo: {} }), split.callback);
      },
      reload: function () {
        var split = takeCallback(arguments);
        var tabId = typeof split.args[0] === 'number' ? split.args[0] : undefined;
        var reloadProperties = split.args[1] && typeof split.args[1] === 'object' ? split.args[1] : (split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {});
        return withCallback(request('tabs', { op: 'reload', tabId: tabId, reloadProperties: reloadProperties }).then(function () { return undefined; }), split.callback);
      },
      discard: function () {
        var split = takeCallback(arguments);
        return withCallback(request('tabs', { op: 'discard', tabId: split.args[0] }), split.callback);
      },
      duplicate: function () {
        var split = takeCallback(arguments);
        return withCallback(request('tabs', { op: 'duplicate', tabId: split.args[0] }), split.callback);
      },
      highlight: function () {
        var split = takeCallback(arguments);
        var highlightInfo = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        return withCallback(request('tabs', { op: 'highlight', highlightInfo: highlightInfo }), split.callback);
      },
      move: function () {
        var split = takeCallback(arguments);
        var moveProperties = split.args[1] && typeof split.args[1] === 'object' ? split.args[1] : {};
        return withCallback(request('tabs', { op: 'move', tabIds: split.args[0], moveProperties: moveProperties }), split.callback);
      },
      executeScript: function () {
        var split = takeCallback(arguments);
        var tabId = typeof split.args[0] === 'number' ? split.args[0] : undefined;
        var details = split.args[1] && typeof split.args[1] === 'object' ? split.args[1] : (split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {});
        var target = {};
        if (tabId !== undefined) target.tabId = tabId;
        else if (details.tabId !== undefined) target.tabId = details.tabId;
        if (details.allFrames) target.allFrames = true;
        if (details.frameId !== undefined) target.frameIds = [details.frameId];
        var opts = { target: target };
        if (typeof details.file === 'string') opts.files = [details.file];
        else if (Array.isArray(details.files)) opts.files = details.files;
        if (typeof details.code === 'string') opts.code = details.code;
        if (typeof details.runAt === 'string') opts.runAt = details.runAt;
        return withCallback(
          request('scripting', { op: 'executeScript', options: opts }).then(function (rows) {
            if (!Array.isArray(rows)) return [];
            return rows.map(function (entry) {
              return entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'result') ? entry.result : entry;
            });
          }),
          split.callback
        );
      },
      insertCSS: function () {
        var split = takeCallback(arguments);
        var tabId = typeof split.args[0] === 'number' ? split.args[0] : undefined;
        var details = split.args[1] && typeof split.args[1] === 'object' ? split.args[1] : (split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {});
        var target = {};
        if (tabId !== undefined) target.tabId = tabId;
        else if (details.tabId !== undefined) target.tabId = details.tabId;
        if (details.allFrames) target.allFrames = true;
        if (details.frameId !== undefined) target.frameIds = [details.frameId];
        var opts = { target: target };
        if (typeof details.file === 'string') opts.files = [details.file];
        else if (Array.isArray(details.files)) opts.files = details.files;
        if (typeof details.code === 'string') opts.css = details.code;
        else if (typeof details.css === 'string') opts.css = details.css;
        return withCallback(request('scripting', { op: 'insertCSS', options: opts }).then(function () { return undefined; }), split.callback);
      },
      removeCSS: function () {
        var split = takeCallback(arguments);
        var tabId = typeof split.args[0] === 'number' ? split.args[0] : undefined;
        var details = split.args[1] && typeof split.args[1] === 'object' ? split.args[1] : (split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {});
        var target = {};
        if (tabId !== undefined) target.tabId = tabId;
        else if (details.tabId !== undefined) target.tabId = details.tabId;
        if (details.allFrames) target.allFrames = true;
        if (details.frameId !== undefined) target.frameIds = [details.frameId];
        var opts = { target: target };
        if (typeof details.file === 'string') opts.files = [details.file];
        else if (Array.isArray(details.files)) opts.files = details.files;
        if (typeof details.code === 'string') opts.css = details.code;
        else if (typeof details.css === 'string') opts.css = details.css;
        return withCallback(request('scripting', { op: 'removeCSS', options: opts }).then(function () { return undefined; }), split.callback);
      },
      onUpdated: listenerRegistry(tabsUpdatedListeners),
      onActivated: listenerRegistry(tabsActivatedListeners),
      onCreated: listenerRegistry(tabsCreatedListeners),
      onRemoved: listenerRegistry(tabsRemovedListeners),
      onHighlighted: listenerRegistry(tabsHighlightedListeners),
      onMoved: listenerRegistry(tabsMovedListeners),
      onAttached: listenerRegistry(tabsAttachedListeners),
      onDetached: listenerRegistry(tabsDetachedListeners),
      onReplaced: listenerRegistry(tabsReplacedListeners),
      onZoomChange: listenerRegistry(tabsZoomChangeListeners),
      detectLanguage: function () {
        var split = takeCallback(arguments);
        return withCallback(Promise.resolve(detectLanguageFromText(documentBodyText())), split.callback);
      }
    };
    ['captureVisibleTab', 'connect', 'detectLanguage', 'discard', 'duplicate', 'executeScript', 'getAll', 'getZoom', 'getZoomSettings', 'goBack', 'goForward', 'highlight', 'insertCSS', 'move', 'reload', 'removeCSS', 'setZoom', 'setZoomSettings'].forEach(function (method) {
      if (!(method in tabs)) {
        tabs[method] = (function (methodName) {
          return function () {
            var split = takeCallback(arguments);
            return dualReject('chrome.tabs.' + methodName, split.callback);
          };
        })(method);
      }
    });
    ['onAttached', 'onDetached', 'onMoved', 'onReplaced', 'onZoomChange'].forEach(function (eventName) {
      if (!(eventName in tabs)) tabs[eventName] = unsupportedEvent('chrome.tabs.' + eventName);
    });
    return tabs;
  }
  function makeActionNamespace() {
    if (!PRIVILEGED) {
      return unsupportedApi(
        'chrome.action',
        ['disable', 'enable', 'getPopup', 'getUserSettings', 'openPopup', 'setBadgeBackgroundColor', 'setBadgeText', 'setIcon', 'setPopup', 'setTitle'],
        ['onClicked']
      );
    }
    var titleCache = {};
    var popupCache = {};
    var badgeTextCache = {};
    var badgeColorCache = {};
    function cacheKey(details) {
      return details && details.tabId !== undefined && details.tabId !== null ? String(details.tabId) : '';
    }
    function forwardVoid(op, details, callback) {
      return withCallback(
        request('action', { op: op, details: details || {} }).then(function () { return undefined; }),
        callback
      );
    }
    function normalizeStringGetter(raw, cached, fields) {
      if (typeof raw === 'string') return raw;
      if (raw && typeof raw === 'object') {
        for (var i = 0; i < fields.length; i += 1) {
          if (typeof raw[fields[i]] === 'string') return raw[fields[i]];
        }
        if (typeof raw.value === 'string') return raw.value;
        if (raw.ok === true) return cached || '';
      }
      if (raw === undefined || raw === null) return cached || '';
      return raw;
    }
    function detailsArg(split) {
      return split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
    }
    var action = {
      onClicked: listenerRegistry(actionClickedListeners),
      setPopup: function () {
        var split = takeCallback(arguments);
        var details = detailsArg(split);
        popupCache[cacheKey(details)] = details.popup === undefined || details.popup === null ? '' : details.popup;
        return forwardVoid('setPopup', details, split.callback);
      },
      getPopup: function () {
        var split = takeCallback(arguments);
        var details = detailsArg(split);
        var cached = popupCache[cacheKey(details)] || '';
        return withCallback(
          request('action', { op: 'getPopup', details: details }).then(function (raw) { return normalizeStringGetter(raw, cached, ['popup']); }),
          split.callback
        );
      },
      setTitle: function () {
        var split = takeCallback(arguments);
        var details = detailsArg(split);
        titleCache[cacheKey(details)] = details.title === undefined || details.title === null ? '' : details.title;
        return forwardVoid('setTitle', details, split.callback);
      },
      getTitle: function () {
        var split = takeCallback(arguments);
        var details = detailsArg(split);
        var cached = titleCache[cacheKey(details)] || '';
        return withCallback(
          request('action', { op: 'getTitle', details: details }).then(function (raw) { return normalizeStringGetter(raw, cached, ['title']); }),
          split.callback
        );
      },
      setBadgeText: function () {
        var split = takeCallback(arguments);
        var details = detailsArg(split);
        badgeTextCache[cacheKey(details)] = details.text === undefined || details.text === null ? '' : details.text;
        return forwardVoid('setBadgeText', details, split.callback);
      },
      getBadgeText: function () {
        var split = takeCallback(arguments);
        var details = detailsArg(split);
        var cached = badgeTextCache[cacheKey(details)] || '';
        return withCallback(
          request('action', { op: 'getBadgeText', details: details }).then(function (raw) { return normalizeStringGetter(raw, cached, ['text', 'badgeText']); }),
          split.callback
        );
      },
      setBadgeBackgroundColor: function () {
        var split = takeCallback(arguments);
        var details = detailsArg(split);
        badgeColorCache[cacheKey(details)] = details.color;
        return forwardVoid('setBadgeBackgroundColor', details, split.callback);
      },
      getBadgeBackgroundColor: function () {
        var split = takeCallback(arguments);
        var details = detailsArg(split);
        var cached = badgeColorCache[cacheKey(details)];
        return withCallback(
          request('action', { op: 'getBadgeBackgroundColor', details: details }).then(function (raw) {
            if (typeof raw === 'string' || Array.isArray(raw)) return raw;
            if (raw && typeof raw === 'object') {
              if (Array.isArray(raw.color)) return raw.color;
              if (typeof raw.color === 'string') return raw.color;
              if (raw.ok === true) return cached;
            }
            return raw === undefined || raw === null ? cached : raw;
          }),
          split.callback
        );
      },
      setBadgeTextColor: function () {
        var split = takeCallback(arguments);
        return forwardVoid('setBadgeTextColor', detailsArg(split), split.callback);
      },
      getBadgeTextColor: function () {
        var split = takeCallback(arguments);
        return withCallback(request('action', { op: 'getBadgeTextColor', details: detailsArg(split) }), split.callback);
      },
      setIcon: function () {
        var split = takeCallback(arguments);
        return forwardVoid('setIcon', detailsArg(split), split.callback);
      },
      disable: function () {
        var split = takeCallback(arguments);
        var details = {};
        if (typeof split.args[0] === 'number') details = { tabId: split.args[0] };
        else if (split.args[0] && typeof split.args[0] === 'object') details = split.args[0];
        return forwardVoid('disable', details, split.callback);
      },
      enable: function () {
        var split = takeCallback(arguments);
        var details = {};
        if (typeof split.args[0] === 'number') details = { tabId: split.args[0] };
        else if (split.args[0] && typeof split.args[0] === 'object') details = split.args[0];
        return forwardVoid('enable', details, split.callback);
      },
      isEnabled: function () {
        var split = takeCallback(arguments);
        var details = {};
        if (typeof split.args[0] === 'number') details = { tabId: split.args[0] };
        else if (split.args[0] && typeof split.args[0] === 'object') details = split.args[0];
        return withCallback(
          request('action', { op: 'isEnabled', details: details }).then(function (raw) {
            if (typeof raw === 'boolean') return raw;
            if (raw && typeof raw === 'object' && typeof raw.enabled === 'boolean') return raw.enabled;
            if (raw && typeof raw === 'object' && raw.ok === true) return true;
            return raw;
          }),
          split.callback
        );
      },
      openPopup: function () {
        var split = takeCallback(arguments);
        return forwardVoid('openPopup', detailsArg(split), split.callback);
      },
      getUserSettings: function () {
        var split = takeCallback(arguments);
        return withCallback(request('action', { op: 'getUserSettings', details: {} }), split.callback);
      }
    };
    return action;
  }
  function makeAlarmsNamespace() {
    if (!PRIVILEGED) {
      return unsupportedApi('chrome.alarms', ['create', 'get', 'getAll', 'clear', 'clearAll'], ['onAlarm']);
    }
    return {
      create: function () {
        var split = takeCallback(arguments);
        var name = '';
        var alarmInfo = {};
        if (typeof split.args[0] === 'string') {
          name = split.args[0];
          if (split.args[1] && typeof split.args[1] === 'object') alarmInfo = split.args[1];
        } else if (split.args[0] && typeof split.args[0] === 'object') {
          alarmInfo = split.args[0];
          if (typeof alarmInfo.name === 'string') name = alarmInfo.name;
        }
        return withCallback(
          request('alarms', { op: 'create', name: name, alarmInfo: alarmInfo }).then(function () { return undefined; }),
          split.callback
        );
      },
      get: function () {
        var split = takeCallback(arguments);
        var name = typeof split.args[0] === 'string' ? split.args[0] : null;
        return withCallback(request('alarms', { op: 'get', name: name }), split.callback);
      },
      getAll: function () {
        var split = takeCallback(arguments);
        return withCallback(request('alarms', { op: 'getAll' }), split.callback);
      },
      clear: function () {
        var split = takeCallback(arguments);
        var name = typeof split.args[0] === 'string' ? split.args[0] : null;
        return withCallback(request('alarms', { op: 'clear', name: name }), split.callback);
      },
      clearAll: function () {
        var split = takeCallback(arguments);
        return withCallback(request('alarms', { op: 'clearAll' }), split.callback);
      },
      onAlarm: listenerRegistry(alarmListeners)
    };
  }
  function makePermissionsNamespace() {
    if (!PRIVILEGED) {
      return unsupportedApi('chrome.permissions', ['getAll', 'contains', 'request', 'remove'], ['onAdded', 'onRemoved']);
    }
    function normalizePermissionBool(value) {
      if (typeof value === 'boolean') return value;
      if (value && typeof value === 'object') {
        if (Object.prototype.hasOwnProperty.call(value, 'contains')) return !!value.contains;
        if (Object.prototype.hasOwnProperty.call(value, 'granted')) return !!value.granted;
        if (Object.prototype.hasOwnProperty.call(value, 'result')) return normalizePermissionBool(value.result);
      }
      return !!value;
    }
    function permissionDetails(split) {
      return split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
    }
    return {
      getAll: function () {
        var split = takeCallback(arguments);
        return withCallback(request('permissions', { op: 'getAll' }), split.callback);
      },
      contains: function () {
        var split = takeCallback(arguments);
        var details = permissionDetails(split);
        return withCallback(
          request('permissions', {
            op: 'contains',
            permissions: details.permissions,
            origins: details.origins,
            details: details
          }).then(
            function (value) { return normalizePermissionBool(value); },
            function () { return false; }
          ),
          split.callback
        );
      },
      request: function () {
        var split = takeCallback(arguments);
        var details = permissionDetails(split);
        return withCallback(
          request('permissions', {
            op: 'request',
            permissions: details.permissions,
            origins: details.origins,
            details: details
          }),
          split.callback
        );
      },
      remove: function () {
        var split = takeCallback(arguments);
        var details = permissionDetails(split);
        return withCallback(
          request('permissions', {
            op: 'remove',
            permissions: details.permissions,
            origins: details.origins,
            details: details
          }),
          split.callback
        );
      },
      onAdded: listenerRegistry(permissionsAddedListeners),
      onRemoved: listenerRegistry(permissionsRemovedListeners)
    };
  }
  function makeContextMenusNamespace() {
    if (!PRIVILEGED) {
      return unsupportedApi('chrome.contextMenus', ['create', 'update', 'remove', 'removeAll', 'getAll', 'refresh'], ['onClicked', 'onShown']);
    }
    var items = [];
    var seq = 0;
    function cloneItem(item) {
      try { return JSON.parse(JSON.stringify(item)); } catch (e) { return item; }
    }
    function findIndex(id) {
      for (var i = 0; i < items.length; i += 1) {
        if (String(items[i].id) === String(id)) return i;
      }
      return -1;
    }
    return {
      create: function () {
        var split = takeCallback(arguments);
        var props = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        var stored = {};
        Object.keys(props).forEach(function (key) { stored[key] = props[key]; });
        if (stored.id === undefined || stored.id === null || stored.id === '') {
          seq += 1;
          stored.id = '__sf_context_menu_' + seq;
        }
        var existing = findIndex(stored.id);
        if (existing >= 0) items[existing] = stored;
        else items.push(stored);
        request('context-menus', { op: 'create', createProperties: stored, id: stored.id }).catch(function () {});
        return withCallback(Promise.resolve(stored.id), split.callback);
      },
      update: function () {
        var split = takeCallback(arguments);
        var id = undefined;
        var props = {};
        if (split.args.length >= 2) {
          id = split.args[0];
          if (split.args[1] && typeof split.args[1] === 'object') props = split.args[1];
        } else if (split.args[0] && typeof split.args[0] === 'object') {
          props = split.args[0];
          id = props.id;
        }
        var idx = findIndex(id);
        if (idx >= 0) {
          Object.keys(props).forEach(function (key) { items[idx][key] = props[key]; });
        }
        if (id !== undefined && id !== null) {
          request('context-menus', { op: 'update', id: String(id), updateProperties: props }).catch(function () {});
        }
        return withCallback(Promise.resolve(undefined), split.callback);
      },
      remove: function () {
        var split = takeCallback(arguments);
        var idx = findIndex(split.args[0]);
        if (idx >= 0) items.splice(idx, 1);
        if (split.args[0] !== undefined && split.args[0] !== null) {
          request('context-menus', { op: 'remove', id: String(split.args[0]) }).catch(function () {});
        }
        return withCallback(Promise.resolve(undefined), split.callback);
      },
      removeAll: function () {
        var split = takeCallback(arguments);
        items.length = 0;
        request('context-menus', { op: 'removeAll' }).catch(function () {});
        return withCallback(Promise.resolve(undefined), split.callback);
      },
      getAll: function () {
        var split = takeCallback(arguments);
        return withCallback(Promise.resolve(items.map(cloneItem)), split.callback);
      },
      refresh: function () {
        var split = takeCallback(arguments);
        return withCallback(Promise.resolve(undefined), split.callback);
      },
      onClicked: listenerRegistry(contextMenuClickedListeners),
      onShown: listenerRegistry(contextMenuShownListeners)
    };
  }
  function makeCommandsNamespace() {
    if (!PRIVILEGED) {
      return unsupportedApi('chrome.commands', ['getAll', 'update'], ['onCommand']);
    }
    function manifestCommands() {
      var out = [];
      var cmds = MANIFEST && MANIFEST.commands && typeof MANIFEST.commands === 'object' ? MANIFEST.commands : null;
      if (Array.isArray(cmds)) {
        cmds.forEach(function (entry) {
          if (!entry || typeof entry !== 'object') return;
          var suggested = entry.suggested_key && typeof entry.suggested_key === 'object' ? entry.suggested_key : {};
          out.push({
            name: typeof entry.name === 'string' ? entry.name : '',
            description: typeof entry.description === 'string' ? entry.description : '',
            shortcut: typeof entry.shortcut === 'string' ? entry.shortcut : typeof suggested.default === 'string' ? suggested.default : ''
          });
        });
      } else if (cmds) {
        Object.keys(cmds).forEach(function (name) {
          var def = cmds[name] && typeof cmds[name] === 'object' ? cmds[name] : {};
          var suggested = def.suggested_key && typeof def.suggested_key === 'object' ? def.suggested_key : {};
          out.push({
            name: name,
            description: typeof def.description === 'string' ? def.description : '',
            shortcut: typeof suggested.default === 'string' ? suggested.default : typeof def.shortcut === 'string' ? def.shortcut : ''
          });
        });
      }
      var hasExecuteAction = false;
      out.forEach(function (entry) {
        if (entry.name === '_execute_action') hasExecuteAction = true;
      });
      if (!hasExecuteAction && MANIFEST && (MANIFEST.action || MANIFEST.browser_action || MANIFEST.page_action)) {
        out.push({ name: '_execute_action', description: '', shortcut: '' });
      }
      return out;
    }
    var commandsCache = null;
    function currentCommands() {
      if (!commandsCache) commandsCache = manifestCommands();
      return commandsCache;
    }
    function cloneCommands(list) {
      try { return JSON.parse(JSON.stringify(list)); } catch (e) { return list.slice(); }
    }
    return {
      getAll: function () {
        var split = takeCallback(arguments);
        return withCallback(Promise.resolve(cloneCommands(currentCommands())), split.callback);
      },
      update: function () {
        var split = takeCallback(arguments);
        var update = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        if (typeof update.name === 'string' && update.name) {
          var list = currentCommands();
          var found = null;
          list.forEach(function (entry) {
            if (entry.name === update.name) found = entry;
          });
          if (!found) {
            found = { name: update.name, description: '', shortcut: '' };
            list.push(found);
          }
          if (Object.prototype.hasOwnProperty.call(update, 'shortcut')) found.shortcut = update.shortcut;
          if (Object.prototype.hasOwnProperty.call(update, 'description')) found.description = update.description;
        }
        return withCallback(Promise.resolve(undefined), split.callback);
      },
      reset: function () {
        var split = takeCallback(arguments);
        var fresh = manifestCommands();
        var resetName = typeof split.args[0] === 'string' ? split.args[0] : null;
        if (!resetName) {
          commandsCache = fresh;
        } else {
          var freshEntry = null;
          fresh.forEach(function (entry) {
            if (entry.name === resetName) freshEntry = entry;
          });
          currentCommands().forEach(function (entry) {
            if (entry.name === resetName && freshEntry) {
              entry.shortcut = freshEntry.shortcut;
              entry.description = freshEntry.description;
            }
          });
        }
        return withCallback(Promise.resolve(undefined), split.callback);
      },
      onCommand: listenerRegistry(commandListeners)
    };
  }
  function makeNotificationsNamespace() {
    if (!PRIVILEGED) {
      return unsupportedApi('chrome.notifications', ['create', 'update', 'clear', 'getAll', 'getPermissionLevel'], ['onClicked', 'onClosed', 'onButtonClicked', 'onShowSettings']);
    }
    var seq = 0;
    return {
      create: function () {
        var split = takeCallback(arguments);
        var id = null;
        var options = {};
        if (typeof split.args[0] === 'string') {
          id = split.args[0];
          if (split.args[1] && typeof split.args[1] === 'object') options = split.args[1];
        } else if (split.args[0] && typeof split.args[0] === 'object') {
          options = split.args[0];
        }
        if (!id) {
          seq += 1;
          id = '__sf_notification_' + seq;
        }
        return withCallback(
          request('notifications', { op: 'create', notificationId: id, id: id, options: options }).then(
            function (res) { return typeof res === 'string' && res ? res : id; },
            function () { return id; }
          ),
          split.callback
        );
      },
      update: function () {
        var split = takeCallback(arguments);
        var id = typeof split.args[0] === 'string' ? split.args[0] : '';
        var options = split.args[1] && typeof split.args[1] === 'object' ? split.args[1] : {};
        return withCallback(
          request('notifications', { op: 'update', notificationId: id, id: id, options: options }).then(
            function (res) { return !!res; },
            function () { return true; }
          ),
          split.callback
        );
      },
      clear: function () {
        var split = takeCallback(arguments);
        var id = typeof split.args[0] === 'string' ? split.args[0] : '';
        return withCallback(
          request('notifications', { op: 'clear', notificationId: id, id: id }).then(
            function (res) { return !!res; },
            function () { return true; }
          ),
          split.callback
        );
      },
      getAll: function () {
        var split = takeCallback(arguments);
        return withCallback(
          request('notifications', { op: 'getAll' }).then(
            function (res) { return res && typeof res === 'object' ? res : {}; },
            function () { return {}; }
          ),
          split.callback
        );
      },
      getPermissionLevel: function () {
        var split = takeCallback(arguments);
        return withCallback(
          request('notifications', { op: 'getPermissionLevel' }).then(
            function (res) { return typeof res === 'string' ? res : 'granted'; },
            function () { return 'granted'; }
          ),
          split.callback
        );
      },
      onClicked: listenerRegistry(notificationClickedListeners),
      onClosed: listenerRegistry(notificationClosedListeners),
      onButtonClicked: listenerRegistry(notificationButtonClickedListeners),
      onShowSettings: listenerRegistry(notificationShowSettingsListeners)
    };
  }
  function makeScriptingNamespace() {
    if (!PRIVILEGED) {
      return unsupportedApi(
        'chrome.scripting',
        [
          'executeScript',
          'getRegisteredContentScripts',
          'insertCSS',
          'registerContentScripts',
          'removeCSS',
          'unregisterContentScripts',
          'updateContentScripts'
        ],
        []
      );
    }
    return {
      executeScript: function () {
        var split = takeCallback(arguments);
        var raw = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        var options = {};
        Object.keys(raw).forEach(function (k) {
          if (k !== 'func') options[k] = raw[k];
        });
        if (typeof raw.func === 'function') {
          var src = String(raw.func);
          if (src.indexOf('[native code]') >= 0) {
            return withCallback(Promise.reject(new TypeError('scripting.executeScript func cannot be native code')), split.callback);
          }
          options.funcSource = src;
          if (raw.args !== undefined) {
            if (!Array.isArray(raw.args)) {
              return withCallback(Promise.reject(new TypeError('scripting.executeScript args must be an array')), split.callback);
            }
            for (var i = 0; i < raw.args.length; i += 1) {
              if (raw.args[i] === undefined || typeof raw.args[i] === 'function' || typeof raw.args[i] === 'symbol' || typeof raw.args[i] === 'bigint') {
                return withCallback(Promise.reject(new TypeError('scripting.executeScript args must be JSON-serializable')), split.callback);
              }
            }
            try {
              options.args = JSON.parse(JSON.stringify(raw.args));
            } catch (e) {
              return withCallback(Promise.reject(new TypeError('scripting.executeScript args must be JSON-serializable')), split.callback);
            }
          }
        }
        return withCallback(request('scripting', { op: 'executeScript', options: options }), split.callback);
      },
      insertCSS: function () {
        var split = takeCallback(arguments);
        var options = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        return withCallback(request('scripting', { op: 'insertCSS', options: options }).then(function () { return undefined; }), split.callback);
      },
      removeCSS: function () {
        var split = takeCallback(arguments);
        var options = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        return withCallback(request('scripting', { op: 'removeCSS', options: options }).then(function () { return undefined; }), split.callback);
      },
      registerContentScripts: function () {
        var split = takeCallback(arguments);
        var scripts = Array.isArray(split.args[0]) ? split.args[0] : [];
        return withCallback(request('scripting', { op: 'registerContentScripts', scripts: scripts }).then(function () { return undefined; }), split.callback);
      },
      unregisterContentScripts: function () {
        var split = takeCallback(arguments);
        var filter = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        return withCallback(request('scripting', { op: 'unregisterContentScripts', ids: filter.ids }).then(function () { return undefined; }), split.callback);
      },
      updateContentScripts: function () {
        var split = takeCallback(arguments);
        var scripts = Array.isArray(split.args[0]) ? split.args[0] : [];
        return withCallback(request('scripting', { op: 'updateContentScripts', scripts: scripts }).then(function () { return undefined; }), split.callback);
      },
      getRegisteredContentScripts: function () {
        var split = takeCallback(arguments);
        var filter = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        return withCallback(request('scripting', { op: 'getRegisteredContentScripts', ids: filter.ids }), split.callback);
      }
    };
  }
  function streamTracksOf(stream, getter) {
    try {
      if (stream && typeof stream[getter] === 'function') {
        var tracks = stream[getter]();
        if (tracks && typeof tracks.length === 'number') return Array.prototype.slice.call(tracks);
      }
    } catch (e) {}
    return [];
  }
  function captureStreamOfElement(el, fps) {
    if (!el || typeof el.captureStream !== 'function') return null;
    var stream = null;
    try {
      stream = el.captureStream(fps);
    } catch (e) {
      stream = null;
    }
    if (!stream) {
      try {
        stream = el.captureStream();
      } catch (e) {
        stream = null;
      }
    }
    return stream || null;
  }
  function buildLocalTabStream(opts) {
    var options = opts && typeof opts === 'object' ? opts : {};
    var wantAudio = !!options.audio;
    var fps = typeof options.fps === 'number' && isFinite(options.fps) && options.fps > 0 ? options.fps : 30;
    var videos = [];
    var canvases = [];
    var audios = [];
    try {
      videos = document.querySelectorAll('video') || [];
    } catch (e) {}
    try {
      canvases = document.querySelectorAll('canvas') || [];
    } catch (e) {}
    try {
      audios = document.querySelectorAll('audio') || [];
    } catch (e) {}
    var firstVideo = null;
    var firstCanvas = null;
    try {
      if (videos && videos.length) firstVideo = videos[0];
    } catch (e) {}
    try {
      if (canvases && canvases.length) firstCanvas = canvases[0];
    } catch (e) {}
    var videoStream = null;
    var i = 0;
    try {
      for (i = 0; i < videos.length; i += 1) {
        videoStream = captureStreamOfElement(videos[i], fps);
        if (videoStream) break;
      }
    } catch (e) {
      videoStream = null;
    }
    if (!videoStream) {
      try {
        for (i = 0; i < canvases.length; i += 1) {
          videoStream = captureStreamOfElement(canvases[i], fps);
          if (videoStream) break;
        }
      } catch (e) {
        videoStream = null;
      }
    }
    if (!videoStream) {
      // Synthetic canvas fallback: pump the first video/canvas (or a dark
      // fill) into a fresh canvas and capture that.
      var width = 1280;
      var height = 720;
      var dimSource = firstVideo || firstCanvas;
      try {
        if (dimSource) {
          var dw = dimSource.videoWidth || dimSource.width;
          var dh = dimSource.videoHeight || dimSource.height;
          if (typeof dw === 'number' && dw > 0) width = dw;
          if (typeof dh === 'number' && dh > 0) height = dh;
        }
      } catch (e) {}
      var syntheticCanvas = null;
      var syntheticCtx = null;
      try {
        syntheticCanvas = document.createElement('canvas');
      } catch (e) {}
      if (syntheticCanvas) {
        try {
          syntheticCanvas.width = width;
          syntheticCanvas.height = height;
        } catch (e) {}
        try {
          syntheticCtx = syntheticCanvas.getContext('2d');
        } catch (e) {
          syntheticCtx = null;
        }
      }
      if (syntheticCanvas && typeof syntheticCanvas.captureStream === 'function') {
        var drawSource = firstVideo || firstCanvas;
        var intervalId = null;
        function pumpSyntheticCanvas() {
          if (!syntheticCtx) return;
          try {
            if (drawSource && typeof syntheticCtx.drawImage === 'function') {
              syntheticCtx.drawImage(drawSource, 0, 0, width, height);
              return;
            }
          } catch (e) {}
          try {
            if (typeof syntheticCtx.fillRect === 'function') {
              syntheticCtx.fillStyle = '#111111';
              syntheticCtx.fillRect(0, 0, width, height);
            }
          } catch (e) {}
        }
        try {
          videoStream = captureStreamOfElement(syntheticCanvas, fps);
        } catch (e) {
          videoStream = null;
        }
        if (videoStream) {
          pumpSyntheticCanvas();
          try {
            intervalId = setInterval(pumpSyntheticCanvas, Math.max(16, Math.floor(1000 / fps)));
          } catch (e) {
            intervalId = null;
          }
          try {
            if (intervalId && typeof intervalId.unref === 'function') intervalId.unref();
          } catch (e) {}
          try {
            var syntheticTracks = streamTracksOf(videoStream, 'getVideoTracks');
            var allTracks = streamTracksOf(videoStream, 'getTracks');
            var trackList = syntheticTracks.concat(allTracks);
            for (var t = 0; t < trackList.length; t += 1) {
              var track = trackList[t];
              try {
                if (track && typeof track.addEventListener === 'function') {
                  track.addEventListener('ended', function () {
                    if (intervalId !== null) {
                      try {
                        clearInterval(intervalId);
                      } catch (e) {}
                      intervalId = null;
                    }
                  });
                }
              } catch (e) {}
            }
          } catch (e) {}
        }
      }
    }
    if (!videoStream) throw new Error('No capturable media in this tab');
    if (!wantAudio) return videoStream;
    var audioElement = null;
    try {
      if (firstVideo) audioElement = firstVideo;
      else if (videos && videos.length) audioElement = videos[0];
      else if (audios && audios.length) audioElement = audios[0];
    } catch (e) {}
    var audioTracks = [];
    var audioViaContext = false;
    if (audioElement) {
      try {
        var AudioCtor = null;
        try {
          if (typeof window !== 'undefined' && window) AudioCtor = window.AudioContext || window.webkitAudioContext || null;
        } catch (e) {}
        if (!AudioCtor && typeof AudioContext !== 'undefined') AudioCtor = AudioContext;
        if (!AudioCtor && typeof webkitAudioContext !== 'undefined') AudioCtor = webkitAudioContext;
        if (typeof AudioCtor === 'function') {
          var audioCtx = null;
          try {
            audioCtx = new AudioCtor();
          } catch (e) {
            audioCtx = null;
          }
          if (audioCtx && typeof audioCtx.createMediaElementSource === 'function' && typeof audioCtx.createMediaStreamDestination === 'function') {
            var sourceNode = null;
            try {
              sourceNode = audioCtx.createMediaElementSource(audioElement);
            } catch (e) {
              sourceNode = null;
            }
            if (sourceNode && typeof sourceNode.connect === 'function') {
              var destination = null;
              try {
                destination = audioCtx.createMediaStreamDestination();
              } catch (e) {
                destination = null;
              }
              if (destination) {
                try {
                  sourceNode.connect(destination.destination);
                } catch (e) {}
                audioTracks = streamTracksOf(destination.stream, 'getAudioTracks');
                if (audioTracks.length) audioViaContext = true;
              }
            }
          }
        }
      } catch (e) {
        audioTracks = [];
        audioViaContext = false;
      }
    }
    if (!audioViaContext) {
      // Fall back to the element stream's own audio tracks: the source
      // stream already carries them when captureStream produced any.
      try {
        audioTracks = streamTracksOf(videoStream, 'getAudioTracks');
      } catch (e) {
        audioTracks = [];
      }
      return videoStream;
    }
    var existingAudio = streamTracksOf(videoStream, 'getAudioTracks');
    var alreadyPresent = true;
    for (var a = 0; a < audioTracks.length; a += 1) {
      if (existingAudio.indexOf(audioTracks[a]) === -1) {
        alreadyPresent = false;
        break;
      }
    }
    if (alreadyPresent) return videoStream;
    var videoTracks = streamTracksOf(videoStream, 'getVideoTracks');
    var combinedTracks = videoTracks.concat(audioTracks);
    var MediaStreamCtor = null;
    try {
      if (typeof MediaStream !== 'undefined') MediaStreamCtor = MediaStream;
    } catch (e) {}
    if (!MediaStreamCtor) {
      try {
        if (typeof window !== 'undefined' && window) MediaStreamCtor = window.MediaStream || null;
      } catch (e) {}
    }
    if (typeof MediaStreamCtor === 'function') {
      try {
        var combinedStream = new MediaStreamCtor(combinedTracks);
        if (combinedStream) return combinedStream;
      } catch (e) {}
    }
    try {
      if (typeof videoStream.addTrack === 'function') {
        for (var b = 0; b < audioTracks.length; b += 1) {
          try {
            videoStream.addTrack(audioTracks[b]);
          } catch (e) {}
        }
        return videoStream;
      }
    } catch (e) {}
    return videoStream;
  }
  function normalizeStreamIdValue(value) {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') {
      if (typeof value.streamId === 'string') return value.streamId;
      if (typeof value.mediaStreamId === 'string') return value.mediaStreamId;
      if (typeof value.id === 'string') return value.id;
      if (typeof value.id === 'number') return String(value.id);
    }
    if (value === undefined || value === null) return '';
    return value;
  }
  function describeMediaStreamViaHost(streamId) {
    return request('mediaStream-describe', { streamId: streamId }).then(function (value) {
      if (!value || typeof value !== 'object') return null;
      var kind = typeof value.kind === 'string' ? value.kind : typeof value.type === 'string' ? value.type : null;
      if (!kind) return null;
      return { kind: kind, tabId: value.tabId };
    });
  }
  function extractChromeMediaSourceId(constraints) {
    function pickString(value) {
      if (typeof value === 'string' && value) return value;
      if (typeof value === 'number' && isFinite(value)) return String(value);
      return null;
    }
    try {
      if (!constraints || typeof constraints !== 'object') return null;
      var video = constraints.video;
      var picked = null;
      if (video && typeof video === 'object') {
        if (video.mandatory) picked = pickString(video.mandatory.chromeMediaSourceId);
        if (!picked) picked = pickString(video.chromeMediaSourceId);
      }
      if (!picked) picked = pickString(constraints.chromeMediaSourceId);
      if (!picked && video && typeof video === 'object') picked = pickString(video.mediaSource);
      return picked;
    } catch (e) {
      return null;
    }
  }
  function installMediaDevicesGetUserMediaPatch() {
    try {
      var md = null;
      try {
        if (typeof navigator !== 'undefined' && navigator) md = navigator.mediaDevices;
      } catch (e) {}
      if (!md) {
        try {
          if (typeof window !== 'undefined' && window && window.navigator) md = window.navigator.mediaDevices;
        } catch (e) {}
      }
      if (!md || typeof md.getUserMedia !== 'function') return;
      var alreadyPatched = false;
      try {
        alreadyPatched = !!md.__sfMediaPatched;
      } catch (e) {}
      if (alreadyPatched) return;
      var origGetUserMedia = md.getUserMedia.bind(md);
      try {
        md.__sfMediaPatched = true;
      } catch (e) {}
      md.getUserMedia = function (constraints) {
        var streamId = null;
        try {
          streamId = extractChromeMediaSourceId(constraints);
        } catch (e) {
          streamId = null;
        }
        if (streamId) {
          return describeMediaStreamViaHost(streamId).then(
            function (desc) {
              try {
                if (desc && desc.kind === 'screen' && typeof md.getDisplayMedia === 'function') {
                  return md.getDisplayMedia({ video: true, audio: !!(constraints && constraints.audio) });
                }
              } catch (e) {}
              return buildLocalTabStream({ audio: !!(constraints && constraints.audio), fps: 30 });
            },
            function (err) {
              try {
                return buildLocalTabStream({ audio: !!(constraints && constraints.audio), fps: 30 });
              } catch (e) {
                throw err;
              }
            }
          );
        }
        return origGetUserMedia(constraints);
      };
    } catch (e) {}
  }
  function makeTabCaptureNamespace() {
    return {
      getMediaStreamId: function () {
        var split = takeCallback(arguments);
        var tabId = undefined;
        try {
          if (split.args[0] && typeof split.args[0] === 'object') {
            if (split.args[0].tabId !== undefined) tabId = split.args[0].tabId;
          } else if (typeof split.args[0] === 'number') {
            tabId = split.args[0];
          }
        } catch (e) {}
        return withCallback(
          request('tabCapture-getMediaStreamId', { tabId: tabId }).then(function (value) {
            return normalizeStreamIdValue(value);
          }),
          split.callback
        );
      },
      capture: function () {
        var split = takeCallback(arguments);
        var options = split.args[0] && typeof split.args[0] === 'object' ? split.args[0] : {};
        var promise = null;
        try {
          // Content-realm capture always captures THIS document; capturing
          // another tab goes through host media transfer, not this path.
          var fps = 30;
          try {
            var rawFps = (options.video && options.video.frameRate) || options.fps || 30;
            if (typeof rawFps === 'number' && isFinite(rawFps) && rawFps > 0) fps = rawFps;
            else if (rawFps && typeof rawFps === 'object' && typeof rawFps.ideal === 'number' && rawFps.ideal > 0) fps = rawFps.ideal;
          } catch (e) {}
          var stream = buildLocalTabStream({ audio: options.audio !== false, fps: fps });
          promise = Promise.resolve(stream);
        } catch (e) {
          promise = Promise.reject(e instanceof Error ? e : toError(e));
        }
        return withCallback(promise, split.callback);
      },
      getCapturedTabs: function () {
        var split = takeCallback(arguments);
        return withCallback(Promise.resolve([]), split.callback);
      },
      onStatusChanged: listenerRegistry([])
    };
  }
  function makeDesktopCaptureNamespace() {
    return {
      chooseDesktopMedia: function () {
        var split = takeCallback(arguments);
        var sources = [];
        try {
          if (Array.isArray(split.args[0])) sources = split.args[0];
          else if (typeof split.args[0] === 'string') sources = [split.args[0]];
        } catch (e) {}
        var tabId = null;
        try {
          for (var i = 1; i < split.args.length; i += 1) {
            var extra = split.args[i];
            if (typeof extra === 'number') tabId = extra;
            else if (extra && typeof extra === 'object' && extra.tabId !== undefined && extra.tabId !== null) tabId = extra.tabId;
          }
        } catch (e) {}
        return withCallback(
          request('desktopCapture-choose', { sources: sources, tabId: tabId }).then(function (value) {
            var streamId = normalizeStreamIdValue(value);
            return streamId || '';
          }),
          split.callback
        );
      },
      getMediaStreamId: function () {
        var split = takeCallback(arguments);
        var types = undefined;
        try {
          var first = split.args[0];
          if (Array.isArray(first)) types = first;
          else if (first && typeof first === 'object') types = first.types !== undefined ? first.types : first.sources;
          else if (typeof first === 'string') types = [first];
        } catch (e) {}
        return withCallback(
          request('desktopCapture-getMediaStreamId', { types: types }).then(function (value) {
            var chosenId = normalizeStreamIdValue(value);
            return chosenId || '';
          }),
          split.callback
        );
      },
      cancelChooseDesktopMedia: function () {}
    };
  }
  var runtimeObject = {
    id: EXT_ID,
    lastError: undefined,
    getManifest: function () {
      return cloneManifestValue(MANIFEST);
    },
    getURL: getExtensionURL,
    getBackgroundPage: function () {
      var split = takeCallback(arguments);
      return withCallback(Promise.resolve(null), split.callback);
    },
    sendMessage: function () {
      var split = takeCallback(arguments);
      if (typeof split.args[0] === 'string' && split.args.length >= 2) {
        return withCallback(
          request('runtime-message', { targetExtId: split.args[0], extensionId: split.args[0], message: split.args[1], options: split.args[2] }),
          split.callback
        );
      }
      return withCallback(request('runtime-message', split.args[0]), split.callback);
    },
    onMessage: listenerRegistry(listeners),
    onMessageExternal: listenerRegistry(externalMessageListeners),
    connect: connectPort,
    connectNative: connectNativePort,
    sendNativeMessage: sendNativeMessage,
    onConnect: runtimeOnConnect,
    onConnectExternal: runtimeOnConnect,
    openOptionsPage: function () {
      var split = takeCallback(arguments);
      return withCallback(
        request('open-options-page', {}).then(function () { return undefined; }),
        split.callback
      );
    }
  };
  runtimeRef = runtimeObject;
  var actionNs = makeActionNamespace();
  var managedArea = {
    get: function (keys, callback) {
      var cb = typeof callback === 'function' ? callback : typeof keys === 'function' ? keys : null;
      var k = typeof keys === 'function' ? null : keys === undefined ? null : keys;
      return withCallback(request('storage', { area: 'managed', op: 'get', key: k, keys: k }).then(function (r) { return r && typeof r === 'object' ? r : {}; }, function () { return {}; }), cb);
    },
    getBytesInUse: function () {
      var split = takeCallback(arguments);
      return withCallback(Promise.resolve(0), split.callback);
    },
    set: function () { var s = takeCallback(arguments); return withCallback(Promise.reject(new Error('storage.managed is read-only')), s.callback); },
    remove: function () { var s = takeCallback(arguments); return withCallback(Promise.reject(new Error('storage.managed is read-only')), s.callback); },
    clear: function () { var s = takeCallback(arguments); return withCallback(Promise.reject(new Error('storage.managed is read-only')), s.callback); },
    onChanged: listenerRegistry([])
  };
  var chromeObject = {
    runtime: runtimeObject,
    extension: {
      id: EXT_ID,
      getURL: getExtensionURL,
      inIncognitoContext: false,
      sendMessage: runtimeObject.sendMessage,
      onMessage: runtimeObject.onMessage,
      getBackgroundPage: function () { return null; },
      getViews: function () { return []; },
      isAllowedIncognitoAccess: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve(false), s.callback); },
      isAllowedFileSchemeAccess: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve(false), s.callback); }
    },
    storage: {
      local: storageArea('local'),
      session: storageArea('session'),
      sync: storageArea('sync'),
      managed: managedArea,
      onChanged: listenerRegistry(storageTopListeners)
    },
    i18n: {
      getMessage: function (messageName, substitutions, escapeLt) {
        return i18nGetMessage(messageName, substitutions, escapeLt);
      },
      getUILanguage: function () {
        return UI_LANGUAGE;
      },
      getAcceptLanguages: function () {
        var split = takeCallback(arguments);
        return withCallback(Promise.resolve([UI_LANGUAGE]), split.callback);
      },
      detectLanguage: function () {
        var split = takeCallback(arguments);
        var text = typeof split.args[0] === 'string' ? split.args[0] : documentBodyText();
        return withCallback(Promise.resolve(detectLanguageFromText(text)), split.callback);
      }
    },
    action: actionNs,
    scripting: makeScriptingNamespace(),
    tabs: makeTabsNamespace(),
    alarms: makeAlarmsNamespace(),
    permissions: makePermissionsNamespace(),
    contextMenus: makeContextMenusNamespace(),
    commands: makeCommandsNamespace(),
    notifications: makeNotificationsNamespace(),
    tabCapture: makeTabCaptureNamespace(),
    desktopCapture: makeDesktopCaptureNamespace(),
    nativeMessaging: { connectNative: connectNativePort, sendNativeMessage: sendNativeMessage }
  };
  if (PRIVILEGED) {
    chromeObject.browserAction = actionNs;
    chromeObject.pageAction = actionNs;
    chromeObject.windows = {
      WINDOW_ID_NONE: -1,
      WINDOW_ID_CURRENT: -2,
      getAll: function () { var s = takeCallback(arguments); return withCallback(request('windows', { op: 'getAll', queryOptions: s.args[0] || {} }), s.callback); },
      get: function () { var s = takeCallback(arguments); return withCallback(request('windows', { op: 'get', windowId: s.args[0], getInfo: s.args[1] || {} }), s.callback); },
      getCurrent: function () { var s = takeCallback(arguments); return withCallback(request('windows', { op: 'getCurrent', getInfo: s.args[0] || {} }), s.callback); },
      getLastFocused: function () { var s = takeCallback(arguments); return withCallback(request('windows', { op: 'getLastFocused', getInfo: s.args[0] || {} }), s.callback); },
      create: function () { var s = takeCallback(arguments); return withCallback(request('windows', { op: 'create', createData: s.args[0] || {} }), s.callback); },
      update: function () { var s = takeCallback(arguments); return withCallback(request('windows', { op: 'update', windowId: s.args[0], updateInfo: s.args[1] || {} }), s.callback); },
      remove: function () { var s = takeCallback(arguments); return withCallback(request('windows', { op: 'remove', windowId: s.args[0] }).then(function () { return undefined; }), s.callback); },
      onCreated: listenerRegistry([]),
      onRemoved: listenerRegistry([]),
      onFocusChanged: listenerRegistry([])
    };
    chromeObject.cookies = {
      get: function () { var s = takeCallback(arguments); return withCallback(request('cookies', { op: 'get', details: s.args[0] || {} }), s.callback); },
      getAll: function () { var s = takeCallback(arguments); return withCallback(request('cookies', { op: 'getAll', details: s.args[0] || {} }), s.callback); },
      set: function () { var s = takeCallback(arguments); return withCallback(request('cookies', { op: 'set', details: s.args[0] || {} }), s.callback); },
      remove: function () { var s = takeCallback(arguments); return withCallback(request('cookies', { op: 'remove', details: s.args[0] || {} }), s.callback); },
      getAllCookieStores: function () { var s = takeCallback(arguments); return withCallback(request('cookies', { op: 'getAllCookieStores' }), s.callback); },
      onChanged: listenerRegistry([])
    };
    chromeObject.downloads = {
      download: function () { var s = takeCallback(arguments); return withCallback(request('downloads', { op: 'download', options: s.args[0] || {} }), s.callback); },
      search: function () { var s = takeCallback(arguments); return withCallback(request('downloads', { op: 'search', query: s.args[0] || {} }), s.callback); },
      cancel: function () { var s = takeCallback(arguments); return withCallback(request('downloads', { op: 'cancel', id: s.args[0] }).then(function () { return undefined; }), s.callback); },
      pause: function () { var s = takeCallback(arguments); return withCallback(request('downloads', { op: 'pause', id: s.args[0] }).then(function () { return undefined; }), s.callback); },
      resume: function () { var s = takeCallback(arguments); return withCallback(request('downloads', { op: 'resume', id: s.args[0] }).then(function () { return undefined; }), s.callback); },
      erase: function () { var s = takeCallback(arguments); return withCallback(request('downloads', { op: 'erase', query: s.args[0] || {} }), s.callback); },
      onCreated: listenerRegistry([]),
      onChanged: listenerRegistry([]),
      onErased: listenerRegistry([])
    };
    chromeObject.history = {
      search: function () { var s = takeCallback(arguments); return withCallback(request('history', { op: 'search', query: s.args[0] || {} }), s.callback); },
      getVisits: function () { var s = takeCallback(arguments); return withCallback(request('history', { op: 'getVisits', details: s.args[0] || {} }), s.callback); },
      addUrl: function () { var s = takeCallback(arguments); return withCallback(request('history', { op: 'addUrl', details: s.args[0] || {} }).then(function () { return undefined; }), s.callback); },
      deleteUrl: function () { var s = takeCallback(arguments); return withCallback(request('history', { op: 'deleteUrl', details: s.args[0] || {} }).then(function () { return undefined; }), s.callback); },
      deleteRange: function () { var s = takeCallback(arguments); return withCallback(request('history', { op: 'deleteRange', details: s.args[0] || {} }).then(function () { return undefined; }), s.callback); },
      onVisited: listenerRegistry([]),
      onVisitRemoved: listenerRegistry([])
    };
    chromeObject.bookmarks = {
      getTree: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'getTree' }), s.callback); },
      get: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'get', id: s.args[0], ids: s.args[0] }), s.callback); },
      getRecent: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'getRecent', n: s.args[0] }), s.callback); },
      getSubTree: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'getSubTree', id: s.args[0] }), s.callback); },
      getChildren: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'getChildren', id: s.args[0] }), s.callback); },
      search: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'search', query: s.args[0] }), s.callback); },
      create: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'create', details: s.args[0] || {} }), s.callback); },
      update: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'update', id: s.args[0], changes: s.args[1] || {} }), s.callback); },
      move: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'move', id: s.args[0], destination: s.args[1] || {} }), s.callback); },
      remove: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'remove', id: s.args[0] }).then(function () { return undefined; }), s.callback); },
      removeTree: function () { var s = takeCallback(arguments); return withCallback(request('bookmarks', { op: 'removeTree', id: s.args[0] }).then(function () { return undefined; }), s.callback); },
      onCreated: listenerRegistry([]),
      onChanged: listenerRegistry([]),
      onRemoved: listenerRegistry([]),
      onMoved: listenerRegistry([])
    };
    chromeObject.declarativeNetRequest = {
      ResourceType: { MAIN_FRAME: 'main_frame', SUB_FRAME: 'sub_frame', STYLESHEET: 'stylesheet', SCRIPT: 'script', IMAGE: 'image', FONT: 'font', OBJECT: 'object', XMLHTTPREQUEST: 'xmlhttprequest', PING: 'ping', MEDIA: 'media', WEBSOCKET: 'websocket', OTHER: 'other' },
      RuleActionType: { BLOCK: 'block', REDIRECT: 'redirect', ALLOW: 'allow', UPGRADE_SCHEME: 'upgradeScheme', MODIFY_HEADERS: 'modifyHeaders', ALLOW_ALL_REQUESTS: 'allowAllRequests' },
      HeaderOperation: { APPEND: 'append', SET: 'set', REMOVE: 'remove' },
      updateDynamicRules: function () { var s = takeCallback(arguments); var o = s.args[0] || {}; return withCallback(request('declarative-net-request', { op: 'updateDynamicRules', options: o, addRules: o.addRules, removeRuleIds: o.removeRuleIds }).then(function () { return undefined; }), s.callback); },
      updateSessionRules: function () { var s = takeCallback(arguments); var o = s.args[0] || {}; return withCallback(request('declarative-net-request', { op: 'updateSessionRules', options: o, addRules: o.addRules, removeRuleIds: o.removeRuleIds }).then(function () { return undefined; }), s.callback); },
      getDynamicRules: function () { var s = takeCallback(arguments); return withCallback(request('declarative-net-request', { op: 'getDynamicRules' }), s.callback); },
      getSessionRules: function () { var s = takeCallback(arguments); return withCallback(request('declarative-net-request', { op: 'getSessionRules' }), s.callback); },
      getEnabledRulesets: function () { var s = takeCallback(arguments); return withCallback(request('declarative-net-request', { op: 'getEnabledRulesets' }), s.callback); },
      updateEnabledRulesets: function () { var s = takeCallback(arguments); var o = s.args[0] || {}; return withCallback(request('declarative-net-request', { op: 'updateEnabledRulesets', options: o, enableRulesetIds: o.enableRulesetIds, disableRulesetIds: o.disableRulesetIds }).then(function () { return undefined; }), s.callback); },
      getMatchedRules: function () { var s = takeCallback(arguments); return withCallback(request('declarative-net-request', { op: 'getMatchedRules', options: s.args[0] || {} }), s.callback); },
      onRuleMatchedDebug: listenerRegistry([])
    };
    chromeObject.sidePanel = {
      setOptions: function () { var s = takeCallback(arguments); return withCallback(request('side-panel', { op: 'setOptions', options: s.args[0] || {} }).then(function () { return undefined; }), s.callback); },
      getOptions: function () { var s = takeCallback(arguments); return withCallback(request('side-panel', { op: 'getOptions', options: s.args[0] || {} }), s.callback); },
      open: function () { var s = takeCallback(arguments); return withCallback(request('side-panel', { op: 'open', options: s.args[0] || {} }).then(function () { return undefined; }), s.callback); },
      setPanelBehavior: function () { var s = takeCallback(arguments); return withCallback(request('side-panel', { op: 'setPanelBehavior', behavior: s.args[0] || {} }).then(function () { return undefined; }), s.callback); },
      getPanelBehavior: function () { var s = takeCallback(arguments); return withCallback(request('side-panel', { op: 'getPanelBehavior' }), s.callback); }
    };
    chromeObject.webNavigation = {
      getFrame: function () { var s = takeCallback(arguments); return withCallback(request('webnavigation', { op: 'getFrame', details: s.args[0] || {} }), s.callback); },
      getAllFrames: function () { var s = takeCallback(arguments); return withCallback(request('webnavigation', { op: 'getAllFrames', details: s.args[0] || {} }), s.callback); },
      onBeforeNavigate: listenerRegistry([]),
      onCommitted: listenerRegistry([]),
      onCompleted: listenerRegistry([]),
      onDOMContentLoaded: listenerRegistry([]),
      onHistoryStateUpdated: listenerRegistry([]),
      onReferenceFragmentUpdated: listenerRegistry([]),
      onErrorOccurred: listenerRegistry([])
    };
    chromeObject.management = {
      getSelf: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve({ id: EXT_ID, name: (MANIFEST && MANIFEST.name) || '', version: (MANIFEST && MANIFEST.version) || '0.0.0', enabled: true, installType: 'development', type: 'extension' }), s.callback); },
      getAll: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve([{ id: EXT_ID, name: (MANIFEST && MANIFEST.name) || '', version: (MANIFEST && MANIFEST.version) || '0.0.0', enabled: true, installType: 'development', type: 'extension' }]), s.callback); },
      onInstalled: listenerRegistry([]),
      onUninstalled: listenerRegistry([]),
      onEnabled: listenerRegistry([]),
      onDisabled: listenerRegistry([])
    };
    chromeObject.tabGroups = {
      TAB_GROUP_ID_NONE: -1,
      Color: { GREY: 'grey', BLUE: 'blue', RED: 'red', YELLOW: 'yellow', GREEN: 'green', PINK: 'pink', PURPLE: 'purple', CYAN: 'cyan', ORANGE: 'orange' },
      query: function () {
        var s = takeCallback(arguments);
        var queryInfo = s.args[0] && typeof s.args[0] === 'object' ? s.args[0] : {};
        return withCallback(request('tabGroups', { op: 'query', queryInfo: queryInfo }), s.callback);
      },
      get: function () {
        var s = takeCallback(arguments);
        return withCallback(request('tabGroups', { op: 'get', groupId: s.args[0] }), s.callback);
      },
      update: function () {
        var s = takeCallback(arguments);
        var updateProperties = s.args[1] && typeof s.args[1] === 'object' ? s.args[1] : {};
        return withCallback(request('tabGroups', { op: 'update', groupId: s.args[0], updateProperties: updateProperties }), s.callback);
      },
      move: function () {
        var s = takeCallback(arguments);
        var moveProperties = s.args[1] && typeof s.args[1] === 'object' ? s.args[1] : {};
        return withCallback(request('tabGroups', { op: 'move', groupId: s.args[0], moveProperties: moveProperties }), s.callback);
      },
      onCreated: listenerRegistry(tabGroupsCreatedListeners),
      onUpdated: listenerRegistry(tabGroupsUpdatedListeners),
      onRemoved: listenerRegistry(tabGroupsRemovedListeners),
      onMoved: listenerRegistry(tabGroupsMovedListeners)
    };
    chromeObject.idle = {
      queryState: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve('active'), s.callback); },
      setDetectionInterval: function () {},
      onStateChanged: listenerRegistry([])
    };
    chromeObject.topSites = {
      get: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve([]), s.callback); }
    };
    chromeObject.sessions = {
      MAX_SESSION_RESULTS: 25,
      getRecentlyClosed: function () {
        var s = takeCallback(arguments);
        var filter = s.args[0] && typeof s.args[0] === 'object' ? s.args[0] : {};
        return withCallback(request('sessions', { op: 'getRecentlyClosed', maxResults: filter.maxResults }), s.callback);
      },
      restore: function () {
        var s = takeCallback(arguments);
        return withCallback(request('sessions', { op: 'restore', sessionId: s.args[0] }), s.callback);
      },
      getDevices: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve([]), s.callback); },
      onChanged: listenerRegistry([])
    };
    chromeObject.identity = {
      getProfileUserInfo: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve({ email: '', id: '', link: '' }), s.callback); },
      getRedirectURL: function () { return 'https://' + EXT_ID + '.chromiumapp.org/'; },
      getAuthToken: function () { var s = takeCallback(arguments); return dualReject('chrome.identity.getAuthToken', s.callback); },
      launchWebAuthFlow: function () { var s = takeCallback(arguments); return dualReject('chrome.identity.launchWebAuthFlow', s.callback); },
      onSignInChanged: listenerRegistry([])
    };
    chromeObject.omnibox = {
      setDefaultSuggestion: function () {},
      onInputStarted: listenerRegistry([]),
      onInputChanged: listenerRegistry([]),
      onInputEntered: listenerRegistry([]),
      onInputCancelled: listenerRegistry([])
    };
    chromeObject.offscreen = {
      createDocument: function () { var s = takeCallback(arguments); return dualReject('chrome.offscreen.createDocument', s.callback); },
      closeDocument: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve(undefined), s.callback); },
      hasDocument: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve(false), s.callback); }
    };
    chromeObject.system = {
      cpu: { getInfo: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve({ numOfProcessors: 4, archName: 'x86_64', modelName: '', features: [], processors: [] }), s.callback); } },
      memory: { getInfo: function () { var s = takeCallback(arguments); return withCallback(Promise.resolve({ capacity: 8589934592, availableCapacity: 4294967296 }), s.callback); } }
    };
  }
  try {
    window.__sfExtChrome = window.__sfExtChrome || {};
    window.__sfExtChrome[EXT_ID] = chromeObject;
  } catch (e) {
    try {
      if (!window.__sfExtChrome || typeof window.__sfExtChrome !== 'object') {
        Object.defineProperty(window, '__sfExtChrome', {
          value: {},
          configurable: true,
          writable: true
        });
      }
      Object.defineProperty(window.__sfExtChrome, EXT_ID, {
        value: chromeObject,
        configurable: true,
        writable: true
      });
    } catch (err) {}
  }
  var chromeAssigned = false;
  try {
    window.chrome = chromeObject;
    chromeAssigned = window.chrome === chromeObject;
  } catch (e) {}
  try {
    if (!chromeAssigned) {
      Object.defineProperty(window, 'chrome', {
        value: chromeObject,
        configurable: true,
        writable: true
      });
    }
  } catch (e) {}
  try {
    if (typeof window.browser === 'undefined' || window.browser === null || !window.browser) {
      window.browser = chromeObject;
    }
  } catch (e) {
    try {
      if (!window.browser) {
        Object.defineProperty(window, 'browser', {
          value: chromeObject,
          configurable: true,
          writable: true
        });
      }
    } catch (err) {}
  }
  try {
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('message', onWindowMessage);
    }
  } catch (e) {}
})();
`;
}

export const contentShimSource = contentScriptShimSource;
