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
    var data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.ns !== NS) return;
    if (data.extId !== undefined && data.extId !== null && data.extId !== EXT_ID) return;
    // ExtResponse-style replies correlate via responseFor and must never be
    // dispatched as new host messages, even when kind is "runtime-message".
    if (data.responseFor !== undefined && data.responseFor !== null) {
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
      }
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
