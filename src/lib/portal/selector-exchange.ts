import { getDb } from "../../data/db"
import { resolvePlayerIdSync } from "../../data/activeAccount"
import { getPlayerCharactersSync } from "../../data/domains/character"
import { getPlayerItemSync, getPlayerItemsByIdsSync } from "../../data/domains/item"
import { getPlayerSync } from "../../data/domains/player"
import {
    PORTAL_CHARACTER_SELECTOR_TICKET_IDS,
    getWebUserAccountByGameAccountIdSync,
    insertWebAccountAuditSync,
} from "../../data/domains/portal"
import {
    getContentSnapshot,
    type ReadonlyContentRepository,
} from "../../content/runtime/content-snapshot"
import { getGameTimeContext, getRealNowMs } from "../../runtime/time/game-time"
import { getCharacterFacts, getCharacterTextFacts } from "../character-content"
import { publishCharacterGrowthOwnerStateBestEffort } from "../character-growth/owner-publication"
import { bumpEconomyGenerationForPlayer } from "../economy-response-cache"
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
import { RewardType } from "../types/rewards"
import type { GachaPools } from "../types/gacha"
import { PortalError, isAccountInActiveMultiRoom } from "./service"

const PORTAL_SELECTOR_TICKET_ID_SET = new Set<number>(PORTAL_CHARACTER_SELECTOR_TICKET_IDS)

export interface PortalSelectableCharacterEntry {
    readonly id: number
    readonly name: string
    readonly title: string
    readonly rarity: number
    readonly element: number
    readonly isLimited: boolean
}

interface PortalSelectableCharacterCatalog {
    readonly list: readonly PortalSelectableCharacterEntry[]
    readonly byId: ReadonlyMap<number, PortalSelectableCharacterEntry>
}

export interface PortalSelectorTicketBalance {
    readonly itemId: number
    readonly name: string
    readonly count: number
}

export interface PortalSelectorCharacterOption extends PortalSelectableCharacterEntry {
    readonly owned: boolean
}

export interface PortalSelectorExchangeOptions {
    readonly gameAccountId: number
    readonly playerId: number
    readonly isInActiveRoom: boolean
    readonly tickets: readonly PortalSelectorTicketBalance[]
    readonly characters: readonly PortalSelectorCharacterOption[]
}

export interface PortalRedeemSelectorTicketResult {
    readonly gameAccountId: number
    readonly ticketItemId: number
    readonly ticketName: string
    readonly ticketCountAfter: number
    readonly character: {
        readonly id: number
        readonly name: string
        readonly title: string
        readonly rarity: number
        readonly element: number
    }
    readonly isNew: boolean
    readonly compensationItem: {
        readonly itemId: number
        readonly name: string
        readonly amount: number
    } | null
}

const catalogByRepository = new WeakMap<ReadonlyContentRepository, PortalSelectableCharacterCatalog>()

function buildSelectableCharacterCatalog(
    repository: ReadonlyContentRepository,
): PortalSelectableCharacterCatalog {
    const rawPools = repository.table<GachaPools>("gacha_pool.json")
    const characterFacts = getCharacterFacts(repository)
    const characterTextFacts = getCharacterTextFacts(repository)

    const seenLimited = new Set<number>()
    const seenNonLimited = new Set<number>()
    const candidateIds = new Set<number>()

    for (const entries of Object.values(rawPools)) {
        if (!Array.isArray(entries)) continue
        for (const entry of entries) {
            const id = entry?.id
            if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) continue
            if (!characterFacts.exists(id)) continue
            candidateIds.add(id)
            if (entry.isLimited) seenLimited.add(id)
            else seenNonLimited.add(id)
        }
    }

    const list: PortalSelectableCharacterEntry[] = []
    for (const id of candidateIds) {
        const facts = characterFacts.get(id)
        if (!facts) continue
        const text = characterTextFacts.getNameTitle(id)
        list.push(Object.freeze({
            id,
            name: text.name,
            title: text.title,
            rarity: facts.rarity,
            element: facts.element,
            isLimited: seenLimited.has(id) && !seenNonLimited.has(id),
        }))
    }

    list.sort((a, b) => (
        b.rarity - a.rarity
        || a.element - b.element
        || a.id - b.id
    ))

    const byId = new Map<number, PortalSelectableCharacterEntry>()
    for (const entry of list) byId.set(entry.id, entry)
    return Object.freeze({ list: Object.freeze(list), byId })
}

export function getPortalSelectableCharacterCatalog(
    repository: ReadonlyContentRepository = getContentSnapshot().repository,
): PortalSelectableCharacterCatalog {
    const cached = catalogByRepository.get(repository)
    if (cached !== undefined) return cached
    const catalog = buildSelectableCharacterCatalog(repository)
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

export function getSelectorExchangeOptions(input: {
    readonly webUserId: number
    readonly gameAccountId: number
}): PortalSelectorExchangeOptions {
    assertOwnedBoundAccount(input.webUserId, input.gameAccountId)
    const playerId = resolvePlayerIdSync(input.gameAccountId)
    if (playerId === null || getPlayerSync(playerId) === null) {
        throw new PortalError(404, "PLAYER_NOT_FOUND", "未找到对应的游戏存档")
    }

    const itemLookup = getItemLookupSync()
    const balances = getPlayerItemsByIdsSync(playerId, PORTAL_CHARACTER_SELECTOR_TICKET_IDS)
    const tickets: PortalSelectorTicketBalance[] = PORTAL_CHARACTER_SELECTOR_TICKET_IDS.map(itemId => ({
        itemId,
        name: itemLookup[String(itemId)] ?? `道具 #${itemId}`,
        count: Math.max(0, balances[String(itemId)] ?? 0),
    }))

    const ownedCharacters = getPlayerCharactersSync(playerId)
    const catalog = getPortalSelectableCharacterCatalog()
    const characters: PortalSelectorCharacterOption[] = catalog.list.map(entry => ({
        ...entry,
        owned: Object.prototype.hasOwnProperty.call(ownedCharacters, String(entry.id)),
    }))

    return {
        gameAccountId: input.gameAccountId,
        playerId,
        isInActiveRoom: isAccountInActiveMultiRoom(input.gameAccountId),
        tickets,
        characters,
    }
}

export function redeemCharacterSelectorTicket(input: {
    readonly webUserId: number
    readonly gameAccountId: number
    readonly ticketItemId: number
    readonly characterId: number
    readonly nowRealDate?: Date
}): PortalRedeemSelectorTicketResult {
    assertOwnedBoundAccount(input.webUserId, input.gameAccountId)

    if (!Number.isSafeInteger(input.ticketItemId) || !PORTAL_SELECTOR_TICKET_ID_SET.has(input.ticketItemId)) {
        throw new PortalError(400, "INVALID_TICKET", "不支持的自选券类型")
    }
    const catalog = getPortalSelectableCharacterCatalog()
    const targetCharacter = catalog.byId.get(input.characterId)
    if (targetCharacter === undefined) {
        throw new PortalError(400, "INVALID_CHARACTER", "目标角色不在可兑换范围内")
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
                type: RewardType.CHARACTER,
                id: input.characterId,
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
            const isNew = firstEntry?.kind === "character" ? firstEntry.isNew : true
            const rawComp = firstEntry?.kind === "character" ? firstEntry.compensationItem : null
            const compensationItem = rawComp === null
                ? null
                : {
                    itemId: rawComp.itemId,
                    name: itemLookup[String(rawComp.itemId)] ?? `道具 #${rawComp.itemId}`,
                    amount: rawComp.requestedAmount,
                }
            return {
                ticketCountAfter,
                isNew,
                compensationItem,
                characters: grant.assets.characters.map(character => character.after),
            }
        })

        reconcileActiveMissionFacts({ playerId, now: gameTime.virtualNowMs })
        publishCharacterGrowthOwnerStateBestEffort(
            playerId,
            [input.characterId],
            granted.characters.length > 0 ? [granted.characters] : [],
            {},
            "portal/redeem_selector_ticket",
            gameTime.virtualNow,
        )

        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: input.gameAccountId,
            deviceId: currentBound.active_device_id,
            action: "redeem_selector_ticket",
            detail: `ticket=${input.ticketItemId};character=${input.characterId};is_new=${granted.isNew ? 1 : 0}`,
            createdAt: nowIso,
        })

        return {
            playerId,
            result: {
                gameAccountId: input.gameAccountId,
                ticketItemId: input.ticketItemId,
                ticketName,
                ticketCountAfter: granted.ticketCountAfter,
                character: {
                    id: targetCharacter.id,
                    name: targetCharacter.name,
                    title: targetCharacter.title,
                    rarity: targetCharacter.rarity,
                    element: targetCharacter.element,
                },
                isNew: granted.isNew,
                compensationItem: granted.compensationItem,
            } satisfies PortalRedeemSelectorTicketResult,
        }
    })()

    bumpEconomyGenerationForPlayer(outcome.playerId)
    return outcome.result
}
