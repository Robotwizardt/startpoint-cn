import crypto from "node:crypto"
import bcrypt from "bcryptjs"
import { getDb } from "../../data/db"
import { getAccountPlayersSync, getAccountSync } from "../../data/domains/account"
import { getPlayerCharacterSync, getPlayerCharactersSync } from "../../data/domains/character"
import { MailType, insertMailSync } from "../../data/domains/mail"
import { getPlayerSync } from "../../data/domains/player"
import { exportPlayerSaveV2Sync } from "../../data/player-save/v2"
import {
    getPlayerSingleQuestProgressSync,
    insertPlayerQuestProgressSync,
    updatePlayerQuestProgressSync,
} from "../../data/domains/quest"
import { getViewerIdSync } from "../../data/domains/session"
import {
    countRecentWebBindCodesForTargetSync,
    countRecentWebBindCodesForUserSync,
    deleteActiveWebBindCodesForUserAndTargetSync,
    getWebBindCodeByIdSync,
    getWebUserAccountByGameAccountIdSync,
    getWebUserByIdSync,
    getWebUserDeviceSync,
    incrementWebBindCodeAttemptsSync,
    insertWebAccountAuditSync,
    insertWebBindCodeSync,
    markWebBindCodeConsumedSync,
    unlinkWebUserAccountSync,
    unlinkWebUserDeviceSync,
    updateWebUserAccountActiveDeviceSync,
    updateWebUserAccountLabelSync,
    updateWebUserDeviceNameSync,
    upsertWebUserAccountSync,
    upsertWebUserDeviceSync,
    type WebBindCodeRow,
} from "../../data/domains/portal"
import { removeAccountFromAdminState, resolvePlayerIdSync } from "../../data/activeAccount"
import { clientSerializeDate } from "../../data/utils/date"
import { givePlayerCharacterSync } from "../character"
import { publishCharacterGrowthOwnerStateBestEffort } from "../character-growth/owner-publication"
import { bumpEconomyGenerationForPlayer } from "../economy-response-cache"
import { getCharacterStoryQuestIds, reconcileActiveMissionFacts } from "../mission"
import { getAwakeFactKeysFromRewardGrants } from "../mission/awake-reward-facts"
import { settleCharacterStoryFactMissions } from "../mission/story-fact-settlement"
import { getQuestFromCategorySync } from "../quest-content"
import { PlayerSaveDownloadTooLargeError, serializePlayerSaveDownload } from "../../routes/web_api/player-save-download"
import { isQuestOutOfPeriodAt } from "../quest/open-period"
import {
    createRewardGrantExecutionPlan,
    executeRewardGrantExecutionPlanAsTransactionOwnerSync,
    type RewardGrantCommand,
} from "../reward-grant"
import { createRewardGrantItemOverflowPolicy } from "../reward-grant-item-overflow"
import { getQuestJoinCharacterIds } from "../story-join-character"
import { QuestCategory, RewardType } from "../types"
import { getRealNowMs, type GameTimeContext, getGameTimeContext } from "../../runtime/time/game-time"
import { getServerTime } from "../../utils"
import { isRoomViewerMember, listActiveRooms } from "../../multi/room/manager"
import { normalizeRealUdid } from "./auth"

export class PortalError extends Error {
    readonly status: number
    readonly code: string

    constructor(status: number, code: string, message: string) {
        super(message)
        this.name = "PortalError"
        this.status = status
        this.code = code
    }
}

const CODE_TTL_MS = 10 * 60 * 1000
const CODE_MAX_ATTEMPTS = 5
const TARGET_COOLDOWN_MS = 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const MAX_CODES_PER_TARGET_HOUR = 5
const MAX_CODES_PER_USER_HOUR = 10

export interface ResolvedGameAccount {
    gameAccountId: number
    playerId: number
    viewerId: number
}

function parsePlayerInputNumber(rawInput: unknown): number | null {
    if (typeof rawInput === "number") {
        return Number.isSafeInteger(rawInput) && rawInput > 0 ? rawInput : null
    }
    if (typeof rawInput !== "string") return null
    const trimmed = rawInput.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function normalizeOptionalName(value: unknown, maxLength = 32): string | null {
    if (typeof value !== "string") return null
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    return trimmed.slice(0, maxLength)
}

function hashBindCode(salt: string, code: string): string {
    return crypto.createHash("sha256").update(`${salt}:${code}`).digest("hex")
}

function timingSafeCodeEquals(expectedHex: string, salt: string, code: string): boolean {
    const expected = Buffer.from(expectedHex, "hex")
    const actual = crypto.createHash("sha256").update(`${salt}:${code}`).digest()
    if (expected.length !== actual.length) return false
    return crypto.timingSafeEqual(expected, actual)
}

export function isAccountInActiveMultiRoom(gameAccountId: number): boolean {
    const viewerId = getViewerIdSync(gameAccountId)
    if (!Number.isSafeInteger(viewerId) || viewerId <= 0) return false
    return listActiveRooms().some((room) => isRoomViewerMember(room, viewerId))
}

export function resolveGameAccountByPlayerInput(rawInput: unknown): ResolvedGameAccount | null {
    const db = getDb()
    const parsed = parsePlayerInputNumber(rawInput)
    if (parsed === null) return null

    // 9-digit viewer token from /tool/signup (sessions.type = 2)
    const tokenString = typeof rawInput === "string" ? rawInput.trim() : String(parsed)
    const sessionRow = db.prepare(`
        SELECT s.account_id AS account_id, a.status AS status
        FROM sessions AS s
        JOIN accounts AS a ON a.id = s.account_id
        WHERE s.token = ? AND s.type = 2
        LIMIT 1
    `).get(tokenString) as { account_id: number; status: string } | undefined
    if (sessionRow && sessionRow.status === "normal") {
        const playerId = resolvePlayerIdSync(sessionRow.account_id)
        if (playerId !== null) {
            return {
                gameAccountId: sessionRow.account_id,
                playerId,
                viewerId: Number(tokenString),
            }
        }
    }

    // Fallback: cn/load.ts sends accountId as user_info.viewer_id
    const accountRow = db.prepare(`
        SELECT id FROM accounts WHERE id = ? AND status = 'normal' LIMIT 1
    `).get(parsed) as { id: number } | undefined
    if (!accountRow) return null
    const playerId = resolvePlayerIdSync(accountRow.id)
    if (playerId === null) return null
    return {
        gameAccountId: accountRow.id,
        playerId,
        viewerId: getViewerIdSync(accountRow.id),
    }
}

export function requestBindCode(input: {
    webUserId: number
    playerInput: unknown
    mode: "account" | "device"
    nowRealMs?: number
    gameTime?: GameTimeContext
}): {
    challengeId: number
    expiresInSeconds: number
    mode: "account" | "device"
    maskedHint: string
} {
    const nowRealMs = input.nowRealMs ?? getRealNowMs()
    const gameTime = input.gameTime ?? getGameTimeContext(nowRealMs)
    if (input.mode !== "account" && input.mode !== "device") {
        throw new PortalError(400, "INVALID_MODE", "不支持的绑定模式")
    }
    const target = resolveGameAccountByPlayerInput(input.playerInput)
    if (!target) {
        throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏账号")
    }

    const db = getDb()
    const bound = getWebUserAccountByGameAccountIdSync(target.gameAccountId)
    if (input.mode === "account") {
        if (bound) {
            if (bound.web_user_id !== input.webUserId) {
                throw new PortalError(409, "ACCOUNT_ALREADY_BOUND", "该账号已绑定其他门户用户")
            }
            throw new PortalError(409, "ACCOUNT_ALREADY_BOUND_TO_YOU", "该账号已绑定到当前门户用户")
        }
    } else {
        if (bound && bound.web_user_id !== input.webUserId) {
            throw new PortalError(409, "ACCOUNT_ALREADY_BOUND", "该账号已绑定其他门户用户")
        }
    }

    let targetDeviceId: number | null = null
    if (input.mode === "device") {
        const latestBinding = db.prepare(`
            SELECT device_id FROM device_bindings
            WHERE account_id = ?
            ORDER BY last_seen DESC
            LIMIT 1
        `).get(target.gameAccountId) as { device_id: number } | undefined
        if (!latestBinding) {
            throw new PortalError(409, "DEVICE_BINDING_NOT_FOUND", "未找到该账号的设备绑定信息")
        }
        targetDeviceId = latestBinding.device_id
        const deviceBound = getWebUserDeviceSync(targetDeviceId)
        if (deviceBound) {
            if (deviceBound.web_user_id !== input.webUserId) {
                throw new PortalError(409, "DEVICE_ALREADY_BOUND", "该设备已绑定其他门户用户")
            }
            throw new PortalError(409, "DEVICE_ALREADY_BOUND_TO_YOU", "该设备已绑定到当前门户用户")
        }
    }

    const targetRecent60s = countRecentWebBindCodesForTargetSync(target.gameAccountId, nowRealMs - TARGET_COOLDOWN_MS)
    const targetRecentHour = countRecentWebBindCodesForTargetSync(target.gameAccountId, nowRealMs - HOUR_MS)
    const userRecentHour = countRecentWebBindCodesForUserSync(input.webUserId, nowRealMs - HOUR_MS)
    if (targetRecent60s >= 1
        || targetRecentHour >= MAX_CODES_PER_TARGET_HOUR
        || userRecentHour >= MAX_CODES_PER_USER_HOUR) {
        throw new PortalError(429, "CODE_RATE_LIMITED", "验证码请求过于频繁，请稍后再试")
    }

    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0")
    const salt = crypto.randomBytes(16).toString("hex")
    const codeHash = hashBindCode(salt, code)
    const expiresAtMs = nowRealMs + CODE_TTL_MS
    const createdAtMs = nowRealMs

    deleteActiveWebBindCodesForUserAndTargetSync(input.webUserId, target.gameAccountId, input.mode)
    const challengeId = insertWebBindCodeSync({
        webUserId: input.webUserId,
        mode: input.mode,
        targetGameAccountId: target.gameAccountId,
        targetDeviceId,
        salt,
        codeHash,
        attempts: 0,
        expiresAtMs,
        consumedAtMs: null,
        createdAtMs,
    })

    const subject = input.mode === "account" ? "账号绑定验证码" : "新设备验证验证码"
    const description = [
        `您的验证码为：${code}`,
        "该验证码 10 分钟内有效，仅可用于本次绑定操作。",
        "请勿将验证码告知他人；如非本人操作，请忽略本邮件。",
        "::item::",
    ].join("\n")
    const rewardLimitTime = new Date(gameTime.virtualNowMs + 24 * 60 * 60 * 1000)
    insertMailSync(target.playerId, {
        reason_id: 999998,
        subject,
        description,
        type: MailType.FREE_MANA,
        type_id: null,
        number: 1,
        receive_time: "0000-00-00 00:00:00",
        create_time: clientSerializeDate(gameTime.virtualNow),
        reward_period_limited: 1,
        reward_limit_time: clientSerializeDate(rewardLimitTime),
    })

    insertWebAccountAuditSync({
        webUserId: input.webUserId,
        gameAccountId: target.gameAccountId,
        deviceId: targetDeviceId,
        action: "bind_code_requested",
        detail: `mode=${input.mode}`,
        createdAt: new Date(nowRealMs).toISOString(),
    })

    return {
        challengeId,
        expiresInSeconds: Math.floor(CODE_TTL_MS / 1000),
        mode: input.mode,
        maskedHint: "验证码已发送至游戏内邮箱",
    }
}

export function confirmBindCode(input: {
    webUserId: number
    challengeId: number
    code: unknown
    label?: unknown
    deviceName?: unknown
    nowRealMs?: number
    nowRealDate?: Date
}): {
    mode: "account" | "device"
    gameAccountId: number
    deviceId: number | null
} {
    const nowRealMs = input.nowRealMs ?? getRealNowMs()
    const nowRealDate = input.nowRealDate ?? new Date(nowRealMs)
    if (!Number.isSafeInteger(input.challengeId) || input.challengeId <= 0) {
        throw new PortalError(400, "INVALID_CHALLENGE", "无效的验证码请求")
    }
    if (typeof input.code !== "string" || !/^\d{6}$/.test(input.code)) {
        throw new PortalError(400, "CODE_INVALID", "验证码格式不正确")
    }

    const existing = getWebBindCodeByIdSync(input.challengeId)
    if (!existing || existing.web_user_id !== input.webUserId) {
        throw new PortalError(400, "CHALLENGE_NOT_FOUND", "验证码请求不存在")
    }
    if (existing.consumed_at_ms !== null) {
        throw new PortalError(409, "CODE_ALREADY_USED", "验证码已使用")
    }
    if (nowRealMs > existing.expires_at_ms) {
        throw new PortalError(400, "CODE_EXPIRED", "验证码已过期，请重新获取")
    }
    if (existing.attempts >= CODE_MAX_ATTEMPTS) {
        throw new PortalError(429, "CODE_TOO_MANY_ATTEMPTS", "验证码尝试次数过多，请重新获取")
    }

    if (!timingSafeCodeEquals(existing.code_hash, existing.salt, input.code)) {
        // Persist the failed attempt even though the request fails.
        incrementWebBindCodeAttemptsSync(existing.id)
        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: existing.target_game_account_id,
            deviceId: existing.target_device_id,
            action: "bind_code_invalid",
            detail: null,
            createdAt: nowRealDate.toISOString(),
        })
        throw new PortalError(400, "CODE_INVALID", "验证码错误")
    }

    const db = getDb()
    const label = normalizeOptionalName(input.label)
    const deviceName = normalizeOptionalName(input.deviceName)
    return db.transaction(() => {
        const row = db.prepare(`
            SELECT * FROM web_bind_codes WHERE id = ? AND web_user_id = ?
        `).get(input.challengeId, input.webUserId) as WebBindCodeRow | undefined
        if (!row) throw new PortalError(400, "CHALLENGE_NOT_FOUND", "验证码请求不存在")
        if (row.consumed_at_ms !== null) throw new PortalError(409, "CODE_ALREADY_USED", "验证码已使用")
        if (nowRealMs > row.expires_at_ms) throw new PortalError(400, "CODE_EXPIRED", "验证码已过期，请重新获取")
        if (row.attempts >= CODE_MAX_ATTEMPTS) {
            throw new PortalError(429, "CODE_TOO_MANY_ATTEMPTS", "验证码尝试次数过多，请重新获取")
        }
        if (!markWebBindCodeConsumedSync(row.id, nowRealMs)) {
            throw new PortalError(409, "CODE_ALREADY_USED", "验证码已使用")
        }

        const targetAccount = getAccountSync(row.target_game_account_id)
        if (!targetAccount) {
            throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏账号")
        }
        const bound = getWebUserAccountByGameAccountIdSync(row.target_game_account_id)
        if (bound && bound.web_user_id !== input.webUserId) {
            throw new PortalError(409, "ACCOUNT_ALREADY_BOUND", "该账号已绑定其他门户用户")
        }

        const linkedAt = nowRealDate.toISOString()
        if (row.mode === "account") {
            if (bound) {
                throw new PortalError(409, "ACCOUNT_ALREADY_BOUND_TO_YOU", "该账号已绑定到当前门户用户")
            }
            const latestBinding = db.prepare(`
                SELECT device_id FROM device_bindings
                WHERE account_id = ?
                ORDER BY last_seen DESC
                LIMIT 1
            `).get(row.target_game_account_id) as { device_id: number } | undefined
            let activeDeviceId: number | null = null
            if (latestBinding) {
                const deviceBound = getWebUserDeviceSync(latestBinding.device_id)
                if (!deviceBound || deviceBound.web_user_id === input.webUserId) {
                    activeDeviceId = latestBinding.device_id
                    upsertWebUserDeviceSync({
                        deviceId: latestBinding.device_id,
                        webUserId: input.webUserId,
                        boundUdid: normalizeRealUdid(targetAccount.takeoverUdid),
                        deviceName: null,
                        lastSeenAt: linkedAt,
                        linkedAt,
                    })
                }
            }
            upsertWebUserAccountSync({
                gameAccountId: row.target_game_account_id,
                webUserId: input.webUserId,
                label,
                activeDeviceId,
                linkedAt,
            })
            insertWebAccountAuditSync({
                webUserId: input.webUserId,
                gameAccountId: row.target_game_account_id,
                deviceId: activeDeviceId,
                action: "bind_account",
                detail: label,
                createdAt: linkedAt,
            })
            return {
                mode: row.mode,
                gameAccountId: row.target_game_account_id,
                deviceId: activeDeviceId,
            }
        }

        if (row.target_device_id === null) {
            throw new PortalError(409, "DEVICE_BINDING_NOT_FOUND", "未找到该账号的设备绑定信息")
        }
        const deviceBound = getWebUserDeviceSync(row.target_device_id)
        if (deviceBound && deviceBound.web_user_id !== input.webUserId) {
            throw new PortalError(409, "DEVICE_ALREADY_BOUND", "该设备已绑定其他门户用户")
        }
        upsertWebUserDeviceSync({
            deviceId: row.target_device_id,
            webUserId: input.webUserId,
            boundUdid: normalizeRealUdid(targetAccount.takeoverUdid),
            deviceName,
            lastSeenAt: linkedAt,
            linkedAt,
        })
        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: row.target_game_account_id,
            deviceId: row.target_device_id,
            action: "bind_device",
            detail: deviceName,
            createdAt: linkedAt,
        })
        return {
            mode: row.mode,
            gameAccountId: row.target_game_account_id,
            deviceId: row.target_device_id,
        }
    })()
}

export function switchDeviceToAccount(input: {
    webUserId: number
    deviceId: number
    gameAccountId: number
    nowRealDate?: Date
}): {
    deviceId: number
    gameAccountId: number
    previousGameAccountId: number | null
} {
    const nowRealDate = input.nowRealDate ?? new Date()
    if (!Number.isSafeInteger(input.deviceId) || input.deviceId <= 0) {
        throw new PortalError(400, "INVALID_DEVICE", "无效的设备")
    }
    if (!Number.isSafeInteger(input.gameAccountId) || input.gameAccountId <= 0) {
        throw new PortalError(400, "INVALID_ACCOUNT", "无效的账号")
    }
    const device = getWebUserDeviceSync(input.deviceId)
    if (!device) throw new PortalError(404, "DEVICE_NOT_FOUND", "设备未绑定到当前门户用户")
    if (device.web_user_id !== input.webUserId) {
        throw new PortalError(403, "DEVICE_FORBIDDEN", "无权操作该设备")
    }
    const ownedAccount = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
    if (!ownedAccount) throw new PortalError(404, "ACCOUNT_NOT_FOUND", "账号未绑定到当前门户用户")
    if (ownedAccount.web_user_id !== input.webUserId) {
        throw new PortalError(403, "ACCOUNT_FORBIDDEN", "无权操作该账号")
    }

    const db = getDb()
    const bindingRow = db.prepare(`
        SELECT account_id, name FROM device_bindings WHERE device_id = ?
    `).get(input.deviceId) as { account_id: number; name: string | null } | undefined
    const previousAccountId = bindingRow?.account_id ?? null

    if (isAccountInActiveMultiRoom(input.gameAccountId)
        || (previousAccountId !== null
            && previousAccountId !== input.gameAccountId
            && isAccountInActiveMultiRoom(previousAccountId))) {
        throw new PortalError(409, "ACTIVE_MULTI_ROOM", "目标或当前存档正在共斗房间中，请先退出房间后再切换")
    }

    const nowIso = nowRealDate.toISOString()
    db.transaction(() => {
        const currentDevice = getWebUserDeviceSync(input.deviceId)
        if (!currentDevice || currentDevice.web_user_id !== input.webUserId) {
            throw new PortalError(404, "DEVICE_NOT_FOUND", "设备未绑定到当前门户用户")
        }
        const currentAccount = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
        if (!currentAccount || currentAccount.web_user_id !== input.webUserId) {
            throw new PortalError(404, "ACCOUNT_NOT_FOUND", "账号未绑定到当前门户用户")
        }
        const currentBinding = db.prepare(`
            SELECT account_id, name FROM device_bindings WHERE device_id = ?
        `).get(input.deviceId) as { account_id: number; name: string | null } | undefined
        const currentPreviousAccountId = currentBinding?.account_id ?? null

        db.prepare(`
            INSERT INTO device_bindings (device_id, account_id, last_seen, name)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(device_id) DO UPDATE SET
                account_id = excluded.account_id,
                last_seen = excluded.last_seen,
                name = COALESCE(device_bindings.name, excluded.name)
        `).run(input.deviceId, input.gameAccountId, nowIso, currentBinding?.name ?? null)

        if (currentPreviousAccountId !== null && currentPreviousAccountId !== input.gameAccountId) {
            const previousBound = getWebUserAccountByGameAccountIdSync(currentPreviousAccountId)
            if (previousBound && previousBound.active_device_id === input.deviceId) {
                db.prepare(`
                    UPDATE web_user_accounts SET active_device_id = NULL
                    WHERE game_account_id = ? AND active_device_id = ?
                `).run(currentPreviousAccountId, input.deviceId)
                db.prepare(`UPDATE accounts SET takeover_udid = NULL WHERE id = ?`)
                    .run(currentPreviousAccountId)
            }
        }

        const activeUpdate = db.prepare(`
            UPDATE web_user_accounts SET active_device_id = ?
            WHERE game_account_id = ? AND web_user_id = ?
        `).run(input.deviceId, input.gameAccountId, input.webUserId)
        if (Number(activeUpdate.changes) === 0) {
            throw new PortalError(404, "ACCOUNT_NOT_FOUND", "账号未绑定到当前门户用户")
        }
        db.prepare(`UPDATE accounts SET takeover_udid = ? WHERE id = ?`)
            .run(currentDevice.bound_udid ?? null, input.gameAccountId)

        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: input.gameAccountId,
            deviceId: input.deviceId,
            action: "switch_account",
            detail: currentPreviousAccountId !== null ? `previous=${currentPreviousAccountId}` : null,
            createdAt: nowIso,
        })
    })()

    const affectedAccounts = new Set<number>([input.gameAccountId])
    if (previousAccountId !== null) affectedAccounts.add(previousAccountId)
    for (const accountId of affectedAccounts) {
        const playerId = resolvePlayerIdSync(accountId)
        if (playerId !== null) bumpEconomyGenerationForPlayer(playerId)
    }

    return {
        deviceId: input.deviceId,
        gameAccountId: input.gameAccountId,
        previousGameAccountId: previousAccountId,
    }
}

export function renameDevice(input: {
    webUserId: number
    deviceId: number
    deviceName: unknown
}): { deviceId: number; deviceName: string | null } {
    const device = getWebUserDeviceSync(input.deviceId)
    if (!device) throw new PortalError(404, "DEVICE_NOT_FOUND", "设备未绑定到当前门户用户")
    if (device.web_user_id !== input.webUserId) {
        throw new PortalError(403, "DEVICE_FORBIDDEN", "无权操作该设备")
    }
    const deviceName = normalizeOptionalName(input.deviceName)
    updateWebUserDeviceNameSync(input.webUserId, input.deviceId, deviceName)
    insertWebAccountAuditSync({
        webUserId: input.webUserId,
        deviceId: input.deviceId,
        action: "rename_device",
        detail: deviceName,
        createdAt: new Date().toISOString(),
    })
    return { deviceId: input.deviceId, deviceName }
}

export function renameAccountLabel(input: {
    webUserId: number
    gameAccountId: number
    label: unknown
}): { gameAccountId: number; label: string | null } {
    const account = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
    if (!account) throw new PortalError(404, "ACCOUNT_NOT_FOUND", "账号未绑定到当前门户用户")
    if (account.web_user_id !== input.webUserId) {
        throw new PortalError(403, "ACCOUNT_FORBIDDEN", "无权操作该账号")
    }
    const label = normalizeOptionalName(input.label)
    updateWebUserAccountLabelSync(input.webUserId, input.gameAccountId, label)
    insertWebAccountAuditSync({
        webUserId: input.webUserId,
        gameAccountId: input.gameAccountId,
        action: "rename_account_label",
        detail: label,
        createdAt: new Date().toISOString(),
    })
    return { gameAccountId: input.gameAccountId, label }
}

export function unbindDevice(input: {
    webUserId: number
    deviceId: number
}): { clearedAccountIds: number[] } {
    const device = getWebUserDeviceSync(input.deviceId)
    if (!device) throw new PortalError(404, "DEVICE_NOT_FOUND", "设备未绑定到当前门户用户")
    if (device.web_user_id !== input.webUserId) {
        throw new PortalError(403, "DEVICE_FORBIDDEN", "无权操作该设备")
    }
    const db = getDb()
    const nowIso = new Date().toISOString()
    const clearedAccountIds = db.transaction(() => {
        const activeRows = db.prepare(`
            SELECT game_account_id FROM web_user_accounts
            WHERE web_user_id = ? AND active_device_id = ?
        `).all(input.webUserId, input.deviceId) as Array<{ game_account_id: number }>
        const ids = activeRows.map((row) => row.game_account_id)
        for (const accountId of ids) {
            db.prepare(`
                UPDATE web_user_accounts SET active_device_id = NULL
                WHERE web_user_id = ? AND game_account_id = ? AND active_device_id = ?
            `).run(input.webUserId, accountId, input.deviceId)
            db.prepare(`UPDATE accounts SET takeover_udid = NULL WHERE id = ?`).run(accountId)
        }
        unlinkWebUserDeviceSync(input.webUserId, input.deviceId)
        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            deviceId: input.deviceId,
            action: "unbind_device",
            detail: ids.length > 0 ? `cleared=${ids.join(",")}` : null,
            createdAt: nowIso,
        })
        return ids
    })()
    return { clearedAccountIds }
}

export function unbindGameAccount(input: {
    webUserId: number
    gameAccountId: number
}): void {
    const account = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
    if (!account) throw new PortalError(404, "ACCOUNT_NOT_FOUND", "账号未绑定到当前门户用户")
    if (account.web_user_id !== input.webUserId) {
        throw new PortalError(403, "ACCOUNT_FORBIDDEN", "无权操作该账号")
    }
    const db = getDb()
    const nowIso = new Date().toISOString()
    db.transaction(() => {
        unlinkWebUserAccountSync(input.webUserId, input.gameAccountId)
        db.prepare(`UPDATE accounts SET takeover_udid = NULL WHERE id = ?`).run(input.gameAccountId)
        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: input.gameAccountId,
            action: "unbind_account",
            detail: null,
            createdAt: nowIso,
        })
    })()
}

export function deleteBoundGameAccount(input: {
    webUserId: number
    gameAccountId: number
    password: unknown
    nowRealDate?: Date
}): { deletedGameAccountId: number; deletedPlayerIds: number[] } {
    const nowRealDate = input.nowRealDate ?? new Date()
    if (!Number.isSafeInteger(input.gameAccountId) || input.gameAccountId <= 0) {
        throw new PortalError(400, "INVALID_ACCOUNT", "无效的存档编号")
    }
    const password = typeof input.password === "string" ? input.password : ""
    if (password.length === 0) {
        throw new PortalError(400, "INVALID_PASSWORD", "请输入当前门户登录密码")
    }
    const user = getWebUserByIdSync(input.webUserId)
    if (!user || user.status !== "active") {
        throw new PortalError(401, "UNAUTHORIZED", "登录已失效，请重新登录")
    }
    if (!bcrypt.compareSync(password, user.password_hash)) {
        throw new PortalError(401, "INVALID_CREDENTIALS", "门户登录密码错误")
    }

    const bound = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
    if (!bound) throw new PortalError(404, "ACCOUNT_NOT_FOUND", "存档未绑定到当前门户用户")
    if (bound.web_user_id !== input.webUserId) {
        throw new PortalError(403, "ACCOUNT_FORBIDDEN", "无权删除该存档")
    }
    if (isAccountInActiveMultiRoom(input.gameAccountId)) {
        throw new PortalError(409, "ACTIVE_MULTI_ROOM", "该存档正在共斗房间中，请先退出房间后再删除")
    }

    const db = getDb()
    const nowIso = nowRealDate.toISOString()
    const deletedPlayerIds = db.transaction(() => {
        const currentBound = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
        if (!currentBound || currentBound.web_user_id !== input.webUserId) {
            throw new PortalError(404, "ACCOUNT_NOT_FOUND", "存档未绑定到当前门户用户")
        }
        const account = db.prepare(`SELECT id, cleanup_policy FROM accounts WHERE id = ?`)
            .get(input.gameAccountId) as { id: number; cleanup_policy: string } | undefined
        if (!account) {
            throw new PortalError(404, "ACCOUNT_NOT_FOUND", "未找到对应的游戏存档")
        }
        const playerIds = getAccountPlayersSync(input.gameAccountId)
        db.prepare(`
            INSERT INTO account_cleanup_audit (
                account_id, reason, cleanup_policy, player_count, deleted_at
            ) VALUES (?, ?, ?, ?, ?)
        `).run(input.gameAccountId, "portal_self_delete", account.cleanup_policy, playerIds.length, nowIso)
        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: input.gameAccountId,
            deviceId: currentBound.active_device_id,
            action: "delete_account",
            detail: `players=${playerIds.length}`,
            createdAt: nowIso,
        })
        // ON DELETE CASCADE cleans players, players_*, sessions, device_bindings,
        // web_user_accounts and web_bind_codes while keeping web_user_devices intact.
        db.prepare(`DELETE FROM accounts WHERE id = ?`).run(input.gameAccountId)
        return playerIds
    })()

    removeAccountFromAdminState(input.gameAccountId, deletedPlayerIds)
    for (const playerId of deletedPlayerIds) {
        bumpEconomyGenerationForPlayer(playerId)
    }
    return {
        deletedGameAccountId: input.gameAccountId,
        deletedPlayerIds,
    }
}

export interface SkipCharacterStoriesResult {
    skippedCount: number
    freeVmoneyGranted: number
    freeManaGranted: number
    expPoolGranted: number
    itemRewardCount: number
}

export function skipOwnedCharacterStories(input: {
    webUserId: number
    gameAccountId: number
    nowRealDate?: Date
}): SkipCharacterStoriesResult {
    const nowRealDate = input.nowRealDate ?? new Date()
    if (!Number.isSafeInteger(input.gameAccountId) || input.gameAccountId <= 0) {
        throw new PortalError(400, "INVALID_ACCOUNT", "无效的存档编号")
    }
    const bound = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
    if (!bound) throw new PortalError(404, "ACCOUNT_NOT_FOUND", "存档未绑定到当前门户用户")
    if (bound.web_user_id !== input.webUserId) {
        throw new PortalError(403, "ACCOUNT_FORBIDDEN", "无权操作该存档")
    }
    if (isAccountInActiveMultiRoom(input.gameAccountId)) {
        throw new PortalError(409, "ACTIVE_MULTI_ROOM", "该存档正在共斗房间中，请先退出房间后再操作")
    }

    const playerId = resolvePlayerIdSync(input.gameAccountId)
    if (playerId === null) {
        throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏存档")
    }

    const virtualNowSec = getServerTime()
    const virtualNowMs = virtualNowSec * 1000
    const evaluationTime = new Date(virtualNowMs)
    const nowIso = nowRealDate.toISOString()

    const result = getDb().transaction((): SkipCharacterStoriesResult => {
        const currentBound = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
        if (!currentBound || currentBound.web_user_id !== input.webUserId) {
            throw new PortalError(404, "ACCOUNT_NOT_FOUND", "存档未绑定到当前门户用户")
        }
        const playerBefore = getPlayerSync(playerId)
        if (playerBefore === null) {
            throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏存档")
        }

        const ownedCharacterIds = Object.keys(getPlayerCharactersSync(playerId))
        const candidateQuestIds = new Set<number>()
        for (const characterId of ownedCharacterIds) {
            for (const questId of getCharacterStoryQuestIds(characterId)) {
                candidateQuestIds.add(questId)
            }
        }

        const orderedQuestIds = [...candidateQuestIds].sort((left, right) => left - right)
        let skippedCount = 0
        let totalBeads = 0
        let totalMana = 0
        let totalExp = 0
        let itemRewardCount = 0
        const otherRewardCommands: RewardGrantCommand[] = []
        const joinCharacterIds = new Set<number>()
        const joinedCharacters: Record<string, unknown>[] = []

        for (const questId of orderedQuestIds) {
            const questData = getQuestFromCategorySync(QuestCategory.CHARACTER, questId)
            if (questData === null || questData.sPlusReward !== undefined) continue
            if (isQuestOutOfPeriodAt(questData, virtualNowMs)) continue

            const progress = getPlayerSingleQuestProgressSync(playerId, QuestCategory.CHARACTER, questId)
            if (progress?.finished === true) continue

            if (questData.clearReward !== undefined) {
                const reward = questData.clearReward as RewardGrantCommand
                if (reward.type === RewardType.BEADS) {
                    totalBeads += reward.count
                } else if (reward.type === RewardType.MANA) {
                    totalMana += reward.count
                } else if (reward.type === RewardType.EXP) {
                    totalExp += reward.count
                } else {
                    if (reward.type === RewardType.ITEM
                        || reward.type === RewardType.ELEMENT
                        || reward.type === RewardType.AETHER) {
                        itemRewardCount += reward.count
                    }
                    otherRewardCommands.push(reward)
                }
            }

            for (const joinCharacterId of getQuestJoinCharacterIds(QuestCategory.CHARACTER, questId)) {
                joinCharacterIds.add(joinCharacterId)
                if (getPlayerCharacterSync(playerId, joinCharacterId) !== null) continue
                const giveResult = givePlayerCharacterSync(playerId, joinCharacterId)
                if (!giveResult?.character) {
                    throw new Error(`Story join character ${joinCharacterId} is missing from character content.`)
                }
                joinedCharacters.push(giveResult.character as Record<string, unknown>)
            }

            if (progress === null) {
                insertPlayerQuestProgressSync(playerId, QuestCategory.CHARACTER, {
                    questId,
                    finished: true,
                    clearRank: 5,
                })
            } else {
                updatePlayerQuestProgressSync(playerId, QuestCategory.CHARACTER, {
                    questId,
                    finished: true,
                    clearRank: 5,
                })
            }
            skippedCount += 1
        }

        if (skippedCount === 0) {
            return {
                skippedCount: 0,
                freeVmoneyGranted: 0,
                freeManaGranted: 0,
                expPoolGranted: 0,
                itemRewardCount: 0,
            }
        }

        const aggregatedCommands: RewardGrantCommand[] = [
            ...(totalBeads > 0 ? [{ type: RewardType.BEADS, count: totalBeads } as RewardGrantCommand] : []),
            ...(totalMana > 0 ? [{ type: RewardType.MANA, count: totalMana } as RewardGrantCommand] : []),
            ...(totalExp > 0 ? [{ type: RewardType.EXP, count: totalExp } as RewardGrantCommand] : []),
            ...otherRewardCommands,
        ]

        let freeVmoneyGranted = 0
        let freeManaGranted = 0
        let expPoolGranted = 0
        let invalidatedFactKeys: ReturnType<typeof getAwakeFactKeysFromRewardGrants> = []

        if (aggregatedCommands.length > 0) {
            const plan = createRewardGrantExecutionPlan(aggregatedCommands)
            const grant = executeRewardGrantExecutionPlanAsTransactionOwnerSync(
                playerId,
                plan,
                {
                    playerId: playerBefore.id,
                    freeMana: playerBefore.freeMana,
                    freeVmoney: playerBefore.freeVmoney,
                    expPool: playerBefore.expPool,
                },
                { itemOverflow: createRewardGrantItemOverflowPolicy(playerId) },
            )
            freeVmoneyGranted = grant.playerAfter.freeVmoney - playerBefore.freeVmoney
            freeManaGranted = grant.playerAfter.freeMana - playerBefore.freeMana
            expPoolGranted = grant.playerAfter.expPool - playerBefore.expPool
            invalidatedFactKeys = getAwakeFactKeysFromRewardGrants(grant)
        }

        settleCharacterStoryFactMissions(playerId, evaluationTime)
        reconcileActiveMissionFacts({ playerId, now: virtualNowMs })
        publishCharacterGrowthOwnerStateBestEffort(
            playerId,
            [...joinCharacterIds],
            [joinedCharacters],
            {
                invalidatedFactKeys: [
                    ...invalidatedFactKeys,
                    { kind: "questProgress" as const, sections: [QuestCategory.CHARACTER] },
                ],
            },
            "portal/skip_character_stories",
            evaluationTime,
        )

        const playerAfter = getPlayerSync(playerId)
        if (playerAfter !== null) {
            freeVmoneyGranted = playerAfter.freeVmoney - playerBefore.freeVmoney
            freeManaGranted = playerAfter.freeMana - playerBefore.freeMana
            expPoolGranted = playerAfter.expPool - playerBefore.expPool
        }

        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: input.gameAccountId,
            deviceId: currentBound.active_device_id,
            action: "skip_character_stories",
            detail: `skipped=${skippedCount};beads=${freeVmoneyGranted};mana=${freeManaGranted};exp=${expPoolGranted};items=${itemRewardCount}`,
            createdAt: nowIso,
        })

        return {
            skippedCount,
            freeVmoneyGranted,
            freeManaGranted,
            expPoolGranted,
            itemRewardCount,
        }
    })()

    if (result.skippedCount > 0) {
        bumpEconomyGenerationForPlayer(playerId)
    }
    return result
}

export interface BoundGameAccountSaveDownload {
    gameAccountId: number
    playerId: number
    filename: string
    contentType: string
    serialized: string
    byteLength: number
}

function formatPortalSaveTimestamp(date: Date): string {
    return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
}

export function downloadBoundGameAccountSave(input: {
    webUserId: number
    gameAccountId: number
    nowRealDate?: Date
}): BoundGameAccountSaveDownload {
    if (!Number.isSafeInteger(input.gameAccountId) || input.gameAccountId <= 0) {
        throw new PortalError(400, "INVALID_ACCOUNT", "无效的存档编号")
    }
    const bound = getWebUserAccountByGameAccountIdSync(input.gameAccountId)
    if (!bound) {
        throw new PortalError(404, "ACCOUNT_NOT_FOUND", "存档未绑定到当前门户用户")
    }
    if (bound.web_user_id !== input.webUserId) {
        throw new PortalError(403, "ACCOUNT_FORBIDDEN", "无权下载该存档")
    }
    const playerId = resolvePlayerIdSync(input.gameAccountId)
    if (playerId === null || getPlayerSync(playerId) === null) {
        throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏存档")
    }

    let serialized: string
    try {
        serialized = serializePlayerSaveDownload(exportPlayerSaveV2Sync(playerId))
    } catch (error) {
        if (error instanceof PlayerSaveDownloadTooLargeError) {
            throw new PortalError(413, "SAVE_TOO_LARGE", "存档超过 64 MiB，暂时无法下载")
        }
        throw error
    }

    const nowRealDate = input.nowRealDate ?? new Date(getRealNowMs())
    const byteLength = Buffer.byteLength(serialized, "utf8")
    const stamp = formatPortalSaveTimestamp(nowRealDate)
    const filename = `save_${input.gameAccountId}_${playerId}_${stamp}.json`
    insertWebAccountAuditSync({
        webUserId: input.webUserId,
        gameAccountId: input.gameAccountId,
        deviceId: bound.active_device_id,
        action: "download_save",
        detail: `player=${playerId};bytes=${byteLength}`,
        createdAt: nowRealDate.toISOString(),
    })

    return {
        gameAccountId: input.gameAccountId,
        playerId,
        filename,
        contentType: "application/json; charset=utf-8",
        serialized,
        byteLength,
    }
}
