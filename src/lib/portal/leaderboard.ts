import { getDb } from "../../data/db"
import { resolvePlayerIdSync } from "../../data/activeAccount"
import { playerOwnsCharacterSync } from "../../data/domains/character"
import { getPlayerEquipmentListSync } from "../../data/domains/equipment"
import { getPlayerItemsSync } from "../../data/domains/item"
import { getPlayerPartyLoadoutSync, updatePlayerPartySync } from "../../data/domains/party"
import { getPlayerSync } from "../../data/domains/player"
import {
    getWebUserAccountByGameAccountIdSync,
    insertWebAccountAuditSync,
} from "../../data/domains/portal"
import {
    getPlayerQuestBestPartySync,
    getQuestLeaderboardCountsSync,
    listQuestLeaderboardRowsSync,
    normalizeQuestLeaderboardMode,
    normalizeQuestLeaderboardSection,
    questLeaderboardCountKey,
    type QuestLeaderboardMode,
} from "../../data/domains/quest-leaderboard"
import {
    getContentSnapshot,
    type ReadonlyContentRepository,
} from "../../content/runtime/content-snapshot"
import { getRealNowMs } from "../../runtime/time/game-time"
import { PartyCategory, type PlayerParty } from "../../data/types"
import { getCharacterFacts, getCharacterTextFacts } from "../character-content"
import { bumpEconomyGenerationForPlayer } from "../economy-response-cache"
import { getEquipmentLookupSync } from "../equipment-content"
import { getItemLookupSync } from "../item-content"
import { validatePartyLoadouts } from "../party-loadout-validation"
import { refreshMainPartyLeaderSync } from "../profile-favorite-party"
import { getRankingEventEntries } from "../ranking-reward"
import {
    getGlobalPartyId,
    isPartyCategory,
    isPartyGroupAllowedForCategory,
} from "../special-event-parties"
import { getRankDegree } from "../stamina"
import { QuestCategory } from "../types"
import { PortalError, isAccountInActiveMultiRoom } from "./service"

export type LeaderboardGroupKey = "ranking_event" | "boss_battle" | "advent_event" | "challenge_dungeon"
export type LeaderboardQuestMode = QuestLeaderboardMode

export interface PortalLeaderboardQuestMeta {
    readonly section: number
    readonly questId: number
    readonly group: LeaderboardGroupKey
    readonly mode: LeaderboardQuestMode
    readonly subGroup: string
    readonly name: string
    readonly eventId: number | null
    readonly element: number | null
    readonly entryCount: number
    readonly snapshotCount: number
}

export interface PortalLeaderboardGroup {
    readonly key: LeaderboardGroupKey
    readonly label: string
    readonly quests: readonly PortalLeaderboardQuestMeta[]
}

export interface PortalLeaderboardCatalog {
    readonly groups: readonly PortalLeaderboardGroup[]
}

export interface PortalLeaderboardCharacterSlot {
    readonly id: number
    readonly name: string
    readonly title: string
    readonly rarity: number
    readonly element: number
}

export interface PortalLeaderboardEquipmentSlot {
    readonly id: number
    readonly name: string
    readonly rarity: string
    readonly category: string
}

export interface PortalLeaderboardParty {
    readonly characters: readonly (PortalLeaderboardCharacterSlot | null)[]
    readonly unisonCharacters: readonly (PortalLeaderboardCharacterSlot | null)[]
    readonly equipments: readonly (PortalLeaderboardEquipmentSlot | null)[]
    readonly abilitySouls: readonly (PortalLeaderboardEquipmentSlot | null)[]
}

export interface PortalLeaderboardEntry {
    readonly rank: number
    readonly playerId: number
    readonly playerName: string
    readonly rankLevel: number
    readonly elapsedTimeMs: number
    readonly score: number
    readonly clearRank: number | null
    readonly leader: PortalLeaderboardCharacterSlot | null
    readonly hasPartySnapshot: boolean
    readonly snapshotElapsedTimeMs: number | null
    readonly recordedAt: string | null
    readonly party: PortalLeaderboardParty | null
}

export interface PortalLeaderboardDetail {
    readonly quest: PortalLeaderboardQuestMeta
    readonly entries: readonly PortalLeaderboardEntry[]
}

export type PortalCopyPartyMissingKind = "character" | "unison" | "equipment" | "ability_soul"
export type PortalCopyPartyMissingReason = "not_owned" | "duplicate" | "shortage"

export interface PortalCopyPartyMissingItem {
    readonly kind: PortalCopyPartyMissingKind
    readonly slot: number
    readonly id: number
    readonly name: string
    readonly reason: PortalCopyPartyMissingReason
}

export interface PortalCopyLeaderboardPartyResult {
    readonly gameAccountId: number
    readonly section: number
    readonly questId: number
    readonly sourcePlayerId: number
    readonly partyCategory: PartyCategory
    readonly groupId: number
    readonly slot: number
    readonly globalPartyId: number
    readonly partyName: string
    readonly copied: {
        readonly characters: number
        readonly unisonCharacters: number
        readonly equipments: number
        readonly abilitySouls: number
    }
    readonly missing: readonly PortalCopyPartyMissingItem[]
    readonly allOwned: boolean
}

interface RawEventActivityRow {
    readonly eventId?: unknown
    readonly family?: unknown
    readonly name?: unknown
    readonly startTime?: unknown
}

interface StaticQuestDefinition {
    readonly section: number
    readonly questId: number
    readonly group: LeaderboardGroupKey
    readonly mode: LeaderboardQuestMode
    readonly subGroup: string
    readonly name: string
    readonly eventId: number | null
    readonly element: number | null
}

interface StaticLeaderboardCatalog {
    readonly list: readonly StaticQuestDefinition[]
    readonly byKey: ReadonlyMap<string, StaticQuestDefinition>
}

const DEFAULT_LEADERBOARD_LIMIT = 50
const MAX_LEADERBOARD_LIMIT = 100
const PRIORITY_RANKING_EVENT_ID = 3 // 旋风试炼

const QUEST_RANK_LABELS: Readonly<Record<number, string>> = Object.freeze({
    1: "初级",
    2: "中级",
    3: "高级",
    4: "超级",
    5: "高级+",
    6: "超级+",
    7: "地狱级",
    8: "决战级",
})

const catalogByRepository = new WeakMap<ReadonlyContentRepository, StaticLeaderboardCatalog>()

function questKey(section: number, questId: number, mode: QuestLeaderboardMode = "solo"): string {
    return `${section}:${questId}:${mode}`
}

function resolveElement(rawElement: unknown): number | null {
    return typeof rawElement === "number"
        && Number.isSafeInteger(rawElement)
        && rawElement >= 0
        && rawElement <= 5
        ? rawElement
        : null
}

function resolveQuestRankLabel(rawRank: unknown): string | null {
    if (typeof rawRank !== "number" || !Number.isSafeInteger(rawRank)) return null
    return QUEST_RANK_LABELS[rawRank] ?? null
}

function formatQuestDisplayName(rawName: string, rawRank: unknown): string {
    const baseName = rawName.trim()
    const rankLabel = resolveQuestRankLabel(rawRank)
    if (baseName.includes("::quest_rank::")) {
        const replaced = rankLabel === null
            ? baseName.replace(/\s*::quest_rank::\s*/g, " ")
            : baseName.replace(/\s*::quest_rank::\s*/g, ` · ${rankLabel} `)
        return replaced.replace(/\s+/g, " ").trim()
    }
    if (rankLabel === null || baseName.endsWith(rankLabel)) return baseName
    return `${baseName} · ${rankLabel}`
}

function resolveChallengeSubGroup(questId: number): string {
    if (questId === 1001) return "深层门"
    if (questId >= 1002 && questId <= 1019) return "深层域"
    if (questId >= 1020 && questId <= 1040) return "临境域"
    if (questId >= 2001 && questId <= 2006) return "宝物域"
    return "摇曳的迷宫"
}

function buildStaticCatalog(repository: ReadonlyContentRepository): StaticLeaderboardCatalog {
    const eventRows = repository.table<readonly RawEventActivityRow[]>("event_activity.json")
    const rankingActivityById = new Map<number, { name: string; startTime: string }>()
    const adventActivityById = new Map<number, string>()
    for (const row of eventRows) {
        if (typeof row.eventId !== "number" || !Number.isSafeInteger(row.eventId)) continue
        if (row.family === "ranking_event") {
            const name = typeof row.name === "string" && row.name.trim() !== ""
                ? row.name.trim()
                : `试炼 #${row.eventId}`
            const startTime = typeof row.startTime === "string" ? row.startTime : ""
            rankingActivityById.set(row.eventId, { name, startTime })
        } else if (row.family === "advent_event") {
            const name = typeof row.name === "string" ? row.name.trim() : ""
            if (name !== "") adventActivityById.set(row.eventId, name)
        }
    }

    const rankingEntries = getRankingEventEntries()
        .map(entry => {
            const activity = rankingActivityById.get(entry.eventId)
            return {
                eventId: entry.eventId,
                questId: entry.questId,
                name: activity?.name ?? `试炼 #${entry.eventId}`,
                startTime: activity?.startTime ?? "",
            }
        })
        .sort((a, b) => {
            if (a.eventId === PRIORITY_RANKING_EVENT_ID) return -1
            if (b.eventId === PRIORITY_RANKING_EVENT_ID) return 1
            return b.startTime.localeCompare(a.startTime) || a.eventId - b.eventId
        })

    const rankingDefs: StaticQuestDefinition[] = rankingEntries.map(entry => ({
        section: QuestCategory.RANKING_EVENT_SINGLE,
        questId: entry.questId,
        group: "ranking_event",
        mode: "solo",
        subGroup: entry.eventId === PRIORITY_RANKING_EVENT_ID ? "当前关注" : "历期试炼",
        name: entry.name,
        eventId: entry.eventId,
        element: null,
    }))

    const challengeTable = repository.table<Record<string, { readonly element?: unknown }>>(
        "challenge_dungeon_event_quest.json",
    )
    const questLookup = repository.table<Record<string, string>>("quest_lookup.json")
    const challengeIds = Object.keys(challengeTable)
        .map(id => Number(id))
        .filter(id => Number.isSafeInteger(id) && id > 0)
        .sort((a, b) => a - b)

    const rawBaseNames = challengeIds.map(id => {
        const rawName = questLookup[`${QuestCategory.CHALLENGE_DUNGEON_EVENT}_${id}`]
        return typeof rawName === "string" && rawName.trim() !== ""
            ? rawName.trim()
            : `迷宫 #${id}`
    })
    const nameCounts = new Map<string, number>()
    for (const name of rawBaseNames) {
        nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
    }

    const challengeDefs: StaticQuestDefinition[] = challengeIds.map((questId, index) => {
        const baseName = rawBaseNames[index]
        const displayName = (nameCounts.get(baseName) ?? 0) > 1
            ? `${baseName} (#${questId})`
            : baseName
        const rawElement = challengeTable[String(questId)]?.element
        return {
            section: QuestCategory.CHALLENGE_DUNGEON_EVENT,
            questId,
            group: "challenge_dungeon",
            mode: "solo",
            subGroup: resolveChallengeSubGroup(questId),
            name: displayName,
            eventId: null,
            element: typeof rawElement === "number" && Number.isSafeInteger(rawElement)
                ? rawElement
                : null,
        }
    })

    const bossTable = repository.table<Record<string, { readonly element?: unknown; readonly questRank?: unknown }>>(
        "boss_battle_quest.json",
    )
    const bossIds = Object.keys(bossTable)
        .map(id => Number(id))
        .filter(id => Number.isSafeInteger(id) && id > 0)
        .sort((a, b) => a - b)
    const bossBaseNames = bossIds.map(id => {
        const rawName = questLookup[`${QuestCategory.BOSS_BATTLE}_${id}`]
        const baseName = typeof rawName === "string" && rawName.trim() !== ""
            ? rawName.trim()
            : `领主 #${id}`
        return formatQuestDisplayName(baseName, bossTable[String(id)]?.questRank)
    })
    const bossNameCounts = new Map<string, number>()
    for (const name of bossBaseNames) {
        bossNameCounts.set(name, (bossNameCounts.get(name) ?? 0) + 1)
    }
    const bossDefs: StaticQuestDefinition[] = []
    bossIds.forEach((questId, index) => {
        const baseName = bossBaseNames[index]
        const displayName = (bossNameCounts.get(baseName) ?? 0) > 1
            ? `${baseName} (#${questId})`
            : baseName
        const element = resolveElement(bossTable[String(questId)]?.element)
        for (const mode of ["solo", "multi"] as const) {
            bossDefs.push({
                section: QuestCategory.BOSS_BATTLE,
                questId,
                group: "boss_battle",
                mode,
                subGroup: mode === "solo" ? "单人" : "多人",
                name: displayName,
                eventId: null,
                element,
            })
        }
    })

    const adventTable = repository.table<Record<string, { readonly element?: unknown; readonly questRank?: unknown }>>(
        "advent_event_quest.json",
    )
    const adventIds = Object.keys(adventTable)
        .map(id => Number(id))
        .filter(id => Number.isSafeInteger(id) && id > 0)
        .sort((a, b) => a - b)
    const adventEntries = adventIds.map(questId => {
        const rawName = questLookup[`${QuestCategory.ADVENT_EVENT_SINGLE}_${questId}`]
        const baseName = typeof rawName === "string" && rawName.trim() !== ""
            ? rawName.trim()
            : `降临 #${questId}`
        const eventId = Math.floor(questId / 1000)
        const eventName = adventActivityById.get(eventId)
        const rawDisplayBase = eventName ? `${eventName} · ${baseName}` : baseName
        const displayBase = formatQuestDisplayName(rawDisplayBase, adventTable[String(questId)]?.questRank)
        return { questId, eventId, displayBase, element: resolveElement(adventTable[String(questId)]?.element) }
    })
    const adventNameCounts = new Map<string, number>()
    for (const entry of adventEntries) {
        adventNameCounts.set(entry.displayBase, (adventNameCounts.get(entry.displayBase) ?? 0) + 1)
    }
    const adventDefs: StaticQuestDefinition[] = []
    for (const entry of adventEntries) {
        const displayName = (adventNameCounts.get(entry.displayBase) ?? 0) > 1
            ? `${entry.displayBase} (#${entry.questId})`
            : entry.displayBase
        for (const mode of ["solo", "multi"] as const) {
            adventDefs.push({
                section: mode === "solo"
                    ? QuestCategory.ADVENT_EVENT_SINGLE
                    : QuestCategory.ADVENT_EVENT_MULTI,
                questId: entry.questId,
                group: "advent_event",
                mode,
                subGroup: mode === "solo" ? "单人" : "多人",
                name: displayName,
                eventId: entry.eventId,
                element: entry.element,
            })
        }
    }

    const list = Object.freeze([...rankingDefs, ...bossDefs, ...adventDefs, ...challengeDefs])
    const byKey = new Map<string, StaticQuestDefinition>()
    for (const def of list) byKey.set(questKey(def.section, def.questId, def.mode), def)
    return Object.freeze({ list, byKey })
}

function getStaticCatalog(
    repository: ReadonlyContentRepository = getContentSnapshot().repository,
): StaticLeaderboardCatalog {
    const cached = catalogByRepository.get(repository)
    if (cached !== undefined) return cached
    const catalog = buildStaticCatalog(repository)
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

function requireQuestDefinition(
    section: number,
    questId: number,
    mode: QuestLeaderboardMode = "solo",
): StaticQuestDefinition {
    const normalizedMode = normalizeQuestLeaderboardMode(mode)
    const normalizedSection = normalizeQuestLeaderboardSection(section, normalizedMode)
    const def = getStaticCatalog().byKey.get(questKey(normalizedSection, questId, normalizedMode))
    if (!def) {
        throw new PortalError(400, "INVALID_QUEST", "该关卡不在排行榜开放范围内")
    }
    return def
}

function buildCharacterSlot(
    id: number | null,
    repository: ReadonlyContentRepository,
): PortalLeaderboardCharacterSlot | null {
    if (id === null || !Number.isSafeInteger(id) || id <= 0) return null
    const facts = getCharacterFacts(repository).get(id)
    const text = getCharacterTextFacts(repository).getNameTitle(id)
    return {
        id,
        name: text.name,
        title: text.title,
        rarity: facts?.rarity ?? 0,
        element: facts?.element ?? -1,
    }
}

function buildEquipmentSlot(
    id: number | null,
    equipmentLookup: Readonly<Record<string, { readonly name: string; readonly rarity: string; readonly category: string }>>,
    itemLookup: Readonly<Record<string, string>>,
    isSoul: boolean,
): PortalLeaderboardEquipmentSlot | null {
    if (id === null || !Number.isSafeInteger(id) || id <= 0) return null
    const entry = equipmentLookup[String(id)]
    const itemName = isSoul ? itemLookup[String(id)] : undefined
    return {
        id,
        name: itemName || entry?.name || (isSoul ? `魂珠 #${id}` : `装备 #${id}`),
        rarity: entry?.rarity ?? "-",
        category: entry?.category ?? "",
    }
}

function buildCopiedPartyName(questName: string): string {
    const clean = questName.replace(/\s+/g, " ").trim()
    const base = `作业·${clean}`
    return base.length > 16 ? base.slice(0, 16) : base
}

export function getPortalLeaderboardCatalog(): PortalLeaderboardCatalog {
    const staticCatalog = getStaticCatalog()
    const counts = getQuestLeaderboardCountsSync()

    const questsByGroup: Record<LeaderboardGroupKey, PortalLeaderboardQuestMeta[]> = {
        ranking_event: [],
        boss_battle: [],
        advent_event: [],
        challenge_dungeon: [],
    }

    for (const def of staticCatalog.list) {
        const count = counts.get(questLeaderboardCountKey(def.section, def.questId, def.mode))
        const snapshotCount = count?.withSnapshot ?? 0
        const snapshotOnly = def.group === "boss_battle" || def.group === "advent_event"
        if (snapshotOnly && snapshotCount === 0) continue
        const meta: PortalLeaderboardQuestMeta = {
            ...def,
            entryCount: snapshotOnly ? snapshotCount : (count?.total ?? 0),
            snapshotCount,
        }
        questsByGroup[def.group].push(meta)
    }

    return {
        groups: [
            { key: "ranking_event", label: "试炼", quests: questsByGroup.ranking_event },
            { key: "boss_battle", label: "领主", quests: questsByGroup.boss_battle },
            { key: "advent_event", label: "降临", quests: questsByGroup.advent_event },
            { key: "challenge_dungeon", label: "摇曳的迷宫", quests: questsByGroup.challenge_dungeon },
        ],
    }
}

export function getPortalLeaderboardDetail(input: {
    readonly section: number
    readonly questId: number
    readonly mode?: QuestLeaderboardMode
    readonly limit?: number
}): PortalLeaderboardDetail {
    const mode = normalizeQuestLeaderboardMode(input.mode)
    const def = requireQuestDefinition(input.section, input.questId, mode)
    const limit = input.limit === undefined
        ? DEFAULT_LEADERBOARD_LIMIT
        : Math.max(1, Math.min(MAX_LEADERBOARD_LIMIT, Math.floor(input.limit)))

    const repository = getContentSnapshot().repository
    const equipmentLookup = getEquipmentLookupSync()
    const itemLookup = getItemLookupSync()
    const counts = getQuestLeaderboardCountsSync().get(
        questLeaderboardCountKey(def.section, def.questId, def.mode),
    )
    const rows = listQuestLeaderboardRowsSync(def.section, def.questId, limit, def.mode)

    const entries: PortalLeaderboardEntry[] = rows.map((row, index) => {
        const hasPartySnapshot = row.snapshot_elapsed_time_ms !== null
        const leaderId = (
            row.character_id_1
            ?? row.progress_leader_character_id
            ?? row.player_leader_character_id
        )
        const clearRank = row.progress_clear_rank !== null && row.snapshot_clear_rank !== null
            ? Math.max(row.progress_clear_rank, row.snapshot_clear_rank)
            : (row.snapshot_clear_rank ?? row.progress_clear_rank)
        const party: PortalLeaderboardParty | null = hasPartySnapshot
            ? {
                characters: [
                    buildCharacterSlot(row.character_id_1, repository),
                    buildCharacterSlot(row.character_id_2, repository),
                    buildCharacterSlot(row.character_id_3, repository),
                ],
                unisonCharacters: [
                    buildCharacterSlot(row.unison_character_id_1, repository),
                    buildCharacterSlot(row.unison_character_id_2, repository),
                    buildCharacterSlot(row.unison_character_id_3, repository),
                ],
                equipments: [
                    buildEquipmentSlot(row.equipment_id_1, equipmentLookup, itemLookup, false),
                    buildEquipmentSlot(row.equipment_id_2, equipmentLookup, itemLookup, false),
                    buildEquipmentSlot(row.equipment_id_3, equipmentLookup, itemLookup, false),
                ],
                abilitySouls: [
                    buildEquipmentSlot(row.ability_soul_id_1, equipmentLookup, itemLookup, true),
                    buildEquipmentSlot(row.ability_soul_id_2, equipmentLookup, itemLookup, true),
                    buildEquipmentSlot(row.ability_soul_id_3, equipmentLookup, itemLookup, true),
                ],
            }
            : null

        return {
            rank: index + 1,
            playerId: row.player_id,
            playerName: row.player_name.trim() !== "" ? row.player_name : `玩家 #${row.player_id}`,
            rankLevel: getRankDegree(row.rank_point),
            elapsedTimeMs: row.effective_elapsed_time_ms,
            score: row.effective_score,
            clearRank,
            leader: buildCharacterSlot(leaderId, repository),
            hasPartySnapshot,
            snapshotElapsedTimeMs: row.snapshot_elapsed_time_ms,
            recordedAt: row.recorded_at,
            party,
        }
    })

    return {
        quest: {
            ...def,
            entryCount: counts?.total ?? entries.length,
            snapshotCount: counts?.withSnapshot ?? entries.filter(entry => entry.hasPartySnapshot).length,
        },
        entries,
    }
}

export function copyPortalLeaderboardParty(input: {
    readonly webUserId: number
    readonly gameAccountId: number
    readonly section: number
    readonly questId: number
    readonly mode?: QuestLeaderboardMode
    readonly sourcePlayerId: number
    readonly partyCategory?: number
    readonly groupId: number
    readonly slot: number
    readonly nowRealDate?: Date
}): PortalCopyLeaderboardPartyResult {
    assertOwnedBoundAccount(input.webUserId, input.gameAccountId)
    const mode = normalizeQuestLeaderboardMode(input.mode)
    const questDef = requireQuestDefinition(input.section, input.questId, mode)

    if (!Number.isSafeInteger(input.sourcePlayerId) || input.sourcePlayerId <= 0) {
        throw new PortalError(400, "INVALID_SOURCE_PLAYER", "无效的榜单玩家")
    }
    const partyCategory = input.partyCategory ?? PartyCategory.NORMAL
    if (!Number.isInteger(partyCategory) || !isPartyCategory(partyCategory)) {
        throw new PortalError(400, "INVALID_PARTY_SLOT", "无效的编队分类")
    }
    if (!Number.isInteger(input.groupId) || !isPartyGroupAllowedForCategory(partyCategory, input.groupId)) {
        throw new PortalError(400, "INVALID_PARTY_SLOT", "编队分组超出允许范围")
    }
    if (!Number.isInteger(input.slot) || input.slot < 1 || input.slot > 10) {
        throw new PortalError(400, "INVALID_PARTY_SLOT", "编队槽位需在 1-10 之间")
    }
    if (isAccountInActiveMultiRoom(input.gameAccountId)) {
        throw new PortalError(409, "ACTIVE_MULTI_ROOM", "该存档正在共斗房间中，请先退出房间后再抄作业")
    }

    const repository = getContentSnapshot().repository
    const characterTextFacts = getCharacterTextFacts(repository)
    const equipmentLookup = getEquipmentLookupSync()
    const itemLookup = getItemLookupSync()
    const nowIso = (input.nowRealDate ?? new Date(getRealNowMs())).toISOString()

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

        const snapshot = getPlayerQuestBestPartySync(
            input.sourcePlayerId,
            questDef.section,
            questDef.questId,
            questDef.mode,
        )
        if (snapshot === null) {
            throw new PortalError(404, "PARTY_SNAPSHOT_NOT_FOUND", "该记录暂无可复制的阵容快照")
        }

        const existingLoadout = getPlayerPartyLoadoutSync(playerId, input.groupId, input.slot, partyCategory)
        const equipmentInventory = getPlayerEquipmentListSync(playerId)
        const itemInventory = getPlayerItemsSync(playerId)

        const missing: PortalCopyPartyMissingItem[] = []
        const usedCharacters = new Set<number>()
        const characterName = (id: number) => characterTextFacts.getNameTitle(id).name
        const snapshotMains = [
            snapshot.character_id_1,
            snapshot.character_id_2,
            snapshot.character_id_3,
        ]
        const snapshotUnisons = [
            snapshot.unison_character_id_1,
            snapshot.unison_character_id_2,
            snapshot.unison_character_id_3,
        ]
        const snapshotEquipments = [
            snapshot.equipment_id_1,
            snapshot.equipment_id_2,
            snapshot.equipment_id_3,
        ]
        const snapshotSouls = [
            snapshot.ability_soul_id_1,
            snapshot.ability_soul_id_2,
            snapshot.ability_soul_id_3,
        ]

        // 先确定可用的主战角色；主战缺失时整槽丢弃，避免留下无主战的副位/装备/魂珠
        const keptSlots: Array<{ sourceIndex: number; characterId: number }> = []
        for (let index = 0; index < 3; index += 1) {
            const id = snapshotMains[index]
            if (id === null || !Number.isSafeInteger(id) || id <= 0) continue
            const name = characterName(id)
            if (usedCharacters.has(id)) {
                missing.push({ kind: "character", slot: index + 1, id, name, reason: "duplicate" })
                continue
            }
            if (!playerOwnsCharacterSync(playerId, id)) {
                missing.push({ kind: "character", slot: index + 1, id, name, reason: "not_owned" })
                continue
            }
            usedCharacters.add(id)
            keptSlots.push({ sourceIndex: index, characterId: id })
        }
        if (keptSlots.length === 0) {
            throw new PortalError(409, "NO_OWNED_UNITS", "当前存档未拥有该阵容中的任何主战角色，未覆盖原编队")
        }

        const characterIds: (number | null)[] = [null, null, null]
        const unisonCharacterIds: (number | null)[] = [null, null, null]
        const equipmentIds: (number | null)[] = [null, null, null]
        const abilitySoulIds: (number | null)[] = [null, null, null]

        const usedEquipments = new Set<number>()
        const existingSoulCounts = new Map<number, number>()
        for (const existingId of existingLoadout?.abilitySoulIds ?? []) {
            if (typeof existingId === "number" && Number.isSafeInteger(existingId) && existingId > 0) {
                existingSoulCounts.set(existingId, (existingSoulCounts.get(existingId) ?? 0) + 1)
            }
        }
        const usedSoulCounts = new Map<number, number>()

        keptSlots.forEach(({ sourceIndex, characterId }, targetIndex) => {
            characterIds[targetIndex] = characterId
            const slotNumber = sourceIndex + 1

            const unisonId = snapshotUnisons[sourceIndex]
            if (unisonId !== null && Number.isSafeInteger(unisonId) && unisonId > 0) {
                const name = characterName(unisonId)
                if (usedCharacters.has(unisonId)) {
                    missing.push({ kind: "unison", slot: slotNumber, id: unisonId, name, reason: "duplicate" })
                } else if (!playerOwnsCharacterSync(playerId, unisonId)) {
                    missing.push({ kind: "unison", slot: slotNumber, id: unisonId, name, reason: "not_owned" })
                } else {
                    usedCharacters.add(unisonId)
                    unisonCharacterIds[targetIndex] = unisonId
                }
            }

            const equipmentId = snapshotEquipments[sourceIndex]
            if (equipmentId !== null && Number.isSafeInteger(equipmentId) && equipmentId > 0) {
                const name = equipmentLookup[String(equipmentId)]?.name ?? `装备 #${equipmentId}`
                if (usedEquipments.has(equipmentId)) {
                    missing.push({ kind: "equipment", slot: slotNumber, id: equipmentId, name, reason: "duplicate" })
                } else if (equipmentInventory[String(equipmentId)] === undefined) {
                    missing.push({ kind: "equipment", slot: slotNumber, id: equipmentId, name, reason: "not_owned" })
                } else {
                    usedEquipments.add(equipmentId)
                    equipmentIds[targetIndex] = equipmentId
                }
            }

            const soulId = snapshotSouls[sourceIndex]
            if (soulId !== null && Number.isSafeInteger(soulId) && soulId > 0) {
                const name = itemLookup[String(soulId)]
                    ?? (equipmentLookup[String(soulId)]?.name ? `${equipmentLookup[String(soulId)].name}魂珠` : `魂珠 #${soulId}`)
                const nextCount = (usedSoulCounts.get(soulId) ?? 0) + 1
                const allowedCount = Math.max(
                    itemInventory[String(soulId)] ?? 0,
                    existingSoulCounts.get(soulId) ?? 0,
                )
                if (nextCount > allowedCount) {
                    missing.push({ kind: "ability_soul", slot: slotNumber, id: soulId, name, reason: "shortage" })
                } else {
                    usedSoulCounts.set(soulId, nextCount)
                    abilitySoulIds[targetIndex] = soulId
                }
            }
        })

        const copied = {
            characters: characterIds.filter(id => id !== null).length,
            unisonCharacters: unisonCharacterIds.filter(id => id !== null).length,
            equipments: equipmentIds.filter(id => id !== null).length,
            abilitySouls: abilitySoulIds.filter(id => id !== null).length,
        }

        const validation = validatePartyLoadouts(
            [{ equipment_ids: equipmentIds, ability_soul_ids: abilitySoulIds }],
            { equipments: equipmentInventory, items: itemInventory },
            [{
                equipment_ids: existingLoadout?.equipmentIds ?? [],
                ability_soul_ids: existingLoadout?.abilitySoulIds ?? [],
            }],
        )
        if (!validation.ok) {
            throw new PortalError(409, "LOADOUT_INVALID", "目标编队装备或魂珠校验未通过")
        }

        const partyName = buildCopiedPartyName(questDef.name)
        const party: PlayerParty = {
            name: partyName,
            characterIds,
            unisonCharacterIds,
            equipmentIds,
            abilitySoulIds,
            edited: true,
            options: { allowOtherPlayersToHealMe: true },
            category: partyCategory,
            currentBattlePower: 0,
            beforeBattlePower: 0,
        }
        updatePlayerPartySync(playerId, input.slot, party, input.groupId)
        refreshMainPartyLeaderSync(playerId, player.leaderCharacterId)

        insertWebAccountAuditSync({
            webUserId: input.webUserId,
            gameAccountId: input.gameAccountId,
            deviceId: currentBound.active_device_id,
            action: "copy_leaderboard_party",
            detail: `section=${input.section};quest=${input.questId};mode=${questDef.mode};source=${input.sourcePlayerId};category=${partyCategory};group=${input.groupId};slot=${input.slot};missing=${missing.length}`,
            createdAt: nowIso,
        })

        return {
            playerId,
            result: {
                gameAccountId: input.gameAccountId,
                section: input.section,
                questId: input.questId,
                sourcePlayerId: input.sourcePlayerId,
                partyCategory,
                groupId: input.groupId,
                slot: input.slot,
                globalPartyId: getGlobalPartyId(input.groupId, input.slot),
                partyName,
                copied,
                missing,
                allOwned: missing.length === 0,
            } satisfies PortalCopyLeaderboardPartyResult,
        }
    })()

    bumpEconomyGenerationForPlayer(outcome.playerId)
    return outcome.result
}
