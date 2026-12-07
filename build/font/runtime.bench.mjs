import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { JSDOM } from "jsdom";

import { runtime as generateRuntime } from "./runtime.js";

// Run: node build/font/runtime.bench.mjs [path/to/baseline-runtime.js]
// Counts include both font style properties; selectors count matches + closest.
// Shared real-DOM fixture for the lifecycle regressions and operation benchmark.
// Fonts/network are controlled; DOM setters and MutationObserver are jsdom's.
export async function createDOMRuntime({
  html = "<main id='rows'></main>",
  config,
  fonts = { load: async () => [{ status: "loaded" }], check: () => true },
  script = generateRuntime(),
  initialize = true,
  beforeRuntime,
} = {}) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, {
    url: "https://nebulaproxy.io/",
    runScripts: "outside-only",
  });
  const { window } = dom;
  const { document } = window;
  const mapping = Object.fromEntries(
    Array.from({ length: 95 }, (_, index) => [
      String.fromCharCode(0x4e00 + index),
      String.fromCharCode(32 + index),
    ]),
  );
  const clipboard = [];
  Object.defineProperty(document, "fonts", { value: fonts });
  Object.defineProperty(window.navigator, "clipboard", {
    value: { writeText: async (text) => clipboard.push(text) },
  });
  window.fetch = async () => ({ ok: true, json: async () => mapping });
  if (config) window.FONT_OBFUSCATION_CONFIG = config;

  // Let jsdom's own load events finish before installing the runtime. The
  // benchmark excludes the separate, one-off window-load retry timer.
  await new Promise((done) => {
    if (document.readyState === "complete") done();
    else window.addEventListener("load", done, { once: true });
  });

  const counts = { timers: 0, fontWrites: 0, matches: 0, closest: 0 };
  const restore = [];
  const originalSetTimeout = window.setTimeout;
  window.setTimeout = function (...args) {
    counts.timers += 1;
    return originalSetTimeout.apply(this, args);
  };
  for (const method of ["matches", "closest"]) {
    const original = window.Element.prototype[method];
    window.Element.prototype[method] = function (...args) {
      counts[method] += 1;
      return original.apply(this, args);
    };
    restore.push(() => { window.Element.prototype[method] = original; });
  }
  for (const property of ["fontFamily", "fontVariantLigatures"]) {
    const prototype = window.CSSStyleDeclaration.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
    Object.defineProperty(prototype, property, {
      ...descriptor,
      set(value) {
        counts.fontWrites += 1;
        descriptor.set.call(this, value);
      },
    });
    restore.push(() => Object.defineProperty(prototype, property, descriptor));
  }

  const flush = async () => {
    // Two tasks allow observer-generated mutations and legacy zero-delay
    // callbacks to settle. Use Node timers so these aren't workload counts.
    await new Promise((done) => setTimeout(done, 0));
    await new Promise((done) => setTimeout(done, 0));
  };
  if (beforeRuntime) beforeRuntime(window);
  window.eval(script);
  if (initialize) {
    await window.fontObfuscation.rehook();
    await flush();
    assert.equal(window.fontObfuscation.isInitialized(), true);
  }

  return {
    window,
    document,
    dom,
    clipboard,
    counts,
    flush,
    resetCounts() {
      for (const key of Object.keys(counts)) counts[key] = 0;
    },
    close() {
      for (const reset of restore.reverse()) reset();
      window.close();
    },
  };
}

export async function measureRows({ script, rows = 100 } = {}) {
  const environment = await createDOMRuntime({ script });
  try {
    const { document, window, counts, flush, resetCounts } = environment;
    const host = document.getElementById("rows");
    resetCounts();
    for (let index = 0; index < rows; index += 1) {
      const row = document.createElement("div");
      row.innerHTML = `Row ${index}`;
      host.appendChild(row);
    }
    await flush();
    assert.equal(host.children.length, rows);
    assert.equal(
      window.fontObfuscation.decode(host.lastElementChild.textContent),
      `Row ${rows - 1}`,
    );
    return { rows, ...counts, selectorCalls: counts.matches + counts.closest };
  } finally {
    environment.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let script;
  if (process.argv[2]) {
    const source = await readFile(resolve(process.argv[2]), "utf8");
    const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    script = module.runtime();
  }
  console.log(JSON.stringify(await measureRows({ script }), null, 2));
}
