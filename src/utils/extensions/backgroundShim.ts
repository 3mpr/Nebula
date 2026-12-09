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
    text = text.replace(/^(tabs?|alarm|runtime|action)[-_]/i, '');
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
  var actionOnClicked = createEvent();
  var tabsOnUpdated = createEvent();
  var tabsOnActivated = createEvent();
  var tabsOnCreated = createEvent();
  var tabsOnRemoved = createEvent();
  var alarmsOnAlarm = createEvent();
  var storageChangedEvents = {};

  var titleCache = {};
  var popupCache = {};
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
    sendMessage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var payload = { op: 'sendMessage', message: split.args[0] };
      if (isObject(split.args[1])) payload.options = split.args[1];
      var promise = request('runtime-message', payload).then(unwrapResponse);
      return invoke(promise, split.callback);
    }
  };

  var action = {
    onClicked: actionOnClicked.event,
    setTitle: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      titleCache[cacheKey(details)] = details.title === null || details.title === undefined ? '' : details.title;
      var promise = request('action', { op: 'setTitle', details: details }).then(voidValue);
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
      var promise = request('action', { op: 'setIcon', details: details }).then(voidValue);
      return invoke(promise, split.callback);
    },
    setPopup: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      popupCache[cacheKey(details)] = details.popup === null || details.popup === undefined ? '' : details.popup;
      var promise = request('action', { op: 'setPopup', details: details }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getPopup: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      return invoke(Promise.resolve(cachedValue(popupCache, details)), split.callback);
    }
  };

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

  globalThis.chrome = {
    runtime: runtime,
    storage: storage,
    action: action,
    tabs: tabs,
    alarms: alarms,
    scripting: scripting,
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
  function dispatchActionEvent(data) {
    var payload = payloadOf(data);
    actionOnClicked.fire(extractTab(payload, data));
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
    var data;
    if (isObject(event) && hasOwn(event, 'data') && event.data !== undefined) data = event.data;
    else data = event;
    if (!isObject(data)) return;
    if (hasOwn(data, 'ns') && data.ns !== null && data.ns !== undefined && data.ns !== NS) return;
    if (hasOwn(data, 'extId') && data.extId !== null && data.extId !== undefined && data.extId !== EXT_ID) return;
    if (hasOwn(data, 'responseFor')) {
      resolvePending(data, true);
      return;
    }
    var kind = data.kind || data.type || '';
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
    if (kind === 'action-event' || kind === 'action-clicked') {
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
    if (kind === 'action' && isObject(payload)) {
      if (normalizeEventName(payload.name || payload.op || '') === 'clicked') dispatchActionEvent(data);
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
