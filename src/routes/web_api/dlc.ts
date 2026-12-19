import path from "node:path"

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"

import { resetMediumArchiveIndexes } from "../../content/cdn/medium-archive-index"
import { resolveContentRuntimePaths } from "../../content/paths"
import {
    getContentSnapshot,
    reloadContentSnapshot,
    type ContentSnapshot,
} from "../../content/runtime/content-snapshot"
import { ContentObjectStore } from "../../content/sync/object-store"
import {
    CdnNodeClient,
    DlcNodeClientError,
    type DlcNodeClientContract,
} from "../../dlc/cdn-node-client"
import { installRemoteRelease } from "../../dlc/remote-release-installer"
import { runContentSmokeValidators } from "../../lib/content-smoke"
import {
    DlcNodeConfigError,
    LOCKED_DLC_CLIENT_PROFILE,
    parseDlcNodeConfig,
} from "../../runtime/dlc-node-config"

export interface DlcRoutesOptions {
    readonly getGameCalendarUtcOffsetMinutes: () => number
    readonly getActiveRoomCount?: () => Promise<number | null> | number | null
    readonly onContentApplied?: (previousVersion: string, currentVersion: string) => void
    readonly projectRoot?: string
    /** 测试注入点。 */
    readonly clientFactory?: () => DlcNodeClientContract | null
    readonly storeFactory?: () => ContentObjectStore
    readonly getCurrentVersion?: () => string
    readonly reload?: typeof reloadContentSnapshot
    readonly resetCaches?: () => void
    readonly validateSnapshot?: (snapshot: ContentSnapshot) => void
}

interface ApplyBody {
    readonly targetVersion?: unknown
    readonly force?: unknown
}

interface RollbackBody {
    readonly sourceVersion?: unknown
    readonly targetVersion?: unknown
    readonly note?: unknown
    readonly force?: unknown
}

let dlcOpInFlight = false

function buildDefaultClient(): DlcNodeClientContract | null {
    const config = parseDlcNodeConfig(process.env)
    return config === null ? null : new CdnNodeClient(config)
}

function sendClientError(reply: FastifyReply, error: unknown): FastifyReply {
    if (error instanceof DlcNodeClientError) {
        return reply.status(error.status >= 400 && error.status < 600 ? error.status : 502).send({
            error: error.message,
            code: error.code,
        })
    }
    if (error instanceof DlcNodeConfigError) {
        return reply.status(500).send({ error: error.message, code: error.code })
    }
    return reply.status(502).send({
        error: error instanceof Error ? error.message : String(error),
        code: "DLC_NODE_ERROR",
    })
}

export function registerDlcRoutes(
    fastify: FastifyInstance,
    options: DlcRoutesOptions,
): void {
    const projectRoot = path.resolve(options.projectRoot ?? path.join(__dirname, "../../.."))
    const getClient = options.clientFactory ?? buildDefaultClient
    const getCurrentVersion = options.getCurrentVersion ?? (() => getContentSnapshot().cdn.targetVersion)
    const getStore = options.storeFactory ?? (() => new ContentObjectStore(
        resolveContentRuntimePaths({ projectRoot, env: process.env }),
    ))
    const reload = options.reload ?? reloadContentSnapshot
    const resetCaches = options.resetCaches ?? resetMediumArchiveIndexes
    const readActiveRooms = async (): Promise<number | null> => {
        if (!options.getActiveRoomCount) return null
        try {
            return await options.getActiveRoomCount()
        } catch {
            return null
        }
    }

    fastify.get("/status", async (_request: FastifyRequest, reply: FastifyReply) => {
        const serverVersion = getCurrentVersion()
        const activeRooms = await readActiveRooms()
        let client: DlcNodeClientContract | null
        try {
            client = getClient()
        } catch (error) {
            return sendClientError(reply, error)
        }
        if (client === null) {
            return reply.status(200).send({
                configured: false,
                serverVersion,
                clientProfile: LOCKED_DLC_CLIENT_PROFILE,
                activeRooms,
                busy: dlcOpInFlight,
                node: null,
            })
        }
        try {
            const [health, nodeState] = await Promise.all([client.health(), client.state()])
            return reply.status(200).send({
                configured: true,
                serverVersion,
                clientProfile: LOCKED_DLC_CLIENT_PROFILE,
                activeRooms,
                busy: dlcOpInFlight || health.busy,
                node: {
                    connected: true,
                    baseUrl: client.config.baseUrl,
                    health,
                    latestDiskVersion: nodeState.latestDiskVersion,
                    releasesCount: nodeState.releases.length,
                    patchesCount: nodeState.patches.length,
                    clientsCount: nodeState.clientsCount,
                    updateAvailable: nodeState.latestDiskVersion !== serverVersion,
                },
            })
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const code = error instanceof DlcNodeClientError ? error.code : "DLC_NODE_UNREACHABLE"
            return reply.status(200).send({
                configured: true,
                serverVersion,
                clientProfile: LOCKED_DLC_CLIENT_PROFILE,
                activeRooms,
                busy: dlcOpInFlight,
                node: {
                    connected: false,
                    baseUrl: client.config.baseUrl,
                    error: message,
                    code,
                },
            })
        }
    })

    fastify.get("/releases", async (_request: FastifyRequest, reply: FastifyReply) => {
        let client: DlcNodeClientContract | null
        try {
            client = getClient()
        } catch (error) {
            return sendClientError(reply, error)
        }
        if (client === null) {
            return reply.status(503).send({ error: "未配置 DLC_NODE_URL", code: "DLC_NODE_NOT_CONFIGURED" })
        }
        try {
            const state = await client.state()
            return reply.status(200).send({
                serverVersion: getCurrentVersion(),
                baseVersion: state.baseVersion,
                latestDiskVersion: state.latestDiskVersion,
                patches: state.patches,
                releases: state.releases,
            })
        } catch (error) {
            return sendClientError(reply, error)
        }
    })

    fastify.get("/clients", async (_request: FastifyRequest, reply: FastifyReply) => {
        let client: DlcNodeClientContract | null
        try {
            client = getClient()
        } catch (error) {
            return sendClientError(reply, error)
        }
        if (client === null) {
            return reply.status(503).send({ error: "未配置 DLC_NODE_URL", code: "DLC_NODE_NOT_CONFIGURED" })
        }
        try {
            return reply.status(200).send(await client.clients())
        } catch (error) {
            return sendClientError(reply, error)
        }
    })

    fastify.post("/validate", async (request: FastifyRequest<{ Body?: { targetVersion?: unknown } }>, reply: FastifyReply) => {
        let client: DlcNodeClientContract | null
        try {
            client = getClient()
        } catch (error) {
            return sendClientError(reply, error)
        }
        if (client === null) {
            return reply.status(503).send({ error: "未配置 DLC_NODE_URL", code: "DLC_NODE_NOT_CONFIGURED" })
        }
        const target = typeof request.body?.targetVersion === "string" ? request.body.targetVersion.trim() : undefined
        try {
            return reply.status(200).send(await client.validate(target || undefined))
        } catch (error) {
            return sendClientError(reply, error)
        }
    })

    const runApplyVersion = async (
        reply: FastifyReply,
        client: DlcNodeClientContract,
        targetVersion: string,
        force: boolean,
    ): Promise<FastifyReply> => {
        const activeRooms = await readActiveRooms()
        if (activeRooms !== null && activeRooms > 0 && !force) {
            return reply.status(409).send({
                error: `当前有 ${activeRooms} 个活跃共斗房间；如需强制热更请显式传 force=true`,
                code: "ACTIVE_ROOMS_GUARD",
                activeRooms,
            })
        }
        if (dlcOpInFlight) {
            return reply.status(409).send({ error: "DLC 发布任务进行中", code: "DLC_BUSY" })
        }
        dlcOpInFlight = true
        try {
            await client.health()
            const bundle = await client.getReleaseBundle(targetVersion)
            const result = await installRemoteRelease({
                bundle,
                store: getStore(),
                currentVersion: getCurrentVersion(),
                expectedGameCalendarUtcOffsetMinutes: options.getGameCalendarUtcOffsetMinutes(),
                reload,
                validateSnapshot: options.validateSnapshot ?? (snapshot => runContentSmokeValidators(snapshot.repository)),
                resetCaches,
            })
            if (result.applied && options.onContentApplied && result.previousVersion !== result.currentVersion) {
                try {
                    options.onContentApplied(result.previousVersion, result.currentVersion)
                } catch {
                    // 通知失败不影响 apply 结果
                }
            }
            return reply.status(200).send({ data: result })
        } catch (error) {
            return sendClientError(reply, error)
        } finally {
            dlcOpInFlight = false
        }
    }

    fastify.post("/apply", async (request: FastifyRequest<{ Body?: ApplyBody }>, reply: FastifyReply) => {
        let client: DlcNodeClientContract | null
        try {
            client = getClient()
        } catch (error) {
            return sendClientError(reply, error)
        }
        if (client === null) {
            return reply.status(503).send({ error: "未配置 DLC_NODE_URL", code: "DLC_NODE_NOT_CONFIGURED" })
        }
        try {
            const state = await client.state()
            const requested = typeof request.body?.targetVersion === "string"
                ? request.body.targetVersion.trim()
                : state.latestDiskVersion
            return runApplyVersion(reply, client, requested, request.body?.force === true)
        } catch (error) {
            return sendClientError(reply, error)
        }
    })

    fastify.post("/rollback", async (request: FastifyRequest<{ Body?: RollbackBody }>, reply: FastifyReply) => {
        let client: DlcNodeClientContract | null
        try {
            client = getClient()
        } catch (error) {
            return sendClientError(reply, error)
        }
        if (client === null) {
            return reply.status(503).send({ error: "未配置 DLC_NODE_URL", code: "DLC_NODE_NOT_CONFIGURED" })
        }
        const sourceVersion = typeof request.body?.sourceVersion === "string"
            ? request.body.sourceVersion.trim()
            : ""
        const targetVersion = typeof request.body?.targetVersion === "string"
            ? request.body.targetVersion.trim()
            : ""
        const note = typeof request.body?.note === "string" ? request.body.note.trim() : undefined
        if (!sourceVersion || !targetVersion) {
            return reply.status(400).send({ error: "sourceVersion 与 targetVersion 均为必填", code: "BAD_REQUEST" })
        }
        try {
            const rolled = await client.rollbackForward({ sourceVersion, targetVersion, note })
            if (!rolled.edgeVerified) {
                return reply.status(502).send({
                    error: `CDN 边缘校验未通过：${rolled.edgeNote ?? "unknown"}`,
                    code: "EDGE_VERIFY_FAILED",
                    artifact: rolled,
                })
            }
            if (!rolled.hasReleaseBundle) {
                return reply.status(200).send({ data: { applied: false, artifact: rolled, note: "源版本无差量 Release bundle，已仅生成补丁包" } })
            }
            return runApplyVersion(reply, client, targetVersion, request.body?.force === true)
        } catch (error) {
            return sendClientError(reply, error)
        }
    })
}
