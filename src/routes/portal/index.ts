import bcrypt from "bcryptjs"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import {
    createWebUserSync,
    deleteWebUserSessionByTokenHashSync,
    getValidWebUserSessionByTokenHashSync,
    getWebUserByUsernameSync,
    getWebUserByIdSync,
    insertWebUserSessionSync,
    listWebUserOverviewSync,
    updateWebUserLastLoginSync,
} from "../../data/domains/portal"
import {
    SESSION_TTL_MS,
    buildClearSessionCookie,
    buildSessionCookie,
    generateSessionToken,
    hashSessionToken,
    isSecurePortalRequest,
    normalizePortalUsername,
    readPortalSessionToken,
    requirePortalUser,
    validatePortalPassword,
    verifyPortalCsrf,
} from "../../lib/portal/auth"
import {
    PortalError,
    confirmBindCode,
    deleteBoundGameAccount,
    downloadBoundGameAccountSave,
    renameAccountLabel,
    renameDevice,
    requestBindCode,
    skipOwnedCharacterStories,
    switchDeviceToAccount,
    unbindDevice,
    unbindGameAccount,
} from "../../lib/portal/service"
import {
    getSelectorExchangeOptions,
    redeemCharacterSelectorTicket,
} from "../../lib/portal/selector-exchange"
import {
    getEquipmentSelectorExchangeOptions,
    redeemEquipmentSelectorTicket,
} from "../../lib/portal/equipment-selector-exchange"
import { buildShortUpCharacterGachaTimeline } from "../../lib/admin-clairvoyance"
import { buildAdminActivityTimeline } from "../../lib/admin-activity"
import {
    copyPortalLeaderboardParty,
    getPortalLeaderboardCatalog,
    getPortalLeaderboardDetail,
} from "../../lib/portal/leaderboard"
import { createRateLimiter, type RateLimiter, rateLimitRule } from "../../lib/rate-limit"
import { getRealNowMs } from "../../runtime/time/game-time"

const DUMMY_PASSWORD_HASH = bcrypt.hashSync("portal-dummy-password-not-used", 10)

interface BodyRecord {
    [key: string]: unknown
}

function bodyOf(request: FastifyRequest): BodyRecord {
    const body = request.body
    if (!body || typeof body !== "object" || Array.isArray(body)) return {}
    return body as BodyRecord
}

function parsePositiveInt(value: unknown): number | null {
    if (typeof value === "number") {
        return Number.isSafeInteger(value) && value > 0 ? value : null
    }
    if (typeof value !== "string") return null
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function requirePositiveInt(value: unknown, code: string, message: string): number {
    const parsed = parsePositiveInt(value)
    if (parsed === null) throw new PortalError(400, code, message)
    return parsed
}

function parseLeaderboardMode(value: unknown): "solo" | "multi" | undefined {
    if (value === undefined || value === null || value === "") return undefined
    if (value === "solo" || value === "multi") return value
    throw new PortalError(400, "INVALID_MODE", "无效的排行榜模式")
}

function issuePortalSession(request: FastifyRequest, reply: FastifyReply, webUserId: number): void {
    const nowMs = getRealNowMs()
    const token = generateSessionToken()
    insertWebUserSessionSync({
        tokenHash: hashSessionToken(token),
        webUserId,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + SESSION_TTL_MS,
    })
    reply.header("set-cookie", buildSessionCookie(token, {
        secure: isSecurePortalRequest(request),
        maxAgeSeconds: Math.floor(SESSION_TTL_MS / 1000),
    }))
}

function rateLimitPreHandler(limiter: RateLimiter) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
        if (!limiter(request)) return
        const retryAfterSeconds = Math.max(1, Math.ceil(limiter.rule.windowMs / 1000))
        return reply
            .header("retry-after", retryAfterSeconds)
            .status(429)
            .send({ error: "Too many requests", code: "RATE_LIMITED" })
    }
}

const portalApiPlugin = async (fastify: FastifyInstance) => {
    const authLimiter = createRateLimiter(rateLimitRule("PORTAL_AUTH", 15))
    const bindLimiter = createRateLimiter(rateLimitRule("PORTAL_BIND", 10))

    fastify.setErrorHandler((error, request, reply) => {
        if (error instanceof PortalError) {
            return reply.status(error.status).send({ error: error.message, code: error.code })
        }
        request.log.error(error)
        return reply.status(500).send({ error: "Internal server error", code: "INTERNAL_ERROR" })
    })

    fastify.addHook("preHandler", async (request, reply) => {
        if (!verifyPortalCsrf(request)) {
            return reply.status(403).send({ error: "CSRF validation failed", code: "CSRF_REJECTED" })
        }
    })

    fastify.post("/auth/register", { preHandler: rateLimitPreHandler(authLimiter) }, async (request, reply) => {
        const body = bodyOf(request)
        const username = normalizePortalUsername(body.username)
        if (username === null) {
            throw new PortalError(400, "INVALID_USERNAME", "用户名需为 3-32 位小写字母、数字、下划线或连字符")
        }
        const password = validatePortalPassword(body.password)
        if (password === null) {
            throw new PortalError(400, "INVALID_PASSWORD", "密码长度需为 8-72 位且不能为空白")
        }
        if (getWebUserByUsernameSync(username)) {
            throw new PortalError(409, "USERNAME_TAKEN", "用户名已被使用")
        }
        const passwordHash = bcrypt.hashSync(password, 10)
        const user = createWebUserSync({ username, passwordHash, status: "active" })
        updateWebUserLastLoginSync(user.id, new Date(getRealNowMs()).toISOString())
        issuePortalSession(request, reply, user.id)
        return reply.status(200).send({ user: { id: user.id, username: user.username } })
    })

    fastify.post("/auth/login", { preHandler: rateLimitPreHandler(authLimiter) }, async (request, reply) => {
        const body = bodyOf(request)
        const username = normalizePortalUsername(body.username)
        const password = typeof body.password === "string" ? body.password : null
        const user = username !== null ? getWebUserByUsernameSync(username) : null
        const passwordHash = user?.password_hash ?? DUMMY_PASSWORD_HASH
        const passwordOk = password !== null && bcrypt.compareSync(password, passwordHash)
        if (!user || !passwordOk || user.status !== "active") {
            throw new PortalError(401, "INVALID_CREDENTIALS", "用户名或密码错误")
        }
        updateWebUserLastLoginSync(user.id, new Date(getRealNowMs()).toISOString())
        issuePortalSession(request, reply, user.id)
        return reply.status(200).send({ user: { id: user.id, username: user.username } })
    })

    fastify.post("/auth/logout", { preHandler: rateLimitPreHandler(authLimiter) }, async (request, reply) => {
        const token = readPortalSessionToken(request)
        if (token) {
            deleteWebUserSessionByTokenHashSync(hashSessionToken(token))
        }
        reply.header("set-cookie", buildClearSessionCookie({ secure: isSecurePortalRequest(request) }))
        return reply.status(200).send({ ok: true })
    })

    fastify.get("/auth/me", async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        return reply.status(200).send({
            authenticated: true,
            user: { id: portalUser.webUserId, username: portalUser.username },
        })
    })

    fastify.get("/overview", async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const overview = listWebUserOverviewSync(portalUser.webUserId)
        return reply.status(200).send({
            user: { id: portalUser.webUserId, username: portalUser.username },
            accounts: overview.accounts,
            devices: overview.devices,
        })
    })

    fastify.post("/bind/request-code", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const mode = body.mode
        if (mode !== "account" && mode !== "device") {
            throw new PortalError(400, "INVALID_MODE", "不支持的绑定模式")
        }
        const result = requestBindCode({
            webUserId: portalUser.webUserId,
            playerInput: body.playerInput,
            mode,
        })
        return reply.status(200).send(result)
    })

    fastify.post("/bind/confirm", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const challengeId = requirePositiveInt(body.challengeId, "INVALID_CHALLENGE", "无效的验证码请求")
        const result = confirmBindCode({
            webUserId: portalUser.webUserId,
            challengeId,
            code: body.code,
            label: body.label,
            deviceName: body.deviceName,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.post("/devices/switch-account", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const deviceId = requirePositiveInt(body.deviceId, "INVALID_DEVICE", "无效的设备")
        const gameAccountId = requirePositiveInt(body.gameAccountId, "INVALID_ACCOUNT", "无效的账号")
        const result = switchDeviceToAccount({
            webUserId: portalUser.webUserId,
            deviceId,
            gameAccountId,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.post("/devices/rename", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const deviceId = requirePositiveInt(body.deviceId, "INVALID_DEVICE", "无效的设备")
        const result = renameDevice({
            webUserId: portalUser.webUserId,
            deviceId,
            deviceName: body.deviceName,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.post("/devices/unbind", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const deviceId = requirePositiveInt(body.deviceId, "INVALID_DEVICE", "无效的设备")
        const result = unbindDevice({
            webUserId: portalUser.webUserId,
            deviceId,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.post("/accounts/rename-label", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const gameAccountId = requirePositiveInt(body.gameAccountId, "INVALID_ACCOUNT", "无效的账号")
        const result = renameAccountLabel({
            webUserId: portalUser.webUserId,
            gameAccountId,
            label: body.label,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.post("/accounts/unbind", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const gameAccountId = requirePositiveInt(body.gameAccountId, "INVALID_ACCOUNT", "无效的账号")
        unbindGameAccount({
            webUserId: portalUser.webUserId,
            gameAccountId,
        })
        return reply.status(200).send({ ok: true })
    })

    fastify.post("/accounts/delete", { preHandler: rateLimitPreHandler(authLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const gameAccountId = requirePositiveInt(body.gameAccountId, "INVALID_ACCOUNT", "无效的存档编号")
        const result = deleteBoundGameAccount({
            webUserId: portalUser.webUserId,
            gameAccountId,
            password: body.password,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.post("/accounts/skip-character-stories", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const gameAccountId = requirePositiveInt(body.gameAccountId, "INVALID_ACCOUNT", "无效的存档编号")
        const result = skipOwnedCharacterStories({
            webUserId: portalUser.webUserId,
            gameAccountId,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.get("/accounts/:gameAccountId/selector-exchange", async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const params = request.params as { gameAccountId?: unknown }
        const gameAccountId = requirePositiveInt(params.gameAccountId, "INVALID_ACCOUNT", "无效的存档编号")
        const result = getSelectorExchangeOptions({
            webUserId: portalUser.webUserId,
            gameAccountId,
        })
        return reply.status(200).send(result)
    })

    fastify.get("/accounts/:gameAccountId/save", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const params = request.params as { gameAccountId?: unknown }
        const gameAccountId = requirePositiveInt(params.gameAccountId, "INVALID_ACCOUNT", "无效的存档编号")
        const result = downloadBoundGameAccountSave({
            webUserId: portalUser.webUserId,
            gameAccountId,
        })
        reply.header("content-disposition", `attachment; filename="${result.filename}"`)
        reply.header("cache-control", "no-store")
        return reply.type(result.contentType).send(result.serialized)
    })

    fastify.post("/accounts/redeem-selector-ticket", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const gameAccountId = requirePositiveInt(body.gameAccountId, "INVALID_ACCOUNT", "无效的存档编号")
        const ticketItemId = requirePositiveInt(body.ticketItemId, "INVALID_TICKET", "无效的自选券类型")
        const characterId = requirePositiveInt(body.characterId, "INVALID_CHARACTER", "无效的角色编号")
        const result = redeemCharacterSelectorTicket({
            webUserId: portalUser.webUserId,
            gameAccountId,
            ticketItemId,
            characterId,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.get("/accounts/:gameAccountId/equipment-selector-exchange", async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const params = request.params as { gameAccountId?: unknown }
        const gameAccountId = requirePositiveInt(params.gameAccountId, "INVALID_ACCOUNT", "无效的存档编号")
        const result = getEquipmentSelectorExchangeOptions({
            webUserId: portalUser.webUserId,
            gameAccountId,
        })
        return reply.status(200).send(result)
    })

    fastify.post("/accounts/redeem-equipment-selector-ticket", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const gameAccountId = requirePositiveInt(body.gameAccountId, "INVALID_ACCOUNT", "无效的存档编号")
        const ticketItemId = requirePositiveInt(body.ticketItemId, "INVALID_TICKET", "无效的自选券类型")
        const equipmentId = requirePositiveInt(body.equipmentId, "INVALID_EQUIPMENT", "无效的装备编号")
        const result = redeemEquipmentSelectorTicket({
            webUserId: portalUser.webUserId,
            gameAccountId,
            ticketItemId,
            equipmentId,
        })
        return reply.status(200).send({ ok: true, ...result })
    })

    fastify.get("/clairvoyance/gacha", async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        return reply.status(200).send(buildShortUpCharacterGachaTimeline())
    })

    fastify.get("/clairvoyance/activity", async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        return reply.status(200).send(buildAdminActivityTimeline())
    })

    fastify.get("/leaderboards", async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        return reply.status(200).send(getPortalLeaderboardCatalog())
    })

    fastify.get("/leaderboards/:section/:questId", async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const params = request.params as { section?: unknown; questId?: unknown }
        const query = (request.query ?? {}) as { limit?: unknown; mode?: unknown }
        const section = requirePositiveInt(params.section, "INVALID_QUEST", "无效的关卡分类")
        const questId = requirePositiveInt(params.questId, "INVALID_QUEST", "无效的关卡编号")
        const mode = parseLeaderboardMode(query.mode)
        const limit = query.limit === undefined
            ? undefined
            : requirePositiveInt(query.limit, "INVALID_LIMIT", "无效的排行榜条数")
        return reply.status(200).send(getPortalLeaderboardDetail({ section, questId, mode, limit }))
    })

    fastify.post("/leaderboards/copy-party", { preHandler: rateLimitPreHandler(bindLimiter) }, async (request, reply) => {
        const portalUser = requirePortalUser(request, reply)
        if (!portalUser) return
        const body = bodyOf(request)
        const gameAccountId = requirePositiveInt(body.gameAccountId, "INVALID_ACCOUNT", "无效的存档编号")
        const section = requirePositiveInt(body.section, "INVALID_QUEST", "无效的关卡分类")
        const questId = requirePositiveInt(body.questId, "INVALID_QUEST", "无效的关卡编号")
        const mode = parseLeaderboardMode(body.mode)
        const sourcePlayerId = requirePositiveInt(body.sourcePlayerId, "INVALID_SOURCE_PLAYER", "无效的榜单玩家")
        const partyCategory = body.partyCategory === undefined
            ? undefined
            : requirePositiveInt(body.partyCategory, "INVALID_PARTY_SLOT", "无效的编队分类")
        const groupId = requirePositiveInt(body.groupId, "INVALID_PARTY_SLOT", "无效的编队分组")
        const slot = requirePositiveInt(body.slot, "INVALID_PARTY_SLOT", "无效的编队槽位")
        const result = copyPortalLeaderboardParty({
            webUserId: portalUser.webUserId,
            gameAccountId,
            section,
            questId,
            mode,
            sourcePlayerId,
            partyCategory,
            groupId,
            slot,
        })
        return reply.status(200).send({ ok: true, ...result })
    })
}

export default portalApiPlugin
