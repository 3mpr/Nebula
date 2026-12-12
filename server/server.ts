import { fileURLToPath } from "node:url";
import fastifyCompress from "@fastify/compress";
import fastifyHelmet from "@fastify/helmet";
import fastifyMiddie from "@fastify/middie";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import chalk from "chalk";
import Fastify, { FastifyReply, FastifyRequest } from "fastify";
import gradient from "gradient-string";
import { masqr } from '@rubynetwork/corlink-fastify';
//@ts-ignore WHY would I want this typechecked AT ALL
import { handler as ssrHandler } from "../dist/server/entry.mjs";
import { parsedDoc } from "./config.js";
import { serverFactory } from "./serverFactory.js";
import { clientStaticOptions } from "./staticAssets.js";
import { amoXpiHandler, cwsCrxHandler } from "./cws.js";

const app = Fastify({
    logger: parsedDoc.server.server.logging,
    routerOptions: {
        ignoreDuplicateSlashes: true,
        ignoreTrailingSlash: true
    },
    serverFactory: serverFactory
});

let isReady = false;
let shuttingDown = false;

async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    isReady = false;
    // Upgraded WebSocket connections must not keep a container alive forever.
    const timeout = setTimeout(() => process.exit(1), 10_000);
    timeout.unref();
    try {
        await app.close();
        clearTimeout(timeout);
        process.exit(0);
    } catch {
        console.error("Server shutdown failed.");
        process.exit(1);
    }
}

process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });

function sendLiveness(_request: FastifyRequest, reply: FastifyReply) {
    return reply.header("cache-control", "no-store").code(200).send({ status: "ok" });
}

function sendReadiness(_request: FastifyRequest, reply: FastifyReply) {
    if (!isReady) {
        return reply.header("cache-control", "no-store").code(503).send({ status: "not_ready" });
    }
    return reply.header("cache-control", "no-store").code(200).send({ status: "ready" });
}

app.get("/health/live", sendLiveness);
app.get("/health/ready", sendReadiness);

// Chrome Web Store CRX download proxy (extension installs from CWS).
// Registered before the SSR handler below so static deployments can
// detect its absence (404) and fall back to a direct browser fetch.
app.get("/api/cws/crx", cwsCrxHandler());
app.get("/api/cws/xpi", amoXpiHandler());

// Answer probes before application hooks: masquerade reads files, and SSR can consume requests.
app.addHook("onRequest", (request, reply, done) => {
    if (request.method === "GET" || request.method === "HEAD") {
        if (request.routeOptions.url === "/health/live") return sendLiveness(request, reply);
        if (request.routeOptions.url === "/health/ready") return sendReadiness(request, reply);
    }
    done();
});

app.addHook("preClose", async () => {
    isReady = false;
});

async function startServer() {
    let initializeMarketplace: (() => Promise<void>) | undefined;
    await app.register(fastifyCompress, {
        encodings: ["br", "gzip", "deflate"]
    });

    await app.register(fastifyMultipart, {
        limits: {
            fileSize: 25 * 1024 * 1024,
            parts: 10,
            files: 1
        },
    });

    await app.register(fastifyHelmet, {
        xPoweredBy: false,
        // Deliberately NOT cross-origin isolated: Scramjet mirrors the
        // host's isolation state onto proxied documents (COEP
        // require-corp), which then block cross-origin subresources
        // lacking CORP inside proxied pages. Proxied players/pages
        // work without SAB; de-isolating keeps embeds/ads/consent
        // frames loading.
        crossOriginEmbedderPolicy: false,
        crossOriginOpenerPolicy: false,
        contentSecurityPolicy: false //Disabled because astro DOES NOT LIKE IT
    });

    // Explicit feature delegation for the host document (media
    // playback + prompts stay available to same-origin proxied tabs,
    // whose iframes also declare their own allow policy).
    app.addHook("onRequest", (request, reply, done) => {
        if (!request.url.startsWith("/wisp/")) {
            reply.header(
                "Permissions-Policy",
                "encrypted-media=(self), autoplay=(self), fullscreen=(self), picture-in-picture=(self), camera=(self), microphone=(self), geolocation=(self), display-capture=(self)"
            );
        }
        done();
    });

    if (parsedDoc.masqr.enabled) {
        await app.register(masqr, {
            deniedFilePath: parsedDoc.masqr.failed,
            v3: true,
            unlockedPaths: ['/wisp/', '/packages/', '/api/'],
            whiteListedURLs: parsedDoc.masqr.whitelisted,
            masqrUrl: parsedDoc.masqr.url,
            builtinCookieParser: true,
        });
    }

    await app.register(fastifyStatic, clientStaticOptions(
        fileURLToPath(new URL("../dist/client", import.meta.url))
    ));

    // Avoid loading the DB driver or constructing a DB client when the marketplace is disabled.
    if (parsedDoc.marketplace.enabled) {
        const { catalogAssets, db, marketplaceAPI } = await import("./marketplace.js");
        app.addHook("onClose", async () => {
            await db.close();
        });
        const { setupDB } = await import("./dbSetup.js");
        await app.register(fastifyStatic, {
            root: fileURLToPath(new URL("../database_assets", import.meta.url)),
            prefix: "/packages/",
            decorateReply: false
        });
        marketplaceAPI(app);
        initializeMarketplace = async () => {
            await catalogAssets.sync();
            await setupDB(catalogAssets);
        };
    }

    await app.register(fastifyMiddie);
    app.use(ssrHandler);

    const port: number =
        parseInt(process.env.PORT as string) || parsedDoc.server.server.port || parseInt("8080");
    const titleText = `
 _   _      _           _         ____                  _               
| \\ | | ___| |__  _   _| | __ _  / ___|  ___ _ ____   _(_) ___ ___  ___ 
|  \\| |/ _ \\ '_ \\| | | | |/ _' | \\___ \\ / _ \\ '__\\ \\ / / |/ __/ _ \\/ __|
| |\\  |  __/ |_) | |_| | | (_| |  ___) |  __/ |   \\ V /| | (_|  __/\\__ \\
|_| \\_|\\___|_.__/ \\__,_|_|\\__,_| |____/ \\___|_|    \\_/ |_|\\___\\___||___/
`;
    const titleColors = {
        purple: "#7967dd",
        pink: "#eb6f92"
    };

    console.log(gradient(Object.values(titleColors)).multiline(titleText as string));
    await app.listen({ port: port, host: "0.0.0.0" });

    console.log(
        chalk.hex("#7967dd")(
            `Server listening on ${chalk.hex("#eb6f92").bold("http://localhost:" + port + "/")}`
        )
    );
    console.log(
        chalk.hex("#7967dd")(
            `Server also listening on ${chalk.hex("#eb6f92").bold("http://0.0.0.0:" + port + "/")}`
        )
    );
    if (initializeMarketplace) {
        await initializeMarketplace();
    }
    isReady = true;
}

try {
    await startServer();
} catch {
    isReady = false;
    process.exitCode = 1;
    console.error("Server startup failed.");
    try {
        await app.close();
    } catch {
        console.error("Server cleanup failed.");
    }
}
