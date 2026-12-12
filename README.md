<div align="center">
         
<img src="https://socialify.git.ci/nebulaservices/nebula/image?description=1&font=Inter&forks=1&issues=1&language=1&name=1&owner=1&pattern=Circuit%20Board&pulls=1&stargazers=1&theme=Dark" alt="ruby" width="640" height="320" />

<img alt="repo size" src="https://img.shields.io/github/repo-size/nebulaservices/nebula?style=for-the-badge"></img>
<img alt="website status" src="https://img.shields.io/website?url=https%3A%2F%2Fnebulaproxy.io&style=for-the-badge"></img>
<img alt="commit a week" src="https://img.shields.io/github/commit-activity/w/nebulaservices/nebula?style=for-the-badge"></img>

</div>

<div align="center">
    <h2>Get Started</h2>
    <a>To get started, press one of the buttons below to deploy Superfission</a>
    <br />
    <br />
    <a href="#terminal">
        <img src="https://img.shields.io/badge/terminal-%23121011.svg?style=for-the-badge&logo=gnu-bash&logoColor=white" alt="Terminal">
        </img>
    </a>
    <a href="#docker">
        <img src="https://img.shields.io/badge/docker-%230db7ed.svg?style=for-the-badge&logo=docker&logoColor=white" alt="Docker">
        </img>
    </a>
</div>

## Deployment requirements

- Full self-hosting requires Node.js 22.23.4+ (a current Node.js 22 or 24 LTS release recommended) or Docker, persistent storage when using the marketplace, and WebSocket support for the built-in Wisp server.
- `pnpm build:static` produces a frontend-only deployment. It emits the normal HTML tree plus SVGZ/SVG.GZ mirrors and XML, SVG, XHTML, and XSL route variants for every static SVG route. Set `STATIC_FORMATS` to a space- or comma-separated subset when validating one format, for example `STATIC_FORMATS="xml xhtml" pnpm build:static`. By default, the browser uses the public Wisp relay at `wss://wisp.freewisp.org/`, so a static host does not need to run its own relay. A static host still does **not** provide a marketplace backend; configure an external service for that feature. Browser service workers require HTTPS, except on localhost.
---

## How to get links

[![Superfission Discord](https://invidget.switchblade.xyz/webproxy?theme=darl)](https://discord.gg/webproxy)
[![Titanium Network Discord](https://invidget.switchblade.xyz/unblock?theme=dark)](https://discord.gg/unblock)

---

## Contact

-   You can E-Mail us at:
    -   Legal concerns: legal@nebulaservices.org
    -   Contact: contact@nebulaservices.org
---

## Features

- **Tabbed browser workspace** at `/en_US/browser/` or `/jp/browser/`: up to 12 tabs with back, forward, reload, and a persistent address bar. Closed tabs release their controller frames.
- **Bring-your-own-key AI chat** at `/en_US/ai/` or `/jp/ai/`: OpenAI-compatible model discovery and conversations over your selected Wisp connection. Superfission partner [crax-gpt](https://gpt.crax.lol) offers free API keys with generous limits; the chat's partner link opens the site through Superfission's browser. The provider controls availability, limits, and account requirements.
- **Local bookmarks** with filtering and validated JSON import/export (up to 200 bookmarks).
- **Opt-in history and session saving**: history is limited to 500 entries; previous sessions are restored only after you choose to connect. Turning saving off removes stored history and session data, not bookmarks.
- **Accessible omnibox** with debounced suggestions, keyboard selection, IME support, stale-response protection, and useful failure states.
- **HTTPS-first navigation**, explicit HTTP support, search operators, and rejection of non-web URL schemes and embedded URL credentials.
- [Scramjet](https://github.com/mercuryworkshop/scramjet) rewriting with **Libcurl and Epoxy transports**. Only the selected transport is loaded; an Epoxy static marketplace can additionally load Libcurl for catalog requests.
- **Wisp connection diagnostics**: validate custom endpoints and test WebSocket handshake latency without saving settings. A successful handshake is not a guarantee of Wisp compatibility or proxy performance.
- **Transport resilience + site compatibility**: TLS/connect-class transport failures (e.g. libcurl "code 35: SSL connect error" against Google hosts) automatically retry once through the other transport (Libcurl↔Epoxy) with learned per-host preference, including lazy WebSocket-upgrade fallback; service-worker route failures now answer a clean `502` instead of rejecting the fetch. The SW route budget is traffic-aware instead of a flat 25s — media/range requests are exempt, body-carrying requests and known LLM streaming hosts get 300s, Cloudflare challenge-platform fetches get 60s, and timed-out orphaned responses are cancelled. Proxied documents get `.wasm` MIME correction, extension DNR/webRequest interception now decodes the production Base32 URL codec (it previously only understood the legacy encoding — subresource rules silently never fired) with method-safe redirects and Scramjet `$QP`-param stripping, virtual-tab iframes declare a media/clipboard/camera/mic/geolocation `allow` policy, the Fastify host no longer de-isolates proxied documents via COEP `require-corp`, storage-access is pre-granted for a tab's own origin, and the `window.opener` bridge delivers Scramjet-enveloped messages with targetOrigin checks. Per-site diagnosis notes live in `src/utils/siteCompat/`. Hard limits remain: bot walls (Cloudflare/Akamai/Amazon/X) keyed to egress-IP reputation and TLS fingerprints, Google's embedded-browser sign-in checks, Widevine CDM origin/licence binding (Netflix/Disney+/Spotify Premium), WebRTC IP exposure, and sites requiring client certificates or their own service workers.
- **Installable app metadata** with standalone display and 192/512 px icons. Installation support depends on the browser and HTTPS; proxied pages are not made available offline.
- **Catalog discovery** with title/author/description/tag search, theme/plugin filtering, saved URL filters, and retry/empty states. Filters apply to the current API page.
- **Deployment monitoring** through `/health/live` and `/health/ready`, with readiness waiting for optional marketplace initialization.
- **Safer backend operations**: strict configuration diagnostics, bounded uploads, validated package paths/metadata, non-overwriting asset uploads, authenticated marketplace writes, and rejection of unsupported WebSocket upgrades.
- **Container hardening**: multi-stage builds, non-root runtime, healthchecks, persistent named volumes, and a read-only filesystem under Compose.
- **Command palette** (`Ctrl+Shift+P`): fuzzy-search commands, open tabs, bookmarks, and history from one keyboard-first dialog (inspired by Vivaldi/Arc).
- **Superfission Toolkit** (toolbar grid button): notes, Edge-style Collections, named session snapshots, OneTab collapse/restore, a Firefox-View-style recently-closed/visited list, a Chrome-style task manager (estimated memory/CPU with per-tab discard), per-site permission records, Zen/Vivaldi-style workspaces, Firefox-style containers (auto-assigned by host rules, shown as a colored tab dot), Chrome-style profiles, custom omnibox search keywords (`yt cats`), address-only autofill profiles (never passwords or cards), per-site always/never translate rules, a Brave/Firefox-style privacy report for the current page, reading-progress saving, and download records with sanitized, de-duplicated filenames.
- **Mouse gestures** (Toolkit toggle): hold the right button and draw — e.g. down-right opens a new tab, left goes back, up-down closes the tab (inspired by Opera/Vivaldi).
- **DevTools panel** (`Ctrl+Shift+I` / `F12`, toolbar `</>` button): a lightweight Eruda/vConsole-style inspector for the active proxied page. The **Console** mirrors page `console.*`/errors after the frame is hooked and evaluates JavaScript in the page (`$0` is the selected element, `$_` the last result, ↑/↓ recalls history). **Elements** shows the live DOM tree with search, an attributes editor, computed styles, copy-outerHTML/CSS-path, scroll-into-view, and a picker (Inspect, then click the page) that highlights the selection in-page. **Network** lists fetch/XHR hook entries merged with Performance resource timing (method, status, type, duration, size), with filter, decoded proxied URLs, and per-request details. Console/network capture starts when DevTools hooks the frame, so earlier page output is not replayed.
- **Extension network interception (DNR + webRequest)**: declarativeNetRequest static/dynamic/session rules (block, redirect incl. regex substitution and `upgradeScheme`, allow, and now `modifyHeaders`) are mirrored into the service worker (`public/dnr-sw.js`, synced from the page after every mutation) and evaluated there **before** Scramjet routing, so subresource requests (script/xhr/image/sub_frame/…) are actually intercepted — not just top-level navigations. Live MV2-style `chrome.webRequest` blocking listeners (`onBeforeRequest` cancel/redirect, `onBeforeSendHeaders`, `onHeadersReceived`, plus `onCompleted` notifications) are registered with the host by both background shims and bridged from the worker over a MessageChannel when their URL filters match. Honest limits: SW blocks answer `403` (a worker cannot synthesize `ERR_BLOCKED_BY_CLIENT`), redirects are re-proxied through the original frame prefix, `chrome-extension://` redirect targets answer `404`, request-header edits apply to GET/HEAD routed requests (body-carrying requests keep original headers), fetch and XHR are indistinguishable by `Request.destination` in a worker (both map to `xmlhttprequest`), and rules only apply while a Superfission client is alive to evaluate live listeners.
- **Virtual `chrome.debugger` / CDP**: extensions with the `debugger` permission can `attach` to a tab and `sendCommand` against a virtual Chrome DevTools Protocol server (`src/utils/extensions/cdp.ts`): `Runtime.evaluate` (contexts: MAIN page realm and ISOLATED extension realm), `DOM` snapshots/query/outerHTML/attribute edits with stable nodeIds, `Page` navigate/reload/layout metrics/frame tree, and `Network`/`Log`/`Runtime` console events replayed from the DevTools frame hooks. Unsupported commands return CDP-style errors instead of fake success. This is an in-workspace emulation for extension code — there is no external CDP websocket endpoint for outside tools.
- **Isolated worlds for content scripts**: `ISOLATED` content scripts (and `chrome.scripting.executeScript` with `world:"ISOLATED"`, the default) now run in a hidden same-origin helper-iframe realm behind a Proxy window facade (`src/utils/extensions/isolatedWorld.ts`): extension globals/intrinsics are genuinely separate from the page (page scripts cannot see or clobber them) while the host `document` is shared and DOM constructors are the host's, so `instanceof` checks against page nodes work. `world:"MAIN"` keeps legacy page-realm injection. Limits: the helper iframe is enumerable in the DOM (unlike Chrome's undetectable worlds), top-level `var` declarations stay call-local, and if a document cannot host a helper frame the legacy page-realm append is used as fallback.
- **Install extensions from the Chrome, Edge, and Firefox add-on stores**: on the Extensions page, paste a `chromewebstore.google.com/detail/…` link (legacy `chrome.google.com/webstore/detail/…` works too), a Microsoft Edge Add-ons `microsoftedge.microsoft.com/addons/detail/…` link, a Firefox Add-ons `addons.mozilla.org/firefox/addon/<slug>` link, or a bare extension ID/slug. Superfission downloads the CRX/XPI through this server's store proxies (`/api/cws/crx`, `?source=edge`, `/api/cws/xpi`) when available — otherwise directly from Google/Edge/AMO (AMO file URLs are resolved via the v5 API with a `latest.xpi` fallback, and only trusted Mozilla/AMO CDN hosts are accepted) — verifies/parses CRX2/CRX3 + plain ZIP in-page (DecompressionStream inflate, traversal/duplicate/size guards), then runs the same manifest/file validation as unpacked installs, with raised caps (10,000 files / 256 MiB) since store packages are larger than the 500-file/20 MiB unpacked limits. Chrome/Edge extensions install under their 32-character store ID; Firefox extensions keep their Gecko ID (`browser_specific_settings.gecko.id`), and Firefox MV3 manifests that use `background.scripts` are normalized to the MV2 background-page path (with `host_permissions` folded into `permissions`); reinstalling preserves enabled state and granted permissions. Extensions whose APIs Superfission doesn't implement still install; unsupported calls surface as runtime errors in that extension only. Bare 32-character IDs default to Chrome (Edge IDs are indistinguishable — paste the Edge link for Edge).
- **Tab/desktop capture streaming** (`chrome.tabCapture` / `chrome.desktopCapture`): `getMediaStreamId` mints tamper-evident stream ids (permission-gated by host permission/activeTab), `capture()` and the patched `getUserMedia({chromeMediaSource:"desktop"})` path build a real `MediaStream` for a specific (possibly background) virtual tab — first capturable `<video>`/`<canvas>` `captureStream`, WebAudio element-source audio where available, otherwise a synthetic canvas pump — with tracks transferred to the requesting extension realm over a MessagePort. `desktopCapture.chooseDesktopMedia`/`getMediaStreamId` enumerate Superfission tabs as tab/window sources plus a real screen source (which uses the browser's own `getDisplayMedia` picker). Content scripts capture their own document locally. Limits: selectors/encoders run in-page, so cross-origin-tainted canvases may yield blank frames, capture starts when called (no retroactive recording), and there is no silent OS-level screen capture.
- **Native messaging emulation** (`chrome.runtime.connectNative` / `sendNativeMessage`): register companions in **Toolkit → Native messaging hosts** (on-device only): either a local WebSocket daemon (`ws://127.0.0.1:11400`, JSON text frames, binary length-prefixed frames also accepted) or a WASM companion URL (WASI command speaking length-prefixed JSON on stdio, run in a Web Worker with a SharedArrayBuffer stdin pipe). Unknown applications disconnect with Chrome's "Specified native messaging host not found" error; message size/queue limits follow Chrome's (1 MiB in, 64 MiB out). No local binaries are ever spawned — the daemon/WASM worker is the only execution path.
- **Partitioned cookies (CHIPS) + cross-tab storage**: the extension cookies API now understands `partitioned` + `partitionKey.topLevelSite` (Secure + SameSite=None enforced, partitioned records only visible to matching partition queries), backed by a spec-lite jar (`src/utils/extensions/partitionedCookies.ts`) keyed by registrable top-level site. Proxied pages get a Storage Access shim (`document.hasStorageAccess`/`requestStorageAccess`, grants persisted per real origin + top site) since the native APIs answer for the proxy origin, which is meaningless per-site. Cross-virtual-tab `BroadcastChannel`/`SharedWorker` already work natively (same proxy origin), and tabs opened from a link now expose a `window.opener` bridge (`postMessage`, `closed`, `focus`, `location.href`, `document`) routed to the opener tab for OAuth-popup-style flows — `window.open` return values from inside rewritten pages remain Scramjet's, so opener linkage is best-effort for workspace/context-menu-opened tabs. Proxied-site HTTP cookies themselves remain managed by Scramjet's jar; our partition jar governs extension-API cookies and storage-access grants.
- **Tab tiling layouts**: arrange open tabs in 2/3 columns, rows, a grid, or a main+secondary layout from the Toolkit (inspired by Vivaldi tiling).
- **Memory Saver scoring**: the existing auto-discard sweep now uses the Chrome/Edge-style candidate scoring in `src/utils/features/memorySaver.ts`, preserving the historical 0-minute immediate setting.

See `src/utils/features/` for the 20 standalone feature modules (each with its own `node:test` suite): command palette, workspaces, containers, collections, notes, task manager, site permissions, custom search engines, memory saver, tiling layouts, reading progress, privacy report, download manager, profiles, Firefox View grouping, mouse gestures, auto-translate rules, autofill profiles, OneTab, and session snapshots. Toolkit stores live on this device only; workspaces/containers/profiles organize and tag tabs but are not security isolation boundaries, and the task-manager/privacy figures are documented estimates/heuristics, not measurements.

### Privacy and trust boundaries

History and session saving are off by default. Bookmarks and enabled history are stored on the current device using Superfission's settings storage; they are not synced to an account. Bookmark exports contain page addresses and should be shared carefully. These controls do **not** provide an isolated private-browsing profile, clear proxied website cookies, hide traffic from the relay operator, or guarantee anonymity.

AI chat keeps API keys and conversations in memory for the current page only, not in browser storage or navigation URLs. Model discovery and chat requests use the selected Wisp-backed transport with HTTPS to the configured API provider; there is no direct-fetch CORS fallback. Use only trusted providers and relay endpoints. Leaving or reloading the chat page clears its key and conversation. Stop ends local waiting and ignores late replies, but the current transport may still finish processing a request at the provider.

To use the chat, open **AI Chat**, get a key from crax-gpt (an account with linked Discord is required for API keys), paste it into the password field, and choose **Load models** or enter a model ID manually. The default API base is `https://gpt.crax.lol/v1`; other OpenAI-compatible HTTPS bases are supported. Superfission's in-memory handling does not control the API provider's own logging or retention policies.

#### Agent mode

Agent mode extends AI chat so the model can act on the current web tab, not only answer questions. To enable it, turn on the **Let AI control this tab** toggle in AI Chat after configuring a provider and model, then send a message asking it to use the page.

When enabled, the model can read the text of the current tab and propose actions such as clicking, filling fields, scrolling, and navigating. Actions run only after you approve them: **Allow once** approves a single action, **Allow this tab** approves further actions in the active tab, and **Deny** rejects that action. Actions run only in the active Superfission web tab; the agent does not operate other tabs or windows directly. Use the **Stop** button to end a running agent turn.

> [!WARNING]
> Page text the agent reads is sent to the configured AI provider as part of the request. Do not enable agent mode on pages containing content you do not want shared with that provider; use only trusted providers and relay endpoints.

Agent mode works with OpenAI-compatible providers that support tool calling; crax-gpt is the default provider.

Limitations:

- Agent mode does not send screenshots. To discuss images or layout, use **Share tab to AI** instead.
- MAIN-world scripting and fully autonomous browsing are not included; every action still requires approval as described above.

Google Analytics is disabled by default. A deployment can explicitly enable it with `ANALYTICS_ENABLED=true` at build time; the loader still honors Do Not Track and Global Privacy Control. Application fonts are served locally rather than preloaded from Google.

Marketplace writes require a configured PSK that is neither blank nor `CHANGEME`. Plugins execute code and must be trusted; package validation is not a plugin sandbox or security review. The proxy's existing same-origin rewriting and plugin execution architecture still needs a dedicated production security audit.

The Scramjet engine/controller pair remains pinned to the existing compatible versions. The engine currently emits an upstream deprecation warning; migrating that pair to the latest stable release needs separate real-site/browser compatibility testing. These changes do not claim that every website works or that Superfission has been benchmarked ahead of other proxies.

### Development checks

```sh
pnpm install --frozen-lockfile
cp config.example.toml config.toml # First setup only; preserve an existing config.
pnpm test
pnpm build
pnpm start
```

`pnpm test` runs the standalone unit/DOM/backend suite. `pnpm test:static` checks the static format generator; set `STATIC_DIST` to a completed static output to validate generated route files too. `pnpm test:proxy-integration` additionally needs the sibling `Space-v2` checkout used by `build/proxyContext.test.mjs`. Tests that inspect generated static SVG output require a preceding `pnpm build:static`.

After an SSR build, run `pnpm test:smoke` to start a temporary local server, check the localized pages, monitoring endpoints, manifest, and proxy runtime assets, then verify clean shutdown. `pnpm audit:prod` reports dependency advisories; a passing build is not a clean security audit. Native source builds need a C/C++ toolchain, Python, and a current `node-gyp` (the Docker builder supplies these). The checked-in SQLite patch adapts its source-extraction helper to the patched tar 8 API; keep `patches/` when packaging or installing this repository.

### GitHub Actions static artifact

`.github/workflows/static-build.yml` builds all six static route formats on pushes to `main`, pull requests, and manual workflow runs. It installs Node.js 22.23.4 and pnpm 10.28.2, creates a build-only configuration from `config.example.toml`, runs `pnpm build:static`, validates every generated route, and uploads the complete `dist/` directory as the `nebula-static-<commit-sha>` artifact. Successful `main` builds also commit the generated `dist/` directory back to `main`; pull requests only validate and upload the artifact.

To set it up, push this workflow to GitHub and ensure **Actions** are enabled for the repository. In **Settings → Actions → General**, the workflow must be allowed to use the repository `GITHUB_TOKEN` with read/write contents permission so the publish job can commit `dist/`. No other repository secrets are required. After a successful `main` run, `dist/` appears in the repository tree and can be deployed directly; the artifact is also available from the workflow run. The workflow does not publish to a hosting provider automatically, so configure that provider separately if you want continuous deployment.
---

## Contributors

- [Rifting](https://github.com/rifting) - Owner & Maintainer
- [MotorTruck1221](https://motortruck1221.com) - Maintainer
- [Scaratek](https://github.com/scaratech) - Maintainer
- [Skylink](https://skylinkhosting.com) - Providing hosting
---

## Tech Stack

-   [Astro](https://astro.build)
-   [Tailwind](https://tailwindcss.com/)
-   [Svelte](https://svelte.dev/)
-   [Fastify](https://fastify.dev)
-   [Scramjet](https://github.com/mercuryworkshop/scramjet)
-   [Libcurl.js](https://github.com/ading2210/libcurl.js)
-   [Epoxy](https://github.com/mercuryworkshop/epoxy-tls)
---

## Catalog/Marketplace

- By default, the marketplace is enabled and uses SQLite
    - If you encounter any issues with SQLite3, please run the `fix_sqlite3.sh` script
- If you would like to disable the catalog, see [#config](#config)
- For big production instances, I recommend using PostgreSQL rather than SQLite. To do this see [#config](#config)
- To use PostgreSQL via the provided docker-compose files, see [#docker](#docker)

### How to make a theme

- Themes allow you to customize Superfission's *look*.

#### Prerequisites:
  - Make sure you have our [Discord server](https://discord.gg/webproxy) so you can submit your theme

##### Making the themes:

1. Firstly, copy the CSS vars:
```css
:root {
    --background-primary: /*Your stuff here */;
    --background-lighter: ;
    --navbar-color: ;
    --navbar-text-color: ;
    --navbar-link-color: ; 
    --navbar-link-hover-color: ; 
    --input-text-color: ;
    --input-placeholder-color: ; 
    --input-background-color: ;
    --input-border-color: ;
    --tab-color: ;
    --border-color: ; 
}
```

> [!NOTE]
>
> You can add a custom font as well! To do so, add this to your `:root`
> 
> ```css
> --font-family: /* Font family name */;
> ```
> 
> And this to the bottom of your CSS file/submission:
> ```css
> @font-face {
>    font-family: /* Name */;
>    src: url(/* Where the font is located! Local or external work! */);
>   }
>  ```
>
> A good example of using a custom font is the built-in `retro` theme [here](./database_assets/com.nebula.retro)

2. Add your colors and test! (Either with a self-hosted version of Superfission OR via a live preview (no clue when this will happen)

3. Once you're satisfied with the colors, submit your theme to the [Discord Server](https://discord.gg/webproxy)!

---
### How to make a plugin

- Plugins extend the functionality of either the proxied page(s) or the service worker.
- This guide provides an incredibly basic example of how to make either.

#### Prerequisites:
  - Make sure you have joined our [Discord server](https://discord.gg/webproxy) so you can submit your plugin.
  - Some knowledge of JS/TS

##### Serviceworker plugin:

- These plugins are handled by Workerware see [here](https://github.com/mercuryworkshop/workerware) for docs.

1. Create an index.js (or other file name) file:
```bash
touch index.js
```

2. Edit that file to include either of these:
    - Code encased in a string:
    ```js
    function setup() {
        // This function MUST return the following attributes:
        return {
            function: `console.log('Example code.')`,
            name: 'com.example', // Technically, it could be named anything. It is recommended to use the same name for everything (name when submitting and this)        
            events: ['fetch'] // See: https://github.com/mercuryworkshop/workerware for the event types you can use. (Also typed if you are using typescript)
        }
    }
    
    //This can be named anything. However, it's recommended to use `entryFunc` (with types, the naming IS enforced)
    self.entryFunc = setup; //DO NOT call the function here. Only assign the reference otherwise, it will error.
    ```
    - Code in an arrow function:    
    ```js
    const example = () => {
        console.log('Example code')
    }

    function setup() {
        //This function MUST return the following attributes:
        return {
            function: example, //Do not call the function, only assign the reference to the function.
            name: 'com.example', // Technicall could be name anything. Recommended to use the same name for everything (name when submitting and this)
            event: ['fetch'] // Se https://github.com/mercuryworkshop/workerware for the event types you can use. (Also typed if using typescript)
        }
    }

    //This can be named anything. However, it's recommended to use `entryFunc` (with types, the naming IS enforced)
    self.entryFunc = setup; //DO NOT call the function here. Only assign the reference; otherwise, it will result in an error.
    ```

> [!WARNING]
> The only *allowed* way to pass code to the `function` param is either a string or an arrow function. Named functions ***WILL NOT WORK***.
>
> Example of a named function: `function example() {/* Some form of code */}`.
>
> If a named function is used where it shouldn't be, your plugin will not be approved, nor will it work properly.

3. Submit your plugin in the [Discord](https://discord.gg/webproxy)!

##### Proxied page plugins

- They allow modification of websites that UV proxies, (EX: you could add Vencord to Discord with this)

1. Create an index.js file (or another file name)
```bash
touch index.js
```

2. Edit that file with your code and the following:
```js
//Name this whatever.
function example() {
    //You MUST return the following
    return {
        host: "example.com", //The host to match (so if the user visits example.com it will inject the html below.
        html: "<script>console.log('Example')</script>", //Must return a string (and be valid HTML or your plugin will break). How you get that string is up to you
        injectTo: "head" // Can be "head" or "body"
    }
}

// Technically, this could be named anything, it is recommended to call it `entryFunc`
self.entryFunc = example; //DO NOT run the function here. That will cause errors. Only assign the reference to the function here.
```

3. Submit it in our [Discord](https://discord.gg/webproxy)!

---

## Deployment

### Terminal

Prerequisites:
- Node.js 22.23.4+ & npm (pnpm recommended!)
- Git

0. Install pnpm
```bash
npm i -g pnpm
```

1. Clone the repo:
```bash
git clone https://github.com/nebulaservices/nebula --recursive && cd nebula
```

2. Install all of the dependencies:
```bash
pnpm i
```

3. Create a `config.toml` file
```bash
cp config.example.toml config.toml
```

4. Modify the `config.toml` file to your liking (docs [here](#environment))
```
nano config.toml
```

5. Build the front end & server:
```bash
pnpm build
```

6. Start the server
```bash
pnpm start
```

> [!NOTE]
> You can run `pnpm bstart` to build and start together
---

### Docker

Build locally when a published image is unavailable or when changing compiled client configuration:

```sh
docker compose -f docker-compose.build.yml up --build -d
```

Create and configure `config.toml` first. The build uses it as a BuildKit secret; runtime mounts it read-only. Some frontend values are compiled in, so rebuild with `--no-cache` after changing those settings. The configuration must be readable by UID 1000. `NEBULA_PORT` changes the host port; `NEBULA_BIND_ADDRESS=127.0.0.1` restricts host exposure behind a local reverse proxy.

Compose stores SQLite as `database.sqlite` in `nebula-data` and catalog assets in `nebula-assets`. **Migrate existing data before switching an old deployment to these volumes.** Do not mount a volume over all of `/app`, which would hide the built application. Docker is not available in every development environment; validate the image on your deployment host before production use.

- There are two ways to deploy with docker:
    - [Normal docker](#normal-docker)
    - [Docker Compose](#docker-compose)

#### Normal Docker

Prerequisites:
- Git
- Docker

1. Clone the repo (skip if using a prebuilt image):
```bash
git clone https://github.com/nebulaservices/nebula --recursive && cd nebula
```

2. Create an `config.toml` file (if using prebuilt image, copy the example from the repo):
```bash
cp config.example.toml config.toml
```

3. Modify the `config.toml` file to your liking (docs [here](#environment))
```bash
nano config.toml
```

4. Build the docker image (skip if using prebuilt):
```bash
docker build -t nebula:latest .
```
5. Run the docker images:

    - Prebuilt:
    ```bash
    docker run -v ./config.toml:/app/config.toml ghcr.io/nebulaservices/nebula:latest
    ```
    - Image you built yourself:
    ```bash
    docker run -v ./config.toml:/app/config.toml nebula:latest
    ```

#### Docker Compose

Prerequisites:
- Git
- Docker w/compose

1. Clone the repo (skip if using a prebuilt image):
```bash
git clone https://github.com/nebulaservices/nebula --recursive
```

2. Create an `config.toml` file (if using prebuilt image, copy the example from the repo):
```bash
cp config.example.toml config.toml
```

3. Modify the `config.toml` file to your liking (docs on that [here](#environment)]
```bash
nano config.toml
```

4. Build the docker image (skip if using prebuilt):
```bash
docker compose -f ./docker-compose.build.yml build
```

5. Run the docker image:

    - Prebuilt:
    ```bash
    docker compose up
    ```
    - Image you built yourself:
    ```bash
    docker compose -f ./docker-compose.build.yml up
    ```
#### Extra (Postgres)

- To use Postgres over SQLite, uncomment the DB section in the `docker-compose` file (or use your own Postgres DB!). Then, modify the `config.toml` (See: [#config](#config) for knowledge on how to do this)
- To use Postgres over SQLite in a normal docker environment (no compose), you'll have to set one up and then modify the `config.toml` to use it. (See: [#config](#config) for knowledge on how to do this)

---

## Config

There are a couple of configuration options for Superfission. The defaults are fine most of the time, but there are instances where you may not want certain options enabled or certain things running.
- An example config file is located [here](./config.example.toml). 
- Config format is in TOML

| Variable | Description | Type | Default |
|:----------:|:-------------:|:------:|:---------:|
| `marketplace` | The options below are for the marketplace section | `object` | N/A |
| `enabled` | Enable marketplace functionality | `boolean` | `true` |
| `psk` | The password and authentication key for the marketplace. ***CHANGE FROM DEFAULT*** | `string` | `CHANGEME` |
|----------------------------| ----------------------------------------------------------------------------|------------|--------------|
| `db` | The below options are for the db (database) section | `object` | N/A |
| `name` | The database name to use | `string` | `database` |
| `username` | The username for the DB | `string` | `username` |
| `password` | The database password. ***CHANGE FROM DEFAULT VALUE*** | `string` | `password` |
| `postgres` | Whether to use postgres over sqlite *(recommended for large production instances)* | `boolean` | `false` |
|----------------------------| ----------------------------------------------------------------------------|------------|--------------|
| `postgres` | The below options are for the postgres section. (Only worry about this if you enabled postgres in the db section.) | `object` | N/A |
| `domain` | Either the TLD or the IP address of your postgres server. | `string` | `''` |
| `port` | The port your postgres server is listening on | `number` | `5432` |
|----------------------------| ----------------------------------------------------------------------------|------------|--------------|
| `server.server` | The below options are to configure the server. | `object` | N/A |
| `port` | What port the server should listen on. *(Note: Can also be configured via environment variable `PORT`)* | `number` | `8080` |
| `wisp` | Whether the server should use the inbuilt wisp server. (Disabled if your using an external wisp server) | `boolean` | `true` |
| `logging` | Whether or not to enable logging. *Note: Logs are massive* | `boolean` | `true` |
|----------------------------| ----------------------------------------------------------------------------|------------|--------------|
| `masqr` | The below options are to configure masqr. | `object` | N/A |
| `enabled` | Enable masqr | `boolean` | `false` |
| `failed` | Default masqr failed page (For using per-site failed pages, create a create a DOMAIN.html file (Ex. www.example.com.html) inside the root project directory| `string` | `failed.html` |
| `whitelisted` | List of domains to skip masqr| `object` | `[""]` |
| `url` | URL for validating masqr licenses | `string` | `` |
|----------------------------| ----------------------------------------------------------------------------|------------|--------------|

## Deploying
### Koyeb
- First setup the config.toml file with the docker-compose instructions!
- Fork this repo
- Create new koyeb service, and select webservice
- Select import from github and import your forked repo
- Change package to dockerfile and press deploy!
