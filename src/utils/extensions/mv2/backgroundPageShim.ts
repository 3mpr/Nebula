/**
 * Source to prepend to an MV2 background page script running inside a
 * sandboxed iframe (window realm). It installs `globalThis.chrome` (aliased
 * as `globalThis.browser`) and forwards API calls to the host page over
 * `postMessage` using the envelope
 * `{ ns: 'superfission-ext', extId, kind, id, payload }`, mirroring the MV3
 * service-worker shim in `../backgroundShim.ts`. Because the iframe has an
 * opaque origin, outgoing messages are posted to `window.parent` with
 * targetOrigin `'*'`, and incoming messages are only accepted from
 * `window.parent`. The envelope `ns` is tolerated when missing (the host
 * may omit it); a present-but-different `ns` is dropped.
 *
 * MV2 differences from the worker shim: `browserAction`, `pageAction`, and
 * `action` all map to host kind `action` with passthrough ops
 * (`browserAction.setTitle`, `pageAction.show`, `action.enable`, ...);
 * `tabs.executeScript` / `tabs.insertCSS` / `tabs.removeCSS` are the legacy
 * forms translated to kind `scripting`; `runtime.connect` posts
 * `port-connect` to the host and queues outbound port messages until the
 * host's `port-connected` reply binds the peer (mirroring the MV3 shim);
 * `chrome.webRequest` listeners forward via `webRequest-register` /
 * `webRequest-unregister` and are dispatched from host `webrequest-event`
 * messages (blocking listener results return as `webrequest-result`);
 * `chrome.debugger` forwards via `debugger-attach` / `debugger-detach` /
 * `debugger-command` / `debugger-getTargets` and is dispatched from host
 * `debugger-event` / `debugger-detached` messages. Window `error` /
 * `unhandledrejection` events are
 * reported to the host as `{ kind: '__error', message }` envelopes.
 *
 * The factory embeds the extension manifest (returned, cloned, by
 * `runtime.getManifest()`), an i18n catalog (`{ messages, uiLanguage }`,
 * also tolerating a bare messages dict or locale-keyed catalogs), and a
 * resources map (`Record<path, text>`) used by `runtime.getURL()` (blob:
 * URLs for known resources) and the `fetch` wrapper (serving
 * `chrome-extension://<id>/...` and relative resource paths).
 */

export interface ExtensionI18nMessage {
    message: string;
    placeholders?: Record<string, { content: string }>;
}

export interface ExtensionI18n {
    messages?: Record<string, ExtensionI18nMessage | string>;
    uiLanguage?: string;
    [key: string]: unknown;
}

export type ExtensionResources = Record<string, string>;

function jsonForEmbed(value: unknown, fallback: string): string {
    try {
        const json = JSON.stringify(value);
        if (json === undefined) return fallback;
        return json.replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
    } catch {
        return fallback;
    }
}

export function backgroundPageShimSource(
    extId: string,
    manifest?: unknown,
    i18n?: ExtensionI18n | Record<string, unknown> | null,
    resources?: Record<string, string> | null
): string {
    const source = `(function () {
  'use strict';
  var EXT_ID = __SUPERFISSION_EXT_ID_JSON__;
  var MANIFEST = __SUPERFISSION_MANIFEST_JSON__;
  var I18N_DATA = __SUPERFISSION_I18N_JSON__;
  var RESOURCE_RAW = __SUPERFISSION_RESOURCES_JSON__;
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
    var parts = text.replace(/\\\\/g, '/').split('/');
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
  var RESOURCE_MAP = {};
  if (isObject(RESOURCE_RAW)) {
    Object.keys(RESOURCE_RAW).forEach(function (key) {
      var value = RESOURCE_RAW[key];
      if (typeof value !== 'string') return;
      var normalized = normalizeResourcePath(key);
      if (normalized) RESOURCE_MAP[normalized] = value;
      var stripped = String(key).replace(/\\/+/, '');
      if (stripped) RESOURCE_MAP[stripped] = value;
    });
  }
  function isUrlResourceValue(value) {
    return (
      typeof value === 'string' &&
      (value.indexOf('blob:') === 0 ||
        value.indexOf('data:') === 0 ||
        value.indexOf('http://') === 0 ||
        value.indexOf('https://') === 0)
    );
  }
  function lookupResource(path) {
    var normalized = normalizeResourcePath(path);
    if (normalized && hasOwn(RESOURCE_MAP, normalized)) return RESOURCE_MAP[normalized];
    var stripped = String(path || '').replace(/^\\/+/, '');
    if (stripped && hasOwn(RESOURCE_MAP, stripped)) return RESOURCE_MAP[stripped];
    return null;
  }
  function resourceForUrl(urlString) {
    var text = String(urlString || '');
    var prefix = 'chrome-extension://' + EXT_ID + '/';
    if (text.indexOf(prefix) === 0) {
      var extPath = normalizeResourcePath(text.slice(prefix.length));
      var extText = lookupResource(extPath);
      return { kind: extText !== null ? 'resource' : 'missing-extension', text: extText, path: extPath };
    }
    if (text.indexOf('chrome-extension://') === 0) return { kind: 'native', text: null, path: null };
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) || text.indexOf('//') === 0) {
      return { kind: 'native', text: null, path: null };
    }
    if (text === '') return { kind: 'native', text: null, path: null };
    var relPart = text.split(/[?#]/)[0];
    if (relPart === '') return { kind: 'native', text: null, path: null };
    var resolved = normalizeResourcePath(relPart);
    var relText = lookupResource(resolved);
    return { kind: relText !== null ? 'resource' : 'missing-relative', text: relText, path: resolved };
  }
  function mimeForPath(path) {
    var lower = String(path || '').toLowerCase().split(/[?#]/)[0];
    if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
    if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'text/javascript; charset=utf-8';
    if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
    if (lower.endsWith('.json') || lower.endsWith('.webmanifest')) return 'application/json; charset=utf-8';
    if (lower.endsWith('.svg')) return 'image/svg+xml';
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.ico')) return 'image/x-icon';
    if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain; charset=utf-8';
    if (lower.endsWith('.xml')) return 'application/xml; charset=utf-8';
    if (lower.endsWith('.wasm')) return 'application/wasm';
    return 'text/plain; charset=utf-8';
  }
  var blobUrlCache = {};
  function blobUrlForResource(path, text) {
    var key = normalizeResourcePath(path);
    if (hasOwn(blobUrlCache, key)) return blobUrlCache[key];
    var url = null;
    try {
      if (
        typeof Blob !== 'undefined' &&
        typeof URL !== 'undefined' &&
        URL &&
        typeof URL.createObjectURL === 'function'
      ) {
        url = URL.createObjectURL(new Blob([text], { type: mimeForPath(key) }));
      }
    } catch (err) {}
    if (url) blobUrlCache[key] = url;
    return url;
  }
  function makeResourceResponse(text, path) {
    var mime = mimeForPath(path);
    try {
      if (typeof Response !== 'undefined' && Response) {
        return new Response(text, { status: 200, headers: { 'Content-Type': mime } });
      }
    } catch (err) {}
    var body = String(text);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: '',
      headers: {
        get: function (name) {
          return String(name).toLowerCase() === 'content-type' ? mime : null;
        }
      },
      text: function () {
        return Promise.resolve(body);
      },
      json: function () {
        try {
          return Promise.resolve(JSON.parse(body));
        } catch (err) {
          return Promise.reject(err);
        }
      },
      blob: function () {
        try {
          return Promise.resolve(new Blob([body], { type: mime }));
        } catch (err) {
          return Promise.reject(err);
        }
      },
      arrayBuffer: function () {
        return Promise.resolve(new TextEncoder().encode(body).buffer);
      },
      clone: function () {
        return makeResourceResponse(body, path);
      }
    };
  }
  var nativeFetch = typeof fetch === 'function' ? fetch : null;
  function shimFetch(input, init) {
    var urlString = '';
    try {
      if (typeof input === 'string') urlString = input;
      else if (input && typeof input.url === 'string') urlString = input.url;
      else if (input && typeof input.href === 'string') urlString = input.href;
      else if (input !== null && input !== undefined) urlString = String(input);
    } catch (err) {}
    var info = resourceForUrl(urlString);
    if (info.kind === 'resource') {
      if (isUrlResourceValue(info.text)) {
        if (nativeFetch) {
          try {
            return init !== undefined ? nativeFetch(info.text, init) : nativeFetch(info.text);
          } catch (err) {
            return Promise.reject(err);
          }
        }
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return Promise.resolve(makeResourceResponse(info.text, info.path));
    }
    if (info.kind === 'missing-extension' || info.kind === 'missing-relative') {
      try {
        return Promise.resolve(new Response('Not Found', { status: 404, statusText: 'Not Found' }));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    if (nativeFetch) {
      try {
        return nativeFetch.apply(null, arguments);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return Promise.reject(new TypeError('Failed to fetch'));
  }
  if (nativeFetch || Object.keys(RESOURCE_MAP).length > 0) {
    try {
      globalThis.fetch = shimFetch;
    } catch (err) {}
    try {
      var winForFetch = getWindowObject();
      if (winForFetch && winForFetch !== globalThis) winForFetch.fetch = shimFetch;
    } catch (err) {}
  }
  try {
    var xhrCtor =
      typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest
        ? XMLHttpRequest
        : getWindowObject() && getWindowObject().XMLHttpRequest
          ? getWindowObject().XMLHttpRequest
          : null;
    if (
      xhrCtor &&
      xhrCtor.prototype &&
      typeof xhrCtor.prototype.open === 'function' &&
      !xhrCtor.prototype.open.__superfissionWrapped
    ) {
      var nativeXhrOpen = xhrCtor.prototype.open;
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
                  ? isUrlResourceValue(resolvedXhr.text)
                    ? resolvedXhr.text
                    : blobUrlForResource(resolvedXhr.path, resolvedXhr.text) ||
                      'chrome-extension://' + EXT_ID + '/' + resolvedXhr.path
                  : resolvedXhr.path
                    ? 'chrome-extension://' + EXT_ID + '/' + resolvedXhr.path
                    : xhrUrl;
            } catch (err2) {}
            if (resolvedXhr.kind === 'resource') {
              xhrArgs[1] = isUrlResourceValue(resolvedXhr.text)
                ? resolvedXhr.text
                : blobUrlForResource(resolvedXhr.path, resolvedXhr.text) || xhrArgs[1];
            } else if (
              resolvedXhr.kind === 'missing-extension' ||
              resolvedXhr.kind === 'missing-relative'
            ) {
              xhrArgs[1] = 'chrome-extension://' + EXT_ID + '/' + resolvedXhr.path;
            }
          }
        } catch (err) {}
        return nativeXhrOpen.apply(this, xhrArgs);
      };
      wrappedXhrOpen.__superfissionWrapped = true;
      xhrCtor.prototype.open = wrappedXhrOpen;
    }
  } catch (err) {}

  function isMessagesDict(obj) {
    if (!isObject(obj)) return false;
    var keys = Object.keys(obj);
    if (!keys.length) return false;
    for (var i = 0; i < keys.length; i++) {
      var value = obj[keys[i]];
      if (typeof value !== 'string' && !(isObject(value) && typeof value.message === 'string')) return false;
    }
    return true;
  }
  function pickLocaleMessages(container, lang) {
    if (!isObject(container)) return null;
    var variants = [lang, String(lang).replace('-', '_'), String(lang).replace('_', '-')];
    for (var i = 0; i < variants.length; i++) {
      var candidate = container[variants[i]];
      if (isMessagesDict(candidate)) return candidate;
    }
    return null;
  }
  function extractI18nData(data) {
    if (typeof data === 'function') return { messages: {}, uiLanguage: 'en', fn: data };
    if (!isObject(data)) return { messages: {}, uiLanguage: 'en', fn: null };
    var lang = 'en';
    var langKeys = ['uiLanguage', 'ui_language', 'locale', 'language', 'lang'];
    for (var i = 0; i < langKeys.length; i++) {
      var value = data[langKeys[i]];
      if (typeof value === 'string' && value) {
        lang = value;
        break;
      }
    }
    var messages = null;
    if (isObject(data.messages)) messages = data.messages;
    else if (isObject(data.catalog)) messages = data.catalog;
    else if (isObject(data.definitions)) messages = data.definitions;
    if (messages) {
      var picked = pickLocaleMessages(messages, lang);
      return { messages: picked || messages, uiLanguage: lang, fn: null };
    }
    var pickedDirect = pickLocaleMessages(data, lang);
    if (pickedDirect) return { messages: pickedDirect, uiLanguage: lang, fn: null };
    if (isMessagesDict(data)) return { messages: data, uiLanguage: lang, fn: null };
    return { messages: {}, uiLanguage: lang, fn: null };
  }
  var I18N_EXTRACTED = extractI18nData(I18N_DATA);
  var I18N_MESSAGES = I18N_EXTRACTED.messages || {};
  var UI_LANGUAGE = I18N_EXTRACTED.uiLanguage || 'en';
  var I18N_CUSTOM_FN = I18N_EXTRACTED.fn || null;
  function lookupI18nMessage(name) {
    if (hasOwn(I18N_MESSAGES, name)) return I18N_MESSAGES[name];
    var wanted = String(name === null || name === undefined ? '' : name).toLowerCase();
    var keys = Object.keys(I18N_MESSAGES);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === wanted) return I18N_MESSAGES[keys[i]];
    }
    return undefined;
  }
  function expandI18nTemplate(template, placeholders, substitutions) {
    var subs = substitutions;
    function expandNumeric(text) {
      return String(text).replace(/[$]([$]|[1-9][0-9]*)/g, function (match, token) {
        if (token === '$') return '$';
        var index = parseInt(token, 10) - 1;
        return index >= 0 && index < subs.length ? subs[index] : '';
      });
    }
    return String(template).replace(
      /[$]([$]|[@A-Za-z][A-Za-z0-9_@]*[$]|[1-9][0-9]*)/g,
      function (match, token) {
        if (token === '$') return '$';
        if (token.charAt(token.length - 1) === '$') {
          var placeholderName = token.slice(0, -1);
          var content = null;
          if (isObject(placeholders)) {
            var keys = Object.keys(placeholders);
            for (var i = 0; i < keys.length; i++) {
              if (keys[i].toLowerCase() === placeholderName.toLowerCase()) {
                var placeholder = placeholders[keys[i]];
                if (typeof placeholder === 'string') content = placeholder;
                else if (isObject(placeholder) && typeof placeholder.content === 'string') content = placeholder.content;
                break;
              }
            }
          }
          if (content === null) return match;
          return expandNumeric(content);
        }
        var numIndex = parseInt(token, 10) - 1;
        return numIndex >= 0 && numIndex < subs.length ? subs[numIndex] : '';
      }
    );
  }
  function escapeI18nSub(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function i18nGetMessage(name, substitutions, options) {
    if (typeof name !== 'string') return undefined;
    var opts = options;
    var subsInput = substitutions;
    if (
      subsInput &&
      !Array.isArray(subsInput) &&
      typeof subsInput === 'object' &&
      !opts &&
      hasOwn(subsInput, 'escapeLt')
    ) {
      opts = subsInput;
      subsInput = undefined;
    }
    if (I18N_CUSTOM_FN) {
      try {
        var custom = I18N_CUSTOM_FN(name, subsInput, opts);
        return custom === null || custom === undefined ? '' : String(custom);
      } catch (err) {
        return '';
      }
    }
    var predefined = {
      '@@extension_id': EXT_ID,
      '@@ui_locale': UI_LANGUAGE,
      '@@bidi_dir': 'ltr',
      '@@bidi_dir_lang': 'en'
    };
    var lowerName = name.toLowerCase();
    if (hasOwn(predefined, lowerName)) return predefined[lowerName];
    var definition = lookupI18nMessage(name);
    var template = '';
    var entryPlaceholders = null;
    if (typeof definition === 'string') template = definition;
    else if (isObject(definition) && typeof definition.message === 'string') {
      template = definition.message;
      entryPlaceholders = definition.placeholders || null;
    } else {
      return '';
    }
    var shouldEscape = !(opts && opts.escapeLt === false);
    function normalizeSub(value) {
      var text = value === null || value === undefined ? '' : String(value);
      return shouldEscape ? escapeI18nSub(text) : text;
    }
    var subs = [];
    if (Array.isArray(subsInput)) {
      subs = subsInput.map(normalizeSub);
    } else if (typeof subsInput === 'string' || typeof subsInput === 'number') {
      subs = [normalizeSub(subsInput)];
    }
    var placeholderValues = {};
    Object.keys(predefined).forEach(function (key) {
      placeholderValues[key.toLowerCase()] = predefined[key];
    });
    if (isObject(entryPlaceholders)) {
      Object.keys(entryPlaceholders).forEach(function (key) {
        var placeholder = entryPlaceholders[key];
        var content =
          typeof placeholder === 'string'
            ? placeholder
            : isObject(placeholder) && typeof placeholder.content === 'string'
              ? placeholder.content
              : '';
        placeholderValues[key.toLowerCase()] = expandI18nTemplate(content, null, subs);
      });
    }
    return expandI18nTemplate(template, placeholderValues, subs);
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
    function fireCollect() {
      var args = Array.prototype.slice.call(arguments);
      var snapshot = listeners.slice();
      var results = [];
      for (var i = 0; i < snapshot.length; i++) {
        try {
          results.push(snapshot[i].apply(undefined, args));
        } catch (err) {
          results.push(undefined);
        }
      }
      return results;
    }
    return { event: event, fire: fire, fireCollect: fireCollect, listeners: listeners };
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
  function dualMethod(result) {
    return function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var value = result;
      if (typeof result === 'function') {
        try {
          value = result.apply(null, split.args);
        } catch (err) {
          return invoke(Promise.reject(err), split.callback);
        }
      }
      if (Array.isArray(value)) value = value.slice();
      else if (isObject(value)) value = deepClone(value);
      return invoke(Promise.resolve(value), split.callback);
    };
  }
  function silentEvent() {
    return createEvent().event;
  }
  function dualReject(error, callback) {
    var err = error instanceof Error ? error : new Error(String(error));
    var rejected = Promise.reject(err);
    return invoke(rejected, callback);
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
      entry.timer = null;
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
    text = text.replace(/^(tabs?|alarm|runtime|browseraction|pageaction|action)[-_]/i, '');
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
  var runtimeOnMessageExternal = createEvent();
  var runtimeOnInstalled = createEvent();
  var runtimeOnStartup = createEvent();
  var runtimeOnSuspend = createEvent();
  var runtimeOnConnect = createEvent();
  var runtimeOnConnectExternal = createEvent();
  var runtimeOnUpdateAvailable = createEvent();
  var commandsOnCommand = createEvent();
  var tabsOnUpdated = createEvent();
  var tabsOnActivated = createEvent();
  var tabsOnCreated = createEvent();
  var tabsOnRemoved = createEvent();
  var tabsOnHighlighted = createEvent();
  var tabsOnReplaced = createEvent();
  var tabsOnMoved = createEvent();
  var tabsOnAttached = createEvent();
  var tabsOnDetached = createEvent();
  var tabsOnZoomChange = createEvent();
  var tabGroupsOnCreated = createEvent();
  var tabGroupsOnUpdated = createEvent();
  var tabGroupsOnRemoved = createEvent();
  var tabGroupsOnMoved = createEvent();
  var alarmsOnAlarm = createEvent();
  var storageChangedEvents = {};
  var storageOnChangedTop = createEvent();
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

  function normalizeGetResult(raw, keysArg) {
    var items = isObject(raw) ? raw : {};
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
    var storageArea = {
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
        var keysArg = split.args.length ? split.args[0] : null;
        var promise = request('storage', { area: area, op: 'getBytesInUse', keys: keysArg }).then(
          function (value) { return typeof value === 'number' ? value : Number(value || 0); },
          function () { return 0; }
        );
        return invoke(promise, split.callback);
      },
      onChanged: changed.event
    };
    if (area === 'session') {
      storageArea.setAccessLevel = function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = isObject(split.args[0]) ? split.args[0] : {};
        var level = typeof details.accessLevel === 'string' ? details.accessLevel : (typeof split.args[0] === 'string' ? split.args[0] : 'TRUSTED_CONTEXTS');
        var promise = request('storage', { area: 'session', op: 'setAccessLevel', accessLevel: level, details: details }).then(voidValue);
        return invoke(promise, split.callback);
      };
    }
    return storageArea;
  }
  var managedChanged = createEvent();
  storageChangedEvents.managed = managedChanged;
  var storage = {
    local: createStorageArea('local'),
    session: createStorageArea('session'),
    sync: createStorageArea('sync'),
    managed: {
      get: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var keysArg = split.args.length ? split.args[0] : null;
        var promise = request('storage', { area: 'managed', op: 'get', key: keysArg, keys: keysArg }).then(
          function (raw) { return normalizeGetResult(raw, keysArg); },
          function () { return normalizeGetResult({}, keysArg); }
        );
        return invoke(promise, split.callback);
      },
      getBytesInUse: dualMethod(0),
      set: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        return dualReject(new Error('storage.managed is read-only'), split.callback);
      },
      remove: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        return dualReject(new Error('storage.managed is read-only'), split.callback);
      },
      clear: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        return dualReject(new Error('storage.managed is read-only'), split.callback);
      },
      onChanged: managedChanged.event
    },
    onChanged: storageOnChangedTop.event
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
    if (sender && typeof sender.id === 'string' && sender.id && sender.id !== EXT_ID) {
      runtimeOnConnectExternal.fire(record.port);
    } else {
      runtimeOnConnect.fire(record.port);
    }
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
  function createOutboundPort(name, extra) {
    var portId = nextPortId();
    var connectId = nextId();
    var record = createPortRecord(portId, name, undefined);
    record.connectId = connectId;
    registerPortRecord(record);
    var payload = { name: name, portId: portId };
    if (isObject(extra)) {
      Object.keys(extra).forEach(function (key) {
        payload[key] = extra[key];
      });
    }
    postPortEnvelope('port-connect', payload, connectId);
    return record.port;
  }

  function getURLString(path) {
    var text = path === null || path === undefined ? '' : String(path);
    while (text.charAt(0) === '/') text = text.slice(1);
    var resourceText = lookupResource(text);
    if (resourceText !== null) {
      if (isUrlResourceValue(resourceText)) return resourceText;
      var blobUrl = blobUrlForResource(text, resourceText);
      if (blobUrl) return blobUrl;
    }
    return 'chrome-extension://' + EXT_ID + '/' + text;
  }

  var runtime = {
    id: EXT_ID,
    lastError: undefined,
    getURL: getURLString,
    getManifest: function () {
      return deepClone(MANIFEST || {});
    },
    getBackgroundPage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return invoke(Promise.resolve(getWindowObject() || null), split.callback);
    },
    openOptionsPage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('open-options-page', { op: 'openOptionsPage' }).then(voidValue);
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
    onMessageExternal: runtimeOnMessageExternal.event,
    onInstalled: runtimeOnInstalled.event,
    onStartup: runtimeOnStartup.event,
    onSuspend: runtimeOnSuspend.event,
    onConnect: runtimeOnConnect.event,
    onConnectExternal: runtimeOnConnectExternal.event,
    onUpdateAvailable: runtimeOnUpdateAvailable.event,
    connect: function () {
      var args = Array.prototype.slice.call(arguments);
      var first = args[0];
      var second = args[1];
      var name = '';
      var targetExtId = null;
      if (typeof first === 'string' && isObject(second)) {
        targetExtId = first;
        name = typeof second.name === 'string' ? second.name : '';
      } else if (typeof first === 'string') {
        name = first;
      } else if (isObject(first)) {
        name = typeof first.name === 'string' ? first.name : '';
        if (typeof first.extensionId === 'string' && first.extensionId) targetExtId = first.extensionId;
      } else if (isObject(second) && typeof second.name === 'string') {
        name = second.name;
      }
      var extra = {};
      if (targetExtId) {
        extra.extensionId = targetExtId;
        extra.targetExtensionId = targetExtId;
      }
      return createOutboundPort(name, extra);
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

  function createActionNamespace(nsName) {
    var clicked = createEvent();
    actionClickedEvents[nsName] = clicked;
    var nsTitleCache = {};
    var nsPopupCache = {};
    var nsBadgeCache = {};
    var nsBadgeBgCache = {};
    var nsBadgeTextColorCache = {};
    var nsShownCache = {};
    function detailsArg(split) {
      return isObject(split.args[0]) ? split.args[0] : {};
    }
    function forward(payload, callback) {
      var promise = request('action', payload).then(voidValue);
      return invoke(promise, callback);
    }
    function tabAction(opSuffix, after) {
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
        if (after) after(tabId);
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
      setBadgeBackgroundColor: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        nsBadgeBgCache[cacheKey(details)] =
          details.color === null || details.color === undefined ? '' : details.color;
        return forward({ op: nsName + '.setBadgeBackgroundColor', details: details }, split.callback);
      },
      getBadgeBackgroundColor: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        return invoke(Promise.resolve(cachedValue(nsBadgeBgCache, details)), split.callback);
      },
      setBadgeTextColor: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        nsBadgeTextColorCache[cacheKey(details)] =
          details.color === null || details.color === undefined ? '' : details.color;
        return forward({ op: nsName + '.setBadgeTextColor', details: details }, split.callback);
      },
      getBadgeTextColor: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = detailsArg(split);
        return invoke(Promise.resolve(cachedValue(nsBadgeTextColorCache, details)), split.callback);
      },
      openPopup: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var details = isObject(split.args[0]) ? split.args[0] : {};
        return forward({ op: nsName + '.openPopup', details: details }, split.callback);
      },
      isEnabled: function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var tabId = null;
        var details = {};
        if (typeof split.args[0] === 'number') {
          tabId = split.args[0];
          details = { tabId: tabId };
        } else if (isObject(split.args[0])) {
          details = split.args[0];
          if (typeof details.tabId === 'number') tabId = details.tabId;
        }
        var payload = { op: nsName + '.isEnabled', details: details };
        if (tabId !== null) payload.tabId = tabId;
        var promise = request('action', payload).then(function (raw) {
          if (typeof raw === 'boolean') return raw;
          if (isObject(raw)) {
            if (typeof raw.enabled === 'boolean') return raw.enabled;
            if (typeof raw.isEnabled === 'boolean') return raw.isEnabled;
            if (typeof raw.result === 'boolean') return raw.result;
          }
          return raw === undefined ? true : Boolean(raw);
        });
        return invoke(promise, split.callback);
      },
      enable: tabAction('enable'),
      disable: tabAction('disable')
    };
    if (nsName === 'pageAction') {
      namespace.show = tabAction('show', function (tabId) {
        if (tabId !== null && tabId !== undefined) nsShownCache[String(tabId)] = true;
      });
      namespace.hide = tabAction('hide', function (tabId) {
        if (tabId !== null && tabId !== undefined) nsShownCache[String(tabId)] = false;
      });
      namespace.isShown = function () {
        var split = takeCallback(Array.prototype.slice.call(arguments));
        var tabId = null;
        if (typeof split.args[0] === 'number') tabId = split.args[0];
        else if (isObject(split.args[0]) && typeof split.args[0].tabId === 'number') tabId = split.args[0].tabId;
        var shown =
          tabId !== null && hasOwn(nsShownCache, String(tabId)) ? nsShownCache[String(tabId)] : false;
        return invoke(Promise.resolve(shown), split.callback);
      };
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
    getCurrent: dualMethod(null),
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('tabs', { op: 'query', queryInfo: {} });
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
    duplicate: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('tabs', { op: 'duplicate', tabId: split.args[0] });
      return invoke(promise, split.callback);
    },
    discard: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('tabs', { op: 'discard', tabId: split.args[0] });
      return invoke(promise, split.callback);
    },
    move: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var moveProperties = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('tabs', { op: 'move', tabIds: split.args[0], moveProperties: moveProperties });
      return invoke(promise, split.callback);
    },
    reload: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var tabId = typeof split.args[0] === 'number' ? split.args[0] : undefined;
      var reloadProperties = isObject(split.args[1]) ? split.args[1] : (isObject(split.args[0]) ? split.args[0] : {});
      var promise = request('tabs', { op: 'reload', tabId: tabId, reloadProperties: reloadProperties }).then(voidValue);
      return invoke(promise, split.callback);
    },
    highlight: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var highlightInfo = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('tabs', { op: 'highlight', highlightInfo: highlightInfo });
      return invoke(promise, split.callback);
    },
    captureVisibleTab: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: tabs.captureVisibleTab'), split.callback);
    },
    detectLanguage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var tabId = typeof split.args[0] === 'number' ? split.args[0] : undefined;
      var promise = request('tabs', { op: 'detectLanguage', tabId: tabId });
      return invoke(promise, split.callback);
    },
    getZoom: dualMethod(1),
    getZoomSettings: dualMethod(function () {
      return { scope: 'per-origin', defaultZoomFactor: 1 };
    }),
    setZoom: dualMethod(undefined),
    setZoomSettings: dualMethod(undefined),
    goBack: dualMethod(undefined),
    goForward: dualMethod(undefined),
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
      var promise = request('scripting', { op: 'executeScript', options: options }).then(function (rows) {
        if (!Array.isArray(rows)) return [];
        return rows.map(function (entry) {
          return isObject(entry) && hasOwn(entry, 'result') ? entry.result : entry;
        });
      });
      return invoke(promise, split.callback);
    },
    insertCSS: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = legacyScriptOptions(split.args);
      var promise = request('scripting', { op: 'insertCSS', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    },
    removeCSS: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = legacyScriptOptions(split.args);
      var promise = request('scripting', { op: 'removeCSS', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    },
    onUpdated: tabsOnUpdated.event,
    onActivated: tabsOnActivated.event,
    onCreated: tabsOnCreated.event,
    onRemoved: tabsOnRemoved.event,
    onHighlighted: tabsOnHighlighted.event,
    onReplaced: tabsOnReplaced.event,
    onMoved: tabsOnMoved.event,
    onAttached: tabsOnAttached.event,
    onDetached: tabsOnDetached.event,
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
    },
    removeCSS: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('scripting', { op: 'removeCSS', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    },
    registerContentScripts: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var scripts = Array.isArray(split.args[0]) ? split.args[0] : [];
      var options = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('scripting', {
        op: 'registerContentScripts',
        scripts: scripts,
        contentScripts: scripts,
        options: options
      }).then(voidValue);
      return invoke(promise, split.callback);
    },
    unregisterContentScripts: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('scripting', {
        op: 'unregisterContentScripts',
        options: options,
        ids: Array.isArray(options.ids) ? options.ids : undefined
      }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getRegisteredContentScripts: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('scripting', {
        op: 'getRegisteredContentScripts',
        ids: split.args.length ? split.args[0] : undefined,
        options: options
      });
      return invoke(promise, split.callback);
    },
    updateContentScripts: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var scripts = Array.isArray(split.args[0]) ? split.args[0] : [];
      var promise = request('scripting', {
        op: 'updateContentScripts',
        scripts: scripts,
        contentScripts: scripts,
        options: scripts
      }).then(voidValue);
      return invoke(promise, split.callback);
    }
  };

  var i18n = {
    getMessage: function (name, substitutions, options) {
      return i18nGetMessage(name, substitutions, options);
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
      var text = typeof split.args[0] === 'string' ? split.args[0] : '';
      return invoke(Promise.resolve(detectLanguageFromText(text)), split.callback);
    }
  };

  var contextMenuItems = {};
  var contextMenuOrder = [];
  var contextMenuCounter = 0;
  var contextMenusOnClicked = createEvent();
  var contextMenusOnShown = createEvent();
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
      request('context-menus', { op: 'create', createProperties: item, id: id }).catch(function () {});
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
        request('context-menus', { op: 'update', id: id, updateProperties: props }).catch(function () {});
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
      if (typeof id === 'string' && id) {
        request('context-menus', { op: 'remove', id: id }).catch(function () {});
      }
      return invoke(Promise.resolve(undefined), split.callback);
    },
    removeAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      contextMenuItems = {};
      contextMenuOrder = [];
      request('context-menus', { op: 'removeAll' }).catch(function () {});
      return invoke(Promise.resolve(undefined), split.callback);
    },
    refresh: dualMethod(undefined),
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var items = [];
      contextMenuOrder.forEach(function (id) {
        if (hasOwn(contextMenuItems, id)) items.push(deepClone(contextMenuItems[id]));
      });
      return invoke(Promise.resolve(items), split.callback);
    },
    onClicked: contextMenusOnClicked.event,
    onShown: contextMenusOnShown.event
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
    onCommand: commandsOnCommand.event,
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
  var notificationsOnClicked = createEvent();
  var notificationsOnClosed = createEvent();
  var notificationsOnButtonClicked = createEvent();
  var notifications = {
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = '';
      var options = {};
      if (typeof split.args[0] === 'string' && split.args[0]) {
        id = split.args[0];
        if (isObject(split.args[1])) options = split.args[1];
      } else {
        notificationCounter += 1;
        id = 'notification-' + notificationCounter;
        if (isObject(split.args[0])) options = split.args[0];
      }
      var promise = request('notifications', { op: 'create', notificationId: id, id: id, options: options }).then(
        function (res) { return typeof res === 'string' && res ? res : id; },
        function () { return id; }
      );
      return invoke(promise, split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = typeof split.args[0] === 'string' ? split.args[0] : '';
      var options = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('notifications', { op: 'update', notificationId: id, id: id, options: options }).then(
        function (res) { return !!res; },
        function () { return true; }
      );
      return invoke(promise, split.callback);
    },
    clear: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = typeof split.args[0] === 'string' ? split.args[0] : '';
      var promise = request('notifications', { op: 'clear', notificationId: id, id: id }).then(
        function (res) { return !!res; },
        function () { return true; }
      );
      return invoke(promise, split.callback);
    },
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('notifications', { op: 'getAll' }).then(
        function (res) { return isObject(res) ? res : {}; },
        function () { return {}; }
      );
      return invoke(promise, split.callback);
    },
    getPermissionLevel: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('notifications', { op: 'getPermissionLevel' }).then(
        function (res) { return typeof res === 'string' ? res : 'granted'; },
        function () { return 'granted'; }
      );
      return invoke(promise, split.callback);
    },
    setPermissionLevel: dualMethod(undefined),
    onClicked: notificationsOnClicked.event,
    onClosed: notificationsOnClosed.event,
    onButtonClicked: notificationsOnButtonClicked.event,
    onPermissionLevelChanged: silentEvent(),
    onShowSettings: silentEvent()
  };

  var cookiesOnChanged = createEvent();
  var downloadsOnCreated = createEvent();
  var downloadsOnChanged = createEvent();
  var downloadsOnErased = createEvent();
  var historyOnVisited = createEvent();
  var historyOnVisitRemoved = createEvent();
  var bookmarksOnCreated = createEvent();
  var bookmarksOnChanged = createEvent();
  var bookmarksOnRemoved = createEvent();
  var bookmarksOnMoved = createEvent();

  // cookies/downloads/history/bookmarks forward to the host jar
  // (kind cookies/downloads/history/bookmarks). Host event delivery
  // to the on* listeners below is not wired in v1; they stay local.
  var cookies = {
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('cookies', { op: 'get', details: isObject(split.args[0]) ? split.args[0] : {} });
      return invoke(promise, split.callback);
    },
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('cookies', { op: 'getAll', details: isObject(split.args[0]) ? split.args[0] : {} });
      return invoke(promise, split.callback);
    },
    set: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('cookies', { op: 'set', details: isObject(split.args[0]) ? split.args[0] : {} });
      return invoke(promise, split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('cookies', { op: 'remove', details: isObject(split.args[0]) ? split.args[0] : {} });
      return invoke(promise, split.callback);
    },
    getAllCookieStores: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('cookies', { op: 'getAllCookieStores' });
      return invoke(promise, split.callback);
    },
    onChanged: cookiesOnChanged.event
  };

  var downloads = {
    download: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'download', options: isObject(split.args[0]) ? split.args[0] : {} });
      return invoke(promise, split.callback);
    },
    search: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var query = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('downloads', { op: 'search', query: query, details: query });
      return invoke(promise, split.callback);
    },
    cancel: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'cancel', id: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    erase: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var query = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('downloads', { op: 'erase', query: query, details: query });
      return invoke(promise, split.callback);
    },
    removeFile: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'removeFile', id: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    pause: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'pause', id: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    resume: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'resume', id: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    show: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'show', id: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    showDefaultFolder: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'showDefaultFolder' }).then(voidValue);
      return invoke(promise, split.callback);
    },
    open: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'open', id: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    setShelfEnabled: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'setShelfEnabled', enabled: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    setUiOptions: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'setUiOptions', options: isObject(split.args[0]) ? split.args[0] : {} }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getFileIcon: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('downloads', { op: 'getFileIcon', id: split.args[0], options: isObject(split.args[1]) ? split.args[1] : {} });
      return invoke(promise, split.callback);
    },
    onChanged: downloadsOnChanged.event,
    onCreated: downloadsOnCreated.event,
    onDetermined: silentEvent(),
    onDeterminingFilename: silentEvent(),
    onErased: downloadsOnErased.event,
    onMoved: silentEvent(),
    onStarted: silentEvent(),
    onPaused: silentEvent(),
    onResumed: silentEvent(),
    onInterrupted: silentEvent(),
    onCancelled: silentEvent(),
    onCompleted: silentEvent()
  };

  var history = {
    search: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var query = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('history', { op: 'search', query: query, details: query });
      return invoke(promise, split.callback);
    },
    getVisits: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('history', { op: 'getVisits', details: details, url: details.url });
      return invoke(promise, split.callback);
    },
    addUrl: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('history', { op: 'addUrl', details: details, url: details.url }).then(voidValue);
      return invoke(promise, split.callback);
    },
    deleteUrl: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('history', { op: 'deleteUrl', details: details, url: details.url }).then(voidValue);
      return invoke(promise, split.callback);
    },
    deleteRange: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('history', { op: 'deleteRange', details: details }).then(voidValue);
      return invoke(promise, split.callback);
    },
    onVisited: historyOnVisited.event,
    onVisitRemoved: historyOnVisitRemoved.event
  };

  var bookmarks = {
    getTree: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'getTree' });
      return invoke(promise, split.callback);
    },
    getRecent: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'getRecent', n: split.args[0], number: split.args[0] });
      return invoke(promise, split.callback);
    },
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'get', id: split.args[0], ids: split.args[0] });
      return invoke(promise, split.callback);
    },
    getChildren: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'getChildren', id: split.args[0] });
      return invoke(promise, split.callback);
    },
    getSubTree: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'getSubTree', id: split.args[0], ids: split.args[0] });
      return invoke(promise, split.callback);
    },
    search: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'search', query: split.args[0] });
      return invoke(promise, split.callback);
    },
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'create', details: isObject(split.args[0]) ? split.args[0] : {} });
      return invoke(promise, split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'update', id: split.args[0], changes: isObject(split.args[1]) ? split.args[1] : {}, details: isObject(split.args[1]) ? split.args[1] : {} });
      return invoke(promise, split.callback);
    },
    move: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var destination = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('bookmarks', { op: 'move', id: split.args[0], destination: destination, details: destination });
      return invoke(promise, split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'remove', id: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    removeTree: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('bookmarks', { op: 'removeTree', id: split.args[0] }).then(voidValue);
      return invoke(promise, split.callback);
    },
    onCreated: bookmarksOnCreated.event,
    onRemoved: bookmarksOnRemoved.event,
    onChanged: bookmarksOnChanged.event,
    onMoved: bookmarksOnMoved.event,
    onChildrenReordered: silentEvent(),
    onImportBegan: silentEvent(),
    onImportEnded: silentEvent()
  };

  var identity = {
    getProfileUserInfo: dualMethod({ email: '', id: '', link: '' }),
    getRedirectURL: function (path) {
      var suffix = typeof path === 'string' ? path : '';
      while (suffix.charAt(0) === '/') suffix = suffix.slice(1);
      return 'https://' + EXT_ID + '.chromiumapp.org/' + suffix;
    },
    getAuthToken: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: identity.getAuthToken'), split.callback);
    },
    launchWebAuthFlow: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: identity.launchWebAuthFlow'), split.callback);
    },
    onSignInChanged: silentEvent()
  };

  var declarativeNetRequest = {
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
    getEnabledRulesets: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('declarative-net-request', { op: 'getEnabledRulesets' }).then(
        function (res) { return Array.isArray(res) ? res : []; },
        function () { return []; }
      );
      return invoke(promise, split.callback);
    },
    updateEnabledRulesets: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('declarative-net-request', { op: 'updateEnabledRulesets', options: options, enableRulesetIds: options.enableRulesetIds, disableRulesetIds: options.disableRulesetIds }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getSessionRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('declarative-net-request', { op: 'getSessionRules' }).then(
        function (res) { return Array.isArray(res) ? res : []; },
        function () { return []; }
      );
      return invoke(promise, split.callback);
    },
    updateSessionRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('declarative-net-request', { op: 'updateSessionRules', options: options, addRules: options.addRules, removeRuleIds: options.removeRuleIds }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getDynamicRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('declarative-net-request', { op: 'getDynamicRules' }).then(
        function (res) { return Array.isArray(res) ? res : []; },
        function () { return []; }
      );
      return invoke(promise, split.callback);
    },
    updateDynamicRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('declarative-net-request', { op: 'updateDynamicRules', options: options, addRules: options.addRules, removeRuleIds: options.removeRuleIds }).then(voidValue);
      return invoke(promise, split.callback);
    },
    updateStaticRules: dualMethod(undefined),
    getRuleReferenceComments: dualMethod([]),
    isRequestBlocked: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : { url: split.args[0] };
      var promise = request('declarative-net-request', { op: 'isRequestBlocked', options: options }).then(
        function (res) { return !!res; },
        function () { return false; }
      );
      return invoke(promise, split.callback);
    },
    setExtensionActionOptions: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('declarative-net-request', { op: 'setExtensionActionOptions', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getMatchedRules: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('declarative-net-request', { op: 'getMatchedRules', options: options }).then(
        function (res) { return isObject(res) ? res : { rulesMatchedInfo: [] }; },
        function () { return { rulesMatchedInfo: [] }; }
      );
      return invoke(promise, split.callback);
    },
    isRequestMethodSupported: function (method) {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      if (split.callback) return invoke(Promise.resolve(true), split.callback);
      return typeof method === 'string' && method.length > 0;
    },
    onRuleMatchedDebug: silentEvent()
  };

  function DeclarativePageStateMatcher(props) {
    if (!(this instanceof DeclarativePageStateMatcher)) return new DeclarativePageStateMatcher(props);
    var sourceProps = isObject(props) ? props : {};
    Object.keys(sourceProps).forEach(function (key) {
      this[key] = sourceProps[key];
    }, this);
  }
  function DeclarativeShowPageAction() {}
  function DeclarativeShowAction() {}
  function DeclarativeSetIcon(props) {
    if (!(this instanceof DeclarativeSetIcon)) return new DeclarativeSetIcon(props);
    var sourceProps = isObject(props) ? props : {};
    Object.keys(sourceProps).forEach(function (key) {
      this[key] = sourceProps[key];
    }, this);
  }
  function DeclarativeRequestContentScript(props) {
    if (!(this instanceof DeclarativeRequestContentScript)) return new DeclarativeRequestContentScript(props);
    var sourceProps = isObject(props) ? props : {};
    Object.keys(sourceProps).forEach(function (key) {
      this[key] = sourceProps[key];
    }, this);
  }
  var declarativeContent = {
    PageStateMatcher: DeclarativePageStateMatcher,
    ShowPageAction: DeclarativeShowPageAction,
    ShowAction: DeclarativeShowAction,
    SetIcon: DeclarativeSetIcon,
    RequestContentScript: DeclarativeRequestContentScript,
    addRules: dualMethod(undefined),
    removeRules: dualMethod(undefined),
    getRules: dualMethod([]),
    onPageChanged: silentEvent()
  };

  var sidePanel = {
    setOptions: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('side-panel', { op: 'setOptions', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getOptions: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('side-panel', { op: 'getOptions', options: options }).then(
        function (res) { return isObject(res) ? res : {}; },
        function () { return {}; }
      );
      return invoke(promise, split.callback);
    },
    setPanelBehavior: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var behavior = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('side-panel', { op: 'setPanelBehavior', behavior: behavior, options: behavior }).then(voidValue);
      return invoke(promise, split.callback);
    },
    getPanelBehavior: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('side-panel', { op: 'getPanelBehavior' }).then(
        function (res) { return isObject(res) ? res : { openPanelOnActionClick: false }; },
        function () { return { openPanelOnActionClick: false }; }
      );
      return invoke(promise, split.callback);
    },
    open: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var options = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('side-panel', { op: 'open', options: options }).then(voidValue);
      return invoke(promise, split.callback);
    },
    onPositionChanged: silentEvent()
  };

  var omniboxOnInputStarted = createEvent();
  var omniboxOnInputChanged = createEvent();
  var omniboxOnInputEntered = createEvent();
  var omniboxOnInputCancelled = createEvent();
  var omnibox = {
    setDefaultSuggestion: dualMethod(undefined),
    updateDefaultSuggestion: dualMethod(undefined),
    onInputStarted: omniboxOnInputStarted.event,
    onInputChanged: omniboxOnInputChanged.event,
    onInputEntered: omniboxOnInputEntered.event,
    onInputCancelled: omniboxOnInputCancelled.event,
    onSuggestionOpened: silentEvent()
  };

  function normalizePermissionBool(value) {
    if (typeof value === 'boolean') return value;
    if (isObject(value)) {
      if (hasOwn(value, 'contains')) return !!value.contains;
      if (hasOwn(value, 'granted')) return !!value.granted;
      if (hasOwn(value, 'result')) return normalizePermissionBool(value.result);
    }
    return !!value;
  }
  function permissionsMethod(op) {
    return function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var payload = {
        op: op,
        permissions: details.permissions,
        origins: details.origins,
        details: details
      };
      var promise = request('permissions', payload);
      if (op === 'contains') {
        promise = promise.then(
          function (value) {
            return normalizePermissionBool(value);
          },
          function () {
            return false;
          }
        );
      }
      return invoke(promise, split.callback);
    };
  }
  var permissionsOnAdded = createEvent();
  var permissionsOnRemoved = createEvent();
  var permissions = {
    contains: permissionsMethod('contains'),
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('permissions', { op: 'getAll' });
      return invoke(promise, split.callback);
    },
    request: permissionsMethod('request'),
    remove: permissionsMethod('remove'),
    onAdded: permissionsOnAdded.event,
    onRemoved: permissionsOnRemoved.event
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
  var windowsOnCreated = createEvent();
  var windowsOnRemoved = createEvent();
  var windowsOnFocusChanged = createEvent();
  var windows = {
    WINDOW_ID_NONE: -1,
    WINDOW_ID_CURRENT: -2,
    getAll: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var opts = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('windows', { op: 'getAll', queryOptions: opts }).then(
        function (res) { return Array.isArray(res) ? res : [stubWindowObject(1)]; },
        function () { return [stubWindowObject(1)]; }
      );
      return invoke(promise, split.callback);
    },
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = typeof split.args[0] === 'number' ? split.args[0] : 1;
      var opts = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('windows', { op: 'get', windowId: id, getInfo: opts }).then(
        function (res) { return isObject(res) ? res : stubWindowObject(id); },
        function () { return stubWindowObject(id); }
      );
      return invoke(promise, split.callback);
    },
    getCurrent: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var opts = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('windows', { op: 'getCurrent', getInfo: opts }).then(
        function (res) { return isObject(res) ? res : stubWindowObject(1); },
        function () { return stubWindowObject(1); }
      );
      return invoke(promise, split.callback);
    },
    getLastFocused: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var opts = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('windows', { op: 'getLastFocused', getInfo: opts }).then(
        function (res) { return isObject(res) ? res : stubWindowObject(1); },
        function () { return stubWindowObject(1); }
      );
      return invoke(promise, split.callback);
    },
    create: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var createData = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('windows', { op: 'create', createData: createData });
      return invoke(promise, split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = typeof split.args[0] === 'number' ? split.args[0] : 1;
      var updateInfo = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('windows', { op: 'update', windowId: id, updateInfo: updateInfo }).then(
        function (res) { return isObject(res) ? res : stubWindowObject(id); },
        function () { return stubWindowObject(id); }
      );
      return invoke(promise, split.callback);
    },
    remove: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var id = typeof split.args[0] === 'number' ? split.args[0] : 1;
      var promise = request('windows', { op: 'remove', windowId: id }).then(voidValue);
      return invoke(promise, split.callback);
    },
    onCreated: windowsOnCreated.event,
    onRemoved: windowsOnRemoved.event,
    onFocusChanged: windowsOnFocusChanged.event,
    onBoundsChanged: silentEvent()
  };

  var webNavOnBeforeNavigate = createEvent();
  var webNavOnCommitted = createEvent();
  var webNavOnCompleted = createEvent();
  var webNavOnDOMContentLoaded = createEvent();
  var webNavOnHistoryStateUpdated = createEvent();
  var webNavOnReferenceFragmentUpdated = createEvent();
  var webNavOnErrorOccurred = createEvent();
  var webNavigation = {
    onBeforeNavigate: webNavOnBeforeNavigate.event,
    onCommitted: webNavOnCommitted.event,
    onCompleted: webNavOnCompleted.event,
    onDOMContentLoaded: webNavOnDOMContentLoaded.event,
    onHistoryStateUpdated: webNavOnHistoryStateUpdated.event,
    onReferenceFragmentUpdated: webNavOnReferenceFragmentUpdated.event,
    onErrorOccurred: webNavOnErrorOccurred.event,
    getFrame: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('webnavigation', { op: 'getFrame', details: details }).then(
        function (res) { return res === undefined ? null : res; },
        function () { return null; }
      );
      return invoke(promise, split.callback);
    },
    getAllFrames: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('webnavigation', { op: 'getAllFrames', details: details }).then(
        function (res) { return Array.isArray(res) ? res : []; },
        function () { return []; }
      );
      return invoke(promise, split.callback);
    }
  };

  function makeRejectFn(label) {
    return function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      return dualReject(new Error('unsupported-api: chrome.' + label), split.callback);
    };
  }
  function makeSettingStub(defaultValue) {
    return {
      get: dualMethod(function () { return { value: defaultValue, levelOfControl: 'not_controllable' }; }),
      set: dualMethod(undefined),
      clear: dualMethod(undefined),
      onChange: silentEvent()
    };
  }
  function selfExtensionInfo() {
    var m = isObject(MANIFEST) ? MANIFEST : {};
    return {
      id: EXT_ID,
      name: typeof m.name === 'string' ? m.name : '',
      shortName: typeof m.short_name === 'string' ? m.short_name : '',
      description: typeof m.description === 'string' ? m.description : '',
      version: typeof m.version === 'string' ? m.version : '0.0.0',
      enabled: true,
      mayDisable: true,
      installType: 'development',
      type: 'extension',
      permissions: Array.isArray(m.permissions) ? m.permissions.slice() : [],
      hostPermissions: Array.isArray(m.host_permissions) ? m.host_permissions.slice() : []
    };
  }
  var management = {
    getSelf: dualMethod(selfExtensionInfo),
    getAll: dualMethod(function () { return [selfExtensionInfo()]; }),
    get: dualMethod(selfExtensionInfo),
    setEnabled: makeRejectFn('management.setEnabled'),
    uninstallSelf: makeRejectFn('management.uninstallSelf'),
    onInstalled: silentEvent(),
    onUninstalled: silentEvent(),
    onEnabled: silentEvent(),
    onDisabled: silentEvent()
  };
  var tabGroups = {
    TAB_GROUP_ID_NONE: -1,
    Color: { GREY: 'grey', BLUE: 'blue', RED: 'red', YELLOW: 'yellow', GREEN: 'green', PINK: 'pink', PURPLE: 'purple', CYAN: 'cyan', ORANGE: 'orange' },
    query: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var queryInfo = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('tabGroups', { op: 'query', queryInfo: queryInfo });
      return invoke(promise, split.callback);
    },
    get: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('tabGroups', { op: 'get', groupId: split.args[0] });
      return invoke(promise, split.callback);
    },
    update: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var updateProperties = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('tabGroups', { op: 'update', groupId: split.args[0], updateProperties: updateProperties });
      return invoke(promise, split.callback);
    },
    move: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var moveProperties = isObject(split.args[1]) ? split.args[1] : {};
      var promise = request('tabGroups', { op: 'move', groupId: split.args[0], moveProperties: moveProperties });
      return invoke(promise, split.callback);
    },
    onCreated: tabGroupsOnCreated.event,
    onUpdated: tabGroupsOnUpdated.event,
    onRemoved: tabGroupsOnRemoved.event,
    onMoved: tabGroupsOnMoved.event
  };
  var system = {
    cpu: { getInfo: dualMethod(function () { return { numOfProcessors: (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4, archName: 'x86_64', modelName: '', features: [], processors: [] }; }) },
    memory: { getInfo: dualMethod(function () { return { capacity: 8589934592, availableCapacity: 4294967296 }; }) },
    display: { getInfo: dualMethod([]), onDisplayChanged: silentEvent() },
    storage: { getInfo: dualMethod([]), onAttached: silentEvent(), onDetached: silentEvent() }
  };
  var idle = { queryState: dualMethod('active'), setDetectionInterval: dualMethod(undefined), getAutoLockDelay: dualMethod(0), onStateChanged: silentEvent() };
  var topSites = { get: dualMethod([]) };
  var sessions = { MAX_SESSION_RESULTS: 25, getRecentlyClosed: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var filter = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('sessions', { op: 'getRecentlyClosed', maxResults: filter.maxResults });
      return invoke(promise, split.callback);
    }, getDevices: dualMethod([]), restore: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('sessions', { op: 'restore', sessionId: split.args[0] });
      return invoke(promise, split.callback);
    }, onChanged: silentEvent() };
  var power = { requestKeepAwake: function () {}, releaseKeepAwake: function () {}, reportActivity: dualMethod(undefined) };
  var privacy = {
    network: { networkPredictionEnabled: makeSettingStub(true), webRTCIPHandlingPolicy: makeSettingStub('default') },
    services: { autofillEnabled: makeSettingStub(true), passwordSavingEnabled: makeSettingStub(true), safeBrowsingEnabled: makeSettingStub(true), searchSuggestEnabled: makeSettingStub(true), spellingServiceEnabled: makeSettingStub(false), translationServiceEnabled: makeSettingStub(true) },
    websites: { thirdPartyCookiesAllowed: makeSettingStub(true), hyperlinkAuditingEnabled: makeSettingStub(true), referrersEnabled: makeSettingStub(true), doNotTrackEnabled: makeSettingStub(false), protectedContentEnabled: makeSettingStub(true) }
  };
  var contentSettings = {
    cookies: makeSettingStub('allow'), images: makeSettingStub('allow'), javascript: makeSettingStub('allow'),
    location: makeSettingStub('ask'), notifications: makeSettingStub('ask'), popups: makeSettingStub('block'),
    microphone: makeSettingStub('ask'), camera: makeSettingStub('ask'), automaticDownloads: makeSettingStub('ask')
  };
  var offscreen = { Reason: { TESTING: 'TESTING', AUDIO_PLAYBACK: 'AUDIO_PLAYBACK', DOM_PARSER: 'DOM_PARSER', BLOBS: 'BLOBS', CLIPBOARD: 'CLIPBOARD' }, createDocument: makeRejectFn('offscreen.createDocument'), closeDocument: dualMethod(undefined), hasDocument: dualMethod(false) };
  // Native messaging + media capture (host-backed; see nativeMessaging /
  // tabCapture / desktopCapture below and the getUserMedia patch installed
  // after the chrome object is assembled).
  var nativePortCounter = 0;
  var nativePortsById = {};
  var pendingMediaStreams = {};
  function nextNativePortId() {
    nativePortCounter += 1;
    return 'native-' + nativePortCounter;
  }
  function cloneForHost(value) {
    try {
      var cloned = deepClone(value);
      return cloned === undefined ? value : cloned;
    } catch (err) {
      return value;
    }
  }
  function fireNativeDisconnect(record, errorMessage) {
    if (!record || record.disconnectFired) return;
    record.disconnectFired = true;
    if (errorMessage) {
      var previousError = lastErrorValue;
      setLastError({ message: String(errorMessage) });
      try {
        record.onDisconnect.fire(record.port);
      } finally {
        setLastError(previousError);
      }
    } else {
      record.onDisconnect.fire(record.port);
    }
  }
  function disconnectNativeRecord(record, notifyHost, errorMessage) {
    if (!record || record.disconnected) return;
    record.disconnected = true;
    if (errorMessage && !record.disconnectError) record.disconnectError = String(errorMessage);
    if (nativePortsById[String(record.portId)] === record) delete nativePortsById[String(record.portId)];
    fireNativeDisconnect(record, errorMessage);
    if (notifyHost) {
      try {
        request('native-port-disconnect', { portId: record.portId }).catch(function () {});
      } catch (err) {}
    }
  }
  function createNativePort(application) {
    var appName = typeof application === 'string' ? application : String(application === null || application === undefined ? '' : application);
    var portId = nextNativePortId();
    var onMessage = createEvent();
    var onDisconnect = createEvent();
    var record = {
      portId: portId,
      application: appName,
      name: appName,
      disconnectError: null,
      disconnected: false,
      disconnectFired: false,
      onMessage: onMessage,
      onDisconnect: onDisconnect,
      port: null
    };
    var port = {
      id: EXT_ID,
      portId: portId,
      localPortId: portId,
      peerPortId: portId,
      name: appName,
      sender: undefined,
      onMessage: onMessage.event,
      onDisconnect: onDisconnect.event,
      postMessage: function (message) {
        if (record.disconnected) {
          var rejected = Promise.reject(new Error('Attempting to use a disconnected port object'));
          rejected.catch(function () {});
          return rejected;
        }
        try {
          request('native-port-post', { portId: portId, data: cloneForHost(message) }).catch(function () {});
        } catch (err) {}
        return Promise.resolve(undefined);
      },
      disconnect: function () {
        disconnectNativeRecord(record, true, null);
      }
    };
    record.port = port;
    nativePortsById[String(portId)] = record;
    try {
      request('native-connect', { application: appName, portId: portId }).catch(function () {});
    } catch (err) {}
    return record;
  }
  function connectNative(application) {
    return createNativePort(application).port;
  }
  function sendNativeMessageImpl(application, message, callback) {
    var record = createNativePort(application);
    var promise = new Promise(function (resolve, reject) {
      var settled = false;
      function cleanupListeners() {
        try { record.onMessage.event.removeListener(onMsg); } catch (err) {}
        try { record.onDisconnect.event.removeListener(onDisc); } catch (err) {}
      }
      function onMsg(response) {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(response);
        disconnectNativeRecord(record, true, null);
      }
      function onDisc() {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(new Error(record.disconnectError || 'Error when communicating with the native messaging host.'));
      }
      record.onMessage.event.addListener(onMsg);
      record.onDisconnect.event.addListener(onDisc);
      try {
        var posted = record.port.postMessage(message);
        if (posted && typeof posted.catch === 'function') posted.catch(function () {});
      } catch (err) {
        onDisc();
      }
    });
    return invoke(promise, callback);
  }
  function dispatchNativePortMessage(data) {
    var payload = payloadOf(data);
    var portId = isObject(payload) && payload.portId !== null && payload.portId !== undefined ? payload.portId : (data.portId !== null && data.portId !== undefined ? data.portId : undefined);
    if (portId === undefined) return;
    var record = nativePortsById[String(portId)];
    if (!record || record.disconnected) return;
    var value;
    if (isObject(payload) && hasOwn(payload, 'data')) value = payload.data;
    else if (hasOwn(data, 'data')) value = data.data;
    else if (isObject(payload) && hasOwn(payload, 'message')) value = payload.message;
    else value = payload;
    record.onMessage.fire(value, record.port);
  }
  function dispatchNativePortDisconnect(data) {
    var payload = payloadOf(data);
    var portId = isObject(payload) && payload.portId !== null && payload.portId !== undefined ? payload.portId : (data.portId !== null && data.portId !== undefined ? data.portId : undefined);
    if (portId === undefined) return;
    var record = nativePortsById[String(portId)];
    if (!record) return;
    var rawError = isObject(payload) && hasOwn(payload, 'error') ? payload.error : (hasOwn(data, 'error') ? data.error : null);
    var errorMessage = null;
    if (rawError) errorMessage = typeof rawError === 'string' ? rawError : (rawError.message ? String(rawError.message) : String(rawError));
    disconnectNativeRecord(record, false, errorMessage);
  }
  function rejectPendingMediaStream(streamId, error) {
    var key = String(streamId);
    var entry = pendingMediaStreams[key];
    if (!entry) return;
    delete pendingMediaStreams[key];
    if (entry.timer) {
      try { clearTimeout(entry.timer); } catch (err) {}
    }
    entry.reject(error instanceof Error ? error : new Error(typeof error === 'string' ? error : (error && error.message ? String(error.message) : String(error))));
  }
  function resolvePendingMediaStream(streamId, stream) {
    var key = String(streamId);
    var entry = pendingMediaStreams[key];
    if (!entry) return;
    delete pendingMediaStreams[key];
    if (entry.timer) {
      try { clearTimeout(entry.timer); } catch (err) {}
    }
    entry.resolve(stream);
  }
  function streamFromTracks(tracks) {
    var list = Array.isArray(tracks) ? tracks.slice() : [];
    try {
      if (typeof MediaStream === 'function') return new MediaStream(list);
    } catch (err) {}
    return {
      getTracks: function () { return list.slice(); },
      getVideoTracks: function () {
        return list.filter(function (track) { return track && track.kind === 'video'; });
      },
      getAudioTracks: function () {
        return list.filter(function (track) { return track && track.kind === 'audio'; });
      },
      getTrackById: function (id) {
        for (var i = 0; i < list.length; i++) {
          if (list[i] && list[i].id === id) return list[i];
        }
        return null;
      },
      addTrack: function (track) { if (track) list.push(track); },
      removeTrack: function (track) {
        var index = list.indexOf(track);
        if (index !== -1) list.splice(index, 1);
      }
    };
  }
  function buildStreamViaHost(streamId) {
    var key = String(streamId);
    return new Promise(function (resolve, reject) {
      var entry = { resolve: resolve, reject: reject, timer: null };
      pendingMediaStreams[key] = entry;
      try {
        if (typeof setTimeout === 'function') {
          entry.timer = setTimeout(function () {
            if (pendingMediaStreams[key] === entry) delete pendingMediaStreams[key];
            reject(new Error('Timed out building media stream'));
          }, 8000);
        }
      } catch (err) {}
      try {
        var ack = request('mediaStream-build', { streamId: streamId });
        if (ack && typeof ack.catch === 'function') {
          ack.catch(function (err) { rejectPendingMediaStream(key, err); });
        }
      } catch (err) {
        rejectPendingMediaStream(key, err);
      }
    });
  }
  function dispatchMediaStreamPort(data, event) {
    try { resolvePending(data, true); } catch (err) {}
    var payload = payloadOf(data);
    var streamId = null;
    if (isObject(payload) && payload.streamId !== null && payload.streamId !== undefined) streamId = payload.streamId;
    else if (isObject(payload) && payload.id !== null && payload.id !== undefined) streamId = payload.id;
    else if (data.streamId !== null && data.streamId !== undefined) streamId = data.streamId;
    if (streamId === null || streamId === undefined) return;
    var entry = pendingMediaStreams[String(streamId)];
    if (!entry) return;
    var port = null;
    if (data.port !== null && data.port !== undefined) port = data.port;
    else if (isObject(payload) && payload.port !== null && payload.port !== undefined) port = payload.port;
    else if (event && event.ports && event.ports.length) port = event.ports[0];
    if (port && typeof port.postMessage !== 'function' && typeof port.kind === 'string') {
      resolvePendingMediaStream(streamId, streamFromTracks([port]));
      return;
    }
    if (isObject(payload) && Array.isArray(payload.tracks) && !port) {
      resolvePendingMediaStream(streamId, streamFromTracks(payload.tracks));
      return;
    }
    if (!port) return;
    var settled = false;
    try {
      port.onmessage = function (innerEvent) {
        if (settled) return;
        settled = true;
        var innerTracks = innerEvent && innerEvent.ports ? innerEvent.ports : [];
        resolvePendingMediaStream(streamId, streamFromTracks(innerTracks));
        try { if (typeof port.close === 'function') port.close(); } catch (err) {}
      };
    } catch (err) {}
    try {
      if (typeof port.start === 'function') port.start();
    } catch (err) {}
  }
  function dispatchMediaStreamError(data) {
    var payload = payloadOf(data);
    var streamId = null;
    if (isObject(payload) && payload.streamId !== null && payload.streamId !== undefined) streamId = payload.streamId;
    else if (data.streamId !== null && data.streamId !== undefined) streamId = data.streamId;
    if (streamId === null || streamId === undefined) return;
    var rawError = isObject(payload) && hasOwn(payload, 'error') ? payload.error : (hasOwn(data, 'error') ? data.error : null);
    var message = rawError ? (typeof rawError === 'string' ? rawError : (rawError.message ? String(rawError.message) : String(rawError))) : 'Failed to build media stream';
    rejectPendingMediaStream(streamId, new Error(message));
  }
  function findChromeMediaSourceId(constraints) {
    if (!isObject(constraints)) return null;
    var video = isObject(constraints.video) ? constraints.video : null;
    var audio = isObject(constraints.audio) ? constraints.audio : null;
    if (video && isObject(video.mandatory) && typeof video.mandatory.chromeMediaSourceId === 'string' && video.mandatory.chromeMediaSourceId) return video.mandatory.chromeMediaSourceId;
    if (video && typeof video.chromeMediaSourceId === 'string' && video.chromeMediaSourceId) return video.chromeMediaSourceId;
    if (video && typeof video.mediaSource === 'string' && video.mediaSource) return video.mediaSource;
    if (video && isObject(video.mediaSource) && typeof video.mediaSource.chromeMediaSourceId === 'string' && video.mediaSource.chromeMediaSourceId) return video.mediaSource.chromeMediaSourceId;
    if (audio && isObject(audio.mandatory) && typeof audio.mandatory.chromeMediaSourceId === 'string' && audio.mandatory.chromeMediaSourceId) return audio.mandatory.chromeMediaSourceId;
    if (audio && typeof audio.chromeMediaSourceId === 'string' && audio.chromeMediaSourceId) return audio.chromeMediaSourceId;
    if (audio && typeof audio.mediaSource === 'string' && audio.mediaSource) return audio.mediaSource;
    if (typeof constraints.chromeMediaSourceId === 'string' && constraints.chromeMediaSourceId) return constraints.chromeMediaSourceId;
    if (typeof constraints.mediaSource === 'string' && constraints.mediaSource) return constraints.mediaSource;
    if (isObject(constraints.mandatory) && typeof constraints.mandatory.chromeMediaSourceId === 'string' && constraints.mandatory.chromeMediaSourceId) return constraints.mandatory.chromeMediaSourceId;
    return null;
  }
  function collectMediaDevicesObjects() {
    var out = [];
    function addMediaDevices(md) {
      if (md && out.indexOf(md) === -1) out.push(md);
    }
    try {
      if (typeof navigator !== 'undefined' && navigator && navigator.mediaDevices) addMediaDevices(navigator.mediaDevices);
    } catch (err) {}
    try {
      var winForMedia = getWindowObject();
      if (winForMedia && winForMedia.navigator && winForMedia.navigator.mediaDevices) addMediaDevices(winForMedia.navigator.mediaDevices);
    } catch (err) {}
    try {
      if (typeof globalThis !== 'undefined' && globalThis.navigator && globalThis.navigator.mediaDevices) addMediaDevices(globalThis.navigator.mediaDevices);
    } catch (err) {}
    return out;
  }
  function getMediaDevicesObject() {
    var list = collectMediaDevicesObjects();
    for (var i = 0; i < list.length; i++) {
      if (list[i] && typeof list[i].getUserMedia === 'function') return list[i];
    }
    return list.length ? list[0] : null;
  }
  function buildCapturedStream(streamId, options) {
    var opts = isObject(options) ? options : {};
    var constraints = { video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: streamId } } };
    if (opts.audio !== false) constraints.audio = opts.audio;
    var mediaDevices = getMediaDevicesObject();
    if (mediaDevices && typeof mediaDevices.getUserMedia === 'function') {
      try {
        return mediaDevices.getUserMedia(constraints);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return buildStreamViaHost(streamId);
  }
  function patchOneMediaDevices(mediaDevices) {
    try {
      if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') return;
      var original = mediaDevices.getUserMedia;
      if (original.__sfMediaPatched) return;
      var wrapped = function (constraints) {
        var streamId = findChromeMediaSourceId(constraints);
        if (streamId) return buildStreamViaHost(streamId);
        return original.apply(this, arguments);
      };
      wrapped.__sfMediaPatched = true;
      try {
        mediaDevices.getUserMedia = wrapped;
      } catch (err) {}
      if (mediaDevices.getUserMedia !== wrapped) {
        try {
          Object.defineProperty(mediaDevices, 'getUserMedia', { value: wrapped, configurable: true, writable: true });
        } catch (err) {}
      }
    } catch (err) {}
  }
  function installMediaDevicesPatch() {
    try {
      var list = collectMediaDevicesObjects();
      for (var i = 0; i < list.length; i++) patchOneMediaDevices(list[i]);
    } catch (err) {}
  }
  function streamIdFromResult(res) {
    if (typeof res === 'string') return res;
    if (isObject(res) && typeof res.streamId === 'string') return res.streamId;
    return null;
  }
  var desktopCapture = {
    chooseDesktopMedia: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var args = split.args;
      var sources = Array.isArray(args[0]) ? args[0].slice() : (typeof args[0] === 'string' ? [args[0]] : []);
      var tabId = null;
      for (var i = 1; i < args.length; i++) {
        var candidate = args[i];
        if (!isObject(candidate)) continue;
        if (tabId === null && candidate.id !== null && candidate.id !== undefined && hasOwn(candidate, 'id')) {
          tabId = candidate.id;
        }
      }
      var promise = request('desktopCapture-choose', { sources: sources, tabId: tabId }).then(function (res) {
        var streamId = streamIdFromResult(res);
        return streamId ? String(streamId) : '';
      });
      return invoke(promise, split.callback);
    },
    getMediaStreamId: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var opts = isObject(split.args[0]) ? split.args[0] : null;
      var types = null;
      if (opts && opts.types !== undefined && opts.types !== null) types = Array.isArray(opts.types) ? opts.types.slice() : opts.types;
      var promise = request('desktopCapture-getMediaStreamId', { types: types }).then(function (res) {
        var streamId = streamIdFromResult(res);
        if (streamId !== null) return streamId;
        return res === null || res === undefined ? '' : String(res);
      });
      return invoke(promise, split.callback);
    },
    cancelChooseDesktopMedia: function () {}
  };
  // onStatusChanged: the host does not fire it in v1; listeners register on
  // the local event object only.
  var tabCapture = {
    capture: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var opts = isObject(split.args[0]) ? split.args[0] : {};
      var promise = request('tabCapture-capture', { options: opts }).then(function (res) {
        var streamId = streamIdFromResult(res);
        if (!streamId) throw new Error('tabCapture: host did not return a streamId');
        return buildCapturedStream(streamId, opts);
      });
      return invoke(promise, split.callback);
    },
    getCapturedTabs: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('tabCapture-getCapturedTabs', {}).then(
        function (res) { return Array.isArray(res) ? res : []; },
        function () { return []; }
      );
      return invoke(promise, split.callback);
    },
    getMediaStreamId: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var details = isObject(split.args[0]) ? split.args[0] : null;
      var tabId = details && details.tabId !== undefined ? details.tabId : null;
      var promise = request('tabCapture-getMediaStreamId', { tabId: tabId }).then(function (res) {
        var streamId = streamIdFromResult(res);
        if (streamId !== null) return streamId;
        return res === null || res === undefined ? '' : String(res);
      });
      return invoke(promise, split.callback);
    },
    onStatusChanged: silentEvent()
  };
  var fontSettings = { getFont: makeRejectFn('fontSettings.getFont'), setFont: makeRejectFn('fontSettings.setFont'), getFontList: dualMethod([]), onFontChanged: silentEvent() };
  var gcm = { register: makeRejectFn('gcm.register'), unregister: makeRejectFn('gcm.unregister'), send: makeRejectFn('gcm.send'), onMessage: silentEvent(), onMessagesDeleted: silentEvent(), onSendError: silentEvent() };
  var captivePortal = { getState: dualMethod('unlocked_portal'), onStateChanged: silentEvent() };
  var search = { query: makeRejectFn('search.query') };
  var debuggerOnEvent = createEvent();
  var debuggerOnDetach = createEvent();
  var debuggerApi = {
    attach: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var target = split.args[0] !== undefined ? split.args[0] : null;
      var requiredActions = null;
      if (Array.isArray(split.args[1])) requiredActions = split.args[1];
      else if (typeof split.args[1] === 'string') requiredActions = [split.args[1]];
      var payload = { target: target };
      if (requiredActions !== null) payload.requiredActions = requiredActions;
      var promise = request('debugger-attach', payload).then(voidValue);
      return invoke(promise, split.callback);
    },
    detach: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var target = split.args[0] !== undefined ? split.args[0] : null;
      var promise = request('debugger-detach', { target: target }).then(voidValue);
      return invoke(promise, split.callback);
    },
    sendCommand: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var target = split.args[0] !== undefined ? split.args[0] : null;
      var method = typeof split.args[1] === 'string' ? split.args[1] : '';
      var commandParams = isObject(split.args[2]) ? split.args[2] : {};
      var promise = request('debugger-command', { target: target, method: method, params: commandParams }).then(function (res) { return res; });
      return invoke(promise, split.callback);
    },
    getTargets: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = request('debugger-getTargets', {}).then(
        function (res) { return Array.isArray(res) ? res : []; },
        function () { return []; }
      );
      return invoke(promise, split.callback);
    },
    onEvent: debuggerOnEvent.event,
    onDetach: debuggerOnDetach.event
  };
  var proxyApi = { settings: makeSettingStub({ mode: 'system' }), onProxyError: silentEvent() };
  var nativeMessaging = {
    connectNative: function (application) {
      return connectNative(application);
    },
    sendNativeMessage: function () {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var application = split.args.length ? split.args[0] : null;
      var message = split.args.length > 1 ? split.args[1] : undefined;
      return sendNativeMessageImpl(application, message, split.callback);
    }
  };
  // Real Chrome exposes these on chrome.runtime; alias both ways.
  runtime.connectNative = nativeMessaging.connectNative;
  runtime.sendNativeMessage = nativeMessaging.sendNativeMessage;
  var enterprise = { deviceAttributes: { getDirectoryDeviceId: makeRejectFn('enterprise.deviceAttributes.getDirectoryDeviceId') } };
  var devtools = { inspectedWindow: { tabId: -1, eval: makeRejectFn('devtools.inspectedWindow.eval'), reload: function () {} }, network: { onRequestFinished: silentEvent(), onNavigated: silentEvent(), getHAR: dualMethod(function () { return { entries: [] }; }) }, panels: { create: makeRejectFn('devtools.panels.create'), themeName: 'default' } };

  var webRequestRegistries = {};
  var webRequestListenerCounter = 0;
  function createWebRequest() {
    function createWebRequestEvent(eventName) {
      var ctl = createEvent();
      var entries = webRequestRegistries[eventName];
      if (!entries) {
        entries = [];
        webRequestRegistries[eventName] = entries;
      }
      function findEntry(fn) {
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].fn === fn) return entries[i];
        }
        return null;
      }
      return {
        addListener: function (fn, filter, extraInfoSpec) {
          if (typeof fn !== 'function') return;
          var entry = findEntry(fn);
          if (!entry) {
            webRequestListenerCounter += 1;
            entry = { listenerId: 'wrl-' + webRequestListenerCounter, fn: fn, filter: null, extraInfoSpec: [] };
            entries.push(entry);
            ctl.event.addListener(fn);
          }
          entry.filter = filter === undefined || filter === null ? null : filter;
          entry.extraInfoSpec = extraInfoSpec === undefined || extraInfoSpec === null ? [] : extraInfoSpec;
          try {
            request('webRequest-register', {
              event: eventName,
              listenerId: entry.listenerId,
              filter: entry.filter,
              extraInfoSpec: entry.extraInfoSpec
            }).catch(function () {});
          } catch (err) {}
        },
        removeListener: function (fn) {
          var entry = findEntry(fn);
          ctl.event.removeListener(fn);
          if (!entry) return;
          for (var i = 0; i < entries.length; i++) {
            if (entries[i] === entry) {
              entries.splice(i, 1);
              break;
            }
          }
          try {
            request('webRequest-unregister', { event: eventName, listenerId: entry.listenerId }).catch(function () {});
          } catch (err) {}
        },
        hasListener: function (fn) {
          return !!findEntry(fn);
        }
      };
    }
    function unsupported() {
      var split = takeCallback(Array.prototype.slice.call(arguments));
      var promise = Promise.reject(new Error('unsupported-api'));
      return invoke(promise, split.callback);
    }
    var target = {
      onBeforeRequest: createWebRequestEvent('onBeforeRequest'),
      onBeforeSendHeaders: createWebRequestEvent('onBeforeSendHeaders'),
      onSendHeaders: createEvent().event,
      onHeadersReceived: createWebRequestEvent('onHeadersReceived'),
      onBeforeRedirect: createWebRequestEvent('onBeforeRedirect'),
      onCompleted: createWebRequestEvent('onCompleted'),
      onErrorOccurred: createWebRequestEvent('onErrorOccurred'),
      onAuthRequired: createEvent().event,
      handlerBehaviorChanged: dualMethod(undefined)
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

  var extensionNamespace = {
    getURL: getURLString,
    inIncognitoContext: false,
    sendMessage: runtime.sendMessage,
    onMessage: runtime.onMessage,
    getBackgroundPage: function () { return getWindowObject() || null; },
    getViews: function () { var w = getWindowObject(); return w ? [w] : []; },
    isAllowedIncognitoAccess: dualMethod(false),
    isAllowedFileSchemeAccess: dualMethod(false)
  };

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
    webRequest: webRequest,
    extension: extensionNamespace,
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
    webNavigation: webNavigation,
    management: management,
    tabGroups: tabGroups,
    system: system,
    idle: idle,
    topSites: topSites,
    sessions: sessions,
    power: power,
    privacy: privacy,
    contentSettings: contentSettings,
    offscreen: offscreen,
    desktopCapture: desktopCapture,
    tabCapture: tabCapture,
    fontSettings: fontSettings,
    gcm: gcm,
    captivePortal: captivePortal,
    search: search,
    debugger: debuggerApi,
    proxy: proxyApi,
    nativeMessaging: nativeMessaging,
    enterprise: enterprise,
    devtools: devtools
  };
  try {
    globalThis.chrome = chromeObject;
  } catch (err) {}
  try {
    var winObjectForChrome = getWindowObject();
    if (winObjectForChrome && winObjectForChrome !== globalThis) winObjectForChrome.chrome = chromeObject;
  } catch (err) {}
  try {
    globalThis.browser = chromeObject;
  } catch (err) {}
  try {
    var winObjectForBrowser = getWindowObject();
    if (winObjectForBrowser && winObjectForBrowser !== globalThis) winObjectForBrowser.browser = chromeObject;
  } catch (err) {}
  installMediaDevicesPatch();

  function payloadOf(data) {
    return hasOwn(data, 'payload') ? data.payload : undefined;
  }
  function isTabLike(value) {
    if (!isObject(value)) return false;
    return (
      hasOwn(value, 'id') &&
      (hasOwn(value, 'url') ||
        hasOwn(value, 'title') ||
        hasOwn(value, 'status') ||
        hasOwn(value, 'index') ||
        hasOwn(value, 'windowId') ||
        hasOwn(value, 'pendingUrl'))
    );
  }
  function extractTab(payload, data) {
    if (isObject(payload) && hasOwn(payload, 'tab')) return payload.tab;
    if (isObject(data) && hasOwn(data, 'tab')) return data.tab;
    if (isTabLike(payload)) return payload;
    if (isTabLike(data)) return data;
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
    else if (isObject(payload) && typeof payload.sender === 'string' && payload.sender) sender = { id: payload.sender };
    else if (typeof data.sender === 'string' && data.sender) sender = { id: data.sender };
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
    var isExternal =
      sender &&
      typeof sender.id === 'string' &&
      sender.id !== '' &&
      sender.id !== EXT_ID;
    var target = isExternal ? runtimeOnMessageExternal : runtimeOnMessage;
    if (!target.listeners.length) {
      sendResponse(undefined);
      return;
    }
    var results = target.fireCollect(message, sender, sendResponse);
    var keepOpen = false;
    var promises = [];
    for (var i = 0; i < results.length; i++) {
      var result = results[i];
      if (result === true) keepOpen = true;
      else if (result && typeof result.then === 'function') promises.push(result);
    }
    if (promises.length) {
      var settled = 0;
      function onSettle(value, isError) {
        settled += 1;
        if (!isError && value !== undefined) sendResponse(value);
        if (settled >= promises.length && !keepOpen && !responded) sendResponse(undefined);
      }
      promises.forEach(function (promise) {
        try {
          promise.then(
            function (value) {
              onSettle(value, false);
            },
            function () {
              onSettle(undefined, true);
            }
          );
        } catch (err) {
          onSettle(undefined, true);
        }
      });
      return;
    }
    if (!keepOpen && !responded) sendResponse(undefined);
  }
  function firstTabField(payload, data, tab, keys) {
    var sources = [payload, data, tab];
    for (var s = 0; s < sources.length; s++) {
      if (!isObject(sources[s])) continue;
      for (var k = 0; k < keys.length; k++) {
        if (sources[s][keys[k]] !== null && sources[s][keys[k]] !== undefined) return sources[s][keys[k]];
      }
    }
    return undefined;
  }
  function dispatchTabsEvent(data) {
    var payload = payloadOf(data);
    var rawName = (isObject(payload) && payload.name) || data.name || data.type || '';
    var tab = extractTab(payload, data);
    var name = normalizeEventName(rawName);
    var tabId = firstTabField(payload, data, tab, ['tabId']);
    if (tabId === undefined && isObject(tab) && tab.id !== null && tab.id !== undefined) tabId = tab.id;
    if (tabId === undefined && isObject(payload) && isObject(payload.activeInfo) && payload.activeInfo.tabId !== null && payload.activeInfo.tabId !== undefined) tabId = payload.activeInfo.tabId;
    if (tabId === undefined && isObject(payload) && !hasOwn(payload, 'tab') && payload.id !== null && payload.id !== undefined) tabId = payload.id;
    var windowId = firstTabField(payload, data, tab, ['windowId']);
    if (windowId === undefined && isObject(tab) && tab.windowId !== null && tab.windowId !== undefined) windowId = tab.windowId;
    if (name === 'updated') {
      var changeInfo = {};
      if (isObject(payload) && isObject(payload.changeInfo)) {
        changeInfo = payload.changeInfo;
      } else {
        var changeKeys = ['status', 'url', 'title', 'favIconUrl', 'pinned', 'audible', 'mutedInfo', 'discarded', 'autoDiscardable', 'pendingUrl'];
        var source = isObject(payload) ? payload : {};
        for (var ci = 0; ci < changeKeys.length; ci++) {
          if (hasOwn(source, changeKeys[ci])) changeInfo[changeKeys[ci]] = source[changeKeys[ci]];
        }
        if (isObject(payload) && isObject(payload.changes)) {
          Object.keys(payload.changes).forEach(function (key) {
            changeInfo[key] = payload.changes[key];
          });
        }
      }
      tabsOnUpdated.fire(tabId, changeInfo, tab);
    } else if (name === 'activated' || name === 'active') {
      var activeInfo;
      if (isObject(payload) && isObject(payload.activeInfo)) activeInfo = payload.activeInfo;
      else if (isObject(data) && isObject(data.activeInfo)) activeInfo = data.activeInfo;
      else {
        activeInfo = {};
        if (tabId !== undefined) activeInfo.tabId = tabId;
        if (windowId !== undefined) activeInfo.windowId = windowId;
      }
      tabsOnActivated.fire(activeInfo);
    } else if (name === 'created' || name === 'create') {
      tabsOnCreated.fire(tab);
    } else if (name === 'removed' || name === 'remove') {
      var removeInfo = {};
      if (isObject(payload) && isObject(payload.removeInfo)) {
        removeInfo = payload.removeInfo;
      } else {
        if (windowId !== undefined) removeInfo.windowId = windowId;
        var closing = firstTabField(payload, data, tab, ['isWindowClosing']);
        removeInfo.isWindowClosing = typeof closing === 'boolean' ? closing : false;
      }
      tabsOnRemoved.fire(tabId, removeInfo);
    } else if (name === 'replaced') {
      var addedTabId = firstTabField(payload, data, tab, ['addedTabId', 'newTabId', 'addedId']);
      tabsOnReplaced.fire(tabId, addedTabId, tab);
    } else if (name === 'highlighted') {
      var highlightedInfo;
      if (isObject(payload) && isObject(payload.highlightedInfo)) highlightedInfo = payload.highlightedInfo;
      else if (isObject(payload) && Array.isArray(payload.tabIds)) {
        highlightedInfo = { tabIds: payload.tabIds };
        if (windowId !== undefined) highlightedInfo.windowId = windowId;
      } else {
        highlightedInfo = {};
        if (tabId !== undefined) highlightedInfo.tabIds = [tabId];
        if (windowId !== undefined) highlightedInfo.windowId = windowId;
      }
      tabsOnHighlighted.fire(highlightedInfo);
    } else if (name === 'moved') {
      var moveInfo;
      if (isObject(payload) && isObject(payload.moveInfo)) moveInfo = payload.moveInfo;
      else {
        moveInfo = {};
        if (windowId !== undefined) moveInfo.windowId = windowId;
        var fromIndex = firstTabField(payload, data, tab, ['fromIndex']);
        var toIndex = firstTabField(payload, data, tab, ['toIndex']);
        if (fromIndex !== undefined) moveInfo.fromIndex = fromIndex;
        if (toIndex !== undefined) moveInfo.toIndex = toIndex;
      }
      tabsOnMoved.fire(tabId, moveInfo);
    } else if (name === 'attached') {
      var attachInfo;
      if (isObject(payload) && isObject(payload.attachInfo)) attachInfo = payload.attachInfo;
      else {
        attachInfo = {};
        var newWindowId = firstTabField(payload, data, tab, ['newWindowId']);
        if (newWindowId !== undefined) attachInfo.newWindowId = newWindowId;
        else if (windowId !== undefined) attachInfo.newWindowId = windowId;
        var newPosition = firstTabField(payload, data, tab, ['newPosition']);
        if (newPosition !== undefined) attachInfo.newPosition = newPosition;
      }
      tabsOnAttached.fire(tabId, attachInfo);
    } else if (name === 'detached') {
      var detachedTabId = firstTabField(payload, data, tab, ['oldTabId']);
      if (detachedTabId === undefined) detachedTabId = tabId;
      var detachInfo;
      if (isObject(payload) && isObject(payload.detachInfo)) detachInfo = payload.detachInfo;
      else {
        detachInfo = {};
        var oldWindowId = firstTabField(payload, data, tab, ['oldWindowId']);
        if (oldWindowId !== undefined) detachInfo.oldWindowId = oldWindowId;
        var oldPosition = firstTabField(payload, data, tab, ['oldPosition']);
        if (oldPosition !== undefined) detachInfo.oldPosition = oldPosition;
      }
      tabsOnDetached.fire(detachedTabId, detachInfo);
    } else if (name === 'zoomchange' || name === 'zoom') {
      var zoomSettings = {};
      if (isObject(payload) && isObject(payload.zoomSettings)) zoomSettings = payload.zoomSettings;
      else if (isObject(payload) && isObject(payload.zoomFactor !== undefined ? payload : null)) zoomSettings = payload;
      tabsOnZoomChange.fire(tabId, zoomSettings);
    }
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
  function dispatchTabGroupsEvent(data) {
    var payload = payloadOf(data);
    var rawName = (isObject(payload) && payload.name) || data.name || data.type || '';
    var name = String(rawName).replace(/^on/i, '').replace(/^tab-?groups?[-_.]/i, '').toLowerCase();
    var group = isObject(payload) && payload.group ? payload.group : isObject(payload) ? payload : data;
    if (name === 'created') tabGroupsOnCreated.fire(group);
    else if (name === 'updated') tabGroupsOnUpdated.fire(group);
    else if (name === 'removed') tabGroupsOnRemoved.fire(group);
    else if (name === 'moved') tabGroupsOnMoved.fire(group);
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
    else if (name === 'suspend') runtimeOnSuspend.fire();
    else if (name === 'updateavailable' || name === 'updateAvailable') runtimeOnUpdateAvailable.fire(details);
    else if (name === 'command') {
      var commandName = '';
      if (isObject(payload)) {
        if (typeof payload.command === 'string') commandName = payload.command;
        else if (typeof payload.commandName === 'string') commandName = payload.commandName;
        else if (isObject(payload.details) && typeof payload.details.command === 'string') commandName = payload.details.command;
      }
      commandsOnCommand.fire(commandName);
    }
  }
  function dispatchStorageEvent(data) {
    var payload = payloadOf(data);
    if (!isObject(payload)) return;
    var area = typeof payload.area === 'string' ? payload.area : 'local';
    var changes = isObject(payload.changes) ? payload.changes : {};
    var target = storageChangedEvents[area];
    if (target) target.fire(changes, area);
    storageOnChangedTop.fire(changes, area);
  }
  function replyWebRequest(id, results) {
    if (id === null || id === undefined) return;
    try {
      postToHost({ ns: NS, extId: EXT_ID, kind: 'webrequest-result', id: id, payload: { results: results } });
    } catch (err) {}
  }
  function dispatchWebRequestEvent(data) {
    try {
      var payload = payloadOf(data);
      if (!isObject(payload)) return;
      var wrEvent = typeof payload.event === 'string' ? payload.event : '';
      var wrDetails = hasOwn(payload, 'details') ? payload.details : payload;
      var wrId = hasOwn(payload, 'id') ? payload.id : (hasOwn(data, 'id') ? data.id : undefined);
      var entries = webRequestRegistries[wrEvent] || [];
      var isBlocking = wrEvent === 'onBeforeRequest' || wrEvent === 'onBeforeSendHeaders' || wrEvent === 'onHeadersReceived';
      if (!isBlocking) {
        var snapshot = entries.slice();
        for (var i = 0; i < snapshot.length; i++) {
          try {
            snapshot[i].fn(wrDetails);
          } catch (err) {}
        }
        replyWebRequest(wrId, []);
        return;
      }
      (function () {
        var chain = Promise.resolve([]);
        var snapshotBlocking = entries.slice();
        for (var j = 0; j < snapshotBlocking.length; j++) {
          (function (entry) {
            chain = chain.then(function (acc) {
              var raw;
              try {
                raw = entry.fn(wrDetails);
              } catch (err) {
                acc.push(null);
                return acc;
              }
              var timer = null;
              var timeoutPromise = new Promise(function (resolve) {
                timer = setTimeout(function () { resolve(null); }, 5000);
              });
              return Promise.race([Promise.resolve(raw), timeoutPromise]).then(
                function (value) {
                  if (timer !== null) {
                    try {
                      clearTimeout(timer);
                    } catch (err2) {}
                  }
                  acc.push(value === undefined ? null : value);
                  return acc;
                },
                function () {
                  if (timer !== null) {
                    try {
                      clearTimeout(timer);
                    } catch (err2) {}
                  }
                  acc.push(null);
                  return acc;
                }
              );
            });
          })(snapshotBlocking[j]);
        }
        chain.then(
          function (results) { replyWebRequest(wrId, results); },
          function () { replyWebRequest(wrId, []); }
        );
      })();
    } catch (err) {
      try {
        var fallbackPayload = payloadOf(data);
        var fallbackId = isObject(fallbackPayload) && hasOwn(fallbackPayload, 'id') ? fallbackPayload.id : (hasOwn(data, 'id') ? data.id : undefined);
        replyWebRequest(fallbackId, []);
      } catch (err2) {}
    }
  }
  function dispatchDebuggerEvent(data, kind) {
    try {
      var payload = payloadOf(data);
      if (!isObject(payload)) return;
      if (kind === 'debugger-detached') {
        debuggerOnDetach.fire(payload.source, payload.reason);
      } else {
        debuggerOnEvent.fire(payload.source, payload.method, payload.params);
      }
    } catch (err) {}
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
    if (data.kind === '__error' || data.type === '__error') return;
    if (hasOwn(data, 'ns') && data.ns !== null && data.ns !== undefined && data.ns !== NS) return;
    if (hasOwn(data, 'extId') && data.extId !== null && data.extId !== undefined && data.extId !== EXT_ID) return;
    var kind = data.kind || data.type || '';
    if (dispatchPortKind(data, kind)) return;
    if (dispatchPortReply(data)) return;
    if (kind === 'native-port-message') {
      dispatchNativePortMessage(data);
      return;
    }
    if (kind === 'native-port-disconnect') {
      dispatchNativePortDisconnect(data);
      return;
    }
    if (kind === 'media-stream-port') {
      dispatchMediaStreamPort(data, event);
      return;
    }
    if (kind === 'media-stream-error') {
      dispatchMediaStreamError(data);
      return;
    }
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
    if (kind === 'tab-groups-event') {
      dispatchTabGroupsEvent(data);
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
    if (kind === 'command-event' || kind === 'commands-event') {
      dispatchRuntimeEvent({ name: 'command', payload: payloadOf(data) });
      return;
    }
    if (kind === 'runtime-external-message') {
      dispatchRuntimeMessage(data);
      return;
    }
    if (kind === 'omnibox-event') {
      var omni = payloadOf(data);
      if (isObject(omni)) {
        var omniName = String(omni.eventName || omni.name || '');
        var omniText = typeof omni.text === 'string' ? omni.text : '';
        if (omniName === 'onInputStarted') omniboxOnInputStarted.fire();
        else if (omniName === 'onInputChanged') omniboxOnInputChanged.fire(omniText, function () {});
        else if (omniName === 'onInputEntered') omniboxOnInputEntered.fire(omniText, omni.disposition || 'currentTab');
        else if (omniName === 'onInputCancelled') omniboxOnInputCancelled.fire();
      }
      return;
    }
    if (kind === 'context-menu-clicked') {
      var cm = payloadOf(data);
      if (isObject(cm)) contextMenusOnClicked.fire(cm.info || {}, cm.tab);
      return;
    }
    if (kind === 'notification-event') {
      var nf = payloadOf(data);
      if (isObject(nf)) {
        if (nf.event === 'clicked') notificationsOnClicked.fire(nf.id);
        else if (nf.event === 'buttonClicked') notificationsOnButtonClicked.fire(nf.id, nf.buttonIndex || 0);
        else if (nf.event === 'closed') notificationsOnClosed.fire(nf.id, !!nf.byUser);
      }
      return;
    }
    if (kind === 'browser-data-event') {
      var bd = payloadOf(data);
      if (isObject(bd)) {
        var bdNs = bd.namespace || bd.area || bd.kind || '';
        var bdEv = bd.event || bd.name || '';
        var bdData = bd.data !== undefined ? bd.data : bd.payload;
        if (bdNs === 'cookies' && bdEv === 'onChanged') cookiesOnChanged.fire(bdData);
        else if (bdNs === 'downloads' && bdEv === 'onCreated') downloadsOnCreated.fire(bdData);
        else if (bdNs === 'downloads' && bdEv === 'onChanged') downloadsOnChanged.fire(bdData);
        else if (bdNs === 'downloads' && bdEv === 'onErased') downloadsOnErased.fire(bdData);
        else if (bdNs === 'history' && bdEv === 'onVisited') historyOnVisited.fire(bdData);
        else if (bdNs === 'history' && bdEv === 'onVisitRemoved') historyOnVisitRemoved.fire(bdData);
        else if (bdNs === 'bookmarks' && bdEv === 'onCreated') bookmarksOnCreated.fire(bdData && bdData.id, bdData && bdData.bookmark ? bdData.bookmark : bdData);
        else if (bdNs === 'bookmarks' && bdEv === 'onChanged') bookmarksOnChanged.fire(bdData && bdData.id, bdData && bdData.changeInfo ? bdData.changeInfo : bdData);
        else if (bdNs === 'bookmarks' && bdEv === 'onRemoved') bookmarksOnRemoved.fire(bdData && bdData.id, bdData && bdData.removeInfo ? bdData.removeInfo : bdData);
        else if (bdNs === 'bookmarks' && bdEv === 'onMoved') bookmarksOnMoved.fire(bdData && bdData.id, bdData && bdData.moveInfo ? bdData.moveInfo : bdData);
      }
      return;
    }
    if (kind === 'permissions-event') {
      var pe = payloadOf(data);
      if (isObject(pe)) {
        var permsObj = { permissions: Array.isArray(pe.permissions) ? pe.permissions : [], origins: Array.isArray(pe.origins) ? pe.origins : [] };
        if (pe.event === 'added') permissionsOnAdded.fire(permsObj);
        else if (pe.event === 'removed') permissionsOnRemoved.fire(permsObj);
      }
      return;
    }
    if (kind === 'webnavigation-event') {
      var wn = payloadOf(data);
      if (isObject(wn)) {
        var wnDet = wn.details || {};
        if (wn.event === 'onBeforeNavigate') webNavOnBeforeNavigate.fire(wnDet);
        else if (wn.event === 'onCommitted') webNavOnCommitted.fire(wnDet);
        else if (wn.event === 'onCompleted') webNavOnCompleted.fire(wnDet);
        else if (wn.event === 'onDOMContentLoaded') webNavOnDOMContentLoaded.fire(wnDet);
        else if (wn.event === 'onHistoryStateUpdated') webNavOnHistoryStateUpdated.fire(wnDet);
        else if (wn.event === 'onReferenceFragmentUpdated') webNavOnReferenceFragmentUpdated.fire(wnDet);
        else if (wn.event === 'onErrorOccurred') webNavOnErrorOccurred.fire(wnDet);
      }
      return;
    }
    if (kind === 'windows-event') {
      var we = payloadOf(data);
      if (isObject(we)) {
        if (we.event === 'created') windowsOnCreated.fire(we.window);
        else if (we.event === 'removed') windowsOnRemoved.fire(we.windowId);
        else if (we.event === 'focusChanged') windowsOnFocusChanged.fire(we.windowId);
      }
      return;
    }
    if (kind === 'webrequest-event') {
      dispatchWebRequestEvent(data);
      return;
    }
    if (kind === 'debugger-event' || kind === 'debugger-detached') {
      dispatchDebuggerEvent(data, kind);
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

  var reportingError = false;
  function reportWindowError(message, stack) {
    if (reportingError) return;
    if (typeof message === 'string' && message.indexOf('__error') !== -1) return;
    reportingError = true;
    try {
      postToHost({
        ns: NS,
        extId: EXT_ID,
        kind: '__error',
        message: message,
        payload: {
          message: message,
          error: message,
          stack: typeof stack === 'string' && stack ? stack : undefined
        }
      });
    } catch (err) {}
    reportingError = false;
  }
  function onWindowErrorEvent(event) {
    if (reportingError) return;
    var message = '';
    var stack = '';
    try {
      if (event) {
        if (typeof event.message === 'string' && event.message) message = event.message;
        else if (event.error && typeof event.error.message === 'string' && event.error.message) message = event.error.message;
        if (event.error && typeof event.error.stack === 'string') stack = event.error.stack;
      }
    } catch (err) {}
    if (!message) message = 'Unknown error';
    reportWindowError(String(message), String(stack || ''));
  }
  function onUnhandledRejectionEvent(event) {
    if (reportingError) return;
    var reason = event && typeof event === 'object' && 'reason' in event ? event.reason : event;
    var message = '';
    var stack = '';
    try {
      if (typeof reason === 'string' && reason) message = reason;
      else if (reason && typeof reason.message === 'string' && reason.message) message = reason.message;
      else if (reason !== null && reason !== undefined) message = String(reason);
      if (reason && typeof reason.stack === 'string') stack = reason.stack;
    } catch (err) {}
    if (!message) message = 'Unhandled rejection';
    reportWindowError(String(message), String(stack || ''));
  }
  function registerErrorReporter() {
    var candidates = [];
    var win = getWindowObject();
    if (win) candidates.push(win);
    if (typeof globalThis !== 'undefined' && globalThis !== win) candidates.push(globalThis);
    for (var i = 0; i < candidates.length; i++) {
      var candidate = candidates[i];
      if (!candidate) continue;
      if (typeof candidate.addEventListener === 'function') {
        try {
          candidate.addEventListener('error', onWindowErrorEvent);
        } catch (err) {}
        try {
          candidate.addEventListener('unhandledrejection', onUnhandledRejectionEvent);
        } catch (err) {}
        return;
      }
    }
    for (var j = 0; j < candidates.length; j++) {
      var fallback = candidates[j];
      if (!fallback) continue;
      try {
        fallback.onerror = onWindowErrorEvent;
      } catch (err) {}
      try {
        fallback.onunhandledrejection = onUnhandledRejectionEvent;
      } catch (err) {}
      return;
    }
  }
  registerErrorReporter();
})();`;
    return source
        .replace("__SUPERFISSION_EXT_ID_JSON__", () => jsonForEmbed(extId ?? "", '""'))
        .replace("__SUPERFISSION_MANIFEST_JSON__", () => jsonForEmbed(manifest ?? {}, "{}"))
        .replace("__SUPERFISSION_I18N_JSON__", () =>
            jsonForEmbed(
                i18n ?? { messages: {}, uiLanguage: "en" },
                '{"messages":{},"uiLanguage":"en"}'
            )
        )
        .replace("__SUPERFISSION_RESOURCES_JSON__", () => jsonForEmbed(resources ?? {}, "{}"));
}
