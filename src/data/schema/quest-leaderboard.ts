import type { Database } from "better-sqlite3"

/**
 * 试炼与摇曳的迷宫最快通关阵容快照表（门户排行榜与一键抄作业数据源）。
 *
 * 每个 (player_id, section, quest_id) 仅保留最快通关时间（耗时相同时保留更高分）
 * 对应的完整编队 ID 快照（主位 3 + 副位 3 + 装备 3 + 魂珠 3）。
 * 排除在 V2 存档导入导出范围之外，防止导入存档伪造榜单成绩；删档由外键级联清理。
 */
export function initializeQuestLeaderboardSchemaSync(database: Database): void {
    database.exec(`
        CREATE TABLE IF NOT EXISTS players_quest_best_parties (
            player_id INTEGER NOT NULL,
            section INTEGER NOT NULL,
            quest_id INTEGER NOT NULL,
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
            PRIMARY KEY (player_id, section, quest_id),
            FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_players_quest_best_parties_rank
            ON players_quest_best_parties (section, quest_id, elapsed_time_ms ASC, score DESC);
    `)
}
