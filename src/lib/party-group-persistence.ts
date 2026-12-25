import { Database as BetterSqlite3Database } from "better-sqlite3"
import { PartyCategory, PlayerParty, PlayerPartyGroup } from "../data/types"
import { buildPartyWriteParameters, PARTY_WRITE_VALUES } from "./party-write-parameters"

const PRUNED_SPECIAL_EVENT_CATEGORIES = [PartyCategory.CARNIVAL, PartyCategory.RUSH]
const MAX_SPECIAL_EVENT_PARTY_GROUP_ID = 6

export function pruneSpecialEventPartyGroupsSync(db: BetterSqlite3Database): void {
    const placeholders = PRUNED_SPECIAL_EVENT_CATEGORIES.map(() => "?").join(",")
    db.prepare(`
        DELETE FROM players_parties
        WHERE category IN (${placeholders}) AND group_id > ?
    `).run(...PRUNED_SPECIAL_EVENT_CATEGORIES, MAX_SPECIAL_EVENT_PARTY_GROUP_ID)
    db.prepare(`
        DELETE FROM players_party_groups
        WHERE category IN (${placeholders}) AND id > ?
    `).run(...PRUNED_SPECIAL_EVENT_CATEGORIES, MAX_SPECIAL_EVENT_PARTY_GROUP_ID)
}

interface RawPartySlotRow {
    slot: number
    player_id: number
    group_id: number
    category: number
    character_id_1: number | null
    character_id_2: number | null
    character_id_3: number | null
    unison_character_1: number | null
    unison_character_2: number | null
    unison_character_3: number | null
    equipment_1: number | null
    equipment_2: number | null
    equipment_3: number | null
    ability_soul_1: number | null
    ability_soul_2: number | null
    ability_soul_3: number | null
}

function normalizePositiveId(id: number | null): number | null {
    return id !== null && Number.isSafeInteger(id) && id > 0 ? id : null
}

/**
 * 清理历史脏编队：主战为空的槽位不得保留副位/装备/魂珠，并把存活槽位紧凑到 1..3。
 * 幂等，可在每次初始化时执行。
 */
export function sanitizeInvalidPartyLoadoutsSync(db: BetterSqlite3Database): number {
    const rows = db.prepare(`
        SELECT slot, player_id, group_id, category,
            character_id_1, character_id_2, character_id_3,
            unison_character_1, unison_character_2, unison_character_3,
            equipment_1, equipment_2, equipment_3,
            ability_soul_1, ability_soul_2, ability_soul_3
        FROM players_parties
        WHERE (character_id_1 IS NULL AND (unison_character_1 IS NOT NULL OR equipment_1 IS NOT NULL OR ability_soul_1 IS NOT NULL))
            OR (character_id_2 IS NULL AND (unison_character_2 IS NOT NULL OR equipment_2 IS NOT NULL OR ability_soul_2 IS NOT NULL))
            OR (character_id_3 IS NULL AND (unison_character_3 IS NOT NULL OR equipment_3 IS NOT NULL OR ability_soul_3 IS NOT NULL))
            OR (character_id_1 IS NULL AND (character_id_2 IS NOT NULL OR character_id_3 IS NOT NULL))
            OR (character_id_2 IS NULL AND character_id_3 IS NOT NULL)
    `).all() as RawPartySlotRow[]
    if (rows.length === 0) return 0

    const update = db.prepare(`
        UPDATE players_parties
        SET character_id_1 = ?, character_id_2 = ?, character_id_3 = ?,
            unison_character_1 = ?, unison_character_2 = ?, unison_character_3 = ?,
            equipment_1 = ?, equipment_2 = ?, equipment_3 = ?,
            ability_soul_1 = ?, ability_soul_2 = ?, ability_soul_3 = ?
        WHERE slot = ? AND player_id = ? AND group_id = ? AND category = ?
    `)

    let repaired = 0
    for (const row of rows) {
        const mains = [row.character_id_1, row.character_id_2, row.character_id_3]
        const unisons = [row.unison_character_1, row.unison_character_2, row.unison_character_3]
        const equipments = [row.equipment_1, row.equipment_2, row.equipment_3]
        const souls = [row.ability_soul_1, row.ability_soul_2, row.ability_soul_3]
        const kept: Array<[number, number | null, number | null, number | null]> = []
        for (let index = 0; index < 3; index += 1) {
            const mainId = normalizePositiveId(mains[index])
            if (mainId === null) continue
            kept.push([
                mainId,
                normalizePositiveId(unisons[index]),
                normalizePositiveId(equipments[index]),
                normalizePositiveId(souls[index]),
            ])
        }
        const next = [0, 1, 2].map(index => kept[index] ?? [null, null, null, null])
        const changed = [0, 1, 2].some(index =>
            mains[index] !== next[index][0]
            || unisons[index] !== next[index][1]
            || equipments[index] !== next[index][2]
            || souls[index] !== next[index][3]
        )
        if (!changed) continue
        update.run(
            next[0][0], next[1][0], next[2][0],
            next[0][1], next[1][1], next[2][1],
            next[0][2], next[1][2], next[2][2],
            next[0][3], next[1][3], next[2][3],
            row.slot, row.player_id, row.group_id, row.category,
        )
        repaired += 1
    }
    return repaired
}

function insertMissingPartySync(
    db: BetterSqlite3Database,
    playerId: number,
    groupId: number | string,
    slot: number | string,
    party: PlayerParty,
) {
    db.prepare(`
    INSERT OR IGNORE INTO players_parties (slot, name, character_id_1, character_id_2, character_id_3,
        unison_character_1, unison_character_2, unison_character_3, equipment_1, equipment_2,
        equipment_3, ability_soul_1, ability_soul_2, ability_soul_3, edited,
        allow_other_players_to_heal_me, player_id, group_id, category,
        current_battle_power, before_battle_power)
    VALUES (${PARTY_WRITE_VALUES})
    `).run(buildPartyWriteParameters(playerId, groupId, slot, party))
}

export function insertMissingPartyGroupListSync(
    db: BetterSqlite3Database,
    playerId: number,
    groups: Record<string, PlayerPartyGroup>,
) {
    const insertGroup = db.prepare(`
    INSERT OR IGNORE INTO players_party_groups (id, color_id, player_id, category)
    VALUES (?, ?, ?, ?)
    `)

    db.transaction(() => {
        for (const [groupId, group] of Object.entries(groups)) {
            insertGroup.run(Number(groupId), group.colorId, playerId, group.category)
            for (const [slot, party] of Object.entries(group.list)) {
                insertMissingPartySync(db, playerId, groupId, slot, party)
            }
        }
    })()
}
