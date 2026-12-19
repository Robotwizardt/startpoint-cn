import { getAllAccountsSync, getAccountPlayersSync, getAccountSync } from "../data/domains/account"
import { insertMailSync } from "../data/domains/mail"
import { getPlayerSync } from "../data/domains/player"
import { clientSerializeDate } from "../data/utils/date"
import { getCurrencyCapacityPolicySync } from "./config-content"
import { getEquipmentIdsSync } from "./equipment-content"
import { getItemIdsSync } from "./item-content"
import { isValidCharacterId } from "../routes/web_api/validation"
import {
    ADMIN_MAIL_MAX_INT,
    parseAdminMailInteger,
    validateMailAttachment,
    type ValidationResult,
} from "./admin-mail-rules"
import { getGameTimeContext } from "../runtime/time/game-time"
import {
    findItemInventoryPolicy,
    getItemInventoryPolicyCatalog,
} from "./inventory/item-inventory-policy"

export const VALID_ADMIN_MAIL_TYPES: ReadonlySet<number> = new Set([1, 3, 4, 5, 6, 7, 8, 9, 10])
export const DEFAULT_MAIL_EXPIRATION_DAYS = 31
export const MAX_MAIL_EXPIRATION_DAYS = 3650

export interface AdminMailContent {
    readonly mailType: number
    readonly typeId: number | null
    readonly count: number
    readonly subject: string | null
    readonly description: string | null
    readonly expirationDays: number
}

export interface AdminMailTarget {
    readonly playerIds: readonly number[]
    readonly label: string
}

export interface AdminMailContentBody {
    readonly type?: unknown
    readonly type_id?: unknown
    readonly number?: unknown
    readonly subject?: unknown
    readonly description?: unknown
    readonly expirationDays?: unknown
}

export function parseAdminMailContent(body: AdminMailContentBody): ValidationResult<AdminMailContent> {
    const parsedMailType = parseAdminMailInteger(body.type, "附件类型", {
        min: 1,
        max: ADMIN_MAIL_MAX_INT,
    })
    if (!parsedMailType.ok || parsedMailType.value === null) {
        return { ok: false, error: parsedMailType.ok ? "附件类型无效" : parsedMailType.error }
    }
    const mailType = parsedMailType.value
    if (!VALID_ADMIN_MAIL_TYPES.has(mailType)) {
        return { ok: false, error: `无效的附件类型：${mailType}` }
    }

    const parsedTypeId = parseAdminMailInteger(body.type_id, "附件 ID", {
        min: 1,
        max: ADMIN_MAIL_MAX_INT,
        allowNull: true,
    })
    if (!parsedTypeId.ok) return { ok: false, error: parsedTypeId.error }
    const typeId = parsedTypeId.value

    if (typeId !== null) {
        if (mailType === 5 && !isValidCharacterId(typeId)) {
            return { ok: false, error: `角色 ID ${typeId} 不存在于 CDN 数据中` }
        }
        if (mailType === 1 && !getItemIdsSync().includes(typeId)) {
            return { ok: false, error: `道具 ID ${typeId} 不存在于 CDN 数据中` }
        }
        if (mailType === 6 && !getEquipmentIdsSync().includes(typeId)) {
            return { ok: false, error: `装备 ID ${typeId} 不存在于 CDN 数据中` }
        }
    }

    const parsedCount = parseAdminMailInteger(body.number || "1", "数量", {
        min: 1,
        max: ADMIN_MAIL_MAX_INT,
    })
    if (!parsedCount.ok || parsedCount.value === null) {
        return { ok: false, error: parsedCount.ok ? "数量无效" : parsedCount.error }
    }
    const count = parsedCount.value

    const parsedExpirationDays = parseAdminMailInteger(
        body.expirationDays === undefined
            ? String(DEFAULT_MAIL_EXPIRATION_DAYS)
            : String(body.expirationDays),
        "有效天数",
        { min: 1, max: MAX_MAIL_EXPIRATION_DAYS },
    )
    if (!parsedExpirationDays.ok || parsedExpirationDays.value === null) {
        return { ok: false, error: parsedExpirationDays.ok ? "有效天数无效" : parsedExpirationDays.error }
    }
    const expirationDays = parsedExpirationDays.value

    const subject = typeof body.subject === "string" && body.subject.trim()
        ? body.subject.trim()
        : null
    const description = typeof body.description === "string" && body.description.trim()
        ? body.description.trim()
        : null

    const itemMaxCount = mailType === 1 && typeId !== null
        ? findItemInventoryPolicy(getItemInventoryPolicyCatalog(), typeId)?.maxCount
        : undefined
    const attachmentValidation = validateMailAttachment({
        mailType,
        typeId,
        count,
        itemMaxCount,
        freeVmoneyMax: mailType === 4 ? getCurrencyCapacityPolicySync().maxVmoney : undefined,
    })
    if (!attachmentValidation.ok) return { ok: false, error: attachmentValidation.error }
    if (subject !== null && subject.length > 64) {
        return { ok: false, error: "标题过长（最多 64 字符）" }
    }
    if (description !== null && description.length > 512) {
        return { ok: false, error: "正文过长（最多 512 字符）" }
    }

    return {
        ok: true,
        value: { mailType, typeId, count, subject, description, expirationDays },
    }
}

export function resolveAdminMailTargets(input: {
    readonly playerId?: unknown
    readonly accountId?: unknown
}): ValidationResult<AdminMailTarget> {
    const rawPlayerId = typeof input.playerId === "string"
        ? input.playerId.trim()
        : input.playerId == null ? "" : String(input.playerId).trim()
    const rawAccountId = typeof input.accountId === "string"
        ? input.accountId.trim()
        : input.accountId == null ? "" : String(input.accountId).trim()

    if (rawPlayerId) {
        const pid = parseInt(rawPlayerId)
        if (isNaN(pid) || pid < 1) return { ok: false, error: "存档 ID 无效" }
        const player = getPlayerSync(pid)
        if (!player) return { ok: false, error: `存档 ${pid} 不存在` }
        return { ok: true, value: { playerIds: [pid], label: `存档 #${pid}（${player.name}）` } }
    }
    if (rawAccountId) {
        const aid = parseInt(rawAccountId)
        if (isNaN(aid) || aid < 1) return { ok: false, error: "账号 ID 无效" }
        if (!getAccountSync(aid)) return { ok: false, error: `账号 ${aid} 不存在` }
        return {
            ok: true,
            value: { playerIds: getAccountPlayersSync(aid), label: `账号 #${aid}` },
        }
    }
    return {
        ok: true,
        value: {
            playerIds: getAllAccountsSync().flatMap(account => getAccountPlayersSync(account.id)),
            label: "全体",
        },
    }
}

export interface AdminMailInsertResult {
    readonly sent: number
    readonly timestamp: string
    readonly rewardLimitTime: string
    readonly reasonId: number
}

export function insertAdminMailForPlayers(
    playerIds: readonly number[],
    content: AdminMailContent,
    time = getGameTimeContext(),
): AdminMailInsertResult {
    const timestamp = clientSerializeDate(time.virtualNow)
    const rewardLimitTime = clientSerializeDate(new Date(
        time.virtualNowMs + content.expirationDays * 24 * 60 * 60 * 1000,
    ))
    // CN 客户端 MailReasonLogic：reason_id 不在 ReasonTable 且 subject+description
    // 均有值时按自定义文案渲染。官方 DummyMailRepository 以 999998 标记此类邮件
    //（CDN reason.json 不含 999998，含 999999 兜底）。无自定义文案时保持 0。
    const reasonId = content.subject !== null && content.description !== null ? 999998 : 0
    let sent = 0
    for (const playerId of playerIds) {
        try {
            insertMailSync(playerId, {
                reason_id: reasonId,
                subject: content.subject,
                description: content.description,
                type: content.mailType,
                type_id: content.typeId,
                number: content.count,
                receive_time: "0000-00-00 00:00:00",
                create_time: timestamp,
                reward_period_limited: 1,
                reward_limit_time: rewardLimitTime,
            })
            sent++
        } catch {
            // skip invalid players
        }
    }
    return { sent, timestamp, rewardLimitTime, reasonId }
}
