import type { Database } from "better-sqlite3"

/**
 * 试炼、摇曳的迷宫、领主与降临最快通关阵容快照表（门户排行榜与一键抄作业数据源）。
 *
 * 每个 (player_id, section, quest_id, mode) 仅保留最快通关时间（耗时相同时保留更高分）
 * 对应的完整编队 ID 快照（主位 3 + 副位 3 + 装备 3 + 魂珠 3）。
 * 领主 section=2 通过 mode 区分单人与多人；降临单人 section=7、多人统一归一到 section=8。
 * 排除在 V2 存档导入导出范围之外，防止导入存档伪造榜单成绩；删档由外键级联清理。
 */
const CREATE_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS players_quest_best_parties (
        player_id INTEGER NOT NULL,
        section INTEGER NOT NULL,
        quest_id INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'solo' CHECK (mode IN ('solo', 'multi')),
        elapsed_time_ms INTEGER NOT NULL CHECK (elapsed_time_ms > 0),
        score INTEGER NOT NULL DEFAULT 0 CHECK (score >= 0),
        clear_rank INTEGER DEFAULT NULL,
        character_id_1 INTEGER DEFAULT NULL,
        character_id_2 INTEGER DEFAULT NULL,
        character_id_3 INTEGER DEFAULT NULL,
        unison_character_id_1 INTEGER DEFAULT NULL,
        unison_character_id_2 INTEGER DEFAULT NULL,
        unison_character_id_3 INTEGER DEFAULT NULL,
        equipment_id_1 INTEGER DEFAULT NULL,
        equipment_id_2 INTEGER DEFAULT NULL,
        equipment_id_3 INTEGER DEFAULT NULL,
        ability_soul_id_1 INTEGER DEFAULT NULL,
        ability_soul_id_2 INTEGER DEFAULT NULL,
        ability_soul_id_3 INTEGER DEFAULT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (player_id, section, quest_id, mode),
        FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
    );
`

const CREATE_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS idx_players_quest_best_parties_rank
        ON players_quest_best_parties (section, quest_id, mode, elapsed_time_ms ASC, score DESC);
`

export function initializeQuestLeaderboardSchemaSync(database: Database): void {
    const columns = database
        .prepare("PRAGMA table_info(players_quest_best_parties)")
        .all() as Array<{ name?: unknown }>
    const hasTable = columns.length > 0
    const hasMode = columns.some(column => column.name === "mode")

    if (hasTable && !hasMode) {
        const migrate = database.transaction(() => {
            database.exec(`
                DROP INDEX IF EXISTS idx_players_quest_best_parties_rank;
                ALTER TABLE players_quest_best_parties RENAME TO players_quest_best_parties_legacy;
                ${CREATE_TABLE_SQL}
                INSERT INTO players_quest_best_parties (
                    player_id, section, quest_id, mode, elapsed_time_ms, score, clear_rank,
                    character_id_1, character_id_2, character_id_3,
                    unison_character_id_1, unison_character_id_2, unison_character_id_3,
                    equipment_id_1, equipment_id_2, equipment_id_3,
                    ability_soul_id_1, ability_soul_id_2, ability_soul_id_3,
                    recorded_at
                )
                SELECT
                    player_id, section, quest_id, 'solo', elapsed_time_ms, score, clear_rank,
                    character_id_1, character_id_2, character_id_3,
                    unison_character_id_1, unison_character_id_2, unison_character_id_3,
                    equipment_id_1, equipment_id_2, equipment_id_3,
                    ability_soul_id_1, ability_soul_id_2, ability_soul_id_3,
                    recorded_at
                FROM players_quest_best_parties_legacy;
                DROP TABLE players_quest_best_parties_legacy;
                ${CREATE_INDEX_SQL}
            `)
        })
        migrate()
        return
    }

    database.exec(`${CREATE_TABLE_SQL}${CREATE_INDEX_SQL}`)
}
