"use strict"

// 多人 start 遇到玩家正在单人战斗中的 active quest 时，放弃单人局并
// 退还体力/入场道具，再在同一事务内开启多人局；多人 active quest 仍冲突。
require("./test-workflow/bootstrap.cjs").bootstrap()

const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const test = require("node:test")

const restoreContentSnapshot = require("./helpers/install-bundled-gameplay-snapshot.cjs")
    .installBundledGameplaySnapshot()
test.after(() => restoreContentSnapshot())

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "multi-abandon-single-"))
const previousDataDirectory = process.env.DATA_DIR
process.env.DATA_DIR = databaseDirectory

const data = require("../src/data")
const { getDb } = require("../src/data/db")
const { insertAccountSync } = require("../src/data/domains/account")
const { insertDefaultPlayerSync, getPlayerSync, updatePlayerSync } = require("../src/data/domains/player")
const { insertPlayerActiveQuestSync, getPlayerActiveQuestSync } = require("../src/data/domains/quest_active")
const { computeRealTimeStamina } = require("../src/lib/stamina")
const { withEntryItemInventoryWithinTransactionSync } = require("../src/lib/quest/entry-item-inventory")
const { getRealNow } = require("../src/runtime/time/game-time")
const {
    abandonSingleActiveQuestInTransaction,
    activeQuests,
    persistActiveQuest,
    publishActiveQuest,
} = require("../src/lib/quest/active-quest-service")
const {
    ActiveQuestAlreadyExistsError,
    buildStartEntryItemList,
    InsufficientStaminaError,
    runStartEntryTransaction,
} = require("../src/lib/quest/start-entry")

data.initializeDatabase()

test.after(() => {
    data.closeDatabase()
    fs.rmSync(databaseDirectory, { recursive: true, force: true })
    if (previousDataDirectory === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previousDataDirectory
})

const ITEM_ID = 500000

function createPlayer(tag) {
    const account = insertAccountSync({
        appId: "wf_cn",
        idpAlias: "",
        idpCode: "test",
        idpId: `multi-abandon-single-${tag}-${Date.now()}-${Math.random()}`,
        status: "normal",
    })
    return insertDefaultPlayerSync(account.id).id
}

function setPlayerResources(playerId, { stamina, itemAmount }) {
    const now = getRealNow()
    updatePlayerSync({ id: playerId, stamina, staminaHealTime: now })
    getDb().prepare(`
        INSERT INTO players_items (id, amount, player_id)
        VALUES (?, ?, ?)
        ON CONFLICT(id, player_id) DO UPDATE SET amount = excluded.amount
    `).run(ITEM_ID, itemAmount, playerId)
    return now
}

function insertSingleActiveQuest(playerId) {
    insertPlayerActiveQuestSync(playerId, {
        playerId,
        playId: "single-play",
        questId: 1006003,
        category: 1,
        useBossBoostPoint: false,
        useBoostPoint: false,
        isAutoStartMode: false,
        isMulti: false,
        coordinatorOrigin: null,
        roomNumber: null,
        battleSessionId: null,
        entryItemId: ITEM_ID,
        entryItemCount: 2,
        staminaCost: 12,
        dailyChallengePointId: null,
        eventId: null,
        rescueFragmentEligible: false,
        newbieRescueEligible: false,
        continueCount: 0,
        partyCompositionJson: null,
    })
}

function createMultiActiveQuest(playId = "multi-play") {
    return {
        questId: 1006003,
        category: 1,
        useBoostPoint: false,
        useBossBoostPoint: false,
        isAutoStartMode: false,
        isMulti: true,
        coordinatorOrigin: "local",
        roomNumber: "260396",
        battleSessionId: "battle-1",
        entryItemId: ITEM_ID,
        entryItemCount: 1,
        staminaCost: 10,
        playId,
        continueCount: 0,
        rescueFragmentEligible: true,
        newbieRescueEligible: false,
    }
}

function runMultiStart(playerId, activeQuest, staminaCost = 10) {
    return runStartEntryTransaction({
        playerId,
        entryCost: { itemId: ITEM_ID, itemCount: 1, stamina: staminaCost },
        staminaCost,
        partyId: 1,
        updatePartySlot: false,
        activeQuest,
        now: getRealNow(),
        abandonSingleActiveQuest: true,
    }, {
        transaction: operation => getDb().transaction(operation)(),
        getActiveQuest: getPlayerActiveQuestSync,
        abandonSingleActiveQuest: abandonSingleActiveQuestInTransaction,
        getPlayer: getPlayerSync,
        computeStamina: computeRealTimeStamina,
        withEntryItemInventory: withEntryItemInventoryWithinTransactionSync,
        updatePlayer: updatePlayerSync,
        persistActiveQuest,
        publishActiveQuest,
    })
}

test("multi start abandons an active single quest and refunds stamina and entry item in one transaction", () => {
    const playerId = createPlayer("refund")
    const now = setPlayerResources(playerId, { stamina: 40, itemAmount: 5 })
    assert.ok(now)
    insertSingleActiveQuest(playerId)
    activeQuests[playerId] = { ...getPlayerActiveQuestSync(playerId) }

    const multiQuest = createMultiActiveQuest()
    const result = runMultiStart(playerId, multiQuest)

    assert.equal(result.beforeStamina, 52, "refunded single stamina is visible before charging multi cost")
    assert.equal(result.afterStamina, 42)
    assert.deepEqual(result.itemList, { [ITEM_ID]: 6 })
    assert.deepEqual(buildStartEntryItemList(result), { [ITEM_ID]: 6 })

    const player = getPlayerSync(playerId)
    assert.equal(player.stamina, 42)
    const item = getDb().prepare(
        "SELECT amount FROM players_items WHERE id = ? AND player_id = ?",
    ).get(ITEM_ID, playerId)
    assert.equal(item.amount, 6)
    const stored = getPlayerActiveQuestSync(playerId)
    assert.equal(stored.isMulti, true)
    assert.equal(stored.playId, "multi-play")
    assert.equal(activeQuests[playerId].playId, "multi-play")
})

test("multi active quest still blocks multi start", () => {
    const playerId = createPlayer("multi-conflict")
    setPlayerResources(playerId, { stamina: 40, itemAmount: 5 })
    const multiQuest = createMultiActiveQuest("existing-multi")
    persistActiveQuest(playerId, multiQuest)

    assert.throws(
        () => runMultiStart(playerId, createMultiActiveQuest("next-multi")),
        ActiveQuestAlreadyExistsError,
    )
    const stored = getPlayerActiveQuestSync(playerId)
    assert.equal(stored.playId, "existing-multi")
    assert.equal(stored.isMulti, true)
    const player = getPlayerSync(playerId)
    assert.equal(player.stamina, 40)
})

test("failed multi entry rolls back the single quest abandonment and refund", () => {
    const playerId = createPlayer("rollback")
    setPlayerResources(playerId, { stamina: 0, itemAmount: 5 })
    insertSingleActiveQuest(playerId)
    activeQuests[playerId] = { ...getPlayerActiveQuestSync(playerId) }

    assert.throws(
        () => runMultiStart(playerId, createMultiActiveQuest("failed-multi"), 100),
        InsufficientStaminaError,
    )

    const stored = getPlayerActiveQuestSync(playerId)
    assert.equal(stored.isMulti, false)
    assert.equal(stored.playId, "single-play")
    assert.equal(stored.staminaCost, 12)
    assert.equal(stored.entryItemCount, 2)
    const player = getPlayerSync(playerId)
    assert.equal(player.stamina, 0)
    const item = getDb().prepare(
        "SELECT amount FROM players_items WHERE id = ? AND player_id = ?",
    ).get(ITEM_ID, playerId)
    assert.equal(item.amount, 5)
    assert.equal(activeQuests[playerId].playId, "single-play")
})
