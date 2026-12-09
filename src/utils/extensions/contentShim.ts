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
 */
export const EXT_MESSAGE_NS = "superfission-ext";

export const EXT_CONTENT_SHIM_MARKER = "__superfissionExtShim";

export function contentScriptShimSource(extId: string): string {
    const idJson = JSON.stringify(extId || "");
    const nsJson = JSON.stringify(EXT_MESSAGE_NS);
    const markerJson = JSON.stringify(EXT_CONTENT_SHIM_MARKER);
    return `(function () {
  'use strict';
  var EXT_ID = ${idJson};
  var NS = ${nsJson};
  var MARKER = ${markerJson};
  if (typeof window === 'undefined') return;
  try {
    if (window[MARKER] === EXT_ID) return;
    window[MARKER] = EXT_ID || true;
  } catch (e) {}
  var pending = new Map();
  var pendingIncoming = new Map();
  var listeners = [];
  var portsById = new Map();
  var portsByPeerId = new Map();
  var connectListeners = [];
  var sentPortIds = new Set();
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
      pending.set(id, { resolve: resolve, reject: reject });
      try {
        postToHost({ ns: NS, extId: EXT_ID, kind: kind, id: id, payload: payload });
      } catch (e) {
        pending.delete(id);
        reject(e instanceof Error ? e : toError(e));
      }
    });
  }
  function withCallback(promise, callback) {
    if (typeof callback === 'function') {
      promise.then(
        function (value) {
          try {
            callback(value);
          } catch (e) {}
        },
        function () {}
      );
    }
    return promise;
  }
  function isThenable(value) {
    return (
      !!value &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof value.then === 'function'
    );
  }
  function unsupportedEvent(api) {
    return {
      addListener: function () {
        throw unsupportedError(api + '.addListener');
      },
      removeListener: function () {
        throw unsupportedError(api + '.removeListener');
      },
      hasListener: function () {
        throw unsupportedError(api + '.hasListener');
      }
    };
  }
  function unsupportedApi(api, methods, events) {
    var target = {};
    var cache = {};
    methods.forEach(function (method) {
      target[method] = function () {
        return Promise.reject(unsupportedError(api + '.' + method));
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
            return Promise.reject(unsupportedError(api + '.' + prop));
          };
        }
        return cache[prop];
      }
    });
  }
  function storageArea(area) {
    return {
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
      }
    };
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
    try {
      postToHost({ ns: NS, extId: EXT_ID, kind: kind, id: id, payload: payload });
    } catch (e) {}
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
      sendPortMessageNow(record, queued);
    }
  }
  function postPortMessage(record, message) {
    if (record.disconnected) {
      var rejected = Promise.reject(new Error('Attempting to use a disconnected port object'));
      rejected.catch(function () {});
      return rejected;
    }
    if (record.peerPortId) {
      sendPortMessageNow(record, message);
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
      postPortEnvelope('port-disconnect', payload);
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
    postPortEnvelope('port-connect', payload, connectId);
    return record.port;
  }
  function dispatchRuntimeMessage(data) {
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
        try {
          postToHost({
            ns: NS,
            extId: EXT_ID,
            kind: 'reply',
            id: hostId,
            responseFor: hostId,
            ok: true,
            payload: value
          });
        } catch (e) {}
      }
      if (resolveDispatch) resolveDispatch(value);
    }
    var keepOpen = false;
    var snapshot = listeners.slice();
    for (let i = 0; i < snapshot.length; i += 1) {
      let result;
      try {
        result = snapshot[i](message, sender, sendResponse);
      } catch (e) {
        continue;
      }
      if (isThenable(result)) {
        keepOpen = true;
        const listenerResult = result;
        listenerResult.then(
          function (value) {
            sendResponse(value);
          },
          function () {}
        );
      } else if (result === true) {
        keepOpen = true;
      } else if (result !== undefined) {
        sendResponse(result);
      }
    }
    if (!responded && !keepOpen) sendResponse(undefined);
    return dispatchPromise;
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
    // ExtResponse-style replies correlate via responseFor and must never be
    // dispatched as new host messages, even when kind is "runtime-message".
    if (data.responseFor !== undefined && data.responseFor !== null) {
      if (tryPortConnectedReply(data)) return;
      if (pending.has(data.responseFor)) handleReply(data, data.responseFor);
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
    if (tryPortConnectedReply(data)) return;
    if (data.id === undefined || data.id === null) return;
    if (!isReplyKind(data.kind, event)) return;
    handleReply(data, data.id);
  }
  var chromeObject = {
    runtime: {
      id: EXT_ID,
      getURL: function (path) {
        var suffix = path === undefined || path === null ? '' : String(path);
        return 'chrome-extension://' + EXT_ID + '/' + suffix.replace(/^\\//, '');
      },
      sendMessage: function (message, callback) {
        var cb = typeof callback === 'function' ? callback : null;
        if (arguments.length > 2 && typeof arguments[2] === 'function') cb = arguments[2];
        return withCallback(request('runtime-message', message), cb);
      },
      onMessage: {
        addListener: function (listener) {
          if (typeof listener === 'function' && listeners.indexOf(listener) === -1) {
            listeners.push(listener);
          }
        },
        removeListener: function (listener) {
          var index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        },
        hasListener: function (listener) {
          return listeners.indexOf(listener) >= 0;
        }
      },
      connect: connectPort,
      onConnect: runtimeOnConnect,
      onConnectExternal: runtimeOnConnect
    },
    storage: {
      local: storageArea('local'),
      session: storageArea('session'),
      sync: storageArea('sync')
    },
    i18n: {
      getMessage: function () {
        return '';
      },
      getUILanguage: function () {
        return 'en';
      }
    },
    action: unsupportedApi(
      'chrome.action',
      [
        'disable',
        'enable',
        'getPopup',
        'getUserSettings',
        'openPopup',
        'setBadgeBackgroundColor',
        'setBadgeText',
        'setIcon',
        'setPopup',
        'setTitle'
      ],
      ['onClicked']
    ),
    scripting: unsupportedApi(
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
    ),
    tabs: unsupportedApi(
      'chrome.tabs',
      [
        'captureVisibleTab',
        'connect',
        'create',
        'detectLanguage',
        'discard',
        'duplicate',
        'executeScript',
        'get',
        'getAll',
        'getCurrent',
        'getZoom',
        'getZoomSettings',
        'goBack',
        'goForward',
        'highlight',
        'insertCSS',
        'move',
        'query',
        'reload',
        'remove',
        'removeCSS',
        'sendMessage',
        'setZoom',
        'setZoomSettings',
        'update'
      ],
      [
        'onActivated',
        'onAttached',
        'onCreated',
        'onDetached',
        'onHighlighted',
        'onMoved',
        'onReplaced',
        'onRemoved',
        'onUpdated',
        'onZoomChange'
      ]
    )
  };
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
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('message', onWindowMessage);
    }
  } catch (e) {}
})();
`;
}
