import { createServer } from "node:http";
import { FastifyServerFactory, FastifyServerFactoryHandler, RawServerDefault } from "fastify";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";;
import { parsedDoc } from "./config.js";

const serverFactory: FastifyServerFactory = (
    handler: FastifyServerFactoryHandler
): RawServerDefault => {
    const httpServer = createServer();
    httpServer.on("request", (req, res) => {
        handler(req, res);
    });
    httpServer.on("upgrade", (req, socket, head) => {
        socket.once("error", () => socket.destroy());
        try {
            const pathname = req.url?.split("?", 1)[0];
            if (parsedDoc.server.server.wisp && pathname === "/wisp/") {
                // Wisp selects its protocol from the trailing slash of the raw URL.
                req.url = pathname;
                wisp.routeRequest(req, socket as any, head);
                return;
            }
        } catch {
            // Malformed requests and Wisp routing failures must not crash the server.
        }

        socket.destroy();
    });
    return httpServer;
};

export { serverFactory };
