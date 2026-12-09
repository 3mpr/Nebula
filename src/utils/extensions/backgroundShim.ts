/**
 * Source to prepend to an MV3 background service-worker script running
 * inside a Web Worker. It installs `globalThis.chrome` and forwards API
 * calls to the host page over `postMessage` using the envelope
 * `{ ns: 'superfission-ext', extId, kind, id, payload }`, where `payload`
 * carries an `op` plus the call arguments. Host replies correlate via
 * `responseFor` (messaging.ts ExtResponse, with `ok`/`payload`/`error`) or
 * an echoed `id`, and may carry their value as `result`, `items`, `value`,
 * or `payload`. Host events use the kinds `runtime-message`, `tabs-event`,
 * and `alarm-event`; `sendResponse` answers with `runtime-message-result`.
 * Action namespaces (action/browserAction/pageAction) share kind `action`
 * and are distinguished by `payload.name` plus an op prefix for the legacy
 * namespaces. Runtime ports use `port-connect`/`port-connected`/
 * `port-message`/`port-disconnect` kinds with `payload.portId`.
 */
export function backgroundShimSource(extId: string): string {
    const source = `(function () {
  'use strict';
  var EXT_ID = __SUPERFISSION_EXT_ID_JSON__;
  var NS = 'superfission-ext';
  var counter = 0;
  var pending = {};

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }
  function isObject(value) {
    return !!value && typeof value === 'object';
  }
  function postToHost(message) {
    if (typeof self !== 'undefined' && self && typeof self.postMessage === 'function') {
      self.postMessage(message);
      return;
    }
    if (typeof postMessage === 'function') {
      postMessage(message);
      return;
    }
    if (typeof globalThis.postMessage === 'function') {
      globalThis.postMessage(message);
      return;
    }
    throw new Error('postMessage is not available');
  }
  function createEvent() {
    var listeners = [];
    var event = {
      addListener: function (fn) {
        if (typeof fn === 'function' && listeners.indexOf(fn) === -1) listeners.push(fn);
      },
      removeListener: function (fn) {
        var index = listeners.indexOf(fn);
        if (index !== -1) listeners.splice(index, 1);
      },
      hasListener: function (fn) {
        return listeners.indexOf(fn) !== -1;
      }
    };
    function fire() {
      var args = Array.prototype.slice.call(arguments);
      var snapshot = listeners.slice();
      for (var i = 0; i < snapshot.length; i++) {
        try {
          snapshot[i].apply(undefined, args);
        } catch (err) {}
      }
    }
    return { event: event, fire: fire };
  }
  function takeCallback(args) {
    var copy = args.slice();
    var callback = null;
    if (copy.length && typeof copy[copy.length - 1] === 'function') callback = copy.pop();
    return { args: copy, callback: callback };
  }
  function invoke(promise, callback) {
    if (typeof callback === 'function') {
      promise.then(
        function (value) {
          try {
            callback(value);
          } catch (err) {}
        },
        function () {
          try {
            callback();
          } catch (err) {}
        }
      );
    }
    return promise;
  }
  function nextId() {
    counter += 1;
    return 'req-' + counter;
  }
  function request(kind, payload) {
    return new Promise(function (resolve, reject) {
      var id = nextId();
      pending[id] = { resolve: resolve, reject: reject };
      try {
        postToHost({ ns: NS, extId: EXT_ID, kind: kind, id: id, payload: payload });
      } catch (err) {
        delete pending[id];
        reject(err);
      }
    });
  }
  function unwrapResult(data) {
    if (hasOwn(data, 'result')) return data.result;
    var payload = data.payload;
    if (isObject(payload) && hasOwn(payload, 'result')) return payload.result;
    if (hasOwn(data, 'items')) return data.items;
    if (isObject(payload) && hasOwn(payload, 'items')) return payload.items;
    if (hasOwn(data, 'value')) return data.value;
    if (isObject(payload) && hasOwn(payload, 'value')) return payload.value;
    if (hasOwn(data, 'payload')) return payload;
    var extra = {};
    var found = false;
    var envelope = { ns: true, extId: true, kind: true, type: true, id: true, requestId: true, responseFor: true, ok: true };
    Object.keys(data).forEach(function (key) {
      if (!envelope[key]) {
        extra[key] = data[key];
        found = true;
      }
    });
    return found ? extra : undefined;
  }
  function resolvePending(data, exactOnly) {
    if (!isObject(data)) return false;
    var payload = data.payload;
    var replyId;
    if (hasOwn(data, 'responseFor') && data.responseFor !== null && data.responseFor !== undefined) replyId = data.responseFor;
    else if (hasOwn(data, 'id') && data.id !== null && data.id !== undefined) replyId = data.id;
    else if (hasOwn(data, 'requestId')) replyId = data.requestId;
    else if (isObject(payload) && hasOwn(payload, 'id')) replyId = payload.id;
    else if (isObject(payload) && hasOwn(payload, 'requestId')) replyId = payload.requestId;
    else return false;
    var entry = pending[replyId];
    var key = replyId;
    if (!entry && !exactOnly) {
      key = 'req-' + replyId;
      entry = pending[key];
    }
    if (!entry) return false;
    delete pending[key];
    var error = null;
    if (hasOwn(data, 'error') && data.error) error = data.error;
    else if (isObject(payload) && hasOwn(payload, 'error') && payload.error) error = payload.error;
    else if (hasOwn(data, 'ok') && data.ok === false) error = 'extension host request failed';
    if (error) {
      entry.reject(
        error instanceof Error
          ? error
          : new Error(typeof error === 'string' ? error : error.message || 'extension host request failed')
      );
      return true;
    }
    entry.resolve(unwrapResult(data));
    return true;
  }
  function normalizeEventName(name) {
    var text = String(name === null || name === undefined ? '' : name);
    text = text.replace(/^on/i, '');
    text = text.replace(/^(tabs?|alarm|runtime|browseraction|pageaction|action)[-_.]/i, '');
    return text.toLowerCase();
  }
  function voidValue() {
    return undefined;
  }
  function unwrapResponse(raw) {
    if (isObject(raw) && hasOwn(raw, 'response')) return raw.response;
    return raw;
  }

  var runtimeOnMessage = createEvent();
  var runtimeOnInstalled = createEvent();
  var runtimeOnStartup = createEvent();
  var runtimeOnConnect = createEvent();
  var actionOnClicked = createEvent();
  var browserActionOnClicked = createEvent();
  var pageActionOnClicked = createEvent();
  var tabsOnUpdated = createEvent();
  var tabsOnActivated = createEvent();
  var tabsOnCreated = createEvent();
  var tabsOnRemoved = createEvent();
  var alarmsOnAlarm = createEvent();
  var storageChangedEvents = {};

  function cacheKey(details) {
    if (details && details.tabId !== null && details.tabId !== undefined) return String(details.tabId);
    return '';
  }
  function cachedValue(cache, details) {
    var key = cacheKey(details);
    return hasOwn(cache, key) ? cache[key] : '';
  }

  function normalizeGetResult(raw, keysArg) {
    var items = {};
    var source = raw;
    if (!isObject(source)) {
      source = {};
    } else if (hasOwn(source, 'items') && isObject(source.items)) {
      source = source.items;
    } else if (hasOwn(source, 'value') && isObject(source.value)) {
      source = source.value;
    }
    items = source;
    var result = {};
    if (Array.isArray(keysArg)) {
      keysArg.forEach(function (key) {
        if (hasOwn(items, key)) result[key] = items[key];
      });
      return result;
    }
    if (typeof keysArg === 'string') {
      if (hasOwn(items, keysArg)) result[keysArg] = items[keysArg];
      return result;
    }
    if (isObject(keysArg)) {
      Object.keys(keysArg).forEach(function (key) {
        result[key] = hasOwn(items, key) ? items[key] : keysArg[key];
      });
      return result;
    }
    Object.keys(items).forEach(function (key) {
      result[key] = items[key];
    });
    return result;
  }
  function createStorageArea(area) {
    var changed = createEvent();
    storageChangedEvents[area] = changed;
    return {
      get: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var keysArg = split.args.length ? split.args[0] : undefined;
        var payloadKeys = keysArg === undefined ? null : keysArg;
        var promise = request('storage', { area: area, op: 'get', key: payloadKeys, keys: payloadKeys }).then(function (raw) {
          return normalizeGetResult(raw, keysArg);
        });
        return invoke(promise, split.callback);
      },
      set: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var items = split.args.length && isObject(split.args[0]) ? split.args[0] : {};
        var promise = request('storage', { area: area, op: 'set', items: items }).then(voidValue);
        return invoke(promise, split.callback);
      },
      remove: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var keysArg = split.args.length ? split.args[0] : null;
        var promise = request('storage', { area: area, op: 'remove', key: keysArg, keys: keysArg }).then(voidValue);
        return invoke(promise, split.callback);
      },
      clear: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var promise = request('storage', { area: area, op: 'clear' }).then(voidValue);
        return invoke(promise, split.callback);
      },
      onChanged: changed.event
    };
  }
  var storage = {
    local: createStorageArea('local'),
    session: createStorageArea('session'),
    sync: createStorageArea('sync')
  };

  var portCounter = 0;
  var portsById = {};
  var portsByPeerId = {};
  var sentPortIds = {};
  var sentPortIdOrder = [];
  var pendingPortMessages = {};

  function nextPortId() {
    portCounter += 1;
    return 'port-' + portCounter;
  }
  function portKindCompact(kind) {
    return String(kind || '').toLowerCase().replace(/[-_. ]/g, '');
  }
  function isPortKindCompact(compact) {
    return compact === 'portconnect' || compact === 'portconnected' || compact === 'portmessage' || compact === 'portdisconnect' || compact === 'portdisconnected';
  }
  function portPayloadOf(data) {
    var payload = hasOwn(data, 'payload') ? data.payload : undefined;
    if (isObject(payload)) {
      if (isObject(payload.payload) && typeof payload.kind === 'string' && isPortKindCompact(portKindCompact(payload.kind))) return payload.payload;
      return payload;
    }
    var fallback = {};
    var keys = ['portId', 'peerPortId', 'remotePortId', 'localPortId', 'targetPortId', 'name', 'message', 'msg', 'data', 'sender'];
    for (var i = 0; i < keys.length; i++) {
      if (hasOwn(data, keys[i])) fallback[keys[i]] = data[keys[i]];
    }
    return fallback;
  }
  function firstPortIdValue(payload, data, keys) {
    var sources = [payload, data];
    for (var s = 0; s < sources.length; s++) {
      if (!isObject(sources[s])) continue;
      for (var k = 0; k < keys.length; k++) {
        var value = sources[s][keys[k]];
        if (value !== null && value !== undefined && value !== '') return value;
      }
    }
    return undefined;
  }
  function trackSentPortId(id) {
    if (id === null || id === undefined || id === '') return;
    var key = String(id);
    if (sentPortIds[key]) return;
    sentPortIds[key] = true;
    sentPortIdOrder.push(key);
    if (sentPortIdOrder.length > 512) {
      var oldest = sentPortIdOrder.shift();
      delete sentPortIds[oldest];
    }
  }
  function postPortEnvelope(kind, payload, preferredId) {
    var id = preferredId || nextId();
    trackSentPortId(id);
    try {
      postToHost({ ns: NS, extId: EXT_ID, kind: kind, id: id, payload: payload });
    } catch (err) {}
    return id;
  }
  function portWirePayload(record, message, includeMessage) {
    var peerId = record.remotePortId || record.portId;
    var payload = { portId: peerId, peerPortId: peerId, localPortId: record.portId };
    if (includeMessage) payload.message = message;
    return payload;
  }
  function registerPortRecord(record) {
    portsById[String(record.portId)] = record;
    if (record.remotePortId !== null && record.remotePortId !== undefined) portsByPeerId[String(record.remotePortId)] = record;
    if (record.hostPortId !== null && record.hostPortId !== undefined) portsByPeerId[String(record.hostPortId)] = record;
  }
  function unregisterPortRecord(record) {
    if (portsById[String(record.portId)] === record) delete portsById[String(record.portId)];
    var peerKeys = Object.keys(portsByPeerId);
    for (var i = 0; i < peerKeys.length; i++) {
      if (portsByPeerId[peerKeys[i]] === record) delete portsByPeerId[peerKeys[i]];
    }
    var pendingKeys = [record.portId, record.remotePortId, record.hostPortId];
    for (var p = 0; p < pendingKeys.length; p++) {
      if (pendingKeys[p] !== null && pendingKeys[p] !== undefined) delete pendingPortMessages[String(pendingKeys[p])];
    }
  }
  function setPortSender(record, sender) {
    if (sender === undefined || !record || !record.port) return;
    record.sender = sender;
    record.port.sender = sender;
    if (sender && typeof sender === 'object' && sender.id) record.port.id = sender.id;
  }
  function findPortByConnectId(id) {
    if (id === null || id === undefined || id === '') return null;
    var keys = Object.keys(portsById);
    for (var i = 0; i < keys.length; i++) {
      var record = portsById[keys[i]];
      if (record && !record.disconnected && record.connectId && String(record.connectId) === String(id)) return record;
    }
    return null;
  }
  function soleActivePort() {
    var found = null;
    var count = 0;
    var seen = {};
    var keys = Object.keys(portsById);
    for (var i = 0; i < keys.length; i++) {
      var record = portsById[keys[i]];
      if (!record || record.disconnected || seen[String(record.portId)]) continue;
      seen[String(record.portId)] = true;
      count += 1;
      found = record;
    }
    return count === 1 ? found : null;
  }
  function hasAnyPortKey(payload, data) {
    var keys = ['portId', 'peerPortId', 'peerId', 'localPortId', 'remotePortId', 'serverPortId', 'sourcePortId', 'fromPortId', 'toPortId', 'destinationPortId', 'targetPortId', 'senderPortId'];
    var sources = [payload, data];
    for (var s = 0; s < sources.length; s++) {
      if (!isObject(sources[s])) continue;
      for (var k = 0; k < keys.length; k++) {
        var value = sources[s][keys[k]];
        if (value !== null && value !== undefined && value !== '') return true;
      }
    }
    return false;
  }
  function findPortRecord(data, payload) {
    var keys = ['portId', 'localPortId', 'targetPortId', 'destinationPortId', 'toPortId', 'peerPortId', 'peerId', 'remotePortId', 'serverPortId', 'sourcePortId', 'fromPortId', 'senderPortId'];
    var sources = [payload, data];
    for (var mapIndex = 0; mapIndex < 2; mapIndex++) {
      var map = mapIndex === 0 ? portsById : portsByPeerId;
      for (var k = 0; k < keys.length; k++) {
        for (var s = 0; s < sources.length; s++) {
          if (!isObject(sources[s])) continue;
          var value = sources[s][keys[k]];
          if (value === null || value === undefined || value === '') continue;
          var record = map[String(value)];
          if (record) return record;
        }
      }
      if (isObject(payload) && payload.id !== null && payload.id !== undefined && payload.id !== '') {
        var byId = map[String(payload.id)];
        if (byId) return byId;
      }
    }
    return null;
  }
  function sendPortMessage(record, message) {
    postPortEnvelope('port-message', portWirePayload(record, message, true));
  }
  function flushPortQueue(record) {
    if (!record.remotePortId || record.disconnected) return;
    var queued = record.outboundQueue;
    record.outboundQueue = [];
    for (var i = 0; i < queued.length; i++) sendPortMessage(record, queued[i]);
  }
  function deliverPendingPortMessages(record) {
    var keys = [record.portId, record.remotePortId, record.hostPortId];
    var seen = {};
    for (var k = 0; k < keys.length; k++) {
      if (keys[k] === null || keys[k] === undefined) continue;
      var key = String(keys[k]);
      if (seen[key]) continue;
      seen[key] = true;
      var queued = pendingPortMessages[key];
      if (!queued || !queued.length) continue;
      delete pendingPortMessages[key];
      for (var i = 0; i < queued.length; i++) {
        if (record.disconnected) return;
        if (queued[i].sender !== undefined) setPortSender(record, queued[i].sender);
        record.onMessage.fire(queued[i].message, record.port);
      }
    }
  }
  function bindPortPeer(record, payload) {
    if (!record || record.disconnected) return;
    if (isObject(payload)) {
      var candidates = ['peerPortId', 'peerId', 'remotePortId', 'serverPortId', 'otherPortId', 'fromPortId', 'sourcePortId', 'senderPortId', 'portId', 'toPortId', 'destinationPortId'];
      var peer = undefined;
      for (var i = 0; i < candidates.length; i++) {
        var candidate = payload[candidates[i]];
        if (candidate === null || candidate === undefined || candidate === '') continue;
        if (String(candidate) === String(record.portId)) continue;
        if (record.connectId && String(candidate) === String(record.connectId)) continue;
        peer = candidate;
        break;
      }
      if (peer !== undefined) {
        record.remotePortId = peer;
        record.peerBound = true;
        record.port.peerPortId = peer;
        portsByPeerId[String(peer)] = record;
      }
      var hostPortId = payload.portId;
      if (
        hostPortId !== null && hostPortId !== undefined && hostPortId !== '' &&
        String(hostPortId) !== String(record.portId) &&
        (peer === undefined || String(hostPortId) !== String(peer))
      ) {
        record.hostPortId = hostPortId;
        portsByPeerId[String(hostPortId)] = record;
      }
      if (hasOwn(payload, 'sender') && payload.sender !== undefined) setPortSender(record, payload.sender);
    }
    flushPortQueue(record);
    deliverPendingPortMessages(record);
  }
  function firePortDisconnect(record) {
    if (record.disconnectFired) return;
    record.disconnectFired = true;
    record.onDisconnect.fire(record.port);
  }
  function disconnectPortRecord(record, notifyHost) {
    if (!record || record.disconnected) return;
    record.disconnected = true;
    record.outboundQueue = [];
    unregisterPortRecord(record);
    firePortDisconnect(record);
    if (notifyHost) postPortEnvelope('port-disconnect', portWirePayload(record, undefined, false));
  }
  function createPortRecord(portId, name, sender) {
    var onMessage = createEvent();
    var onDisconnect = createEvent();
    var record = {
      portId: portId,
      remotePortId: null,
      hostPortId: null,
      connectId: null,
      name: name,
      sender: sender,
      peerBound: false,
      disconnected: false,
      disconnectFired: false,
      outboundQueue: [],
      onMessage: onMessage,
      onDisconnect: onDisconnect,
      port: null
    };
    var port = {
      id: sender && typeof sender === 'object' && sender.id ? sender.id : EXT_ID,
      portId: portId,
      localPortId: portId,
      peerPortId: null,
      name: name,
      sender: sender,
      onMessage: onMessage.event,
      onDisconnect: onDisconnect.event,
      postMessage: function (message) {
        if (record.disconnected) {
          var rejected = Promise.reject(new Error('Attempting to use a disconnected port object'));
          rejected.catch(function () {});
          return rejected;
        }
        if (record.peerBound && record.remotePortId) sendPortMessage(record, message);
        else record.outboundQueue.push(message);
        return Promise.resolve(undefined);
      },
      disconnect: function () {
        disconnectPortRecord(record, true);
      }
    };
    record.port = port;
    return record;
  }
  function portMessageFrom(data, payload) {
    if (isObject(payload) && hasOwn(payload, 'message')) return payload.message;
    if (isObject(payload) && hasOwn(payload, 'msg')) return payload.msg;
    if (isObject(payload) && hasOwn(payload, 'data')) return payload.data;
    if (isObject(data) && hasOwn(data, 'message')) return data.message;
    if (isObject(data) && hasOwn(data, 'msg')) return data.msg;
    return undefined;
  }
  function portSenderFrom(data, payload) {
    if (isObject(payload) && hasOwn(payload, 'sender')) return payload.sender;
    if (isObject(data) && hasOwn(data, 'sender')) return data.sender;
    return undefined;
  }
  function dispatchPortConnect(data) {
    var payload = portPayloadOf(data);
    var peerValue = firstPortIdValue(payload, null, ['peerPortId', 'peerId', 'remotePortId', 'serverPortId', 'fromPortId', 'sourcePortId', 'senderPortId', 'otherPortId']);
    var sender = portSenderFrom(data, payload);
    var correlated =
      findPortByConnectId(data.responseFor) ||
      findPortByConnectId(data.requestId) ||
      findPortByConnectId(data.id);
    var hasCorrelation =
      (data.responseFor !== null && data.responseFor !== undefined) ||
      (data.requestId !== null && data.requestId !== undefined);
    if (correlated && (peerValue !== undefined || hasCorrelation)) {
      bindPortPeer(correlated, payload);
      return correlated;
    }
    var portId = firstPortIdValue(payload, data, ['portId', 'localPortId', 'targetPortId', 'destinationPortId', 'peerPortId']);
    if (portId === undefined && payload.id !== null && payload.id !== undefined && payload.id !== '') portId = payload.id;
    if (portId === undefined) return null;
    var existingPrimary = portsById[String(portId)] || null;
    if (existingPrimary && !existingPrimary.disconnected) {
      if (peerValue !== undefined && String(peerValue) !== String(portId) && sender === undefined) bindPortPeer(existingPrimary, payload);
      return existingPrimary;
    }
    if (data.id !== null && data.id !== undefined && sentPortIds[String(data.id)]) return existingPrimary;
    var name = typeof payload.name === 'string' ? payload.name : '';
    if (sender === undefined) sender = { id: EXT_ID };
    var record = createPortRecord(portId, name, sender);
    record.remotePortId = peerValue !== undefined ? peerValue : portId;
    record.peerBound = true;
    record.port.peerPortId = record.remotePortId;
    registerPortRecord(record);
    runtimeOnConnect.fire(record.port);
    deliverPendingPortMessages(record);
    return record;
  }
  function dispatchPortConnected(data) {
    var payload = portPayloadOf(data);
    var record =
      findPortByConnectId(data.responseFor) ||
      findPortByConnectId(data.requestId) ||
      findPortByConnectId(data.id) ||
      findPortRecord(data, payload);
    if (!record && !hasAnyPortKey(payload, data)) record = soleActivePort();
    if (!record) return;
    if (data.ok === false || (data.error !== null && data.error !== undefined)) {
      disconnectPortRecord(record, false);
      return;
    }
    bindPortPeer(record, payload);
  }
  function dispatchPortMessage(data) {
    var payload = portPayloadOf(data);
    var message = portMessageFrom(data, payload);
    var record = findPortRecord(data, payload);
    if (!record && !hasAnyPortKey(payload, data)) record = soleActivePort();
    if (!record) {
      var portId = firstPortIdValue(payload, data, ['portId', 'peerPortId', 'localPortId', 'targetPortId', 'destinationPortId']);
      if (portId === undefined) return;
      var key = String(portId);
      if (!pendingPortMessages[key]) pendingPortMessages[key] = [];
      pendingPortMessages[key].push({ message: message, sender: portSenderFrom(data, payload) });
      return;
    }
    if (record.disconnected) return;
    var sender = portSenderFrom(data, payload);
    if (sender !== undefined) setPortSender(record, sender);
    record.onMessage.fire(message, record.port);
  }
  function dispatchPortDisconnect(data) {
    var payload = portPayloadOf(data);
    var record = findPortRecord(data, payload);
    if (!record && !hasAnyPortKey(payload, data)) record = soleActivePort();
    if (!record) return;
    disconnectPortRecord(record, false);
  }
  function dispatchPortKind(data, kind) {
    var compact = String(kind || '').toLowerCase().replace(/[-_. ]/g, '');
    if (compact === 'portconnect') {
      dispatchPortConnect(data);
      return true;
    }
    if (compact === 'portconnected') {
      dispatchPortConnected(data);
      return true;
    }
    if (compact === 'portmessage') {
      if (data.id !== null && data.id !== undefined && sentPortIds[String(data.id)]) return true;
      dispatchPortMessage(data);
      return true;
    }
    if (compact === 'portdisconnect' || compact === 'portdisconnected') {
      if (data.id !== null && data.id !== undefined && sentPortIds[String(data.id)]) return true;
      dispatchPortDisconnect(data);
      return true;
    }
    return false;
  }
  function dispatchPortReply(data) {
    var payload = isObject(data) ? data.payload : undefined;
    var nested = null;
    if (isObject(payload) && typeof payload.kind === 'string') nested = payload;
    else if (isObject(data) && isObject(data.result) && typeof data.result.kind === 'string') nested = data.result;
    if (nested) {
      var nestedCompact = portKindCompact(nested.kind);
      if (!isPortKindCompact(nestedCompact)) return false;
      var correlations = [data.responseFor, data.requestId, data.id];
      var fromSent = false;
      for (var i = 0; i < correlations.length; i++) {
        if (correlations[i] !== null && correlations[i] !== undefined && sentPortIds[String(correlations[i])]) fromSent = true;
      }
      if ((nestedCompact === 'portmessage' || nestedCompact === 'portdisconnect' || nestedCompact === 'portdisconnected') && fromSent) return true;
      var nestedPayload = isObject(nested.payload) ? nested.payload : {};
      var synthetic = {
        kind: nested.kind,
        payload: nestedPayload,
        responseFor: data.responseFor,
        requestId: data.requestId,
        id: data.id,
        ok: data.ok,
        error: data.error
      };
      if (isObject(nestedPayload) && hasOwn(nestedPayload, 'sender')) synthetic.sender = nestedPayload.sender;
      dispatchPortKind(synthetic, nested.kind);
      return true;
    }
    var byConnect = findPortByConnectId(
      data.responseFor !== null && data.responseFor !== undefined
        ? data.responseFor
        : data.requestId !== null && data.requestId !== undefined
          ? data.requestId
          : data.id
    );
    if (
      byConnect &&
      isObject(payload) &&
      (payload.portId !== undefined || payload.peerPortId !== undefined || payload.peerId !== undefined || payload.remotePortId !== undefined)
    ) {
      dispatchPortConnected(data);
      return true;
    }
    return false;
  }

  var runtime = {
    id: EXT_ID,
    getURL: function (path) {
      var text = path === null || path === undefined ? '' : String(path);
      while (text.charAt(0) === '/') text = text.slice(1);
      return 'chrome-extension://' + EXT_ID + '/' + text;
    },
    onMessage: runtimeOnMessage.event,
    onInstalled: runtimeOnInstalled.event,
    onStartup: runtimeOnStartup.event,
    onConnect: runtimeOnConnect.event,
    connect: function () {
      var args = Array.prototype.slice.call(arguments);
      var connectInfo = {};
      if (typeof args[0] === 'string') {
        if (isObject(args[1])) connectInfo = args[1];
      } else if (isObject(args[0])) {
        connectInfo = args[0];
      }
      var name = typeof connectInfo.name === 'string' ? connectInfo.name : '';
      var portId = nextPortId();
      var connectId = nextId();
      var record = createPortRecord(portId, name, undefined);
      record.connectId = connectId;
      registerPortRecord(record);
      postPortEnvelope('port-connect', { name: name, portId: portId }, connectId);
      return record.port;
    },
    sendMessage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var payload = { op: 'sendMessage', message: split.args[0] };
      if (isObject(split.args[1])) payload.options = split.args[1];
      var promise = request('runtime-message', payload).then(unwrapResponse);
      return invoke(promise, split.callback);
    }
  };

  function createActionNamespace(namespace, clicked) {
    var titleCache = {};
    var popupCache = {};
    function payloadFor(method, details) {
      return {
        name: namespace,
        op: namespace === 'action' ? method : namespace + '.' + method,
        details: details
      };
    }
    return {
      onClicked: clicked.event,
      setTitle: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = isObject(split.args[0]) ? split.args[0] : {};
        titleCache[cacheKey(details)] = details.title === null || details.title === undefined ? '' : details.title;
        var promise = request('action', payloadFor('setTitle', details)).then(voidValue);
        return invoke(promise, split.callback);
      },
      getTitle: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = isObject(split.args[0]) ? split.args[0] : {};
        return invoke(Promise.resolve(cachedValue(titleCache, details)), split.callback);
      },
      setIcon: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = isObject(split.args[0]) ? split.args[0] : {};
        var promise = request('action', payloadFor('setIcon', details)).then(voidValue);
        return invoke(promise, split.callback);
      },
      setPopup: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = isObject(split.args[0]) ? split.args[0] : {};
        popupCache[cacheKey(details)] = details.popup === null || details.popup === undefined ? '' : details.popup;
        var promise = request('action', payloadFor('setPopup', details)).then(voidValue);
        return invoke(promise, split.callback);
      },
      getPopup: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = isObject(split.args[0]) ? split.args[0] : {};
        return invoke(Promise.resolve(cachedValue(popupCache, details)), split.callback);
      }
    };
  }
  var action = createActionNamespace('action', actionOnClicked);
  var browserAction = createActionNamespace('browserAction', browserActionOnClicked);
  var pageAction = createActionNamespace('pageAction', pageActionOnClicked);

  var tabs = {
    query: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var queryInfo = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('tabs', { op: 'query', queryInfo: queryInfo });
      return invoke(promise, split.callback);
    },
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('tabs', { op: 'get', tabId: split.args[0] });
      return invoke(promise, split.callback);
    },
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var createProperties = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('tabs', { op: 'create', createProperties: createProperties });
      return invoke(promise, split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var updateProperties = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('tabs', { op: 'update', tabId: split.args[0], updateProperties: updateProperties });
      return invoke(promise, split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var tabIds = split.args[0];
      var promise = request('tabs', { op: 'remove', tabIds: tabIds, tabId: tabIds }).then(voidValue);
      return invoke(promise, split.callback);
    },
    sendMessage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var payload = { op: 'sendMessage', tabId: split.args[0], message: split.args[1] };
      if (isObject(split.args[2])) payload.options = split.args[2];
      var promise = request('tabs', payload).then(unwrapResponse);
      return invoke(promise, split.callback);
    },
    executeScript: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var tabId = null;
      var details = {};
      if (split.args.length === 1 && isObject(split.args[0])) {
        details = split.args[0];
        if (details.tabId !== null && details.tabId !== undefined) tabId = details.tabId;
      } else {
        if (split.args.length) tabId = split.args[0];
        if (isObject(split.args[1])) details = split.args[1];
        else if (isObject(split.args[0])) details = split.args[0];
      }
      var options = { tabId: tabId };
      if (typeof details.code === 'string') options.code = details.code;
      if (typeof details.file === 'string') options.file = details.file;
      var extraKeys = ['allFrames', 'frameId', 'runAt', 'matchAboutBlank'];
      for (var i = 0; i < extraKeys.length; i++) {
        if (hasOwn(details, extraKeys[i])) options[extraKeys[i]] = details[extraKeys[i]];
      }
      var promise = request('scripting', { op: 'executeScript', options: options });
      return invoke(promise, split.callback);
    },
    onUpdated: tabsOnUpdated.event,
    onActivated: tabsOnActivated.event,
    onCreated: tabsOnCreated.event,
    onRemoved: tabsOnRemoved.event
  };

  var alarms = {
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var first = split.args[0];
      var second = split.args[1];
      var name = '';
      var alarmInfo = {};
      if (typeof first === 'string') {
        name = first;
        if (isObject(second)) alarmInfo = second;
      } else if (isObject(first)) {
        alarmInfo = first;
        if (typeof first.name === 'string') name = first.name;
      } else if (isObject(second)) {
        alarmInfo = second;
      }
      var promise = request('alarms', { op: 'create', name: name, alarmInfo: alarmInfo }).then(voidValue);
      return invoke(promise, split.callback);
    },
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var name = typeof split.args[0] === 'string' ? split.args[0] : null;
      var promise = request('alarms', { op: 'get', name: name });
      return invoke(promise, split.callback);
    },
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('alarms', { op: 'getAll' });
      return invoke(promise, split.callback);
    },
    clear: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var name = typeof split.args[0] === 'string' ? split.args[0] : null;
      var promise = request('alarms', { op: 'clear', name: name });
      return invoke(promise, split.callback);
    },
    clearAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('alarms', { op: 'clearAll' });
      return invoke(promise, split.callback);
    },
    onAlarm: alarmsOnAlarm.event
  };

  var scripting = {
    executeScript: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('scripting', { op: 'executeScript', options: options });
      return invoke(promise, split.callback);
    },
    insertCSS: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('scripting', { op: 'insertCSS', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    }
  };

  var i18n = {
    getMessage: function () {
      return '';
    },
    getUILanguage: function () {
      return 'en';
    },
    getAcceptLanguages: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(['en']), split.callback);
    },
    detectLanguage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve({ isReliable: false, languages: [] }), split.callback);
    }
  };

  var webRequestWarned = false;
  function createWebRequestEvent() {
    var ctl = createEvent();
    return {
      addListener: function (fn) {
        if (!webRequestWarned) {
          webRequestWarned = true;
          try {
            if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
              console.warn('chrome.webRequest listeners do not fire in Superfission v1');
            }
          } catch (err) {}
        }
        if (typeof fn === 'function') ctl.event.addListener(fn);
      },
      removeListener: ctl.event.removeListener,
      hasListener: ctl.event.hasListener
    };
  }
  var webRequest = {
    onBeforeRequest: createWebRequestEvent(),
    onBeforeSendHeaders: createWebRequestEvent(),
    onHeadersReceived: createWebRequestEvent(),
    onBeforeRedirect: createWebRequestEvent(),
    onCompleted: createWebRequestEvent(),
    onErrorOccurred: createWebRequestEvent()
  };

  globalThis.chrome = {
    runtime: runtime,
    storage: storage,
    action: action,
    browserAction: browserAction,
    pageAction: pageAction,
    tabs: tabs,
    alarms: alarms,
    scripting: scripting,
    webRequest: webRequest,
    i18n: i18n
  };

  function payloadOf(data) {
    return hasOwn(data, 'payload') ? data.payload : undefined;
  }
  function extractTab(payload, data) {
    if (isObject(payload) && hasOwn(payload, 'tab')) return payload.tab;
    if (isObject(data) && hasOwn(data, 'tab')) return data.tab;
    if (isObject(payload) && hasOwn(payload, 'activeInfo')) return payload.activeInfo;
    if (isObject(data) && hasOwn(data, 'activeInfo')) return data.activeInfo;
    if (isObject(payload) && hasOwn(payload, 'id') && !hasOwn(payload, 'name')) return payload;
    return undefined;
  }
  function dispatchRuntimeMessage(data) {
    var payload = payloadOf(data);
    var message;
    if (isObject(payload) && hasOwn(payload, 'message')) message = payload.message;
    else if (hasOwn(data, 'message')) message = data.message;
    else message = payload;
    var requestId = null;
    if (hasOwn(data, 'id')) requestId = data.id;
    else if (isObject(payload) && hasOwn(payload, 'id')) requestId = payload.id;
    else if (isObject(payload) && hasOwn(payload, 'requestId')) requestId = payload.requestId;
    function sendResponse(response) {
      try {
        postToHost({
          ns: NS,
          extId: EXT_ID,
          kind: 'runtime-message-result',
          id: requestId,
          payload: { response: response, result: response },
          response: response
        });
      } catch (err) {}
    }
    runtimeOnMessage.fire(message, { id: EXT_ID }, sendResponse);
  }
  function dispatchTabsEvent(data) {
    var payload = payloadOf(data);
    var rawName = (isObject(payload) && payload.name) || data.name || data.type || '';
    var tab = extractTab(payload, data);
    var name = normalizeEventName(rawName);
    if (name === 'updated') tabsOnUpdated.fire(tab);
    else if (name === 'activated' || name === 'active') tabsOnActivated.fire(tab);
    else if (name === 'created' || name === 'create') tabsOnCreated.fire(tab);
    else if (name === 'removed' || name === 'remove') tabsOnRemoved.fire(tab);
  }
  function dispatchAlarmEvent(data) {
    var payload = payloadOf(data);
    var alarm;
    if (isObject(payload) && hasOwn(payload, 'alarm')) alarm = payload.alarm;
    else if (isObject(payload)) alarm = payload;
    else if (hasOwn(data, 'alarm')) alarm = data.alarm;
    else if (hasOwn(data, 'name')) alarm = { name: data.name };
    else alarm = payload;
    alarmsOnAlarm.fire(alarm);
  }
  function actionNamespaceFor(data, payload) {
    var candidates = [];
    if (isObject(payload)) candidates.push(payload.name, payload.op, payload.action, payload.type);
    if (isObject(data)) candidates.push(data.name, data.op, data.kind, data.type);
    for (var i = 0; i < candidates.length; i++) {
      if (typeof candidates[i] !== 'string') continue;
      var lower = candidates[i].toLowerCase();
      if (lower.indexOf('browseraction') !== -1 || lower.indexOf('browser-action') !== -1 || lower.indexOf('browser_action') !== -1) return 'browserAction';
      if (lower.indexOf('pageaction') !== -1 || lower.indexOf('page-action') !== -1 || lower.indexOf('page_action') !== -1) return 'pageAction';
    }
    return 'action';
  }
  function payloadIndicatesClicked(payload) {
    if (!isObject(payload)) return false;
    var fields = [payload.name, payload.op, payload.action, payload.type];
    for (var i = 0; i < fields.length; i++) {
      if (typeof fields[i] !== 'string') continue;
      if (normalizeEventName(fields[i]) === 'clicked') return true;
      if (fields[i].toLowerCase().indexOf('clicked') !== -1) return true;
    }
    return false;
  }
  function isActionEventKind(data, kind) {
    var compact = String(kind || '').toLowerCase().replace(/[-_. ]/g, '');
    if (compact.indexOf('browseraction') === -1 && compact.indexOf('pageaction') === -1) return false;
    if (compact.indexOf('clicked') !== -1 || compact.indexOf('event') !== -1) return true;
    return payloadIndicatesClicked(payloadOf(data));
  }
  function dispatchActionEvent(data) {
    var payload = payloadOf(data);
    var tab = extractTab(payload, data);
    if (tab === undefined && isObject(payload) && isObject(payload.clickedTab)) tab = payload.clickedTab;
    if (tab === undefined && isObject(payload) && hasOwn(payload, 'id')) tab = payload;
    if (tab === undefined && isObject(payload) && payload.tabId !== null && payload.tabId !== undefined) tab = { id: payload.tabId };
    if (tab === undefined && isObject(data) && data.tabId !== null && data.tabId !== undefined) tab = { id: data.tabId };
    var namespace = actionNamespaceFor(data, payload);
    var target = namespace === 'browserAction' ? browserActionOnClicked : namespace === 'pageAction' ? pageActionOnClicked : actionOnClicked;
    target.fire(tab);
  }
  function dispatchRuntimeEvent(data) {
    var payload = payloadOf(data);
    var rawName = (isObject(payload) && payload.name) || data.name || '';
    var name = normalizeEventName(rawName);
    var details = isObject(payload) && hasOwn(payload, 'details') ? payload.details : payload;
    if (name === 'installed') runtimeOnInstalled.fire(details);
    else if (name === 'startup') runtimeOnStartup.fire(details);
  }
  function dispatchStorageEvent(data) {
    var payload = payloadOf(data);
    if (!isObject(payload)) return;
    var area = typeof payload.area === 'string' ? payload.area : 'local';
    var target = storageChangedEvents[area];
    if (target) target.fire(isObject(payload.changes) ? payload.changes : {}, area);
  }
  function handleHostMessage(event) {
    if (event && event.isTrusted === false) return;
    var data;
    if (isObject(event) && hasOwn(event, 'data') && event.data !== undefined) data = event.data;
    else data = event;
    if (!isObject(data)) return;
    if (hasOwn(data, 'ns') && data.ns !== null && data.ns !== undefined && data.ns !== NS) return;
    if (hasOwn(data, 'extId') && data.extId !== null && data.extId !== undefined && data.extId !== EXT_ID) return;
    var kind = data.kind || data.type || '';
    if (dispatchPortKind(data, kind)) return;
    if (dispatchPortReply(data)) return;
    if (hasOwn(data, 'responseFor')) {
      resolvePending(data, true);
      return;
    }
    if (kind === 'runtime-message') {
      if (resolvePending(data, true)) return;
      dispatchRuntimeMessage(data);
      return;
    }
    if (kind === 'tabs-event') {
      dispatchTabsEvent(data);
      return;
    }
    if (kind === 'alarm-event') {
      dispatchAlarmEvent(data);
      return;
    }
    if (kind === 'action-event' || kind === 'action-clicked' || isActionEventKind(data, kind)) {
      dispatchActionEvent(data);
      return;
    }
    if (kind === 'runtime-event') {
      dispatchRuntimeEvent(data);
      return;
    }
    if (kind === 'storage-event' || kind === 'storage-changed') {
      dispatchStorageEvent(data);
      return;
    }
    if (resolvePending(data)) return;
    var payload = payloadOf(data);
    if ((kind === 'action' || kind === 'browserAction' || kind === 'pageAction') && isObject(payload)) {
      if (payloadIndicatesClicked(payload) || normalizeEventName(payload.name || payload.op || '') === 'clicked') dispatchActionEvent(data);
      return;
    }
    if (kind === 'tabs' && isObject(payload) && payload.name) {
      dispatchTabsEvent(data);
      return;
    }
    if (kind === 'runtime' && isObject(payload) && payload.name) {
      dispatchRuntimeEvent(data);
      return;
    }
    if (kind === 'alarms' && isObject(payload) && payload.op === 'alarm') {
      dispatchAlarmEvent(data);
      return;
    }
  }
  function registerHostListener() {
    var selfObject = typeof self !== 'undefined' ? self : null;
    var distinctSelf = !!selfObject && selfObject !== globalThis;
    var registered = false;
    function tryAdd(target) {
      if (target && typeof target.addEventListener === 'function') {
        try {
          target.addEventListener('message', handleHostMessage);
          registered = true;
        } catch (err) {}
      }
    }
    function tryOnmessage(target) {
      if (target) {
        try {
          target.onmessage = handleHostMessage;
          registered = true;
        } catch (err) {}
      }
    }
    if (distinctSelf) {
      tryAdd(selfObject);
      if (!registered) tryOnmessage(selfObject);
      tryAdd(globalThis);
      if (!registered) tryOnmessage(globalThis);
    } else {
      tryAdd(globalThis);
      if (!registered && selfObject) tryAdd(selfObject);
      if (!registered) tryOnmessage(globalThis);
      if (!registered && selfObject && selfObject !== globalThis) tryOnmessage(selfObject);
    }
  }
  registerHostListener();
})();`;
    return source.replace("__SUPERFISSION_EXT_ID_JSON__", () => JSON.stringify(extId));
}
