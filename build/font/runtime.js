function fontObfuscationRuntime() {
  "use strict";

  if (window.fontObfuscation?.__runtimeInstalled) {
    window.fontObfuscation.rehook();
    return;
  }

  let mappings = {};
  let reverseMappings = {};
  let initialized = false;
  let mappingsLoaded = false;
  let bootPromise = null;
  let currentObserver = null;
  let pendingTrees = new Map();
  let treeProcessingScheduled = false;
  let globalObfuscationEnabled = true;
  let defaultFontType = "roboto";
  if (typeof window !== "undefined" && window.FONT_OBFUSCATION_CONFIG) {
    const config = window.FONT_OBFUSCATION_CONFIG;
    globalObfuscationEnabled = config.enabled !== false;
    defaultFontType = "roboto";
  }

  const obfuscationConfig = {
    excludeSelectors: [
      "script",
      "style",
      "meta",
      "title",
      "link",
      "[data-no-obfuscate]",
      ".no-obfuscate",
      "code",
      "pre",
      "[data-lucide]",
      ".lucide",
      ".lucide-icon",
      "svg[data-lucide]",
      "select",
      "option",
      "select *",
      "option *",
    ],
    forceObfuscateSelectors: [
      ".obfuscated",
      ".ob-p",
      "[data-obfuscate]",
      ".tab-title",
      ".menu-text",
      ".ui-text",
    ],
    inputElements: ["input", "textarea"],
  };

  async function initMappings() {
    if (mappingsLoaded) return true;
    try {
      var _base = self.__ddxBase || new URL("./", document.baseURI).href;
      const robotoResponse = await fetch(_base + "roboto-obf-mappings.json");
      if (robotoResponse.ok === false) {
        return false;
      }

      const robotoMap = await robotoResponse.json();
      if (
        !robotoMap ||
        typeof robotoMap !== "object" ||
        Array.isArray(robotoMap) ||
        Object.keys(robotoMap).length === 0
      ) {
        return false;
      }

      // Both files describe the same bijection. Derive the inverse once rather
      // than making every page load fetch a second copy of the mapping.
      const robotoRev = {};
      for (const [encoded, decoded] of Object.entries(robotoMap)) {
        if (
          encoded.length !== 1 ||
          typeof decoded !== "string" ||
          decoded.length !== 1 ||
          Object.hasOwn(robotoRev, decoded)
        ) {
          return false;
        }
        robotoRev[decoded] = encoded;
      }

      mappings = { roboto: robotoMap };
      reverseMappings = { roboto: robotoRev };
      mappingsLoaded = true;
      setupClipboardInterceptor();
      return true;
    } catch (e) {
      mappingsLoaded = false;
      return false;
    }
  }

  // Turn obfuscation ON. Must run only AFTER the obf font has loaded — until
  // then `initialized` stays false so the hooks leave text as-is (real,
  // readable) instead of encoding it to CJK that would render in a fallback
  // font (the "Chinese on first load" flash). Once enabled, processExistingDOM
  // encodes the current DOM and adds `font-obfuscation-ready`.
  function enableObfuscation() {
    if (initialized) return;
    initialized = true;
    processExistingDOM();
  }

  function encode(text, fontType = defaultFontType) {
    if (!initialized) return text;
    const mapping = reverseMappings[fontType];
    if (!mapping) return text;
    return text
      .split("")
      .map((char) => mapping[char] || char)
      .join("");
  }

  function decode(text, fontType = defaultFontType) {
    if (!initialized) return text;
    const mapping = mappings[fontType];
    if (!mapping) return text;
    return text
      .split("")
      .map((char) => mapping[char] || char)
      .join("");
  }

  function detectFontType(element) {
    return "roboto";
  }

  function matchesAny(element, selectors, ancestors = false) {
    if (!selectors.length) return false;
    const match = ancestors && element.closest ? element.closest : element.matches;
    if (!match) return false;
    try {
      return !!match.call(element, selectors.join(","));
    } catch (e) {
      // The public config is mutable. One invalid custom selector must not
      // disable the other selectors (or break a native DOM setter).
      return selectors.some((selector) => {
        try {
          return !!match.call(element, selector);
        } catch (e) {
          return false;
        }
      });
    }
  }

  function shouldObfuscate(element) {
    if (!element || !initialized) return false;

    if (matchesAny(element, obfuscationConfig.forceObfuscateSelectors)) return true;

    if (!globalObfuscationEnabled) return false;

    if (matchesAny(element, obfuscationConfig.excludeSelectors, true)) {
      return false;
    }

    // Preserve the input exception and these built-in safeguards even when a
    // caller removes their selectors from the public excludeSelectors array.
    if (
      (element.hasAttribute && element.hasAttribute("data-lucide")) ||
      (element.closest && element.closest(".no-obfuscate, [data-no-obfuscate]"))
    ) {
      return matchesAny(element, obfuscationConfig.inputElements);
    }

    return true;
  }

  // Call only after shouldObfuscate. Do not cache eligibility: nodes can move,
  // and callers can change exclusions/force selectors through the public API.
  function applyObfuscatedFont(element) {
    if (matchesAny(element, obfuscationConfig.inputElements)) {
      return;
    }

    if (
      !element.classList.contains("ob-p") &&
      !element.classList.contains("obfuscated")
    ) {
      element.classList.add("ob-p");
    }

    // CSSOM implementations normalize font-family quotes differently. Compare
    // the equivalent serializations instead of reassigning on every visit.
    const family = element.style.fontFamily;
    if (
      family !== "'roboto-obf', sans-serif" &&
      family !== '"roboto-obf", sans-serif' &&
      family !== "roboto-obf, sans-serif"
    ) {
      element.style.fontFamily = "'roboto-obf', sans-serif";
    }
    if (element.style.fontVariantLigatures !== "none") {
      element.style.fontVariantLigatures = "none";
    }
  }

  const originalTextContent = Object.getOwnPropertyDescriptor(
    Node.prototype,
    "textContent",
  );
  const originalInnerText = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "innerText",
  );
  const originalInnerHTML = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "innerHTML",
  );
  const originalAppendChild = Node.prototype.appendChild;
  const originalInsertBefore = Node.prototype.insertBefore;
  const originalSetAttribute = Element.prototype.setAttribute;

  if (originalTextContent && originalTextContent.set) {
    Object.defineProperty(Node.prototype, "textContent", {
      get: originalTextContent.get,
      set: function (value) {
        if (
          typeof value === "string" &&
          this.nodeType === 1 &&
          shouldObfuscate(this)
        ) {
          applyObfuscatedFont(this);
          originalTextContent.set.call(this, encode(value, detectFontType(this)));
        } else {
          originalTextContent.set.call(this, value);
        }
      },
      configurable: true,
      enumerable: true,
    });
  }

  if (originalInnerText && originalInnerText.set) {
    Object.defineProperty(HTMLElement.prototype, "innerText", {
      get: originalInnerText.get,
      set: function (value) {
        if (typeof value === "string" && shouldObfuscate(this)) {
          applyObfuscatedFont(this);
          originalInnerText.set.call(this, encode(value, detectFontType(this)));
        } else {
          originalInnerText.set.call(this, value);
        }
      },
      configurable: true,
      enumerable: true,
    });
  }

  if (originalInnerHTML && originalInnerHTML.set) {
    Object.defineProperty(Element.prototype, "innerHTML", {
      get: originalInnerHTML.get,
      set: function (value) {
        originalInnerHTML.set.call(this, value);
        scheduleElementTree(this);
      },
      configurable: true,
      enumerable: true,
    });
  }

  const originalCreateElement = Document.prototype.createElement;
  Document.prototype.createElement = function (tagName, options) {
    const element = originalCreateElement.call(this, tagName, options);
    // Retain the detached-element fallback for unhooked APIs such as append(),
    // but share one batch and do no work for elements that remain empty.
    scheduleElementTree(element, true);
    return element;
  };

  Node.prototype.appendChild = function (child) {
    const result = originalAppendChild.call(this, child);

    if (child && child.nodeType === 1) {
      processElementTree(child);
    } else if (
      child &&
      child.nodeType === 3 &&
      typeof child.textContent === "string"
    ) {
      if (shouldObfuscate(this)) {
        applyObfuscatedFont(this);
        encodeTextNode(child, this);
      }
    }

    return result;
  };

  Node.prototype.insertBefore = function (newNode, referenceNode) {
    const result = originalInsertBefore.call(this, newNode, referenceNode);

    if (newNode && newNode.nodeType === 1) {
      processElementTree(newNode);
    } else if (
      newNode &&
      newNode.nodeType === 3 &&
      typeof newNode.textContent === "string"
    ) {
      if (shouldObfuscate(this)) {
        applyObfuscatedFont(this);
        encodeTextNode(newNode, this);
      }
    }

    return result;
  };

  function shouldObfuscateAttribute(attributeName) {
    if (attributeName === "title") {
      // Native browser hover tooltips render in the OS/system font rather than
      // the page's obfuscated @font-face, so obfuscating `title` displays raw
      // CJK characters. Leave `title` readable unless explicitly opted in.
      return window.FONT_OBFUSCATION_CONFIG?.obfuscateTitle === true;
    }
    return attributeName !== "placeholder" ||
      window.FONT_OBFUSCATION_CONFIG?.obfuscatePlaceholders !== false;
  }

  Element.prototype.setAttribute = function (name, value) {
    if (
      typeof value === "string" &&
      (name === "title" || name === "placeholder" || name === "alt")
    ) {
      if (shouldObfuscateAttribute(name) && shouldObfuscate(this)) {
        value = encode(value, detectFontType(this));
      }
    }
    return originalSetAttribute.call(this, name, value);
  };

  function encodeTextNode(node, parent) {
    const text = node.textContent;
    const encoded = encode(text, detectFontType(parent));
    if (encoded !== text) {
      // Bypass our element setter and preserve the Text node's identity.
      originalTextContent.set.call(node, encoded);
    }
  }

  function hasAncestorInSet(node, roots) {
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (roots.has(parent)) return true;
    }
    return false;
  }

  function scheduleElementTree(element, requireText = false) {
    if (!initialized) return;
    pendingTrees.set(element, !requireText || pendingTrees.get(element) === true);
    if (treeProcessingScheduled) return;
    treeProcessingScheduled = true;
    // Keep innerHTML deferred: callers often set exclusions or attach the
    // element to an excluded parent immediately after populating it. A single
    // task replaces one timer per setter, while insertion hooks can consume
    // pending work synchronously using the element's final ancestor context.
    setTimeout(() => {
      treeProcessingScheduled = false;
      const pending = pendingTrees;
      pendingTrees = new Map();
      const roots = new Set();
      for (const [root, includeEmpty] of pending) {
        if (includeEmpty || root.textContent) roots.add(root);
      }
      for (const root of roots) {
        if (!hasAncestorInSet(root, roots)) processElementTree(root);
      }
    }, 0);
  }

  function processElementTree(element) {
    if (!initialized || !element || element.nodeType !== 1) return;
    pendingTrees.delete(element);

    const eligible = shouldObfuscate(element);
    if (eligible) {
      applyObfuscatedFont(element);

      ["title", "placeholder", "alt"].forEach((attr) => {
        const value = element.getAttribute(attr);
        if (value && value.trim()) {
          if (shouldObfuscateAttribute(attr)) {
            const encodedValue = encode(value, detectFontType(element));
            if (encodedValue !== value) {
              originalSetAttribute.call(element, attr, encodedValue);
            }
          }
        }
      });
    }

    // Visit direct text as well as leaf text, without replacing child elements.
    // Never prune excluded subtrees: a descendant can be explicitly forced.
    for (const child of element.childNodes) {
      if (child.nodeType === 1) {
        processElementTree(child);
      } else if (eligible && child.nodeType === 3 && child.textContent.trim()) {
        encodeTextNode(child, element);
      }
    }
  }

  function prepareBody(body) {
    if (!initialized || !body) return;
    processElementTree(body);
    body.classList.add("font-obfuscation-ready");
  }

  function processExistingDOM() {
    if (!initialized) return;
    prepareBody(document.body || document.documentElement);
    setupMutationObserver();
  }

  async function rehook() {
    if (initialized) {
      processExistingDOM();
      return true;
    }
    return boot();
  }

  function setupMutationObserver() {
    if (typeof MutationObserver === "undefined") return;

    // Disconnect any observer bound to a previous (now-detached) body — after
    // an Astro view-transition swap the old body is replaced.
    if (currentObserver) {
      try { currentObserver.disconnect(); } catch (e) {}
    }

    const observer = new MutationObserver((mutations) => {
      const roots = new Set();
      const textNodes = new Set();
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === 1) roots.add(node);
          else if (node.nodeType === 3) textNodes.add(node);
        }
        if (mutation.type === "characterData" && mutation.target.nodeType === 3) {
          textNodes.add(mutation.target);
        }
      }

      // A burst may report both a new subtree and many of its descendants.
      // Process the outermost roots once rather than once per mutation record.
      for (const root of roots) {
        if (!hasAncestorInSet(root, roots)) processElementTree(root);
      }
      const eligibleParents = new Map();
      for (const node of textNodes) {
        const parent = node.parentElement;
        if (!parent || hasAncestorInSet(node, roots)) continue;
        if (!eligibleParents.has(parent)) {
          const eligible = shouldObfuscate(parent);
          eligibleParents.set(parent, eligible);
          if (eligible) applyObfuscatedFont(parent);
        }
        if (eligibleParents.get(parent)) encodeTextNode(node, parent);
      }
    });

    observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    currentObserver = observer;
  }

  function setupClipboardInterceptor() {
    document.addEventListener("copy", (e) => {
      if (!initialized) return;

      try {
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0) return;

        const selectedText = selection.toString();

        const hasCJK = /[\u3400-\u4DBF\u4E00-\u9FFF]/.test(selectedText);

        if (hasCJK) {
          const deobfuscated = decode(selectedText, defaultFontType);

          e.preventDefault();

          if (e.clipboardData) {
            e.clipboardData.setData("text/plain", deobfuscated);
          }
        }
      } catch (error) {}
    });

    const originalWriteText = navigator.clipboard?.writeText;
    if (originalWriteText) {
      navigator.clipboard.writeText = async function (text) {
        if (!initialized) {
          return originalWriteText.call(this, text);
        }

        const hasCJK = /[\u3400-\u4DBF\u4E00-\u9FFF]/.test(text);

        if (hasCJK) {
          const deobfuscated = decode(text, defaultFontType);
          return originalWriteText.call(this, deobfuscated);
        }

        return originalWriteText.call(this, text);
      };
    }
  }

  window.fontObfuscation = {
    __runtimeInstalled: true,
    encode,
    decode,
    processElement: processElementTree,
    processExistingDOM,
    rehook,
    isInitialized: () => initialized,
    setGlobalObfuscation: (enabled) => {
      globalObfuscationEnabled = enabled;
      if (enabled) processExistingDOM();
    },
    setDefaultFont: (fontType) => {
      defaultFontType = fontType;
    },
    config: obfuscationConfig,
    setupClipboardInterceptor,
  };

  async function waitForFontsToLoad() {
    if (!("fonts" in document)) return false;
    try {
      const fontFaces = await document.fonts.load("16px 'roboto-obf'");
      const loaded = Array.from(fontFaces).some(
        (fontFace) => fontFace?.status === "loaded",
      );
      return loaded && document.fonts.check("16px 'roboto-obf'");
    } catch (e) {
      return false;
    }
  }

  // Boot: load mappings + wait for the obf font, THEN enable obfuscation.
  // Text renders real (readable) until the font is ready, then flips to
  // obfuscated — no fallback-CJK flash on first load.
  async function boot() {
    if (bootPromise) return bootPromise;
    const currentBoot = (async () => {
      const [mappingsReady, fontReady] = await Promise.all([
        initMappings(),
        waitForFontsToLoad(),
      ]);
      if (mappingsReady && fontReady) enableObfuscation();
      return initialized;
    })();
    bootPromise = currentBoot;
    try {
      return await currentBoot;
    } finally {
      if (bootPromise === currentBoot) bootPromise = null;
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  window.addEventListener("load", () => {
    setTimeout(() => {
      if (initialized) processExistingDOM();
      else rehook();
    }, 300);
  });

  // Astro ClientRouter (view transitions) swaps the <body> on client-side
  // navigation without a full reload, which drops the `font-obfuscation-ready`
  // class and leaves the MutationObserver bound to the detached old body — so
  // the new page's text renders unobfuscated (or, mid-swap, as fallback CJK).
  // Re-apply on every swap. The font is already loaded by now, so this is
  // instant and paints obfuscated on the first frame of the new page.
  //
  // - before-swap: tag the INCOMING body so the ready class is present the
  //   moment it's inserted (no fallback flash during the swap).
  // - after-swap / page-load: re-encode the DOM and re-attach the observer.
  document.addEventListener("astro:before-swap", (event) => {
    if (initialized && event.newDocument?.body)
      prepareBody(event.newDocument.body);
  });
  document.addEventListener("astro:after-swap", () => {
    if (initialized) setupMutationObserver();
  });
  document.addEventListener("astro:page-load", () => {
    if (initialized) processExistingDOM();
    else rehook();
  });
}

export function runtime() {
  return `(${fontObfuscationRuntime.toString()})();`;
}
