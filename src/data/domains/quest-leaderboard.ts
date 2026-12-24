import { getDb } from "../db"
import { getContentSnapshot, type ReadonlyContentRepository } from "../../content/runtime/content-snapshot"
import { getRankingEventEntries } from "../../lib/ranking-reward"
import { QuestCategory } from "../../lib/types"

export interface QuestBestPartySnapshotRow {
    readonly player_id: number
    readonly section: number
    readonly quest_id: number
    readonly elapsed_time_ms: number
    readonly score: number
    readonly clear_rank: number | null
    readonly character_id_1: number | null
    readonly character_id_2: number | null
    readonly character_id_3: number | null
    readonly unison_character_id_1: number | null
    readonly unison_character_id_2: number | null
    readonly unison_character_id_3: number | null
    readonly equipment_id_1: number | null
    readonly equipment_id_2: number | null
    readonly equipment_id_3: number | null
    readonly ability_soul_id_1: number | null
    readonly ability_soul_id_2: number | null
    readonly ability_soul_id_3: number | null
    readonly recorded_at: string
}

export interface QuestLeaderboardJoinedRow {
    readonly player_id: number
    readonly player_name: string
    readonly rank_point: number
    readonly player_leader_character_id: number
    readonly progress_elapsed_time_ms: number | null
    readonly progress_high_score: number | null
    readonly progress_clear_rank: number | null
    readonly progress_leader_character_id: number | null
    readonly snapshot_elapsed_time_ms: number | null
    readonly snapshot_score: number | null
    readonly snapshot_clear_rank: number | null
    readonly character_id_1: number | null
    readonly character_id_2: number | null
    readonly character_id_3: number | null
    readonly unison_character_id_1: number | null
    readonly unison_character_id_2: number | null
    readonly unison_character_id_3: number | null
    readonly equipment_id_1: number | null
    readonly equipment_id_2: number | null
    readonly equipment_id_3: number | null
    readonly ability_soul_id_1: number | null
    readonly ability_soul_id_2: number | null
    readonly ability_soul_id_3: number | null
    readonly recorded_at: string | null
    readonly effective_elapsed_time_ms: number
    readonly effective_score: number
}

export interface QuestBestPartyWriteInput {
    readonly playerId: number
    readonly section: number
    readonly questId: number
    readonly elapsedTimeMs: number
    readonly score: number
    readonly clearRank: number | null
    readonly characterIds: readonly (number | null)[]
    readonly unisonCharacterIds: readonly (number | null)[]
    readonly equipmentIds: readonly (number | null)[]
    readonly abilitySoulIds: readonly (number | null)[]
    readonly recordedAt: string
}

export interface QuestLeaderboardCounts {
    readonly total: number
    readonly withSnapshot: number
}

const MAX_LEADERBOARD_LIMIT = 100
const rankingQuestIdSet = new Set(getRankingEventEntries().map(entry => entry.questId))

function normalizePositiveId(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : null
}

export function isLeaderboardQuest(
    section: number,
    questId: number,
    repository: ReadonlyContentRepository = getContentSnapshot().repository,
): boolean {
    if (!Number.isSafeInteger(section) || !Number.isSafeInteger(questId) || questId <= 0) {
        return false
    }
    if (section === QuestCategory.RANKING_EVENT_SINGLE) {
        return rankingQuestIdSet.has(questId)
    }
    if (section === QuestCategory.CHALLENGE_DUNGEON_EVENT) {
        const table = repository.table<Record<string, unknown>>("challenge_dungeon_event_quest.json")
        return Object.prototype.hasOwnProperty.call(table, String(questId))
    }
    return false
}

/**
 * 写入或刷新玩家在目标榜单关卡的最快通关阵容快照。
 * 仅在耗时严格更快，或耗时相同且分数更高时覆盖旧快照。
 */
export function recordPlayerQuestBestPartySync(input: QuestBestPartyWriteInput): boolean {
    if (!Number.isSafeInteger(input.playerId) || input.playerId <= 0) return false
    if (!Number.isSafeInteger(input.elapsedTimeMs) || input.elapsedTimeMs <= 0) return false
    const score = Number.isFinite(input.score) && input.score >= 0 ? Math.floor(input.score) : 0
    const clearRank = typeof input.clearRank === "number" && Number.isSafeInteger(input.clearRank)
        ? input.clearRank
        : null

    const result = getDb().prepare(`
        INSERT INTO players_quest_best_parties (
            player_id, section, quest_id, elapsed_time_ms, score, clear_rank,
            character_id_1, character_id_2, character_id_3,
            unison_character_id_1, unison_character_id_2, unison_character_id_3,
            equipment_id_1, equipment_id_2, equipment_id_3,
            ability_soul_id_1, ability_soul_id_2, ability_soul_id_3,
            recorded_at
        ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?
        )
        ON CONFLICT(player_id, section, quest_id) DO UPDATE SET
            elapsed_time_ms = excluded.elapsed_time_ms,
            score = excluded.score,
            clear_rank = excluded.clear_rank,
            character_id_1 = excluded.character_id_1,
            character_id_2 = excluded.character_id_2,
            character_id_3 = excluded.character_id_3,
            unison_character_id_1 = excluded.unison_character_id_1,
            unison_character_id_2 = excluded.unison_character_id_2,
            unison_character_id_3 = excluded.unison_character_id_3,
            equipment_id_1 = excluded.equipment_id_1,
            equipment_id_2 = excluded.equipment_id_2,
            equipment_id_3 = excluded.equipment_id_3,
            ability_soul_id_1 = excluded.ability_soul_id_1,
            ability_soul_id_2 = excluded.ability_soul_id_2,
            ability_soul_id_3 = excluded.ability_soul_id_3,
            recorded_at = excluded.recorded_at
        WHERE excluded.elapsed_time_ms < players_quest_best_parties.elapsed_time_ms
           OR (
               excluded.elapsed_time_ms = players_quest_best_parties.elapsed_time_ms
               AND excluded.score > players_quest_best_parties.score
           )
    `).run(
        input.playerId,
        input.section,
        input.questId,
        input.elapsedTimeMs,
        score,
        clearRank,
        normalizePositiveId(input.characterIds[0]),
        normalizePositiveId(input.characterIds[1]),
        normalizePositiveId(input.characterIds[2]),
        normalizePositiveId(input.unisonCharacterIds[0]),
        normalizePositiveId(input.unisonCharacterIds[1]),
        normalizePositiveId(input.unisonCharacterIds[2]),
        normalizePositiveId(input.equipmentIds[0]),
        normalizePositiveId(input.equipmentIds[1]),
        normalizePositiveId(input.equipmentIds[2]),
        normalizePositiveId(input.abilitySoulIds[0]),
        normalizePositiveId(input.abilitySoulIds[1]),
        normalizePositiveId(input.abilitySoulIds[2]),
        input.recordedAt,
    )
    return Number(result.changes) === 1
}

export function getPlayerQuestBestPartySync(
    playerId: number,
    section: number,
    questId: number,
): QuestBestPartySnapshotRow | null {
    const row = getDb().prepare(`
        SELECT
            player_id, section, quest_id, elapsed_time_ms, score, clear_rank,
            character_id_1, character_id_2, character_id_3,
            unison_character_id_1, unison_character_id_2, unison_character_id_3,
            equipment_id_1, equipment_id_2, equipment_id_3,
            ability_soul_id_1, ability_soul_id_2, ability_soul_id_3,
            recorded_at
        FROM players_quest_best_parties
        WHERE player_id = ? AND section = ? AND quest_id = ?
    `).get(playerId, section, questId) as QuestBestPartySnapshotRow | undefined
    return row ?? null
}

/**
 * 查询某关卡排行榜：合并历史 players_quest_progress 与新表 players_quest_best_parties。
 * 按有效最快耗时升序、有效分数降序、player_id 升序排列。
 */
export function listQuestLeaderboardRowsSync(
    section: number,
    questId: number,
    limit = 50,
): QuestLeaderboardJoinedRow[] {
    const clampedLimit = Math.max(1, Math.min(MAX_LEADERBOARD_LIMIT, Math.floor(limit)))
    return getDb().prepare(`
        WITH participants AS (
            SELECT player_id
            FROM players_quest_progress
            WHERE section = ? AND quest_id = ?
              AND best_elapsed_time_ms IS NOT NULL
              AND best_elapsed_time_ms > 0
            UNION
            SELECT player_id
            FROM players_quest_best_parties
            WHERE section = ? AND quest_id = ?
              AND elapsed_time_ms > 0
        )
        SELECT
            pl.id AS player_id,
            pl.name AS player_name,
            pl.rank_point AS rank_point,
            pl.leader_character_id AS player_leader_character_id,
            qp.best_elapsed_time_ms AS progress_elapsed_time_ms,
            qp.high_score AS progress_high_score,
            qp.clear_rank AS progress_clear_rank,
            qp.leader_character_id AS progress_leader_character_id,
            bp.elapsed_time_ms AS snapshot_elapsed_time_ms,
            bp.score AS snapshot_score,
            bp.clear_rank AS snapshot_clear_rank,
            bp.character_id_1, bp.character_id_2, bp.character_id_3,
            bp.unison_character_id_1, bp.unison_character_id_2, bp.unison_character_id_3,
            bp.equipment_id_1, bp.equipment_id_2, bp.equipment_id_3,
            bp.ability_soul_id_1, bp.ability_soul_id_2, bp.ability_soul_id_3,
            bp.recorded_at,
            CASE
                WHEN qp.best_elapsed_time_ms IS NULL OR qp.best_elapsed_time_ms <= 0 THEN bp.elapsed_time_ms
                WHEN bp.elapsed_time_ms IS NULL OR bp.elapsed_time_ms <= 0 THEN qp.best_elapsed_time_ms
                WHEN bp.elapsed_time_ms < qp.best_elapsed_time_ms THEN bp.elapsed_time_ms
                ELSE qp.best_elapsed_time_ms
            END AS effective_elapsed_time_ms,
            CASE
                WHEN bp.elapsed_time_ms IS NOT NULL AND (
                    qp.best_elapsed_time_ms IS NULL
                    OR qp.best_elapsed_time_ms <= 0
                    OR bp.elapsed_time_ms <= qp.best_elapsed_time_ms
                ) THEN MAX(COALESCE(bp.score, 0), COALESCE(qp.high_score, 0))
                ELSE COALESCE(qp.high_score, bp.score, 0)
            END AS effective_score
        FROM participants part
        JOIN players pl ON pl.id = part.player_id
        LEFT JOIN players_quest_progress qp
            ON qp.player_id = part.player_id AND qp.section = ? AND qp.quest_id = ?
        LEFT JOIN players_quest_best_parties bp
            ON bp.player_id = part.player_id AND bp.section = ? AND bp.quest_id = ?
        ORDER BY effective_elapsed_time_ms ASC, effective_score DESC, pl.id ASC
        LIMIT ?
    `).all(
        section, questId,
        section, questId,
        section, questId,
        section, questId,
        clampedLimit,
    ) as QuestLeaderboardJoinedRow[]
}

export function getQuestLeaderboardCountsSync(): Map<string, QuestLeaderboardCounts> {
    const db = getDb()
    const totalRows = db.prepare(`
        SELECT section, quest_id, COUNT(*) AS total
        FROM (
            SELECT section, quest_id, player_id
            FROM players_quest_progress
            WHERE section IN (?, ?)
              AND best_elapsed_time_ms IS NOT NULL
              AND best_elapsed_time_ms > 0
            UNION
            SELECT section, quest_id, player_id
            FROM players_quest_best_parties
            WHERE section IN (?, ?)
              AND elapsed_time_ms > 0
        )
        GROUP BY section, quest_id
    `).all(
        QuestCategory.RANKING_EVENT_SINGLE,
        QuestCategory.CHALLENGE_DUNGEON_EVENT,
        QuestCategory.RANKING_EVENT_SINGLE,
        QuestCategory.CHALLENGE_DUNGEON_EVENT,
    ) as Array<{ section: number; quest_id: number; total: number }>

    const snapshotRows = db.prepare(`
        SELECT section, quest_id, COUNT(*) AS snapshot_count
        FROM players_quest_best_parties
        WHERE section IN (?, ?) AND elapsed_time_ms > 0
        GROUP BY section, quest_id
    `).all(
        QuestCategory.RANKING_EVENT_SINGLE,
        QuestCategory.CHALLENGE_DUNGEON_EVENT,
    ) as Array<{ section: number; quest_id: number; snapshot_count: number }>

    const map = new Map<string, QuestLeaderboardCounts>()
    for (const row of totalRows) {
        map.set(`${row.section}:${row.quest_id}`, {
            total: Number(row.total) || 0,
            withSnapshot: 0,
        })
    }
    for (const row of snapshotRows) {
        const key = `${row.section}:${row.quest_id}`
        const current = map.get(key)
        map.set(key, {
            total: current?.total ?? 0,
            withSnapshot: Number(row.snapshot_count) || 0,
        })
    }
    return map
}
