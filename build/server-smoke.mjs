import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

// Requires a preceding SSR build and a local config.toml. No external sites are contacted.
const root = fileURLToPath(new URL("../", import.meta.url));
const probe = createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

const child = spawn(process.execPath, ["server/server.js"], {
    cwd: root,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
try {
    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Startup timed out: ${output}`)), 15_000);
        child.once("error", (error) => { clearTimeout(timeout); reject(error); });
        child.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Server exited ${code}: ${output}`)); });
        child.stdout.on("data", (data) => {
            output += data;
            if (output.includes("Server listening on")) { clearTimeout(timeout); resolve(); }
        });
        child.stderr.on("data", (data) => { output += data; });
    });
    const base = `http://127.0.0.1:${port}`;
    for (const path of [
        "/health/live", "/health/ready", "/en_US/browser/", "/en_US/ai/", "/jp/ai/", "/en_US/", "/jp/settings/pr/",
        "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/sw.js", "/scram/scramjet.js",
        "/scram/scramjet.wasm", "/scram-controller/controller.api.js", "/scram-controller/controller.inject.js",
        "/scram-controller/controller.sw.js",
    ]) {
        const response = await fetch(base + path, { signal: AbortSignal.timeout(10_000) });
        const body = await response.text();
        assert.equal(response.status, 200, `${path}: ${body.slice(0, 120)}`);
        if (path === "/en_US/browser/") assert.match(body, /nebula-browser/);
        if (path.endsWith("/ai/")) {
            assert.match(body, /nebula-ai-chat/);
            assert.match(body, /Superfission is partnered with/);
            assert.match(body, /browser\/\?url=https%3A%2F%2Fgpt\.crax\.lol/);
        }
        if (path.endsWith(".js")) assert.match(response.headers.get("content-type"), /javascript/);
        if (path.endsWith(".wasm")) assert.match(response.headers.get("content-type"), /wasm/);
        console.log(`${path}: ${response.status}`);
    }
} finally {
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 12_000);
    const result = await exited;
    clearTimeout(timeout);
    assert.equal(result.code, 0, `Server did not shut down cleanly: ${JSON.stringify(result)}\n${output}`);
}
