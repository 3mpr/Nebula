/**
 * Source to prepend to an MV2 background page script running inside a
 * sandboxed iframe (window realm). It installs `globalThis.chrome` and
 * forwards API calls to the host page over `postMessage` using the envelope
 * `{ ns: 'superfission-ext', extId, kind, id, payload }`, mirroring the MV3
 * service-worker shim in `../backgroundShim.ts`. Because the iframe has an
 * opaque origin, outgoing messages are posted to `window.parent` with
 * targetOrigin `'*'`, and incoming messages are only accepted from
 * `window.parent` with `ns === 'superfission-ext'`.
 *
 * MV2 differences from the worker shim: `browserAction`, `pageAction`, and
 * `action` all map to host kind `action` with passthrough ops
 * (`browserAction.setTitle`, `pageAction.show`, `action.enable`, ...);
 * `tabs.executeScript` / `tabs.insertCSS` are the legacy forms translated
 * to kind `scripting`; `runtime.connect` returns a local Port and incoming
 * `port-connect` / `port-message` / `port-disconnect` kinds drive
 * `runtime.onConnect` and Port listeners; `chrome.webRequest` listeners
 * register locally but never fire (a warning is logged once).
 */
export function backgroundPageShimSource(extId: string): string {
    const source = `(function () {
  'use strict';
  var EXT_ID = __SUPERFISSION_EXT_ID_JSON__;
  var NS = 'superfission-ext';
  var counter = 0;
  var pending = {};
  var ports = {};
  var portCounter = 0;

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }
  function isObject(value) {
    return !!value && typeof value === 'object';
  }
  function getWindowObject() {
    try {
      if (typeof window !== 'undefined' && window) return window;
    } catch (err) {}
    return typeof globalThis !== 'undefined' ? globalThis : null;
  }
  function getParentWindow() {
    var win = getWindowObject();
    try {
      if (win && win.parent) return win.parent;
    } catch (err) {}
    return win;
  }
  function postToHost(message) {
    var parent = getParentWindow();
    if (parent && typeof parent.postMessage === 'function') {
      parent.postMessage(message, '*');
      return;
    }
    if (
      typeof globalThis !== 'undefined' &&
      globalThis !== parent &&
      typeof globalThis.postMessage === 'function'
    ) {
      globalThis.postMessage(message, '*');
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
  var runtimeOnConnect = createEvent();
  var tabsOnUpdated = createEvent();
  var tabsOnActivated = createEvent();
  var tabsOnCreated = createEvent();
  var tabsOnRemoved = createEvent();
  var alarmsOnAlarm = createEvent();
  var storageChangedEvents = {};
  var actionClickedEvents = {};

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

  function nextPortId() {
    portCounter += 1;
    return 'port-' + portCounter;
  }
  class Port {
    constructor(portId, name, sender) {
      this.portId = portId;
      this.id = portId;
      this.name = typeof name === 'string' ? name : '';
      this.sender = sender;
      var messageEvent = createEvent();
      var disconnectEvent = createEvent();
      this._messageEvent = messageEvent;
      this._disconnectEvent = disconnectEvent;
      this.onMessage = messageEvent.event;
      this.onDisconnect = disconnectEvent.event;
      this._disconnected = false;
    }
    postMessage(message) {
      if (this._disconnected) throw new Error('Port disconnected');
      postToHost({
        ns: NS,
        extId: EXT_ID,
        kind: 'port-message',
        payload: { portId: this.portId, message: message }
      });
    }
    disconnect() {
      if (this._disconnected) return;
      this._disconnected = true;
      if (ports[this.portId] === this) delete ports[this.portId];
      try {
        postToHost({
          ns: NS,
          extId: EXT_ID,
          kind: 'port-disconnect',
          payload: { portId: this.portId }
        });
      } catch (err) {}
      this._disconnectEvent.fire(this);
    }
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
    onConnect: runtimeOnConnect.event,
    sendMessage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var payload = { op: 'sendMessage', message: split.args[0] };
      if (isObject(split.args[1])) payload.options = split.args[1];
      var promise = request('runtime-message', payload).then(unwrapResponse);
      return invoke(promise, split.callback);
    },
    connect: function () {
      var first = arguments[0];
      var second = arguments[1];
      var name = '';
      if (typeof first === 'string' && !(isObject(second) && typeof second.name === 'string')) {
        name = first;
      } else if (isObject(first) && typeof first.name === 'string') {
        name = first.name;
      } else if (isObject(second) && typeof second.name === 'string') {
        name = second.name;
      }
      var portId = nextPortId();
      var port = new Port(portId, name, undefined);
      ports[portId] = port;
      return port;
    }
  };

  function createActionNamespace(nsName) {
    var clicked = createEvent();
    actionClickedEvents[nsName] = clicked;
    var nsTitleCache = {};
    var nsPopupCache = {};
    var nsBadgeCache = {};
    function detailsArg(split) {
      return isObject(split.args[0]) ? split.args[0] : {};
    }
    function forward(payload, callback) {
      var promise = request('action', payload).then(voidValue);
      return invoke(promise, callback);
    }
    function tabAction(opSuffix) {
      return function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var tabId = null;
        if (typeof split.args[0] === 'number') tabId = split.args[0];
        else if (isObject(split.args[0]) && typeof split.args[0].tabId === 'number') tabId = split.args[0].tabId;
        var payload = { op: nsName + '.' + opSuffix };
        if (tabId !== null) {
          payload.tabId = tabId;
          payload.details = { tabId: tabId };
        }
        return forward(payload, split.callback);
      };
    }
    var namespace = {
      onClicked: clicked.event,
      setTitle: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        nsTitleCache[cacheKey(details)] = details.title === null || details.title === undefined ? '' : details.title;
        return forward({ op: nsName + '.setTitle', details: details }, split.callback);
      },
      getTitle: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        return invoke(Promise.resolve(cachedValue(nsTitleCache, details)), split.callback);
      },
      setIcon: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        return forward({ op: nsName + '.setIcon', details: details }, split.callback);
      },
      setPopup: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        nsPopupCache[cacheKey(details)] = details.popup === null || details.popup === undefined ? '' : details.popup;
        return forward({ op: nsName + '.setPopup', details: details }, split.callback);
      },
      getPopup: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        return invoke(Promise.resolve(cachedValue(nsPopupCache, details)), split.callback);
      },
      setBadgeText: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        nsBadgeCache[cacheKey(details)] = details.text === null || details.text === undefined ? '' : details.text;
        return forward({ op: nsName + '.setBadgeText', details: details }, split.callback);
      },
      getBadgeText: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        return invoke(Promise.resolve(cachedValue(nsBadgeCache, details)), split.callback);
      },
      enable: tabAction('enable'),
      disable: tabAction('disable')
    };
    if (nsName === 'pageAction') {
      namespace.show = tabAction('show');
      namespace.hide = tabAction('hide');
    }
    return namespace;
  }
  var browserAction = createActionNamespace('browserAction');
  var pageAction = createActionNamespace('pageAction');
  var action = createActionNamespace('action');

  function legacyScriptOptions(args) {
    var tabId = null;
    var details = {};
    if (typeof args[0] === 'number') {
      tabId = args[0];
      if (isObject(args[1])) details = args[1];
    } else if (isObject(args[0])) {
      details = args[0];
      if (typeof details.tabId === 'number') tabId = details.tabId;
    }
    var options = {};
    Object.keys(details).forEach(function (key) {
      options[key] = details[key];
    });
    if (tabId !== null) options.tabId = tabId;
    return options;
  }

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
      var options = legacyScriptOptions(split.args);
      var promise = request('scripting', { op: 'executeScript', options: options });
      return invoke(promise, split.callback);
    },
    insertCSS: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = legacyScriptOptions(split.args);
      var promise = request('scripting', { op: 'insertCSS', options: options }).then(voidValue);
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

  function createWebRequest() {
    var warned = false;
    function warnOnce() {
      if (warned) return;
      warned = true;
      try {
        if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
          console.warn('chrome.webRequest listeners do not fire in Superfission MV2 v1');
        }
      } catch (err) {}
    }
    function createEventObject() {
      var registered = createEvent();
      var eventObject = registered.event;
      var originalAdd = eventObject.addListener;
      eventObject.addListener = function (fn) {
        warnOnce();
        originalAdd(fn);
      };
      return eventObject;
    }
    function unsupported() {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = Promise.reject(new Error('unsupported-api'));
      return invoke(promise, split.callback);
    }
    var target = {
      onBeforeRequest: createEventObject(),
      onBeforeSendHeaders: createEventObject(),
      onSendHeaders: createEventObject(),
      onHeadersReceived: createEventObject(),
      onCompleted: createEventObject(),
      onErrorOccurred: createEventObject(),
      onAuthRequired: createEventObject(),
      handlerBehaviorChanged: unsupported
    };
    if (typeof Proxy === 'undefined') return target;
    var cache = {};
    return new Proxy(target, {
      get: function (obj, prop, receiver) {
        if (prop === 'then' || prop === 'toJSON') return undefined;
        if (prop in obj) return Reflect.get(obj, prop, receiver);
        if (typeof prop !== 'string') return undefined;
        if (prop === 'length' || prop === 'name' || prop === 'prototype' || prop === 'inspect') return undefined;
        if (!cache[prop]) cache[prop] = unsupported;
        return cache[prop];
      }
    });
  }
  var webRequest = createWebRequest();

  var chromeObject = {
    runtime: runtime,
    storage: storage,
    browserAction: browserAction,
    pageAction: pageAction,
    action: action,
    tabs: tabs,
    alarms: alarms,
    scripting: scripting,
    i18n: i18n,
    webRequest: webRequest
  };
  globalThis.chrome = chromeObject;
  try {
    var winObject = getWindowObject();
    if (winObject && winObject !== globalThis) winObject.chrome = chromeObject;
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
    var sender = { id: EXT_ID };
    if (isObject(payload) && isObject(payload.sender)) sender = payload.sender;
    else if (isObject(data.sender)) sender = data.sender;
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
    runtimeOnMessage.fire(message, sender, sendResponse);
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
  function extractActionNamespace(payload, data) {
    var candidates = [];
    if (isObject(payload)) {
      candidates.push(payload.namespace, payload.actionNamespace, payload.api, payload.op, payload.name, payload.event);
    }
    candidates.push(data.namespace, data.actionNamespace, data.api, data.op, data.name, data.event);
    for (var i = 0; i < candidates.length; i++) {
      var candidate = candidates[i];
      if (typeof candidate !== 'string' || !candidate) continue;
      var lower = candidate.toLowerCase();
      if (lower.indexOf('browseraction') === 0) return 'browserAction';
      if (lower.indexOf('pageaction') === 0) return 'pageAction';
      if (lower.indexOf('action') === 0) return 'action';
    }
    return null;
  }
  function dispatchActionEvent(data) {
    var payload = payloadOf(data);
    var tab = extractTab(payload, data);
    var nsName = extractActionNamespace(payload, data);
    if (nsName && actionClickedEvents[nsName]) {
      actionClickedEvents[nsName].fire(tab);
      return;
    }
    Object.keys(actionClickedEvents).forEach(function (key) {
      actionClickedEvents[key].fire(tab);
    });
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
  function extractPortId(payload, data) {
    if (isObject(payload)) {
      if (payload.portId !== null && payload.portId !== undefined) return payload.portId;
      if (payload.remotePortId !== null && payload.remotePortId !== undefined) return payload.remotePortId;
      if (payload.remoteId !== null && payload.remoteId !== undefined) return payload.remoteId;
      if (isObject(payload.port)) {
        if (payload.port.portId !== null && payload.port.portId !== undefined) return payload.port.portId;
        if (payload.port.id !== null && payload.port.id !== undefined) return payload.port.id;
      }
      if (payload.id !== null && payload.id !== undefined) return payload.id;
    }
    if (data.portId !== null && data.portId !== undefined) return data.portId;
    return null;
  }
  function dispatchPortConnect(data) {
    var payload = payloadOf(data);
    var source = isObject(payload) ? payload : data;
    var remoteId = extractPortId(payload, data);
    var name = '';
    if (typeof source.name === 'string') name = source.name;
    else if (isObject(source.port) && typeof source.port.name === 'string') name = source.port.name;
    var sender = { id: EXT_ID };
    if (isObject(source.sender)) sender = source.sender;
    else if (isObject(source.port) && isObject(source.port.sender)) sender = source.port.sender;
    else if (isObject(data.sender)) sender = data.sender;
    var port = new Port(remoteId !== null && remoteId !== undefined ? remoteId : nextPortId(), name, sender);
    ports[port.portId] = port;
    runtimeOnConnect.fire(port);
  }
  function dispatchPortMessage(data) {
    var payload = payloadOf(data);
    var portId = extractPortId(payload, data);
    if (portId === null || portId === undefined) return;
    var port = ports[portId];
    if (!port || port._disconnected) return;
    var message;
    if (isObject(payload) && hasOwn(payload, 'message')) message = payload.message;
    else if (hasOwn(data, 'message')) message = data.message;
    else if (isObject(payload) && hasOwn(payload, 'msg')) message = payload.msg;
    else message = payload;
    port._messageEvent.fire(message, port);
  }
  function dispatchPortDisconnect(data) {
    var payload = payloadOf(data);
    var portId = extractPortId(payload, data);
    if (portId === null || portId === undefined) return;
    var port = ports[portId];
    if (!port) return;
    if (ports[portId] === port) delete ports[portId];
    if (!port._disconnected) {
      port._disconnected = true;
      port._disconnectEvent.fire(port);
    }
  }
  function handleHostMessage(event) {
    if (event && event.isTrusted === false) return;
    var parentWindow = getParentWindow();
    if (
      event &&
      (typeof event === 'object' || typeof event === 'function') &&
      'source' in event &&
      parentWindow &&
      event.source !== parentWindow
    ) {
      return;
    }
    var data;
    if (event && hasOwn(event, 'data') && event.data !== undefined) data = event.data;
    else data = event;
    if (!isObject(data)) return;
    if (data.ns !== NS) return;
    if (hasOwn(data, 'extId') && data.extId !== null && data.extId !== undefined && data.extId !== EXT_ID) return;
    if (hasOwn(data, 'responseFor')) {
      resolvePending(data, true);
      return;
    }
    var kind = data.kind || data.type || '';
    if (kind === 'port-connect') {
      dispatchPortConnect(data);
      return;
    }
    if (kind === 'port-message') {
      dispatchPortMessage(data);
      return;
    }
    if (kind === 'port-disconnect') {
      dispatchPortDisconnect(data);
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
      var clickedName = String(payload.name || payload.op || payload.event || '');
      if (/clicked/i.test(clickedName)) dispatchActionEvent(data);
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
    var candidates = [];
    var win = getWindowObject();
    if (win) candidates.push(win);
    if (typeof globalThis !== 'undefined' && globalThis !== win) candidates.push(globalThis);
    for (var i = 0; i < candidates.length; i++) {
      var candidate = candidates[i];
      if (candidate && typeof candidate.addEventListener === 'function') {
        try {
          candidate.addEventListener('message', handleHostMessage);
          return;
        } catch (err) {}
      }
    }
    for (var j = 0; j < candidates.length; j++) {
      var fallback = candidates[j];
      if (fallback) {
        try {
          fallback.onmessage = handleHostMessage;
          return;
        } catch (err) {}
      }
    }
  }
  registerHostListener();
})();`;
    return source.replace("__SUPERFISSION_EXT_ID_JSON__", () => JSON.stringify(extId));
}
