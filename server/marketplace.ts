import { createWriteStream } from "node:fs";
import { lstat, mkdir, rmdir, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FastifyInstance, FastifyRequest } from "fastify";
import { DataTypes, InferAttributes, InferCreationAttributes, Model, Sequelize } from "sequelize";
import { parsedDoc } from "./config.js";
import {
    catalogPage,
    hasValidMarketplaceKey,
    isSafeAssetFilename,
    isSafePackageName,
    isValidPackageBody,
    type CatalogType,
    type PackageBody,
} from "./marketplaceValidation.js";

const db = new Sequelize(parsedDoc.db.name, parsedDoc.db.username, parsedDoc.db.password, {
    host: parsedDoc.db.postgres ? `${parsedDoc.postgres.domain}` : "localhost",
    port: parsedDoc.db.postgres ? parsedDoc.postgres.port : null,
    dialect: parsedDoc.db.postgres ? "postgres" : "sqlite",
    logging: parsedDoc.server.server.logging,
    storage: "database.sqlite" //this is sqlite only
});

interface Catalog {
    package_name: string;
    title: string;
    description: string;
    author: string;
    image: string;
    tags: object;
    version: string;
    background_image: string;
    background_video: string;
    payload: string;
    type: CatalogType;
}

interface CatalogModel
    extends Catalog,
        Model<InferAttributes<CatalogModel>, InferCreationAttributes<CatalogModel>> {}

const catalogAssets = db.define<CatalogModel>("catalog_assets", {
    package_name: { type: DataTypes.STRING, unique: true },
    title: { type: DataTypes.TEXT },
    description: { type: DataTypes.TEXT },
    author: { type: DataTypes.TEXT },
    image: { type: DataTypes.TEXT },
    tags: { type: DataTypes.JSON, allowNull: true },
    version: { type: DataTypes.TEXT },
    background_image: { type: DataTypes.TEXT, allowNull: true },
    background_video: { type: DataTypes.TEXT, allowNull: true },
    payload: { type: DataTypes.TEXT },
    type: { type: DataTypes.TEXT }
});

const assetRoot = resolve(fileURLToPath(new URL("../database_assets", import.meta.url)));

function marketplaceAPI(app: FastifyInstance) {
    app.get("/api/catalog-stats/", (request, reply) => {
        reply.send({
            version: "1.0.0",
            spec: "Nebula Services",
            enabled: true
        });
    });

    // This API returns a list of the assets in the database (SW plugins and themes).
    // It also returns the number of pages in the database.
    // It can take a `?page=x` argument to display a different page, with a limit of 20 assets per page.
    type CatalogAssetsReq = FastifyRequest<{ Querystring: { page: string } }>;
    app.get("/api/catalog-assets/", async (request: CatalogAssetsReq, reply) => {
        try {
            const { page } = request.query;
            const pageNum = catalogPage(page);
            if (pageNum === null) {
                return reply.status(400).send({ error: "Page must be a positive integer." });
            }
            const offset = (pageNum - 1) * 20;
            const totalItems = await catalogAssets.count();
            const dbAssets = await catalogAssets.findAll({ offset: offset, limit: 20, order: [["package_name", "ASC"]] });
            const assets = dbAssets.reduce((acc, asset) => {
                acc[asset.package_name] = {
                    title: asset.title,
                    description: asset.description,
                    author: asset.author,
                    image: asset.image,
                    tags: asset.tags,
                    version: asset.version,
                    background_image: asset.background_image,
                    background_video: asset.background_video,
                    payload: asset.payload,
                    type: asset.type
                };
                return acc;
            }, Object.create(null));
            return reply.send({ assets, pages: Math.ceil(totalItems / 20) });
        } catch (error) {
            return reply.status(500).send({ error: "An error occured" });
        }
    });

    type PackageReq = FastifyRequest<{ Params: { package: string } }>;
    app.get("/api/packages/:package", async (request: PackageReq, reply) => {
        if (!isSafePackageName(request.params.package)) {
            return reply.status(400).send({ error: "Invalid package name." });
        }
        try {
            const packageRow = await catalogAssets.findOne({
                where: { package_name: request.params.package }
            });
            if (!packageRow) return reply.status(404).send({ error: "Package not found!" });
            const details = {
                title: packageRow.get("title"),
                description: packageRow.get("description"),
                image: packageRow.get("image"),
                author: packageRow.get("author"),
                tags: packageRow.get("tags"),
                version: packageRow.get("version"),
                background_image: packageRow.get("background_image"),
                background_video: packageRow.get("background_video"),
                payload: packageRow.get("payload"),
                type: packageRow.get("type")
            };
            reply.send(details);
        } catch (error) {
            reply.status(500).send({ error: "An unexpected error occured" });
        }
    });

    type UploadReq = FastifyRequest<{ Headers: { psk: string; packagename: string } }>;
    type CreateReq = FastifyRequest<{
        Headers: { psk: string };
        Body: PackageBody;
    }>;
    app.post("/api/upload-asset", async (request: UploadReq, reply) => {
        // Authenticate and validate the path before consuming a potentially large upload.
        if (!hasValidMarketplaceKey(request.headers.psk, parsedDoc.marketplace.psk)) {
            return reply.status(403).send({ status: "Invalid marketplace credentials." });
        }

        const packageName = request.headers.packagename;
        if (!isSafePackageName(packageName)) {
            return reply.status(400).send({ status: "Invalid package name." });
        }

        const packageDirectory = resolve(assetRoot, packageName);
        if (!packageDirectory.startsWith(`${assetRoot}${sep}`)) {
            return reply.status(400).send({ status: "Invalid package path." });
        }
        try {
            const packageInfo = await lstat(packageDirectory);
            if (!packageInfo.isDirectory()) return reply.status(404).send({ status: "Package not found." });
        } catch {
            return reply.status(404).send({ status: "Package not found." });
        }

        let data;
        try {
            data = await request.file();
        } catch {
            return reply.status(400).send({ status: "Invalid upload." });
        }
        if (!data) return reply.status(400).send({ status: "No file uploaded." });
        if (!isSafeAssetFilename(data.filename)) {
            data.file.resume();
            return reply.status(400).send({ status: "Invalid asset filename." });
        }

        const destination = resolve(packageDirectory, data.filename);
        if (!destination.startsWith(`${packageDirectory}${sep}`)) {
            data.file.resume();
            return reply.status(400).send({ status: "Invalid asset path." });
        }
        let created = false;
        try {
            // Never overwrite an existing asset through the upload endpoint.
            const output = createWriteStream(destination, { flags: "wx" });
            output.once("open", () => { created = true; });
            await pipeline(data.file, output);
            if (data.file.truncated) {
                await unlink(destination).catch(() => {});
                return reply.status(413).send({ status: "Uploaded asset exceeds the size limit." });
            }
        } catch (error) {
            // Only remove a partial file created by this request, never an existing asset.
            if (created) await unlink(destination).catch(() => {});
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code === "EEXIST") {
                return reply.status(409).send({ status: "An asset with that filename already exists." });
            }
            return reply.status(code === "FST_REQ_FILE_TOO_LARGE" ? 413 : 400).send({ status: "File couldn't be uploaded." });
        }
        return reply.status(201).send({ status: "File uploaded successfully!" });
    });

    app.post("/api/create-package", async (request: CreateReq, reply) => {
        if (!hasValidMarketplaceKey(request.headers.psk, parsedDoc.marketplace.psk)) {
            return reply.status(403).send({ status: "Invalid marketplace credentials." });
        }

        const body = request.body;
        if (!body || !isValidPackageBody(body)) {
            return reply.status(400).send({ status: "Invalid package metadata." });
        }

        const packageDirectory = resolve(assetRoot, body.uuid);
        if (!packageDirectory.startsWith(`${assetRoot}${sep}`)) {
            return reply.status(400).send({ status: "Invalid package path." });
        }

        try {
            await mkdir(packageDirectory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
                return reply.status(409).send({ status: "Package already exists." });
            }
            return reply.status(500).send({ status: "Package directory could not be created." });
        }

        try {
            await catalogAssets.create({
                package_name: body.uuid,
                title: body.title,
                image: body.image,
                author: body.author,
                version: body.version,
                description: body.description,
                tags: body.tags,
                payload: body.payload,
                background_video: body.background_video,
                background_image: body.background_image,
                type: body.type
            });
        } catch {
            // Keep the filesystem and catalog consistent if insertion fails.
            await rmdir(packageDirectory).catch(() => {});
            return reply.status(409).send({ status: "Package could not be created." });
        }

        return reply.status(201).send({ status: "Package created successfully!" });
    });
}

export { marketplaceAPI, db, catalogAssets, Catalog, CatalogModel };
