import { getDb } from "../../data/db"
import { resolvePlayerIdSync } from "../../data/activeAccount"
import { getPlayerEquipmentListSync } from "../../data/domains/equipment"
import { getPlayerItemSync, getPlayerItemsByIdsSync } from "../../data/domains/item"
import { getPlayerSync } from "../../data/domains/player"
import {
    PORTAL_EQUIPMENT_SELECTOR_TICKET_IDS,
    getWebUserAccountByGameAccountIdSync,
    insertWebAccountAuditSync,
} from "../../data/domains/portal"
import {
    getContentSnapshot,
    type ReadonlyContentRepository,
} from "../../content/runtime/content-snapshot"
import { getGameTimeContext, getRealNowMs } from "../../runtime/time/game-time"
import { bumpEconomyGenerationForPlayer } from "../economy-response-cache"
import { getEquipmentContentCatalog } from "../equipment-content"
import {
    withDeferredInventoryBatchContextWithinTransactionSync,
    type InventoryBatchContext,
} from "../inventory"
import { getItemLookupSync } from "../item-content"
import { reconcileActiveMissionFacts } from "../mission"
import {
    createRewardGrantExecutionPlan,
    snapshotRewardGrantExecutionResultForPlan,
    withRewardGrantExecutionPlanAsTransactionOwnerWithInventorySync,
    type RewardGrantExecutionResult,
} from "../reward-grant"
import { createRewardGrantItemOverflowPolicy } from "../reward-grant-item-overflow"
import {
    getSpecialExchangeCampaignTable,
    getSpecialExchangeEquipmentLineups,
} from "../special-exchange/catalog"
import { RewardType } from "../types/rewards"
import { PortalError, isAccountInActiveMultiRoom } from "./service"

const PORTAL_EQUIPMENT_SELECTOR_TICKET_ID_SET = new Set<number>(PORTAL_EQUIPMENT_SELECTOR_TICKET_IDS)

const EQUIPMENT_CATEGORY_ORDER: Readonly<Record<string, number>> = Object.freeze({
    剑: 1,
    枪: 2,
    斧: 3,
    弓: 4,
    铳: 5,
    拳: 6,
    杖: 7,
    书: 8,
    盾: 9,
})

export interface PortalSelectableEquipmentEntry {
    readonly id: number
    readonly name: string
    readonly rarity: number
    readonly category: string
}

interface PortalSelectableEquipmentCatalog {
    readonly list: readonly PortalSelectableEquipmentEntry[]
    readonly byId: ReadonlyMap<number, PortalSelectableEquipmentEntry>
}

export interface PortalEquipmentSelectorTicketBalance {
    readonly itemId: number
    readonly name: string
    readonly count: number
}

export interface PortalEquipmentSelectorOption extends PortalSelectableEquipmentEntry {
    readonly owned: boolean
}

export interface PortalEquipmentSelectorExchangeOptions {
    readonly gameAccountId: number
    readonly playerId: number
    readonly isInActiveRoom: boolean
    readonly tickets: readonly PortalEquipmentSelectorTicketBalance[]
    readonly equipments: readonly PortalEquipmentSelectorOption[]
}

export interface PortalRedeemEquipmentSelectorTicketResult {
    readonly gameAccountId: number
    readonly ticketItemId: number
    readonly ticketName: string
    readonly ticketCountAfter: number
    readonly equipment: {
        readonly id: number
        readonly name: string
        readonly rarity: number
        readonly category: string
    }
    readonly stackAfter: number
}

const catalogByRepository = new WeakMap<ReadonlyContentRepository, PortalSelectableEquipmentCatalog>()

function buildSelectableEquipmentCatalog(
    repository: ReadonlyContentRepository,
): PortalSelectableEquipmentCatalog {
    const campaigns = getSpecialExchangeCampaignTable(repository)
    const lineups = getSpecialExchangeEquipmentLineups(repository)
    const lookup = getEquipmentContentCatalog(repository).lookup

    const candidateIds = new Set<number>()
    for (const campaign of Object.values(campaigns)) {
        if (campaign.type !== 1) continue
        if (!PORTAL_EQUIPMENT_SELECTOR_TICKET_ID_SET.has(campaign.ticketItemId)) continue
        const lineup = lineups[String(campaign.campaignId)]
        if (!Array.isArray(lineup)) continue
        for (const id of lineup) {
            if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) candidateIds.add(id)
        }
    }

    const list: PortalSelectableEquipmentEntry[] = []
    for (const id of candidateIds) {
        const entry = lookup[String(id)]
        if (entry === undefined) continue
        const rarity = Number.parseInt(entry.rarity, 10)
        if (!Number.isFinite(rarity)) continue
        list.push(Object.freeze({
            id,
            name: entry.name,
            rarity,
            category: entry.category,
        }))
    }

    list.sort((a, b) => (
        b.rarity - a.rarity
        || (EQUIPMENT_CATEGORY_ORDER[a.category] ?? 99) - (EQUIPMENT_CATEGORY_ORDER[b.category] ?? 99)
        || a.id - b.id
    ))

    const byId = new Map<number, PortalSelectableEquipmentEntry>()
    for (const entry of list) byId.set(entry.id, entry)
    return Object.freeze({ list: Object.freeze(list), byId })
}

export function getPortalSelectableEquipmentCatalog(
    repository: ReadonlyContentRepository = getContentSnapshot().repository,
): PortalSelectableEquipmentCatalog {
    const cached = catalogByRepository.get(repository)
    if (cached !== undefined) return cached
    const catalog = buildSelectableEquipmentCatalog(repository)
    catalogByRepository.set(repository, catalog)
    return catalog
}

function assertOwnedBoundAccount(webUserId: number, gameAccountId: number) {
    if (!Number.isSafeInteger(gameAccountId) || gameAccountId <= 0) {
        throw new PortalError(400, "INVALID_ACCOUNT", "无效的存档编号")
    }
    const bound = getWebUserAccountByGameAccountIdSync(gameAccountId)
    if (!bound) {
        throw new PortalError(404, "ACCOUNT_NOT_FOUND", "存档未绑定到当前门户用户")
    }
    if (bound.web_user_id !== webUserId) {
        throw new PortalError(403, "ACCOUNT_FORBIDDEN", "无权操作该存档")
    }
    return bound
}

export function getEquipmentSelectorExchangeOptions(input: {
    readonly webUserId: number
    readonly gameAccountId: number
}): PortalEquipmentSelectorExchangeOptions {
    assertOwnedBoundAccount(input.webUserId, input.gameAccountId)
    const playerId = resolvePlayerIdSync(input.gameAccountId)
    if (playerId === null || getPlayerSync(playerId) === null) {
        throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏存档")
    }

    const itemLookup = getItemLookupSync()
    const balances = getPlayerItemsByIdsSync(playerId, PORTAL_EQUIPMENT_SELECTOR_TICKET_IDS)
    const tickets: PortalEquipmentSelectorTicketBalance[] = PORTAL_EQUIPMENT_SELECTOR_TICKET_IDS.map(itemId => ({
        itemId,
        name: itemLookup[String(itemId)] ?? `道具 #${itemId}`,
        count: Math.max(0, balances[String(itemId)] ?? 0),
    }))

    const ownedEquipment = getPlayerEquipmentListSync(playerId)
    const catalog = getPortalSelectableEquipmentCatalog()
    const equipments: PortalEquipmentSelectorOption[] = catalog.list.map(entry => ({
        ...entry,
        owned: Object.prototype.hasOwnProperty.call(ownedEquipment, String(entry.id)),
    }))

    return {
        gameAccountId: input.gameAccountId,
        playerId,
        isInActiveRoom: isAccountInActiveMultiRoom(input.gameAccountId),
        tickets,
        equipments,
    }
}

export function redeemEquipmentSelectorTicket(input: {
    readonly webUserId: number
    readonly gameAccountId: number
    readonly ticketItemId: number
    readonly equipmentId: number
    readonly nowRealDate?: Date
}): PortalRedeemEquipmentSelectorTicketResult {
    assertOwnedBoundAccount(input.webUserId, input.gameAccountId)

    if (!Number.isSafeInteger(input.ticketItemId) || !PORTAL_EQUIPMENT_SELECTOR_TICKET_ID_SET.has(input.ticketItemId)) {
        throw new PortalError(400, "INVALID_TICKET", "不支持的自选券类型")
    }
    const catalog = getPortalSelectableEquipmentCatalog()
    const targetEquipment = catalog.byId.get(input.equipmentId)
    if (targetEquipment === undefined) {
        throw new PortalError(400, "INVALID_EQUIPMENT", "目标装备不在可兑换范围内")
    }
    if (isAccountInActiveMultiRoom(input.gameAccountId)) {
        throw new PortalError(409, "ACTIVE_MULTI_ROOM", "该存档正在共斗房间中，请先退出房间后再兑换")
    }

    const nowIso = (input.nowRealDate ?? new Date(getRealNowMs())).toISOString()
    const gameTime = getGameTimeContext()
    const itemLookup = getItemLookupSync()
    const ticketName = itemLookup[String(input.ticketItemId)] ?? `道具 #${input.ticketItemId}`

    const outcome = getDb().transaction(() => {
        const currentBound = assertOwnedBoundAccount(input.webUserId, input.gameAccountId)
        const playerId = resolvePlayerIdSync(input.gameAccountId)
        if (playerId === null) {
            throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏存档")
        }
        const player = getPlayerSync(playerId)
        if (player === null) {
            throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏存档")
        }

        const ticketHeld = getPlayerItemSync(playerId, input.ticketItemId) ?? 0
        if (ticketHeld < 1) {
            throw new PortalError(409, "INSUFFICIENT_TICKET", `背包中「${ticketName}」数量不足`)
        }

        const granted = withDeferredInventoryBatchContextWithinTransactionSync({
            playerId,
            preloadItemIds: [input.ticketItemId],
            playerExistence: "caller-verified",
        }, (inventory: InventoryBatchContext) => {
            inventory.deduct(input.ticketItemId, 1)
            const ticketCountAfter = inventory.read(input.ticketItemId).afterAmount
            const plan = createRewardGrantExecutionPlan([{
                type: RewardType.EQUIPMENT,
                id: input.equipmentId,
                count: 1,
            }])
            const grant: RewardGrantExecutionResult = (
                withRewardGrantExecutionPlanAsTransactionOwnerWithInventorySync(
                    playerId,
                    plan,
                    {
                        playerId: player.id,
                        freeMana: player.freeMana,
                        freeVmoney: player.freeVmoney,
                        expPool: player.expPool,
                    },
                    inventory,
                    execution => {
                        const result = snapshotRewardGrantExecutionResultForPlan(
                            playerId,
                            plan,
                            execution.result,
                        )
                        execution.finalize()
                        return result
                    },
                    { itemOverflow: createRewardGrantItemOverflowPolicy(playerId) },
                )
            )
            const firstEntry = grant.entries[0]?.outcome
            const stackAfter = firstEntry?.kind === "equipment" && typeof firstEntry.after.stack === "number"
                ? firstEntry.after.stack
                : 0
            return { ticketCountAfter, stackAfter }
        })

        reconcileActiveMissionFacts({ playerId, now: gameTime.virtualNowMs })

        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: input.gameAccountId,
            deviceId: currentBound.active_device_id,
            action: "redeem_equipment_selector_ticket",
            detail: `ticket=${input.ticketItemId};equipment=${input.equipmentId}`,
            createdAt: nowIso,
        })

        return {
            playerId,
            result: {
                gameAccountId: input.gameAccountId,
                ticketItemId: input.ticketItemId,
                ticketName,
                ticketCountAfter: granted.ticketCountAfter,
                equipment: {
                    id: targetEquipment.id,
                    name: targetEquipment.name,
                    rarity: targetEquipment.rarity,
                    category: targetEquipment.category,
                },
                stackAfter: granted.stackAfter,
            } satisfies PortalRedeemEquipmentSelectorTicketResult,
        }
    })()

    bumpEconomyGenerationForPlayer(outcome.playerId)
    return outcome.result
}
