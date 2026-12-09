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
export interface ExtensionI18nMessage {
    message: string;
    placeholders?: Record<string, { content: string }>;
}

export interface ExtensionI18n {
    messages: Record<string, ExtensionI18nMessage>;
    uiLanguage: string;
}

export type ExtensionResources = Record<string, string>;

export function backgroundShimSource(
    extId: string,
    manifest?: unknown,
    i18n?: ExtensionI18n | null,
    resources?: Record<string, string> | null,
    swDir?: string
): string {
    const source = `(function () {
  'use strict';
  var EXT_ID = __SUPERFISSION_EXT_ID_JSON__;
  var MANIFEST = __SUPERFISSION_MANIFEST_JSON__;
  var I18N_DATA = __SUPERFISSION_I18N_JSON__;
  var RESOURCE_RAW = __SUPERFISSION_RESOURCES_JSON__;
  var SW_DIR_RAW = __SUPERFISSION_SW_DIR_JSON__;
  var NS = 'superfission-ext';
  var counter = 0;
  var pending = {};

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }
  function isObject(value) {
    return !!value && typeof value === 'object';
  }
  function deepClone(value) {
    if (value === undefined) return undefined;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (err) {
      try {
        if (typeof structuredClone === 'function') return structuredClone(value);
      } catch (err2) {}
      return value;
    }
  }
  var lastErrorValue = undefined;
  var runtimeObjectRef = null;
  function setLastError(value) {
    lastErrorValue = value;
    if (runtimeObjectRef) runtimeObjectRef.lastError = value;
  }
  var I18N_MESSAGES = isObject(I18N_DATA) && isObject(I18N_DATA.messages) ? I18N_DATA.messages : {};
  var UI_LANGUAGE =
    isObject(I18N_DATA) && typeof I18N_DATA.uiLanguage === 'string' && I18N_DATA.uiLanguage
      ? I18N_DATA.uiLanguage
      : 'en';
  function safeDecodePath(text) {
    try {
      return decodeURIComponent(text);
    } catch (err) {
      return text;
    }
  }
  function normalizeResourcePath(path) {
    var text = safeDecodePath(String(path === null || path === undefined ? '' : path));
    text = text.split(/[?#]/)[0];
    var parts = text.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (out.length) out.pop();
        continue;
      }
      out.push(part);
    }
    return out.join('/');
  }
  var SW_DIR = normalizeResourcePath(SW_DIR_RAW || '');
  var RESOURCE_MAP = {};
  if (isObject(RESOURCE_RAW)) {
    Object.keys(RESOURCE_RAW).forEach(function (key) {
      var value = RESOURCE_RAW[key];
      if (typeof value !== 'string') return;
      var normalized = normalizeResourcePath(key);
      if (normalized) RESOURCE_MAP[normalized] = value;
      var stripped = String(key).replace(/^\\/+/, '');
      RESOURCE_MAP[stripped] = value;
    });
  }
  function lookupResource(path) {
    var normalized = normalizeResourcePath(path);
    if (normalized && hasOwn(RESOURCE_MAP, normalized)) return RESOURCE_MAP[normalized];
    var stripped = String(path || '').replace(/^\\/+/, '');
    if (stripped && hasOwn(RESOURCE_MAP, stripped)) return RESOURCE_MAP[stripped];
    return null;
  }
  function resolveRelativePath(relPath) {
    var text = String(relPath || '');
    if (text.charAt(0) === '/') return normalizeResourcePath(text);
    var combined = SW_DIR ? SW_DIR + '/' + text : text;
    return normalizeResourcePath(combined);
  }
  function resourceForUrl(urlString) {
    var text = String(urlString || '');
    var prefix = 'chrome-extension://' + EXT_ID + '/';
    if (text.indexOf(prefix) === 0) {
      var extPath = normalizeResourcePath(text.slice(prefix.length));
      var extBlob = lookupResource(extPath);
      return { kind: extBlob ? 'resource' : 'missing-extension', blobUrl: extBlob, path: extPath };
    }
    if (text.indexOf('chrome-extension://') === 0) return { kind: 'native', blobUrl: null, path: null };
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) || text.indexOf('//') === 0) {
      return { kind: 'native', blobUrl: null, path: null };
    }
    if (text === '') return { kind: 'native', blobUrl: null, path: null };
    var relPart = text.split(/[?#]/)[0];
    if (relPart === '') return { kind: 'native', blobUrl: null, path: null };
    var resolved = resolveRelativePath(relPart);
    var blob = lookupResource(resolved);
    return { kind: blob ? 'resource' : 'missing-relative', blobUrl: blob, path: resolved };
  }
  function detectPlatformInfo() {
    var ua = '';
    var platform = '';
    try {
      if (typeof navigator !== 'undefined' && navigator) {
        ua = String(navigator.userAgent || '');
        platform = String(navigator.platform || '');
      }
    } catch (err) {}
    var haystack = platform + ' ' + ua;
    var os = 'linux';
    if (/Android/i.test(haystack)) os = 'android';
    else if (/iPhone|iPad|iPod/i.test(haystack)) os = 'ios';
    else if (/Win/i.test(haystack)) os = 'win';
    else if (/Mac|Darwin/i.test(haystack)) os = 'mac';
    else if (/CrOS/i.test(haystack)) os = 'chromeos';
    else if (/Linux|X11/i.test(haystack)) os = 'linux';
    var arch = 'x86-64';
    if (/arm|aarch64/i.test(haystack)) arch = 'arm';
    else if (/x86_64|x64|amd64|Win64/i.test(haystack)) arch = 'x86-64';
    else if (/i386|i686/i.test(haystack)) arch = 'x86-32';
    return { os: os, arch: arch };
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
    function fireCollect(args) {
      var results = [];
      var snapshot = listeners.slice();
      for (var i = 0; i < snapshot.length; i++) {
        try {
          results.push(snapshot[i].apply(undefined, args));
        } catch (err) {
          try {
            if (typeof console !== 'undefined' && console && console.error) console.error(err);
          } catch (err2) {}
          results.push(undefined);
        }
      }
      return results;
    }
    return { event: event, fire: fire, fireCollect: fireCollect };
  }
  function takeCallback(args) {
    var copy = args.slice();
    var callback = null;
    if (copy.length && typeof copy[copy.length - 1] === 'function') callback = copy.pop();
    return { args: copy, callback: callback };
  }
  function invoke(promise, callback) {
    if (typeof callback === 'function') {
      try {
        promise.catch(function () {});
      } catch (err) {}
      promise.then(
        function (value) {
          var previous = lastErrorValue;
          setLastError(undefined);
          try {
            callback(value);
          } catch (err) {
            try {
              if (typeof console !== 'undefined' && console && console.error) console.error(err);
            } catch (err2) {}
          } finally {
            setLastError(previous);
          }
        },
        function (err) {
          var message =
            err && err.message ? String(err.message) : typeof err === 'string' ? err : String(err);
          var previous = lastErrorValue;
          setLastError({ message: message });
          try {
            callback(undefined);
          } catch (err2) {
            try {
              if (typeof console !== 'undefined' && console && console.error) console.error(err2);
            } catch (err3) {}
          } finally {
            setLastError(previous);
          }
        }
      );
      return undefined;
    }
    return promise;
  }
  function dualResolve(value, callback) {
    return invoke(Promise.resolve(value), callback);
  }
  function dualVoid(callback) {
    return invoke(Promise.resolve(undefined), callback);
  }
  function dualReject(error, callback) {
    var err = error instanceof Error ? error : new Error(String(error));
    return invoke(Promise.reject(err), callback);
  }
  function nextId() {
    counter += 1;
    return 'req-' + counter;
  }
  function request(kind, payload) {
    return new Promise(function (resolve, reject) {
      var id = nextId();
      var entry = { resolve: resolve, reject: reject, timer: null };
      pending[id] = entry;
      try {
        if (typeof setTimeout === 'function') {
          entry.timer = setTimeout(function () {
            if (pending[id] === entry) delete pending[id];
            reject(new Error('Extension host did not respond'));
          }, 30000);
        }
      } catch (err) {}
      try {
        postToHost({ ns: NS, extId: EXT_ID, kind: kind, id: id, payload: payload });
      } catch (err) {
        if (entry.timer) {
          try {
            clearTimeout(entry.timer);
          } catch (err2) {}
        }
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
    if (entry.timer) {
      try {
        clearTimeout(entry.timer);
      } catch (err) {}
    }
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
  var runtimeOnMessageExternal = createEvent();
  var runtimeOnConnectExternal = createEvent();
  var runtimeOnSuspend = createEvent();
  var runtimeOnUpdateAvailable = createEvent();
  var actionOnClicked = createEvent();
  var browserActionOnClicked = createEvent();
  var pageActionOnClicked = createEvent();
  var tabsOnUpdated = createEvent();
  var tabsOnActivated = createEvent();
  var tabsOnCreated = createEvent();
  var tabsOnRemoved = createEvent();
  var tabsOnHighlighted = createEvent();
  var tabsOnMoved = createEvent();
  var tabsOnAttached = createEvent();
  var tabsOnDetached = createEvent();
  var tabsOnReplaced = createEvent();
  var tabsOnZoomChange = createEvent();
  var alarmsOnAlarm = createEvent();
  var storageChangedEvents = {};
  var storageOnChanged = createEvent();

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
      getBytesInUse: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        return invoke(Promise.resolve(0), split.callback);
      },
      onChanged: changed.event
    };
  }
  var storage = {
    local: createStorageArea('local'),
    session: createStorageArea('session'),
    sync: createStorageArea('sync'),
    onChanged: storageOnChanged.event
  };
  storage.session.setAccessLevel = function () {
    var split = takeCallback(Array.prototype.slice.call(arguments));
    return invoke(Promise.resolve(undefined), split.callback);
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
    lastError: undefined,
    getManifest: function () {
      var cloned = deepClone(MANIFEST);
      return isObject(cloned) ? cloned : {};
    },
    getURL: function (path) {
      var text = path === null || path === undefined ? '' : String(path);
      var clean = text.split(/[?#]/)[0];
      var blob = lookupResource(normalizeResourcePath(clean));
      if (blob) return blob;
      blob = lookupResource(clean);
      if (blob) return blob;
      while (text.charAt(0) === '/') text = text.slice(1);
      return 'chrome-extension://' + EXT_ID + '/' + text;
    },
    openOptionsPage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('open-options-page', {}).then(voidValue);
      return invoke(promise, split.callback);
    },
    reload: function () {
      return undefined;
    },
    setUninstallURL: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getPlatformInfo: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(detectPlatformInfo()), split.callback);
    },
    requestUpdateCheck: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve({ status: 'no_update' }), split.callback);
    },
    onMessage: runtimeOnMessage.event,
    onInstalled: runtimeOnInstalled.event,
    onStartup: runtimeOnStartup.event,
    onConnect: runtimeOnConnect.event,
    onMessageExternal: runtimeOnMessageExternal.event,
    onConnectExternal: runtimeOnConnectExternal.event,
    onSuspend: runtimeOnSuspend.event,
    onUpdateAvailable: runtimeOnUpdateAvailable.event,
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
  runtimeObjectRef = runtime;
  runtime.lastError = undefined;

  function createActionNamespace(namespace, clicked) {
    var titleCache = {};
    var popupCache = {};
    var badgeTextCache = {};
    var badgeBgCache = {};
    var badgeTextColorCache = {};
    var enabledCache = {};
    var shownCache = {};
    function payloadFor(method, details) {
      return {
        name: namespace,
        op: namespace === 'action' ? method : namespace + '.' + method,
        details: details
      };
    }
    function normalizeDetails(value) {
      if (typeof value === 'number') return { tabId: value };
      return isObject(value) ? value : {};
    }
    function forwardSwallow(method, details, callback) {
      var promise = request('action', payloadFor(method, details)).then(voidValue, function () {
        return undefined;
      });
      return invoke(promise, callback);
    }
    var ns = {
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
      },
      setBadgeText: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        badgeTextCache[cacheKey(details)] =
          details.text === null || details.text === undefined ? '' : details.text;
        return invoke(Promise.resolve(undefined), split.callback);
      },
      getBadgeText: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        return invoke(Promise.resolve(cachedValue(badgeTextCache, details)), split.callback);
      },
      setBadgeBackgroundColor: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        badgeBgCache[cacheKey(details)] =
          details.color === null || details.color === undefined ? '' : details.color;
        return invoke(Promise.resolve(undefined), split.callback);
      },
      getBadgeBackgroundColor: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        return invoke(Promise.resolve(cachedValue(badgeBgCache, details)), split.callback);
      },
      setBadgeTextColor: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        badgeTextColorCache[cacheKey(details)] =
          details.color === null || details.color === undefined ? '' : details.color;
        return invoke(Promise.resolve(undefined), split.callback);
      },
      getBadgeTextColor: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        return invoke(Promise.resolve(cachedValue(badgeTextColorCache, details)), split.callback);
      },
      enable: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        enabledCache[cacheKey(details)] = true;
        return forwardSwallow('enable', details, split.callback);
      },
      disable: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        enabledCache[cacheKey(details)] = false;
        return forwardSwallow('disable', details, split.callback);
      },
      isEnabled: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        var key = cacheKey(details);
        var value = hasOwn(enabledCache, key) ? enabledCache[key] : true;
        return invoke(Promise.resolve(value), split.callback);
      },
      openPopup: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        var promise = request('action', payloadFor('openPopup', details)).then(voidValue);
        return invoke(promise, split.callback);
      },
      getUserSettings: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        return invoke(Promise.resolve({ colorScheme: 'light' }), split.callback);
      }
    };
    if (namespace === 'pageAction') {
      ns.show = function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        shownCache[cacheKey(details)] = true;
        return invoke(Promise.resolve(undefined), split.callback);
      };
      ns.hide = function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        shownCache[cacheKey(details)] = false;
        return invoke(Promise.resolve(undefined), split.callback);
      };
      ns.isShown = function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = normalizeDetails(split.args[0]);
        var key = cacheKey(details);
        var value = hasOwn(shownCache, key) ? shownCache[key] : false;
        return invoke(Promise.resolve(value), split.callback);
      };
    }
    return ns;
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
    getCurrent: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('tabs', { op: 'getCurrent' });
      return invoke(promise, split.callback);
    },
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('tabs', { op: 'query', queryInfo: {} });
      return invoke(promise, split.callback);
    },
    duplicate: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: tabs.duplicate'), split.callback);
    },
    reload: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    discard: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    highlight: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    move: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    captureVisibleTab: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: tabs.captureVisibleTab'), split.callback);
    },
    onUpdated: tabsOnUpdated.event,
    onActivated: tabsOnActivated.event,
    onCreated: tabsOnCreated.event,
    onRemoved: tabsOnRemoved.event,
    onHighlighted: tabsOnHighlighted.event,
    onMoved: tabsOnMoved.event,
    onAttached: tabsOnAttached.event,
    onDetached: tabsOnDetached.event,
    onReplaced: tabsOnReplaced.event,
    onZoomChange: tabsOnZoomChange.event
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

  function assertJsonSerializable(value, seen) {
    var type = typeof value;
    if (type === 'function' || type === 'undefined' || type === 'symbol' || type === 'bigint') {
      throw new TypeError('scripting.executeScript args must be JSON-serializable');
    }
    if (value !== null && type === 'object') {
      if (seen.indexOf(value) !== -1) throw new TypeError('scripting.executeScript args must be JSON-serializable');
      seen.push(value);
      if (Array.isArray(value)) {
        for (var i = 0; i < value.length; i++) assertJsonSerializable(value[i], seen);
      } else {
        var keys = Object.keys(value);
        for (var k = 0; k < keys.length; k++) assertJsonSerializable(value[keys[k]], seen);
      }
      seen.pop();
    }
  }
  function validateScriptArgs(args) {
    assertJsonSerializable(args, []);
    var text = JSON.stringify(args);
    if (text === undefined) throw new TypeError('scripting.executeScript args must be JSON-serializable');
    return JSON.parse(text);
  }

  var scripting = {
    executeScript: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = null;
      if (hasOwn(options, 'func') && options.func !== null && options.func !== undefined) {
        if (typeof options.func !== 'function') {
          promise = Promise.reject(new TypeError('scripting.executeScript func must be a function'));
        } else {
          var src = null;
          try {
            src = options.func.toString();
          } catch (err) {
            promise = Promise.reject(err instanceof TypeError ? err : new TypeError(String(err && err.message ? err.message : err)));
          }
          if (!promise && typeof src === 'string' && src.indexOf('[native code]') !== -1) {
            promise = Promise.reject(new TypeError('scripting.executeScript func must not be a native function'));
          }
          var validatedArgs;
          if (!promise) {
            try {
              validatedArgs = validateScriptArgs(hasOwn(options, 'args') ? options.args : []);
            } catch (err) {
              promise = Promise.reject(
                err instanceof TypeError ? err : new TypeError(String(err && err.message ? err.message : err))
              );
            }
          }
          if (!promise) {
            var clean = {};
            Object.keys(options).forEach(function (key) {
              if (key !== 'func' && key !== 'args') clean[key] = options[key];
            });
            clean.funcSource = src;
            clean.args = validatedArgs;
            promise = request('scripting', { op: 'executeScript', options: clean });
          }
        }
      } else {
        promise = request('scripting', { op: 'executeScript', options: options });
      }
      return invoke(promise, split.callback);
    },
    insertCSS: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('scripting', { op: 'insertCSS', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    },
    removeCSS: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('scripting', { op: 'removeCSS', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    },
    registerContentScripts: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var contentScripts = split.args[0];
      var promise = request('scripting', {
        op: 'registerContentScripts',
        contentScripts: contentScripts,
        options: contentScripts
      }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getRegisteredContentScripts: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var ids = split.args.length ? split.args[0] : undefined;
      var promise = request('scripting', {
        op: 'getRegisteredContentScripts',
        ids: ids,
        options: ids
      });
      return invoke(promise, split.callback);
    },
    unregisterContentScripts: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = split.args.length ? split.args[0] : undefined;
      var promise = request('scripting', {
        op: 'unregisterContentScripts',
        options: options,
        ids: isObject(options) ? options.ids : undefined
      }).then(voidValue);
      return invoke(promise, split.callback);
    },
    updateContentScripts: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var contentScripts = split.args[0];
      var promise = request('scripting', {
        op: 'updateContentScripts',
        contentScripts: contentScripts,
        options: contentScripts
      }).then(voidValue);
      return invoke(promise, split.callback);
    }
  };

  function escapeI18nSub(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function formatI18nString(text, subs, placeholders) {
    var source = String(text || '');
    var result = '';
    var i = 0;
    while (i < source.length) {
      var ch = source.charAt(i);
      if (ch !== '$') {
        result += ch;
        i += 1;
        continue;
      }
      var next = source.charAt(i + 1);
      if (next === '$') {
        result += '$';
        i += 2;
        continue;
      }
      if (next >= '1' && next <= '9') {
        var index = parseInt(next, 10) - 1;
        result += index < subs.length ? subs[index] : '';
        i += 2;
        continue;
      }
      var rest = source.slice(i);
      var match = /^\\$([A-Za-z0-9_@]+)\\$/.exec(rest);
      if (match) {
        var key = match[1].toLowerCase();
        if (placeholders && hasOwn(placeholders, key)) {
          result += placeholders[key];
          i += match[0].length;
          continue;
        }
      }
      result += '$';
      i += 1;
    }
    return result;
  }
  function lookupI18nEntry(name) {
    if (hasOwn(I18N_MESSAGES, name)) return I18N_MESSAGES[name];
    var lower = String(name).toLowerCase();
    if (hasOwn(I18N_MESSAGES, lower)) return I18N_MESSAGES[lower];
    var keys = Object.keys(I18N_MESSAGES);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === lower) return I18N_MESSAGES[keys[i]];
    }
    return undefined;
  }

  var i18n = {
    getMessage: function (messageName, substitutions, options) {
      if (typeof messageName !== 'string') return undefined;
      var opts = options;
      var subsInput = substitutions;
      if (subsInput && !Array.isArray(subsInput) && typeof subsInput === 'object' && !opts && hasOwn(subsInput, 'escapeLt')) {
        opts = subsInput;
        subsInput = undefined;
      }
      var lowerName = messageName.toLowerCase();
      var predefined = {
        '@@extension_id': EXT_ID,
        '@@ui_locale': UI_LANGUAGE,
        '@@bidi_dir': 'ltr',
        '@@bidi_dir_lang': 'en'
      };
      if (hasOwn(predefined, lowerName)) return predefined[lowerName];
      var entry = lookupI18nEntry(messageName);
      if (!entry || typeof entry.message !== 'string') return '';
      var rawSubs = [];
      if (typeof subsInput === 'string') rawSubs = [subsInput];
      else if (Array.isArray(subsInput)) rawSubs = subsInput;
      var shouldEscape = !(opts && opts.escapeLt === false);
      var subs = rawSubs.map(function (value) {
        var text = value === null || value === undefined ? '' : String(value);
        return shouldEscape ? escapeI18nSub(text) : text;
      });
      var placeholderValues = {};
      Object.keys(predefined).forEach(function (key) {
        placeholderValues[key.toLowerCase()] = predefined[key];
      });
      if (isObject(entry.placeholders)) {
        Object.keys(entry.placeholders).forEach(function (key) {
          var placeholder = entry.placeholders[key];
          var content = isObject(placeholder) && typeof placeholder.content === 'string' ? placeholder.content : '';
          placeholderValues[key.toLowerCase()] = formatI18nString(content, subs, {});
        });
      }
      return formatI18nString(entry.message, subs, placeholderValues);
    },
    getUILanguage: function () {
      return UI_LANGUAGE;
    },
    getAcceptLanguages: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([UI_LANGUAGE]), split.callback);
    },
    detectLanguage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(
        Promise.resolve({
          isReliable: false,
          languages: [{ language: UI_LANGUAGE, percentage: 100 }]
        }),
        split.callback
      );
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

  function stubWindowObject(id) {
    return {
      id: typeof id === 'number' ? id : 1,
      focused: true,
      top: true,
      type: 'normal',
      incognito: false,
      tabs: []
    };
  }
  function normalizePermissionBool(value) {
    if (typeof value === 'boolean') return value;
    if (isObject(value)) {
      if (hasOwn(value, 'contains')) return !!value.contains;
      if (hasOwn(value, 'granted')) return !!value.granted;
      if (hasOwn(value, 'result')) return normalizePermissionBool(value.result);
    }
    return !!value;
  }

  var contextMenuItems = {};
  var contextMenuOrder = [];
  var contextMenuCounter = 0;
  var contextMenus = {
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var props = isObject(split.args[0]) ? split.args[0] : {};
      var id =
        typeof props.id === 'string' && props.id ? props.id : 'menu-' + String(++contextMenuCounter);
      var item = deepClone(props);
      if (!isObject(item)) item = {};
      item.id = id;
      if (!hasOwn(contextMenuItems, id)) contextMenuOrder.push(id);
      contextMenuItems[id] = item;
      return invoke(Promise.resolve(id), split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = split.args[0];
      var props = isObject(split.args[1]) ? split.args[1] : {};
      if (typeof id === 'string' && id) {
        if (!hasOwn(contextMenuItems, id)) {
          contextMenuOrder.push(id);
          contextMenuItems[id] = { id: id };
        }
        Object.keys(props).forEach(function (key) {
          contextMenuItems[id][key] = props[key];
        });
        contextMenuItems[id].id = id;
      }
      return invoke(Promise.resolve(undefined), split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = split.args[0];
      if (typeof id === 'string' && hasOwn(contextMenuItems, id)) {
        delete contextMenuItems[id];
        contextMenuOrder = contextMenuOrder.filter(function (entry) {
          return entry !== id;
        });
      }
      return invoke(Promise.resolve(undefined), split.callback);
    },
    removeAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      contextMenuItems = {};
      contextMenuOrder = [];
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var items = [];
      contextMenuOrder.forEach(function (id) {
        if (hasOwn(contextMenuItems, id)) items.push(deepClone(contextMenuItems[id]));
      });
      return invoke(Promise.resolve(items), split.callback);
    },
    onClicked: createEvent().event,
    onShown: createEvent().event
  };

  var commandsList = null;
  function buildCommandsList() {
    var list = [];
    var manifestObject = isObject(MANIFEST) ? MANIFEST : {};
    var cmds = manifestObject.commands;
    if (isObject(cmds)) {
      Object.keys(cmds).forEach(function (name) {
        var def = isObject(cmds[name]) ? cmds[name] : {};
        var shortcut = '';
        if (isObject(def.suggested_key) && typeof def.suggested_key.default === 'string') {
          shortcut = def.suggested_key.default;
        } else if (typeof def.suggested_key === 'string') {
          shortcut = def.suggested_key;
        } else if (typeof def.shortcut === 'string') {
          shortcut = def.shortcut;
        }
        list.push({
          name: name,
          description: typeof def.description === 'string' ? def.description : '',
          shortcut: shortcut
        });
      });
    }
    var hasAction = !!(manifestObject.action || manifestObject.browser_action || manifestObject.page_action);
    var hasExecute = false;
    for (var ci = 0; ci < list.length; ci++) {
      if (list[ci].name === '_execute_action') hasExecute = true;
    }
    if (hasAction && !hasExecute) {
      list.push({ name: '_execute_action', description: '', shortcut: '' });
    }
    return list;
  }
  function currentCommands() {
    if (!commandsList) commandsList = buildCommandsList();
    return commandsList;
  }
  var commands = {
    onCommand: createEvent().event,
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(deepClone(currentCommands()) || []), split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var update = isObject(split.args[0]) ? split.args[0] : {};
      if (typeof update.name === 'string' && update.name) {
        var list = currentCommands();
        var found = null;
        for (var i = 0; i < list.length; i++) {
          if (list[i].name === update.name) found = list[i];
        }
        if (!found) {
          found = { name: update.name, description: '', shortcut: '' };
          list.push(found);
        }
        if (hasOwn(update, 'shortcut')) found.shortcut = update.shortcut;
        if (hasOwn(update, 'description')) found.description = update.description;
      }
      return invoke(Promise.resolve(undefined), split.callback);
    },
    reset: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var fresh = buildCommandsList();
      var name = typeof split.args[0] === 'string' ? split.args[0] : null;
      if (!name) {
        commandsList = fresh;
      } else {
        var freshEntry = null;
        for (var i = 0; i < fresh.length; i++) {
          if (fresh[i].name === name) freshEntry = fresh[i];
        }
        var list = currentCommands();
        for (var j = 0; j < list.length; j++) {
          if (list[j].name === name && freshEntry) {
            list[j].shortcut = freshEntry.shortcut;
            list[j].description = freshEntry.description;
          }
        }
      }
      return invoke(Promise.resolve(undefined), split.callback);
    }
  };

  var notificationCounter = 0;
  var notifications = {
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = '';
      if (typeof split.args[0] === 'string') {
        id = split.args[0];
      } else {
        notificationCounter += 1;
        id = 'notification-' + String(notificationCounter);
      }
      return invoke(Promise.resolve(id), split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(true), split.callback);
    },
    clear: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(true), split.callback);
    },
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve({}), split.callback);
    },
    getPermissionLevel: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve('granted'), split.callback);
    },
    onClosed: createEvent().event,
    onClicked: createEvent().event,
    onButtonClicked: createEvent().event,
    onShowSettings: createEvent().event
  };

  var cookies = {
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(null), split.callback);
    },
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    set: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = split.args[0];
      return invoke(Promise.resolve(details), split.callback);
    },
    getAllCookieStores: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([{ id: '0' }]), split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(null), split.callback);
    },
    onChanged: createEvent().event
  };

  var downloads = {
    download: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(1), split.callback);
    },
    search: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    pause: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    resume: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    cancel: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    erase: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    removeFile: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    show: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    showDefaultFolder: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    open: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    setShelfEnabled: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    setUiOptions: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getFileIcon: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(''), split.callback);
    },
    onCreated: createEvent().event,
    onChanged: createEvent().event,
    onDetermined: createEvent().event,
    onErased: createEvent().event,
    onMoved: createEvent().event,
    onStarted: createEvent().event,
    onPaused: createEvent().event,
    onResumed: createEvent().event,
    onInterrupted: createEvent().event,
    onCancelled: createEvent().event,
    onCompleted: createEvent().event
  };

  var history = {
    search: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    getVisits: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    deleteUrl: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    deleteRange: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    addUrl: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    onVisited: createEvent().event,
    onVisitRemoved: createEvent().event
  };

  var bookmarks = {
    getTree: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([{ id: '0', title: '', children: [] }]), split.callback);
    },
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    getRecent: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    getSubTree: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    getChildren: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    search: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var result = {
        id: '1',
        parentId: typeof details.parentId === 'string' ? details.parentId : '0',
        title: typeof details.title === 'string' ? details.title : '',
        dateAdded: Date.now()
      };
      if (typeof details.url === 'string') result.url = details.url;
      if (typeof details.index === 'number') result.index = details.index;
      if (typeof details.type === 'string') result.type = details.type;
      return invoke(Promise.resolve(result), split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    move: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    removeTree: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    onCreated: createEvent().event,
    onChanged: createEvent().event,
    onRemoved: createEvent().event,
    onChildrenReordered: createEvent().event,
    onImportEnded: createEvent().event,
    onImportBegan: createEvent().event
  };

  var identity = {
    getProfileUserInfo: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve({ email: '', id: '', link: '' }), split.callback);
    },
    getRedirectURL: function () {
      return 'https://' + EXT_ID + '.chromiumapp.org/';
    },
    getAuthToken: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: identity.getAuthToken'), split.callback);
    },
    launchWebAuthFlow: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: identity.launchWebAuthFlow'), split.callback);
    },
    onSignInChanged: createEvent().event
  };

  var declarativeNetRequest = {
    ResourceType: {
      MAIN_FRAME: 'main_frame',
      SUB_FRAME: 'sub_frame',
      STYLESHEET: 'stylesheet',
      SCRIPT: 'script',
      IMAGE: 'image',
      FONT: 'font',
      OBJECT: 'object',
      XMLHTTPREQUEST: 'xmlhttprequest',
      PING: 'ping',
      CSP_REPORT: 'csp_report',
      MEDIA: 'media',
      WEBSOCKET: 'websocket',
      WEBTRANSPORT: 'webtransport',
      WEBBUNDLE: 'webbundle',
      OTHER: 'other'
    },
    RuleActionType: {
      BLOCK: 'block',
      REDIRECT: 'redirect',
      ALLOW: 'allow',
      UPGRADE_SCHEME: 'upgradeScheme',
      MODIFY_HEADERS: 'modifyHeaders',
      ALLOW_ALL_REQUESTS: 'allowAllRequests'
    },
    HeaderOperation: {
      APPEND: 'append',
      SET: 'set',
      REMOVE: 'remove',
      REQUEST_HEADERS: 'requestHeaders',
      RESPONSE_HEADERS: 'responseHeaders',
      REQUEST: 'request',
      RESPONSE: 'response'
    },
    updateDynamicRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    updateSessionRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getDynamicRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    getSessionRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    updateEnabledRulesets: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getEnabledRulesets: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    setExtensionActionOptions: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getMatchedRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve({ rulesMatchedInfo: [] }), split.callback);
    },
    isRequestMethodSupported: function (method) {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      if (split.callback) return invoke(Promise.resolve(true), split.callback);
      return typeof method === 'string' && method.length > 0;
    },
    onRuleMatchedDebug: createEvent().event
  };

  var declarativeContent = {
    onPageChanged: createEvent().event,
    addRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    removeRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    PageStateMatcher: function () {
      return {};
    },
    ShowPageAction: function () {
      return {};
    },
    ShowAction: function () {
      return {};
    },
    RequestContentScript: function () {
      return {};
    }
  };

  var sidePanel = {
    setOptions: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getOptions: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve({}), split.callback);
    },
    open: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    setPanelBehavior: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    getPanelBehavior: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve({ openPanelOnActionClick: false }), split.callback);
    }
  };

  var omnibox = {
    onInputStarted: createEvent().event,
    onInputChanged: createEvent().event,
    onInputEntered: createEvent().event,
    onInputCancelled: createEvent().event,
    setDefaultSuggestion: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    }
  };

  var permissions = {
    contains: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('permissions', {
        op: 'contains',
        permissions: details.permissions,
        origins: details.origins
      }).then(
        function (value) {
          return normalizePermissionBool(value);
        },
        function () {
          return false;
        }
      );
      return invoke(promise, split.callback);
    },
    request: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('permissions', {
        op: 'request',
        permissions: details.permissions,
        origins: details.origins
      });
      return invoke(promise, split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('permissions', {
        op: 'remove',
        permissions: details.permissions,
        origins: details.origins
      });
      return invoke(promise, split.callback);
    }
  };

  var windows = {
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    },
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = typeof split.args[0] === 'number' ? split.args[0] : 1;
      return invoke(Promise.resolve(stubWindowObject(id)), split.callback);
    },
    getCurrent: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(stubWindowObject(1)), split.callback);
    },
    getLastFocused: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(stubWindowObject(1)), split.callback);
    },
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: windows.create'), split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = typeof split.args[0] === 'number' ? split.args[0] : 1;
      return invoke(Promise.resolve(stubWindowObject(id)), split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(undefined), split.callback);
    },
    onCreated: createEvent().event,
    onRemoved: createEvent().event,
    onFocusChanged: createEvent().event
  };

  var webNavigation = {
    onBeforeNavigate: createEvent().event,
    onCommitted: createEvent().event,
    onCompleted: createEvent().event,
    onHistoryStateUpdated: createEvent().event,
    onReferenceFragmentUpdated: createEvent().event,
    onErrorOccurred: createEvent().event,
    getFrame: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(null), split.callback);
    },
    getAllFrames: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve([]), split.callback);
    }
  };

  try {
    if (typeof globalThis.fetch === 'function' && !globalThis.fetch.__superfissionWrapped) {
      var nativeFetch = globalThis.fetch;
      try {
        nativeFetch = nativeFetch.bind(globalThis);
      } catch (err) {}
      var wrappedFetch = function (input, init) {
        var urlString = null;
        try {
          if (typeof input === 'string') urlString = input;
          else if (input && typeof URL !== 'undefined' && input instanceof URL) urlString = input.toString();
          else if (input && typeof input.url === 'string') urlString = input.url;
        } catch (err) {}
        if (urlString !== null) {
          var resolvedFetch = resourceForUrl(urlString);
          if (resolvedFetch.kind === 'resource') {
            return init !== undefined ? nativeFetch(resolvedFetch.blobUrl, init) : nativeFetch(resolvedFetch.blobUrl);
          }
          if (resolvedFetch.kind === 'missing-extension' || resolvedFetch.kind === 'missing-relative') {
            try {
              return Promise.resolve(new Response('Not Found', { status: 404, statusText: 'Not Found' }));
            } catch (err) {
              return Promise.reject(err);
            }
          }
        }
        return nativeFetch.apply(this, arguments);
      };
      wrappedFetch.__superfissionWrapped = true;
      wrappedFetch.__superfissionNative = nativeFetch;
      globalThis.fetch = wrappedFetch;
    }
  } catch (err) {}
  try {
    if (
      typeof globalThis.XMLHttpRequest === 'function' &&
      globalThis.XMLHttpRequest.prototype &&
      typeof globalThis.XMLHttpRequest.prototype.open === 'function' &&
      !globalThis.XMLHttpRequest.prototype.open.__superfissionWrapped
    ) {
      var nativeXhrOpen = globalThis.XMLHttpRequest.prototype.open;
      var wrappedXhrOpen = function (method, url) {
        var xhrArgs = Array.prototype.slice.call(arguments);
        try {
          var xhrUrl = null;
          if (typeof url === 'string') xhrUrl = url;
          else if (url && typeof url.toString === 'function') xhrUrl = url.toString();
          if (xhrUrl !== null) {
            var resolvedXhr = resourceForUrl(xhrUrl);
            try {
              this.__superfissionResolvedUrl =
                resolvedXhr.kind === 'resource'
                  ? resolvedXhr.blobUrl
                  : resolvedXhr.path
                    ? 'chrome-extension://' + EXT_ID + '/' + resolvedXhr.path
                    : xhrUrl;
            } catch (err2) {}
            if (resolvedXhr.kind === 'resource') xhrArgs[1] = resolvedXhr.blobUrl;
            else if (resolvedXhr.kind === 'missing-extension' || resolvedXhr.kind === 'missing-relative') {
              xhrArgs[1] = 'chrome-extension://' + EXT_ID + '/' + resolvedXhr.path;
            }
          }
        } catch (err) {}
        return nativeXhrOpen.apply(this, xhrArgs);
      };
      wrappedXhrOpen.__superfissionWrapped = true;
      globalThis.XMLHttpRequest.prototype.open = wrappedXhrOpen;
    }
  } catch (err) {}

  var chromeObject = {
    runtime: runtime,
    storage: storage,
    action: action,
    browserAction: browserAction,
    pageAction: pageAction,
    tabs: tabs,
    alarms: alarms,
    scripting: scripting,
    webRequest: webRequest,
    i18n: i18n,
    extension: { getURL: runtime.getURL },
    contextMenus: contextMenus,
    commands: commands,
    notifications: notifications,
    cookies: cookies,
    downloads: downloads,
    history: history,
    bookmarks: bookmarks,
    identity: identity,
    declarativeNetRequest: declarativeNetRequest,
    declarativeContent: declarativeContent,
    sidePanel: sidePanel,
    omnibox: omnibox,
    permissions: permissions,
    windows: windows,
    webNavigation: webNavigation
  };
  globalThis.chrome = chromeObject;
  try {
    if (typeof globalThis.browser === 'undefined' || globalThis.browser === null) {
      globalThis.browser = chromeObject;
    }
  } catch (err) {}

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
    var responded = false;
    function sendResponse(response) {
      if (responded) return;
      responded = true;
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
    var results = runtimeOnMessage.fireCollect([message, { id: EXT_ID }, sendResponse]);
    var keepOpen = false;
    for (var i = 0; i < results.length; i++) {
      var listenerResult = results[i];
      if (listenerResult === true) {
        keepOpen = true;
      } else if (
        listenerResult &&
        (typeof listenerResult === 'object' || typeof listenerResult === 'function') &&
        typeof listenerResult.then === 'function'
      ) {
        keepOpen = true;
        (function (promiseResult) {
          promiseResult.then(
            function (value) {
              sendResponse(value);
            },
            function (err) {
              try {
                if (typeof console !== 'undefined' && console && console.error) console.error(err);
              } catch (err2) {}
              sendResponse(undefined);
            }
          );
        })(listenerResult);
      }
    }
    if (!responded && !keepOpen) sendResponse(undefined);
  }
  function dispatchTabsEvent(data) {
    var payload = payloadOf(data);
    var rawName = (isObject(payload) && payload.name) || data.name || data.type || '';
    var tab = extractTab(payload, data);
    var name = normalizeEventName(rawName);
    var tabId;
    if (isObject(payload) && payload.tabId !== null && payload.tabId !== undefined) tabId = payload.tabId;
    else if (isObject(data) && data.tabId !== null && data.tabId !== undefined) tabId = data.tabId;
    else if (isObject(tab) && tab.id !== null && tab.id !== undefined) tabId = tab.id;
    else if (isObject(payload) && isObject(payload.activeInfo) && payload.activeInfo.tabId !== undefined)
      tabId = payload.activeInfo.tabId;
    if (name === 'updated') {
      var changeInfo =
        isObject(payload) && isObject(payload.changeInfo)
          ? payload.changeInfo
          : isObject(data) && isObject(data.changeInfo)
            ? data.changeInfo
            : {};
      tabsOnUpdated.fire(tabId, changeInfo, tab);
    } else if (name === 'activated' || name === 'active') {
      var activeInfo =
        isObject(payload) && isObject(payload.activeInfo)
          ? payload.activeInfo
          : isObject(data) && isObject(data.activeInfo)
            ? data.activeInfo
            : isObject(tab)
              ? { tabId: tab.id, windowId: tab.windowId }
              : { tabId: tabId, windowId: isObject(payload) ? payload.windowId : undefined };
      tabsOnActivated.fire(activeInfo);
    } else if (name === 'created' || name === 'create') {
      tabsOnCreated.fire(tab);
    } else if (name === 'removed' || name === 'remove') {
      var removeInfo =
        isObject(payload) && isObject(payload.removeInfo)
          ? payload.removeInfo
          : isObject(data) && isObject(data.removeInfo)
            ? data.removeInfo
            : {
                windowId: isObject(tab) ? tab.windowId : isObject(payload) ? payload.windowId : undefined,
                isWindowClosing: false
              };
      tabsOnRemoved.fire(tabId, removeInfo);
    } else if (name === 'highlighted') {
      var highlightInfo =
        isObject(payload) && isObject(payload.highlightInfo)
          ? payload.highlightInfo
          : isObject(payload) && hasOwn(payload, 'highlightInfo')
            ? payload.highlightInfo
            : isObject(payload)
              ? payload
              : tab;
      tabsOnHighlighted.fire(highlightInfo);
    } else if (name === 'moved') {
      var moveInfo =
        isObject(payload) && isObject(payload.moveInfo)
          ? payload.moveInfo
          : isObject(payload)
            ? payload
            : {};
      tabsOnMoved.fire(tabId, moveInfo);
    } else if (name === 'attached') {
      var attachInfo =
        isObject(payload) && isObject(payload.attachInfo)
          ? payload.attachInfo
          : isObject(payload)
            ? payload
            : {};
      tabsOnAttached.fire(tabId, attachInfo);
    } else if (name === 'detached') {
      var detachInfo =
        isObject(payload) && isObject(payload.detachInfo)
          ? payload.detachInfo
          : isObject(payload)
            ? payload
            : {};
      tabsOnDetached.fire(tabId, detachInfo);
    } else if (name === 'replaced') {
      var addedTabId =
        isObject(payload) && payload.addedTabId !== undefined
          ? payload.addedTabId
          : tabId;
      var removedTabId = isObject(payload) ? payload.removedTabId : undefined;
      tabsOnReplaced.fire(addedTabId, removedTabId);
    } else if (name === 'zoomchange') {
      var zoomInfo =
        isObject(payload) && isObject(payload.zoomChangeInfo)
          ? payload.zoomChangeInfo
          : isObject(payload) && isObject(payload.zoomInfo)
            ? payload.zoomInfo
            : isObject(payload)
              ? payload
              : {};
      tabsOnZoomChange.fire(zoomInfo);
    }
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
    else if (name === 'updateavailable') runtimeOnUpdateAvailable.fire(details);
    else if (name === 'suspend') runtimeOnSuspend.fire(details);
    else if (name === 'messageexternal' || name === 'message-external') {
      var extMessage = isObject(details) && hasOwn(details, 'message') ? details.message : details;
      var extSender =
        isObject(details) && hasOwn(details, 'sender') ? details.sender : { id: EXT_ID };
      var extRequestId = null;
      if (hasOwn(data, 'id')) extRequestId = data.id;
      else if (isObject(payload) && hasOwn(payload, 'id')) extRequestId = payload.id;
      var extResponded = false;
      function sendExternalResponse(response) {
        if (extResponded) return;
        extResponded = true;
        try {
          postToHost({
            ns: NS,
            extId: EXT_ID,
            kind: 'runtime-message-result',
            id: extRequestId,
            payload: { response: response, result: response },
            response: response
          });
        } catch (err) {}
      }
      runtimeOnMessageExternal.fire(extMessage, extSender, sendExternalResponse);
    } else if (name === 'connectexternal' || name === 'connect-external') {
      runtimeOnConnectExternal.fire(details);
    }
  }
  function dispatchStorageEvent(data) {
    var payload = payloadOf(data);
    if (!isObject(payload)) return;
    var area = typeof payload.area === 'string' ? payload.area : 'local';
    var changes = isObject(payload.changes) ? payload.changes : {};
    var target = storageChangedEvents[area];
    if (target) target.fire(changes, area);
    storageOnChanged.fire(changes, area);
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
    return source
        .replace("__SUPERFISSION_EXT_ID_JSON__", () => JSON.stringify(extId))
        .replace("__SUPERFISSION_MANIFEST_JSON__", () => JSON.stringify(manifest ?? {}))
        .replace(
            "__SUPERFISSION_I18N_JSON__",
            () => JSON.stringify(i18n ?? { messages: {}, uiLanguage: "en" })
        )
        .replace("__SUPERFISSION_RESOURCES_JSON__", () => JSON.stringify(resources ?? {}))
        .replace("__SUPERFISSION_SW_DIR_JSON__", () => JSON.stringify(swDir ?? ""));
}
