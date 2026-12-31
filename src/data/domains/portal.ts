import { getDb } from "../db"
import { getPlayerItemsByIdsSync } from "./item"
import { getPlayerSync } from "./player"
import { getViewerIdSync } from "./session"
import { resolvePlayerIdSync } from "../activeAccount"
import { getRankDegree } from "../../lib/stamina"
import { isRoomViewerMember, listActiveRooms } from "../../multi/room/manager"

/** 玩家门户可消耗的角色自选券白名单（CN 1.4.54） */
export const PORTAL_CHARACTER_SELECTOR_TICKET_IDS: readonly number[] = Object.freeze([
    999002, // 特别角色自选券
    999010, // 新手限定角色自选券
    999009, // 【赠礼】角色交换券
    990007, // 新手冲刺自选券
])

/** 玩家门户可消耗的装备自选券白名单（CN 1.4.54） */
export const PORTAL_EQUIPMENT_SELECTOR_TICKET_IDS: readonly number[] = Object.freeze([
    999006, // 特殊装备道具交换券
    999011, // 新手限定装备自选券
])

export interface WebUserRow {
    id: number
    username: string
    password_hash: string
    status: string
    created_at: string
    last_login_at: string | null
}

export interface WebUserSessionRow {
    token_hash: string
    web_user_id: number
    created_at_ms: number
    expires_at_ms: number
}

export interface WebUserAccountRow {
    game_account_id: number
    web_user_id: number
    label: string | null
    active_device_id: number | null
    linked_at: string
}

export interface WebUserDeviceRow {
    device_id: number
    web_user_id: number
    bound_udid: string | null
    device_name: string | null
    last_seen_at: string
    linked_at: string
}

export interface WebBindCodeRow {
    id: number
    web_user_id: number
    mode: "account" | "device"
    target_game_account_id: number
    target_device_id: number | null
    salt: string
    code_hash: string
    attempts: number
    expires_at_ms: number
    consumed_at_ms: number | null
    created_at_ms: number
}

export interface WebBoundAccountInfo {
    webUserId: number
    gameAccountId: number
    activeDeviceId: number | null
    label: string | null
}

export interface WebUserOverviewAccount {
    gameAccountId: number
    playerId: number | null
    name: string | null
    rankPoint: number
    rank: number
    leaderCharacterId: number
    lastLoginTime: Date | null
    viewerId: number
    activeDeviceId: number | null
    label: string | null
    isInActiveRoom: boolean
    selectorTicketCount: number
    equipmentSelectorTicketCount: number
}

export interface WebUserOverviewDevice {
    deviceId: number
    deviceName: string | null
    lastSeenAt: string
    linkedAt: string
    currentGameAccountId: number | null
    hasBoundUdid: boolean
    isCurrentActiveForBoundAccount: boolean
}

// === web_users ===

export function createWebUserSync(input: {
    username: string
    passwordHash: string
    status?: string
    createdAt?: string
}): WebUserRow {
    const db = getDb()
    const createdAt = input.createdAt ?? new Date().toISOString()
    const result = db.prepare(`
        INSERT INTO web_users (username, password_hash, status, created_at)
        VALUES (?, ?, ?, ?)
    `).run(input.username, input.passwordHash, input.status ?? "active", createdAt)
    const id = Number(result.lastInsertRowid)
    return getWebUserByIdSync(id) as WebUserRow
}

export function getWebUserByIdSync(id: number): WebUserRow | null {
    const row = getDb().prepare("SELECT * FROM web_users WHERE id = ?").get(id) as WebUserRow | undefined
    return row ?? null
}

export function getWebUserByUsernameSync(username: string): WebUserRow | null {
    const normalized = username.trim().toLowerCase()
    const row = getDb().prepare("SELECT * FROM web_users WHERE username = ?").get(normalized) as WebUserRow | undefined
    return row ?? null
}

export function updateWebUserLastLoginSync(id: number, lastLoginAt: string): void {
    getDb().prepare("UPDATE web_users SET last_login_at = ? WHERE id = ?").run(lastLoginAt, id)
}

// === web_user_sessions ===

export function insertWebUserSessionSync(input: {
    tokenHash: string
    webUserId: number
    createdAtMs: number
    expiresAtMs: number
}): void {
    getDb().prepare(`
        INSERT INTO web_user_sessions (token_hash, web_user_id, created_at_ms, expires_at_ms)
        VALUES (?, ?, ?, ?)
    `).run(input.tokenHash, input.webUserId, input.createdAtMs, input.expiresAtMs)
}

export function getValidWebUserSessionByTokenHashSync(tokenHash: string, nowMs: number): WebUserSessionRow | null {
    const db = getDb()
    db.prepare("DELETE FROM web_user_sessions WHERE expires_at_ms <= ?").run(nowMs)
    const row = db.prepare(`
        SELECT * FROM web_user_sessions
        WHERE token_hash = ? AND expires_at_ms > ?
        LIMIT 1
    `).get(tokenHash, nowMs) as WebUserSessionRow | undefined
    return row ?? null
}

export function deleteWebUserSessionByTokenHashSync(tokenHash: string): void {
    getDb().prepare("DELETE FROM web_user_sessions WHERE token_hash = ?").run(tokenHash)
}

export function deleteAllWebUserSessionsForUserSync(webUserId: number): void {
    getDb().prepare("DELETE FROM web_user_sessions WHERE web_user_id = ?").run(webUserId)
}

// === web_user_accounts ===

export function getWebUserAccountByGameAccountIdSync(gameAccountId: number): WebUserAccountRow | null {
    const row = getDb().prepare(`
        SELECT * FROM web_user_accounts WHERE game_account_id = ?
    `).get(gameAccountId) as WebUserAccountRow | undefined
    return row ?? null
}

export function listWebUserAccountsByUserIdSync(webUserId: number): WebUserAccountRow[] {
    return getDb().prepare(`
        SELECT * FROM web_user_accounts WHERE web_user_id = ? ORDER BY linked_at ASC, game_account_id ASC
    `).all(webUserId) as WebUserAccountRow[]
}

export function upsertWebUserAccountSync(input: {
    gameAccountId: number
    webUserId: number
    label?: string | null
    activeDeviceId?: number | null
    linkedAt?: string
}): void {
    const linkedAt = input.linkedAt ?? new Date().toISOString()
    getDb().prepare(`
        INSERT INTO web_user_accounts (game_account_id, web_user_id, label, active_device_id, linked_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(game_account_id) DO UPDATE SET
            web_user_id = excluded.web_user_id,
            label = COALESCE(excluded.label, web_user_accounts.label),
            active_device_id = excluded.active_device_id,
            linked_at = excluded.linked_at
    `).run(
        input.gameAccountId,
        input.webUserId,
        input.label ?? null,
        input.activeDeviceId ?? null,
        linkedAt,
    )
}

export function updateWebUserAccountLabelSync(webUserId: number, gameAccountId: number, label: string | null): boolean {
    const result = getDb().prepare(`
        UPDATE web_user_accounts SET label = ?
        WHERE web_user_id = ? AND game_account_id = ?
    `).run(label, webUserId, gameAccountId)
    return Number(result.changes) > 0
}

export function updateWebUserAccountActiveDeviceSync(webUserId: number, gameAccountId: number, activeDeviceId: number | null): boolean {
    const result = getDb().prepare(`
        UPDATE web_user_accounts SET active_device_id = ?
        WHERE web_user_id = ? AND game_account_id = ?
    `).run(activeDeviceId, webUserId, gameAccountId)
    return Number(result.changes) > 0
}

export function unlinkWebUserAccountSync(webUserId: number, gameAccountId: number): boolean {
    const result = getDb().prepare(`
        DELETE FROM web_user_accounts WHERE web_user_id = ? AND game_account_id = ?
    `).run(webUserId, gameAccountId)
    return Number(result.changes) > 0
}

// === web_user_devices ===

export function getWebUserDeviceSync(deviceId: number): WebUserDeviceRow | null {
    const row = getDb().prepare(`
        SELECT * FROM web_user_devices WHERE device_id = ?
    `).get(deviceId) as WebUserDeviceRow | undefined
    return row ?? null
}

export const getWebUserDeviceByDeviceIdSync = getWebUserDeviceSync

export function listWebUserDevicesByUserIdSync(webUserId: number): WebUserDeviceRow[] {
    return getDb().prepare(`
        SELECT * FROM web_user_devices WHERE web_user_id = ? ORDER BY linked_at ASC, device_id ASC
    `).all(webUserId) as WebUserDeviceRow[]
}

export function upsertWebUserDeviceSync(input: {
    deviceId: number
    webUserId: number
    boundUdid?: string | null
    deviceName?: string | null
    lastSeenAt?: string
    linkedAt?: string
}): void {
    const nowIso = new Date().toISOString()
    const lastSeenAt = input.lastSeenAt ?? nowIso
    const linkedAt = input.linkedAt ?? nowIso
    getDb().prepare(`
        INSERT INTO web_user_devices (device_id, web_user_id, bound_udid, device_name, last_seen_at, linked_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
            web_user_id = excluded.web_user_id,
            bound_udid = COALESCE(excluded.bound_udid, web_user_devices.bound_udid),
            device_name = COALESCE(excluded.device_name, web_user_devices.device_name),
            last_seen_at = excluded.last_seen_at
    `).run(
        input.deviceId,
        input.webUserId,
        input.boundUdid ?? null,
        input.deviceName ?? null,
        lastSeenAt,
        linkedAt,
    )
}

export function updateWebUserDeviceNameSync(webUserId: number, deviceId: number, deviceName: string | null): boolean {
    const result = getDb().prepare(`
        UPDATE web_user_devices SET device_name = ?
        WHERE web_user_id = ? AND device_id = ?
    `).run(deviceName, webUserId, deviceId)
    return Number(result.changes) > 0
}

export function updateWebUserDeviceSeenAndUdidSync(
    webUserId: number,
    deviceId: number,
    lastSeenAt: string,
    boundUdid: string | null,
): boolean {
    const result = getDb().prepare(`
        UPDATE web_user_devices
        SET last_seen_at = ?, bound_udid = COALESCE(?, bound_udid)
        WHERE web_user_id = ? AND device_id = ?
    `).run(lastSeenAt, boundUdid, webUserId, deviceId)
    return Number(result.changes) > 0
}

export function unlinkWebUserDeviceSync(webUserId: number, deviceId: number): boolean {
    const result = getDb().prepare(`
        DELETE FROM web_user_devices WHERE web_user_id = ? AND device_id = ?
    `).run(webUserId, deviceId)
    return Number(result.changes) > 0
}

// === web_bind_codes ===

export function insertWebBindCodeSync(input: {
    webUserId: number
    mode: "account" | "device"
    targetGameAccountId: number
    targetDeviceId?: number | null
    salt: string
    codeHash: string
    attempts?: number
    expiresAtMs: number
    consumedAtMs?: number | null
    createdAtMs: number
}): number {
    const result = getDb().prepare(`
        INSERT INTO web_bind_codes (
            web_user_id, mode, target_game_account_id, target_device_id,
            salt, code_hash, attempts, expires_at_ms, consumed_at_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        input.webUserId,
        input.mode,
        input.targetGameAccountId,
        input.targetDeviceId ?? null,
        input.salt,
        input.codeHash,
        input.attempts ?? 0,
        input.expiresAtMs,
        input.consumedAtMs ?? null,
        input.createdAtMs,
    )
    return Number(result.lastInsertRowid)
}

export function getWebBindCodeByIdSync(id: number): WebBindCodeRow | null {
    const row = getDb().prepare("SELECT * FROM web_bind_codes WHERE id = ?").get(id) as WebBindCodeRow | undefined
    return row ?? null
}

export function getLatestActiveWebBindCodeForUserAndTargetSync(
    webUserId: number,
    targetGameAccountId: number,
    mode: "account" | "device",
): WebBindCodeRow | null {
    const row = getDb().prepare(`
        SELECT * FROM web_bind_codes
        WHERE web_user_id = ? AND target_game_account_id = ? AND mode = ? AND consumed_at_ms IS NULL
        ORDER BY id DESC LIMIT 1
    `).get(webUserId, targetGameAccountId, mode) as WebBindCodeRow | undefined
    return row ?? null
}

export function incrementWebBindCodeAttemptsSync(id: number): void {
    getDb().prepare("UPDATE web_bind_codes SET attempts = attempts + 1 WHERE id = ?").run(id)
}

export function markWebBindCodeConsumedSync(id: number, consumedAtMs: number): boolean {
    const result = getDb().prepare(`
        UPDATE web_bind_codes SET consumed_at_ms = ?
        WHERE id = ? AND consumed_at_ms IS NULL
    `).run(consumedAtMs, id)
    return Number(result.changes) > 0
}

export function deleteActiveWebBindCodesForUserAndTargetSync(
    webUserId: number,
    targetGameAccountId: number,
    mode: "account" | "device",
): void {
    getDb().prepare(`
        DELETE FROM web_bind_codes
        WHERE web_user_id = ? AND target_game_account_id = ? AND mode = ? AND consumed_at_ms IS NULL
    `).run(webUserId, targetGameAccountId, mode)
}

export function countRecentWebBindCodesForTargetSync(targetGameAccountId: number, sinceMs: number): number {
    const row = getDb().prepare(`
        SELECT COUNT(*) AS count FROM web_bind_codes
        WHERE target_game_account_id = ? AND created_at_ms >= ?
    `).get(targetGameAccountId, sinceMs) as { count: number }
    return Number(row.count)
}

export function countRecentWebBindCodesForUserSync(webUserId: number, sinceMs: number): number {
    const row = getDb().prepare(`
        SELECT COUNT(*) AS count FROM web_bind_codes
        WHERE web_user_id = ? AND created_at_ms >= ?
    `).get(webUserId, sinceMs) as { count: number }
    return Number(row.count)
}

// === web_account_audit ===

export function insertWebAccountAuditSync(input: {
    webUserId?: number | null
    gameAccountId?: number | null
    deviceId?: number | null
    action: string
    detail?: string | null
    createdAt?: string
}): void {
    getDb().prepare(`
        INSERT INTO web_account_audit (web_user_id, game_account_id, device_id, action, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(
        input.webUserId ?? null,
        input.gameAccountId ?? null,
        input.deviceId ?? null,
        input.action,
        input.detail ?? null,
        input.createdAt ?? new Date().toISOString(),
    )
}

// === helpers ===

export function isGameAccountWebBoundSync(gameAccountId: number): boolean {
    const row = getDb().prepare(`
        SELECT 1 AS bound FROM web_user_accounts WHERE game_account_id = ? LIMIT 1
    `).get(gameAccountId) as { bound: number } | undefined
    return row !== undefined
}

export function getWebBoundAccountInfoSync(gameAccountId: number): WebBoundAccountInfo | null {
    const row = getDb().prepare(`
        SELECT game_account_id, web_user_id, active_device_id, label
        FROM web_user_accounts WHERE game_account_id = ?
    `).get(gameAccountId) as {
        game_account_id: number
        web_user_id: number
        active_device_id: number | null
        label: string | null
    } | undefined
    if (!row) return null
    return {
        webUserId: row.web_user_id,
        gameAccountId: row.game_account_id,
        activeDeviceId: row.active_device_id,
        label: row.label,
    }
}

export function listWebUserOverviewSync(webUserId: number): {
    accounts: WebUserOverviewAccount[]
    devices: WebUserOverviewDevice[]
} {
    const db = getDb()
    const activeRooms = listActiveRooms()
    const accountRows = listWebUserAccountsByUserIdSync(webUserId)
    const accounts: WebUserOverviewAccount[] = accountRows.map((row) => {
        const playerId = resolvePlayerIdSync(row.game_account_id)
        const player = playerId !== null ? getPlayerSync(playerId) : null
        const viewerId = getViewerIdSync(row.game_account_id)
        const isInActiveRoom = viewerId > 0
            && activeRooms.some((room) => isRoomViewerMember(room, viewerId))
        const ticketBalances = playerId !== null
            ? getPlayerItemsByIdsSync(playerId, PORTAL_CHARACTER_SELECTOR_TICKET_IDS)
            : {}
        let selectorTicketCount = 0
        for (const ticketId of PORTAL_CHARACTER_SELECTOR_TICKET_IDS) {
            const amount = ticketBalances[String(ticketId)] ?? 0
            if (amount > 0) selectorTicketCount += amount
        }
        const equipmentTicketBalances = playerId !== null
            ? getPlayerItemsByIdsSync(playerId, PORTAL_EQUIPMENT_SELECTOR_TICKET_IDS)
            : {}
        let equipmentSelectorTicketCount = 0
        for (const ticketId of PORTAL_EQUIPMENT_SELECTOR_TICKET_IDS) {
            const amount = equipmentTicketBalances[String(ticketId)] ?? 0
            if (amount > 0) equipmentSelectorTicketCount += amount
        }
        return {
            gameAccountId: row.game_account_id,
            playerId,
            name: player?.name ?? null,
            rankPoint: player?.rankPoint ?? 0,
            rank: getRankDegree(player?.rankPoint ?? 0),
            leaderCharacterId: player?.leaderCharacterId ?? 0,
            lastLoginTime: player?.lastLoginTime ?? null,
            viewerId,
            activeDeviceId: row.active_device_id,
            label: row.label ?? null,
            isInActiveRoom,
            selectorTicketCount,
            equipmentSelectorTicketCount,
        }
    })
    const deviceRows = listWebUserDevicesByUserIdSync(webUserId)
    const devices: WebUserOverviewDevice[] = deviceRows.map((row) => {
        const binding = db.prepare(`
            SELECT account_id FROM device_bindings WHERE device_id = ?
        `).get(row.device_id) as { account_id: number } | undefined
        const currentGameAccountId = binding?.account_id ?? null
        const activeAccount = currentGameAccountId !== null
            ? db.prepare(`
                SELECT active_device_id FROM web_user_accounts
                WHERE game_account_id = ? AND web_user_id = ?
            `).get(currentGameAccountId, webUserId) as { active_device_id: number | null } | undefined
            : undefined
        return {
            deviceId: row.device_id,
            deviceName: row.device_name ?? null,
            lastSeenAt: row.last_seen_at,
            linkedAt: row.linked_at,
            currentGameAccountId,
            hasBoundUdid: typeof row.bound_udid === "string" && row.bound_udid.length > 0,
            isCurrentActiveForBoundAccount: activeAccount?.active_device_id === row.device_id,
        }
    })
    return { accounts, devices }
}
