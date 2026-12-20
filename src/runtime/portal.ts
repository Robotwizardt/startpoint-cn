import fastifyStatic from "@fastify/static"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { lstatSync, readFileSync } from "fs"
import path from "path"

export interface RequiredPortalBuild {
    readonly distDir: string
    readonly indexPath: string
    readonly indexHtml: Buffer
}

const PORTAL_OUTPUT_PATH = "web/portal"
const PORTAL_URL_PREFIX = "/portal/"
const PORTAL_ENTRY_REFERENCE_PATTERN = /\b(?:src|href)\s*=\s*(["'])(\/portal\/[^"'?#]+)(?:[?#][^"']*)?\1/gi

function requireRegularPortalFile(filePath: string, label: string): void {
    let status
    try {
        status = lstatSync(filePath)
    } catch {
        throw new Error(`Required portal build is unavailable: ${label} is missing`)
    }
    if (status.isSymbolicLink() || !status.isFile()) {
        throw new Error(`Required portal build is unavailable: ${label} must be a regular file`)
    }
}

function requirePortalEntryAssets(distDir: string, indexHtml: Buffer): void {
    const references = new Set<string>()
    for (const match of indexHtml.toString("utf8").matchAll(PORTAL_ENTRY_REFERENCE_PATTERN)) {
        const encodedPath = match[2].slice(PORTAL_URL_PREFIX.length)
        let relativePath: string
        try {
            relativePath = decodeURIComponent(encodedPath)
        } catch {
            throw new Error(`Required portal build is unavailable: invalid portal entry asset ${match[2]}`)
        }
        if (relativePath === ""
            || relativePath.includes("\\")
            || path.posix.isAbsolute(relativePath)
            || path.posix.normalize(relativePath) !== relativePath
            || relativePath.split("/").includes("..")) {
            throw new Error(`Required portal build is unavailable: invalid portal entry asset ${match[2]}`)
        }
        references.add(relativePath)
    }
    if (references.size === 0) {
        throw new Error("Required portal build is unavailable: index.html has no local portal entry assets")
    }
    for (const relativePath of references) {
        requireRegularPortalFile(
            path.join(distDir, ...relativePath.split("/")),
            `${PORTAL_URL_PREFIX}${relativePath}`,
        )
    }
}

export function loadPortalBuild(projectRoot: string): RequiredPortalBuild | null {
    const distDir = path.join(projectRoot, PORTAL_OUTPUT_PATH)
    let distStatus
    try {
        distStatus = lstatSync(distDir)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
        throw error
    }
    if (distStatus.isSymbolicLink() || !distStatus.isDirectory()) {
        throw new Error(`Required portal build is unavailable: ${PORTAL_OUTPUT_PATH} must be a directory`)
    }
    const indexPath = path.join(distDir, "index.html")
    requireRegularPortalFile(indexPath, `${PORTAL_OUTPUT_PATH}/index.html`)
    const indexHtml = readFileSync(indexPath)
    requirePortalEntryAssets(distDir, indexHtml)
    return { distDir, indexPath, indexHtml }
}

export function registerPortalUi(
    fastify: FastifyInstance,
    options: { readonly projectRoot: string },
): boolean {
    const portal = loadPortalBuild(options.projectRoot)
    if (portal === null) return false

    fastify.register(fastifyStatic, {
        root: portal.distDir,
        prefix: PORTAL_URL_PREFIX,
        decorateReply: false,
    })

    const sendPortalIndex = (_request: FastifyRequest, reply: FastifyReply) =>
        reply.type("text/html; charset=utf-8").send(portal.indexHtml)
    fastify.get("/", sendPortalIndex)
    fastify.get("/portal", sendPortalIndex)
    fastify.get("/portal/", sendPortalIndex)
    return true
}
