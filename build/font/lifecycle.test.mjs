import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { runtime as generateRuntime } from "./runtime.js";
import { createDOMRuntime, measureRows } from "./runtime.bench.mjs";

const layoutPath = new URL("../../src/layouts/Layout.astro", import.meta.url);
const pluginPath = new URL("./index.ts", import.meta.url);
const runtimePath = new URL("./runtime.js", import.meta.url);

function createRuntimeEnvironment({ fetch, fonts, baseURI = "https://nebulaproxy.io/" }) {
  class FakeEventTarget {
    listeners = new Map();

    addEventListener(type, listener) {
      const listeners = this.listeners.get(type) || [];
      listeners.push(listener);
      this.listeners.set(type, listeners);
    }

    async dispatch(type, event = {}) {
      await Promise.all(
        (this.listeners.get(type) || []).map((listener) => listener(event)),
      );
    }

    listenerCount() {
      return [...this.listeners.values()].reduce(
        (count, listeners) => count + listeners.length,
        0,
      );
    }
  }

  class FakeNode {
    constructor(nodeType = 1) {
      this.nodeType = nodeType;
      this._textContent = "";
    }

    get textContent() {
      return this._textContent;
    }

    set textContent(value) {
      this._textContent = value;
    }

    appendChild(child) {
      return child;
    }

    insertBefore(node) {
      return node;
    }

    replaceChild(node) {
      return node;
    }
  }

  class FakeElement extends FakeNode {
    constructor() {
      super(1);
      this.attributes = new Map();
      this.children = [];
      this.childNodes = [];
      this.classNames = new Set();
      this.classList = {
        add: (name) => this.classNames.add(name),
        contains: (name) => this.classNames.has(name),
      };
      this.style = {};
    }

    get innerHTML() {
      return "";
    }

    set innerHTML(value) {
      this._textContent = value;
    }

    matches() {
      return false;
    }

    closest() {
      return null;
    }

    hasAttribute(name) {
      return this.attributes.has(name);
    }

    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }

    setAttribute(name, value) {
      this.attributes.set(name, value);
    }
  }

  class FakeHTMLElement extends FakeElement {
    get innerText() {
      return this._textContent;
    }

    set innerText(value) {
      this._textContent = value;
    }
  }

  class FakeDocument extends FakeEventTarget {
    constructor() {
      super();
      this.readyState = "loading";
      this.baseURI = baseURI;
      this.fonts = fonts;
      this.body = new FakeHTMLElement();
      this.documentElement = this.body;
    }

    createTextNode(text) {
      const node = new FakeNode(3);
      node.textContent = text;
      return node;
    }

    createElement() {
      return new FakeHTMLElement();
    }
  }

  class FakeMutationObserver {
    disconnect() {}
    observe() {}
  }

  const document = new FakeDocument();
  const window = new FakeEventTarget();
  window.getSelection = () => null;

  const context = vm.createContext({
    Document: FakeDocument,
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    MutationObserver: FakeMutationObserver,
    Node: FakeNode,
    document,
    URL,
    fetch,
    navigator: { clipboard: {} },
    self: window,
    setTimeout,
    window,
  });

  return { context, document, window, FakeNode };
}

function successfulResponse(mapping) {
  return { ok: true, json: async () => mapping };
}

function executeRuntime(environment) {
  vm.runInContext(generateRuntime(), environment.context);
}

test("font assets survive Astro head swaps", async () => {
  const layout = await readFile(layoutPath, "utf8");
  const plugin = await readFile(pluginPath, "utf8");
  const stylesheetTag = layout.match(
    /<link\b(?=[^>]*\bhref\s*=\s*["']\/ob-fonts\.css["'])[^>]*>/,
  )?.[0];
  const runtimeTag = layout.match(
    /<script\b(?=[^>]*\bsrc\s*=\s*["']\/ob-fonts\.js["'])[^>]*>/,
  )?.[0];

  assert.ok(stylesheetTag, "missing /ob-fonts.css link tag");
  assert.match(stylesheetTag, /\btransition:persist\b/);
  assert.ok(runtimeTag, "missing /ob-fonts.js script tag");
  assert.match(runtimeTag, /\bis:inline\b/);
  assert.doesNotMatch(layout, /createElement\("link"\)/);
  assert.doesNotMatch(layout, /createElement\("script"\)/);
  assert.doesNotMatch(plugin, /\btransformIndexHtml\s*:/);
  assert.doesNotMatch(
    plugin,
    /document\.createElement\(\s*["'](?:link|script)["']\s*\)/,
  );
});

test("the source font stays outside public assets", async () => {
  const plugin = await readFile(pluginPath, "utf8");
  assert.match(plugin, /path: "\.\/build\/font\/Roboto-Regular\.ttf"/);
  const font = await readFile(new URL("./Roboto-Regular.ttf", import.meta.url));
  assert.ok(font.length > 0);
  await assert.rejects(
    access(new URL("../../public/ttf/Roboto-Regular.ttf", import.meta.url)),
    { code: "ENOENT" },
  );
});

test("font runtime prepares and rehooks each Astro body", async () => {
  const runtime = await readFile(runtimePath, "utf8");
  assert.match(
    runtime,
    /function fontObfuscationRuntime\(\)\s*\{\s*"use strict";\s*if \(window\.fontObfuscation\?\.__runtimeInstalled\)\s*\{[^{}]*window\.fontObfuscation\.rehook\(\);[^{}]*return;[^{}]*\}/,
  );
  assert.match(runtime, /__runtimeInstalled:\s*true/);
  assert.match(runtime, /async function rehook\(\)/);
  assert.match(runtime, /\brehook,/);
  assert.match(
    runtime,
    /if \(mappingsReady && fontReady\) enableObfuscation\(\);/,
  );
  assert.match(
    runtime,
    /document\.addEventListener\(\s*"astro:before-swap"\s*,\s*(?:\(\s*event\s*\)|event)\s*=>\s*\{[^{}]*prepareBody\(event\.newDocument\.body\)[^{}]*\}\s*\);/,
  );
  assert.match(
    runtime,
    /document\.addEventListener\(\s*"astro:after-swap"\s*,\s*\(\s*\)\s*=>\s*\{[^{}]*setupMutationObserver\(\)[^{}]*\}\s*\);/,
  );
  assert.match(
    runtime,
    /document\.addEventListener\(\s*"astro:page-load"\s*,\s*\(\s*\)\s*=>\s*\{[^{}]*processExistingDOM\(\)[^{}]*\}\s*\);/,
  );
});

test("font check cannot initialize without a loaded font face", async () => {
  const environment = createRuntimeEnvironment({
    fetch: async () => successfulResponse({ b: "a" }),
    fonts: {
      load: async () => [],
      check: () => true,
    },
  });

  executeRuntime(environment);
  await environment.document.dispatch("DOMContentLoaded");

  assert.equal(environment.window.fontObfuscation.isInitialized(), false);
});

test("font mappings load beside the standalone SVG package", async () => {
  const requested = [];
  const environment = createRuntimeEnvironment({
    baseURI: "https://cdn.jsdelivr.net/gh/TwiLabs/n4x8p1kd@main/index.svg",
    fetch: async (url) => { requested.push(url); return { ok: false }; },
    fonts: { load: async () => [], check: () => false },
  });
  executeRuntime(environment);
  await environment.document.dispatch("DOMContentLoaded");
  assert.deepEqual(requested, [
    "https://cdn.jsdelivr.net/gh/TwiLabs/n4x8p1kd@main/roboto-obf-mappings.json",
  ]);
});

test("one mapping request supplies both encoding and decoding", async () => {
  const requested = [];
  const environment = createRuntimeEnvironment({
    fetch: async (url) => {
      requested.push(url);
      return successfulResponse({ "中": "a", "文": "b" });
    },
    fonts: {
      load: async () => [{ status: "loaded" }],
      check: () => true,
    },
  });

  executeRuntime(environment);
  await environment.document.dispatch("DOMContentLoaded");

  assert.equal(requested.length, 1);
  assert.equal(environment.window.fontObfuscation.encode("ab!"), "中文!");
  assert.equal(environment.window.fontObfuscation.decode("中文!"), "ab!");
});

test("font loading starts before the mapping response arrives", async () => {
  let resolveMapping;
  const mappingResponse = new Promise((resolve) => {
    resolveMapping = resolve;
  });
  let fontLoads = 0;
  const environment = createRuntimeEnvironment({
    fetch: () => mappingResponse,
    fonts: {
      load: async () => {
        fontLoads += 1;
        return [{ status: "loaded" }];
      },
      check: () => true,
    },
  });

  executeRuntime(environment);
  const boot = environment.document.dispatch("DOMContentLoaded");

  assert.equal(fontLoads, 1);
  assert.equal(environment.window.fontObfuscation.isInitialized(), false);
  resolveMapping(successfulResponse({ "中": "a" }));
  await boot;
  assert.equal(environment.window.fontObfuscation.isInitialized(), true);
});

test("mapping readiness cannot enable obfuscation before the font loads", async () => {
  let resolveFont;
  const fontFaces = new Promise((resolve) => {
    resolveFont = resolve;
  });
  const environment = createRuntimeEnvironment({
    fetch: async () => successfulResponse({ "中": "a" }),
    fonts: { load: () => fontFaces, check: () => true },
  });

  executeRuntime(environment);
  const boot = environment.document.dispatch("DOMContentLoaded");

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(environment.window.fontObfuscation.isInitialized(), false);
  assert.equal(environment.window.fontObfuscation.encode("a"), "a");
  resolveFont([{ status: "loaded" }]);
  await boot;
  assert.equal(environment.window.fontObfuscation.isInitialized(), true);
});

test("invalid or ambiguous mappings leave the original text readable", async () => {
  for (const mapping of [
    null,
    [],
    {},
    { a: 1 },
    { a: "ab" },
    { ab: "a" },
    { a: "x", b: "x" },
  ]) {
    const environment = createRuntimeEnvironment({
      fetch: async () => successfulResponse(mapping),
      fonts: {
        load: async () => [{ status: "loaded" }],
        check: () => true,
      },
    });

    executeRuntime(environment);
    await environment.document.dispatch("DOMContentLoaded");

    assert.equal(environment.window.fontObfuscation.isInitialized(), false);
    assert.equal(environment.window.fontObfuscation.encode("a"), "a");
  }
});

test("rehook retries invalid mappings and shares an in-flight boot", async () => {
  let mappingsAvailable = false;
  let fetchCount = 0;
  const environment = createRuntimeEnvironment({
    fetch: async () => {
      fetchCount += 1;
      if (!mappingsAvailable) {
        return { ok: false, json: async () => ({}) };
      }
      return successfulResponse({ b: "a" });
    },
    fonts: {
      load: async () => [{ status: "loaded" }],
      check: () => true,
    },
  });

  executeRuntime(environment);
  await environment.document.dispatch("DOMContentLoaded");
  assert.equal(environment.window.fontObfuscation.isInitialized(), false);

  mappingsAvailable = true;
  await Promise.all([
    environment.window.fontObfuscation.rehook(),
    environment.window.fontObfuscation.rehook(),
  ]);

  assert.equal(environment.window.fontObfuscation.isInitialized(), true);
  assert.equal(fetchCount, 2);
  assert.equal(environment.document.listeners.get("copy")?.length, 1);
});

test("rehook retries a transient font failure", async () => {
  let fontsAvailable = false;
  let loadCount = 0;
  const environment = createRuntimeEnvironment({
    fetch: async () => successfulResponse({ b: "a" }),
    fonts: {
      load: async () => {
        loadCount += 1;
        return fontsAvailable ? [{ status: "loaded" }] : [];
      },
      check: () => fontsAvailable,
    },
  });

  executeRuntime(environment);
  await environment.document.dispatch("DOMContentLoaded");
  assert.equal(environment.window.fontObfuscation.isInitialized(), false);

  fontsAvailable = true;
  await environment.window.fontObfuscation.rehook();

  assert.equal(environment.window.fontObfuscation.isInitialized(), true);
  assert.equal(loadCount, 2);
});

test("repeat execution rehooks without reinstalling hooks or listeners", () => {
  const environment = createRuntimeEnvironment({
    fetch: async () => successfulResponse({ b: "a" }),
    fonts: {
      load: async () => [{ status: "loaded" }],
      check: () => true,
    },
  });

  executeRuntime(environment);
  const api = environment.window.fontObfuscation;
  const textContentSetter = Object.getOwnPropertyDescriptor(
    environment.FakeNode.prototype,
    "textContent",
  ).set;
  const documentListenerCount = environment.document.listenerCount();
  const windowListenerCount = environment.window.listenerCount();
  let rehookCount = 0;
  const originalRehook = api.rehook;
  api.rehook = (...args) => {
    rehookCount += 1;
    return originalRehook(...args);
  };

  executeRuntime(environment);

  assert.equal(rehookCount, 1);
  assert.equal(environment.window.fontObfuscation, api);
  assert.equal(
    Object.getOwnPropertyDescriptor(
      environment.FakeNode.prototype,
      "textContent",
    ).set,
    textContentSetter,
  );
  assert.equal(environment.document.listenerCount(), documentListenerCount);
  assert.equal(environment.window.listenerCount(), windowListenerCount);
});

test("real DOM stays readable until the font is ready, including dynamic writes", async (t) => {
  let resolveFont;
  const pendingFont = new Promise((resolve) => { resolveFont = resolve; });
  const environment = await createDOMRuntime({
    html: "<p id='existing'>Initial text</p><main id='rows'></main>",
    fonts: { load: () => pendingFont, check: () => true },
    initialize: false,
  });
  t.after(environment.close);
  const { document, window, flush } = environment;
  const dynamic = document.createElement("p");
  dynamic.textContent = "Dynamic text";
  document.getElementById("rows").appendChild(dynamic);
  const html = document.createElement("p");
  html.innerHTML = "HTML text";
  document.getElementById("rows").appendChild(html);
  await flush();

  assert.equal(window.fontObfuscation.isInitialized(), false);
  assert.equal(document.getElementById("existing").textContent, "Initial text");
  assert.equal(dynamic.textContent, "Dynamic text");
  assert.equal(html.textContent, "HTML text");
  assert.equal(dynamic.style.fontFamily, "");
  assert.equal(document.body.classList.contains("font-obfuscation-ready"), false);

  resolveFont([{ status: "loaded" }]);
  await window.fontObfuscation.rehook();
  await flush();
  for (const [element, text] of [
    [document.getElementById("existing"), "Initial text"],
    [dynamic, "Dynamic text"],
    [html, "HTML text"],
  ]) {
    assert.equal(element.textContent, window.fontObfuscation.encode(text));
    assert.match(element.style.fontFamily, /roboto-obf/);
  }
});

test("real DOM exclusions apply to descendants and force selectors still override them", async (t) => {
  const environment = await createDOMRuntime({
    html: `
      <script id="script" type="application/json">abc</script>
      <style id="style">/* abc */</style>
      <title id="title">abc</title>
      <div data-no-obfuscate><span id="data-excluded">abc</span></div>
      <div class="no-obfuscate"><span id="class-excluded">abc</span></div>
      <code><span id="code">abc</span></code><pre><span id="pre">abc</span></pre>
      <div data-lucide><span id="data-lucide">abc</span></div>
      <div class="lucide"><span id="lucide">abc</span></div>
      <div class="lucide-icon"><span id="lucide-icon">abc</span></div>
      <select id="select"><option id="option">abc</option></select>
      <div data-no-obfuscate>
        <span class="obfuscated" data-force>abc</span>
        <span class="ob-p" data-force>abc</span>
        <span data-obfuscate data-force>abc</span>
        <span class="tab-title" data-force>abc</span>
        <span class="menu-text" data-force>abc</span>
        <span class="ui-text" data-force>abc</span>
      </div>`,
  });
  t.after(environment.close);
  const { document, window } = environment;
  for (const id of [
    "script", "style", "title", "data-excluded", "class-excluded", "code", "pre",
    "data-lucide", "lucide", "lucide-icon", "select", "option",
  ]) {
    const element = document.getElementById(id);
    assert.equal(element.textContent, id === "style" ? "/* abc */" : "abc", id);
    assert.equal(element.style.fontFamily, "", id);
  }
  for (const element of document.querySelectorAll("[data-force]")) {
    assert.equal(element.textContent, window.fontObfuscation.encode("abc"));
    assert.match(element.style.fontFamily, /roboto-obf/);
  }
});

test("public selector configuration stays live, including invalid custom selectors", async (t) => {
  const environment = await createDOMRuntime({ config: { enabled: false } });
  t.after(environment.close);
  const { document, window, flush } = environment;
  const api = window.fontObfuscation;
  const host = document.getElementById("rows");
  host.innerHTML = `<div data-no-obfuscate><b class="menu-text">abc</b><i>abc</i></div>`;
  await flush();
  assert.equal(host.querySelector("b").textContent, api.encode("abc"));
  assert.equal(host.querySelector("i").textContent, "abc");

  api.config.forceObfuscateSelectors.push("[", ".custom-force");
  const forced = document.createElement("span");
  forced.className = "custom-force";
  forced.textContent = "abc";
  assert.equal(forced.textContent, api.encode("abc"));

  api.config.excludeSelectors.push("[", ".custom-exclude");
  api.setGlobalObfuscation(true);
  const excluded = document.createElement("span");
  excluded.className = "custom-exclude";
  excluded.textContent = "abc";
  host.appendChild(excluded);
  await flush();
  assert.equal(excluded.textContent, "abc");
  assert.equal(excluded.style.fontFamily, "");

  // No persistent decision cache: the same previously excluded element can
  // become eligible after a config change and an explicit public process call.
  api.config.excludeSelectors = api.config.excludeSelectors.filter(
    (selector) => selector !== ".custom-exclude",
  );
  api.processElement(excluded);
  assert.equal(excluded.textContent, api.encode("abc"));
});

test("deferred innerHTML respects same-turn exclusions and excluded insertion parents", async (t) => {
  const environment = await createDOMRuntime({
    html: "<main id='rows'></main><div id='excluded' data-no-obfuscate></div>",
  });
  t.after(environment.close);
  const { document, window, flush, counts, resetCounts } = environment;
  resetCounts();
  const local = document.createElement("div");
  local.innerHTML = "<span>abc</span>";
  local.setAttribute("data-no-obfuscate", "");
  document.getElementById("rows").appendChild(local);

  const inherited = document.createElement("div");
  inherited.innerHTML = "<span>abc</span><b class='ui-text'>def</b>";
  document.getElementById("excluded").appendChild(inherited);
  await flush();
  assert.equal(local.textContent, "abc");
  assert.equal(local.firstElementChild.style.fontFamily, "");
  assert.equal(inherited.firstElementChild.textContent, "abc");
  assert.equal(inherited.lastElementChild.textContent, window.fontObfuscation.encode("def"));
  assert.equal(counts.timers, 1, "one shared deferred batch, not one timer per element");

  const detached = document.createElement("p");
  detached.innerHTML = "abc";
  assert.equal(detached.textContent, "abc");
  await flush();
  assert.equal(detached.textContent, window.fontObfuscation.encode("abc"));

  const unhooked = document.createElement("p");
  unhooked.append("def");
  const empty = document.createElement("p");
  await flush();
  assert.equal(unhooked.textContent, window.fontObfuscation.encode("def"));
  assert.equal(empty.style.fontFamily, "");
  assert.equal(empty.classList.contains("ob-p"), false);

  // Preserve the original task boundary, not just same-stack exclusions.
  const afterMicrotask = document.createElement("p");
  afterMicrotask.innerHTML = "abc";
  await Promise.resolve();
  afterMicrotask.className = "no-obfuscate";
  await flush();
  assert.equal(afterMicrotask.textContent, "abc");
});

test("public process and synchronous insertion preserve nodes and apply fonts before encoding", async (t) => {
  let encodedWrites = 0;
  const environment = await createDOMRuntime({
    beforeRuntime(window) {
      const original = Object.getOwnPropertyDescriptor(window.Node.prototype, "textContent");
      const checked = {
        ...original,
        set(value) {
          if (typeof value === "string" && /[\u4e00-\u9fff]/.test(value)) {
            const element = this.nodeType === 1 ? this : this.parentElement;
            assert.match(element.style.fontFamily, /roboto-obf/);
            assert.equal(element.style.fontVariantLigatures, "none");
            encodedWrites += 1;
          }
          original.set.call(this, value);
        },
      };
      Object.defineProperty(window.Node.prototype, "textContent", checked);
      // jsdom has no layout-backed innerText. Use its actual DOM text setter
      // as a shim to exercise the separate runtime hook with plain strings.
      Object.defineProperty(window.HTMLElement.prototype, "innerText", checked);
    },
  });
  t.after(environment.close);
  const { document, window, flush, counts, resetCounts } = environment;
  const api = window.fontObfuscation;
  const fragment = document.createRange().createContextualFragment(
    "<p>abc <button>def</button> ghi</p>",
  );
  const mixed = fragment.firstChild;
  const firstText = mixed.firstChild;
  const lastText = mixed.lastChild;
  const button = mixed.querySelector("button");
  let clicks = 0;
  button.addEventListener("click", () => { clicks += 1; });
  api.processElement(mixed);
  assert.equal(mixed.firstChild, firstText);
  assert.equal(mixed.lastChild, lastText);
  assert.equal(mixed.querySelector("button"), button);
  assert.equal(mixed.textContent, api.encode("abc def ghi"));
  button.click();
  assert.equal(clicks, 1);

  const host = document.getElementById("rows");
  const setterElement = document.createElement("p");
  setterElement.textContent = "Setter text";
  assert.equal(setterElement.textContent, api.encode("Setter text"));
  setterElement.innerText = "Inner text";
  assert.equal(setterElement.innerText, api.encode("Inner text"));
  host.appendChild(setterElement);
  host.appendChild(mixed);
  const appended = document.createTextNode("abc");
  host.appendChild(appended);
  assert.equal(appended.textContent, api.encode("abc"));
  const inserted = document.createTextNode("def");
  host.insertBefore(inserted, mixed);
  assert.equal(inserted.textContent, api.encode("def"));
  const newElement = document.createRange().createContextualFragment("<p>abc</p>").firstChild;
  host.insertBefore(newElement, mixed);
  assert.equal(newElement.textContent, api.encode("abc"));
  assert.ok(encodedWrites >= 6);
  await flush();

  resetCounts();
  api.processElement(host);
  api.processExistingDOM();
  await api.rehook();
  await flush();
  assert.equal(counts.fontWrites, 0, "repeat processing must not rewrite correct styles");
  assert.equal(counts.timers, 0);
  mixed.style.fontFamily = "serif";
  mixed.style.fontVariantLigatures = "normal";
  api.processElement(mixed);
  assert.match(mixed.style.fontFamily, /roboto-obf/);
  assert.equal(mixed.style.fontVariantLigatures, "none");
});

test("observer handles actual text mutations, fragments, replacement and excluded roots", async (t) => {
  const environment = await createDOMRuntime();
  t.after(environment.close);
  const { document, window, flush } = environment;
  const api = window.fontObfuscation;
  const host = document.getElementById("rows");

  const comment = document.createComment("framework marker");
  host.appendChild(comment);
  comment.data = "updated framework marker";
  await flush();
  assert.equal(comment.data, "updated framework marker");

  // append/prepend, replaceChildren and insertAdjacentHTML don't use the
  // patched appendChild/insertBefore methods. They exercise the real observer.
  const paragraph = document.createElement("p");
  paragraph.append("abc");
  host.append(paragraph);
  await flush();
  assert.equal(paragraph.textContent, api.encode("abc"));
  const text = paragraph.firstChild;
  for (const [mutate, expected] of [
    [() => { text.data = "def"; }, "def"],
    [() => { text.nodeValue = "ghi"; }, "ghi"],
    [() => { text.textContent = "jkl"; }, "jkl"],
    [() => { text.replaceData(0, text.length, "mno"); }, "mno"],
  ]) {
    mutate();
    await flush();
    assert.equal(text.textContent, api.encode(expected));
  }
  paragraph.replaceChildren("new ", document.createElement("b"), " tail");
  paragraph.querySelector("b").append("middle");
  await flush();
  assert.equal(paragraph.textContent, api.encode("new middle tail"));
  paragraph.prepend("prefix ");
  paragraph.insertAdjacentHTML("beforeend", "<i>suffix</i>");
  await flush();
  assert.equal(paragraph.textContent, api.encode("prefix new middle tailsuffix"));

  const replacement = document.createRange().createContextualFragment("<p>replacement</p>").firstChild;
  host.replaceChild(replacement, paragraph);
  const fragment = document.createRange().createContextualFragment(
    "<div data-no-obfuscate><span>plain</span><b class='menu-text'>forced</b></div><p>fragment</p>",
  );
  host.appendChild(fragment);
  await flush();
  assert.equal(replacement.textContent, api.encode("replacement"));
  assert.equal(host.querySelector("span").textContent, "plain");
  assert.equal(host.querySelector("b").textContent, api.encode("forced"));
  assert.equal(host.lastElementChild.textContent, api.encode("fragment"));
});

test("attribute and input exceptions keep hover titles readable and retain placeholder opt-out", async (t) => {
  const environment = await createDOMRuntime({
    html: `<p id="label" title="abc">abc</p><img id="image" alt="abc">
      <input id="input" placeholder="abc"><textarea id="textarea">abc</textarea>
      <code id="excluded" title="abc">abc</code>`,
  });
  t.after(environment.close);
  const { document, window, flush } = environment;
  const api = window.fontObfuscation;
  // Hover tooltips (`title`) use the OS system font and must stay readable
  // unless `obfuscateTitle: true` is explicitly opted in.
  assert.equal(document.getElementById("label").title, "abc");
  assert.equal(document.getElementById("image").alt, api.encode("abc"));
  assert.equal(document.getElementById("input").placeholder, api.encode("abc"));
  assert.equal(document.getElementById("excluded").title, "abc");
  for (const id of ["input", "textarea"]) {
    assert.equal(document.getElementById(id).style.fontFamily, "");
    assert.equal(document.getElementById(id).classList.contains("ob-p"), false);
  }
  window.FONT_OBFUSCATION_CONFIG = { obfuscatePlaceholders: false, obfuscateTitle: false };
  const input = document.createElement("input");
  input.setAttribute("placeholder", "abc");
  document.getElementById("label").setAttribute("title", "def");
  document.body.appendChild(input);
  await flush();
  assert.equal(input.placeholder, "abc");
  assert.equal(document.getElementById("label").title, "def");
  window.FONT_OBFUSCATION_CONFIG = { obfuscateTitle: true };
  document.getElementById("label").setAttribute("title", "ghi");
  assert.equal(document.getElementById("label").title, api.encode("ghi"));
});

test("clipboard selection and writeText decode real DOM content", async (t) => {
  const environment = await createDOMRuntime({ html: "<p id='text'>Copy me</p>" });
  t.after(environment.close);
  const { document, window, clipboard } = environment;
  const range = document.createRange();
  range.selectNodeContents(document.getElementById("text"));
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  const data = new Map();
  const event = new window.Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { setData: (type, text) => data.set(type, text) },
  });
  document.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(data.get("text/plain"), "Copy me");
  await window.navigator.clipboard.writeText(selection.toString());
  await window.navigator.clipboard.writeText("Unencoded text");
  assert.deepEqual(clipboard, ["Copy me", "Unencoded text"]);
});

test("Astro swaps prepare incoming actual DOM and observe only the replacement body", async (t) => {
  const environment = await createDOMRuntime({ html: "<p>Old body</p>" });
  t.after(environment.close);
  const { document, window, flush, counts, resetCounts } = environment;
  const api = window.fontObfuscation;
  const previousBody = document.body;
  const incoming = document.implementation.createHTMLDocument("Incoming");
  incoming.body.innerHTML = "<p id='next'>Next body</p><code>plain</code>";
  const event = new window.Event("astro:before-swap");
  Object.defineProperty(event, "newDocument", { value: incoming });
  document.dispatchEvent(event);
  assert.equal(incoming.body.classList.contains("font-obfuscation-ready"), true);
  assert.equal(incoming.getElementById("next").textContent, api.encode("Next body"));
  assert.equal(incoming.querySelector("code").textContent, "plain");
  document.documentElement.replaceChild(incoming.body, previousBody);
  document.dispatchEvent(new window.Event("astro:after-swap"));

  const next = document.getElementById("next");
  next.append(" dynamic");
  previousBody.append(" detached");
  await flush();
  assert.equal(next.textContent, api.encode("Next body dynamic"));
  assert.ok(previousBody.textContent.endsWith(" detached"));

  resetCounts();
  document.dispatchEvent(new window.Event("astro:page-load"));
  window.eval(generateRuntime());
  await flush();
  assert.equal(counts.fontWrites, 0);
  next.firstChild.data = "Edited after swap";
  await flush();
  assert.equal(next.firstChild.data, api.encode("Edited after swap"));
});

test("100 real DOM rows share one timer and avoid redundant font writes", async () => {
  const counts = await measureRows();
  assert.equal(counts.timers, 1);
  assert.equal(counts.fontWrites, 200, "two initial style properties per row");
  assert.ok(counts.selectorCalls <= 1000, JSON.stringify(counts));
});
