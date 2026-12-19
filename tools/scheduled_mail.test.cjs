"use strict"

const assert = require("node:assert/strict")
const { randomUUID } = require("node:crypto")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const test = require("node:test")

require("./test-workflow/bootstrap.cjs").bootstrap()

const {
    installBundledGameplaySnapshot,
} = require("./helpers/install-bundled-gameplay-snapshot.cjs")
const restoreContentSnapshot = installBundledGameplaySnapshot()
test.after(restoreContentSnapshot)

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-mail-"))
const previousDataDirectory = process.env.DATA_DIR
process.env.DATA_DIR = databaseDirectory

const Fastify = require("fastify")
const data = require("../src/data")
const { insertAccountSync } = require("../src/data/domains/account")
const { getPlayerMailsSync, MailType } = require("../src/data/domains/mail")
const { insertDefaultPlayerSync } = require("../src/data/domains/player")
const {
    getScheduledMailDeliverySync,
} = require("../src/data/domains/scheduled-mail")
const { getGameCalendar } = require("../src/time/game-calendar-provider")
const {
    computeNextScheduledMailAt,
    ScheduledMailService,
} = require("../src/lib/scheduled-mail-service")
const adminMailRoutes = require("../src/routes/web_api/mail").default
const scheduledMailRoutes = require("../src/routes/web_api/scheduled-mail").default

let app
let playerA
let playerB
let accountC
let playerC

function responseJson(response) {
    return JSON.parse(response.payload)
}

function newAccount(label) {
    return insertAccountSync({
        appId: "wf_cn",
        idpAlias: "",
        idpCode: "test",
        idpId: `scheduled-mail-${label}-${randomUUID()}`,
        status: "normal",
    })
}

async function createRule(overrides = {}) {
    return app.inject({
        method: "POST",
        url: "/api/mail/schedules",
        payload: {
            enabled: true,
            targetType: "all",
            type: "3",
            number: "50",
            subject: "每日付费星导石",
            description: "每日定时发放",
            expirationDays: "7",
            sendHour: 9,
            sendMinute: 30,
            ...overrides,
        },
    })
}

test.before(async () => {
    data.initializeDatabase()
    playerA = insertDefaultPlayerSync(newAccount("a").id)
    playerB = insertDefaultPlayerSync(newAccount("b").id)
    accountC = newAccount("c")
    playerC = insertDefaultPlayerSync(accountC.id)

    app = Fastify({ logger: false })
    app.register(adminMailRoutes, { prefix: "/api/mail" })
    app.register(scheduledMailRoutes, { prefix: "/api/mail/schedules" })
    await app.ready()
})

test.after(async () => {
    await app?.close()
    data.closeDatabase()
    fs.rmSync(databaseDirectory, { recursive: true, force: true })
    if (previousDataDirectory === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previousDataDirectory
})

test("scheduled mail CRUD validates targets, attachment rules and time", async () => {
    const created = await createRule()
    assert.equal(created.statusCode, 201, created.payload)
    const rule = responseJson(created)
    assert.equal(rule.enabled, true)
    assert.equal(rule.targetType, "all")
    assert.equal(rule.mailType, MailType.PAID_VMONEY)
    assert.equal(rule.typeId, null)
    assert.equal(rule.count, 50)
    assert.equal(rule.expirationDays, 7)
    assert.equal(rule.sendHour, 9)
    assert.equal(rule.sendMinute, 30)
    assert.equal(rule.lastDelivery, null)
    assert.equal(typeof rule.nextSendAt, "string")

    const listed = await app.inject({ method: "GET", url: "/api/mail/schedules" })
    assert.equal(listed.statusCode, 200, listed.payload)
    assert.equal(responseJson(listed).some(item => item.id === rule.id), true)

    const updated = await app.inject({
        method: "PATCH",
        url: `/api/mail/schedules/${rule.id}`,
        payload: {
            targetType: "player",
            playerId: String(playerA.id),
            type: "3",
            number: "10",
            subject: "改发给指定存档",
            description: "每日测试",
            expirationDays: "3",
            sendHour: 10,
            sendMinute: 15,
            enabled: false,
        },
    })
    assert.equal(updated.statusCode, 200, updated.payload)
    const updatedRule = responseJson(updated)
    assert.equal(updatedRule.targetType, "player")
    assert.equal(updatedRule.playerId, playerA.id)
    assert.equal(updatedRule.accountId, null)
    assert.equal(updatedRule.count, 10)
    assert.equal(updatedRule.sendHour, 10)
    assert.equal(updatedRule.sendMinute, 15)
    assert.equal(updatedRule.enabled, false)
    assert.equal(updatedRule.nextSendAt, null)

    const enabled = await app.inject({
        method: "PATCH",
        url: `/api/mail/schedules/${rule.id}/enabled`,
        payload: { enabled: true },
    })
    assert.equal(enabled.statusCode, 200, enabled.payload)
    assert.equal(responseJson(enabled).enabled, true)
    assert.equal(typeof responseJson(enabled).nextSendAt, "string")

    const removed = await app.inject({
        method: "DELETE",
        url: `/api/mail/schedules/${rule.id}`,
    })
    assert.equal(removed.statusCode, 200, removed.payload)
    assert.equal(responseJson(removed).ok, true)
    assert.equal((await app.inject({ method: "GET", url: "/api/mail/schedules" })).payload, "[]")

    const invalidBodies = [
        { type: "11" },
        { targetType: "account", accountId: "999999" },
        { targetType: "player", playerId: "999999" },
        { sendHour: 24 },
        { sendMinute: 60 },
        { type: "1" },
        { expirationDays: "0" },
    ]
    for (const overrides of invalidBodies) {
        const response = await createRule(overrides)
        assert.equal(response.statusCode, 400, `${JSON.stringify(overrides)}: ${response.payload}`)
    }
})

test("computeNextScheduledMailAt uses the game calendar and rolls to tomorrow after the slot", () => {
    const calendar = getGameCalendar()
    const beforeMs = calendar.parseMasterTimestamp("2026-12-19 09:29:00")
    const dueMs = calendar.parseMasterTimestamp("2026-12-19 09:30:00")
    const tomorrowMs = calendar.parseMasterTimestamp("2026-12-20 09:30:00")
    const rule = { enabled: true, sendHour: 9, sendMinute: 30 }

    assert.equal(computeNextScheduledMailAt(rule, beforeMs), new Date(dueMs).toISOString())
    assert.equal(computeNextScheduledMailAt(rule, dueMs), new Date(tomorrowMs).toISOString())
    assert.equal(computeNextScheduledMailAt({ ...rule, enabled: false }, beforeMs), null)
})

test("ScheduledMailService sends once per day, catches up same day, and does not resend", async () => {
    const created = await createRule()
    assert.equal(created.statusCode, 201, created.payload)
    const rule = responseJson(created)
    const service = new ScheduledMailService({ getNowMs: () => 0 })
    const calendar = getGameCalendar()
    const beforeMs = calendar.parseMasterTimestamp("2026-12-19 09:29:00")
    const dueMs = calendar.parseMasterTimestamp("2026-12-19 09:30:00")
    const dateKey = calendar.formatMasterTimestamp(dueMs).slice(0, 10)

    assert.deepEqual(service.runDue(beforeMs), { checkedRules: 0, sent: 0, failed: 0 })
    assert.equal(getPlayerMailsSync(playerA.id, 1, 10).length, 0)

    assert.deepEqual(service.runDue(dueMs), { checkedRules: 1, sent: 3, failed: 0 })
    for (const player of [playerA, playerB, playerC]) {
        const mails = getPlayerMailsSync(player.id, 1, 10)
        assert.equal(mails.length, 1)
        assert.equal(mails[0].type, MailType.PAID_VMONEY)
        assert.equal(mails[0].type_id, null)
        assert.equal(mails[0].number, 50)
        assert.equal(mails[0].subject, "每日付费星导石")
        assert.equal(mails[0].description, "每日定时发放")
        assert.equal(mails[0].reward_period_limited, 1)
        assert.notEqual(mails[0].reward_limit_time, null)
        assert.equal(getScheduledMailDeliverySync(rule.id, dateKey, player.id)?.status, "sent")
    }

    assert.deepEqual(service.runDue(dueMs + 60_000), { checkedRules: 1, sent: 0, failed: 0 })
    assert.equal(getPlayerMailsSync(playerA.id, 1, 10).length, 1)

    const nextDayMs = calendar.parseMasterTimestamp("2026-12-20 09:30:00")
    assert.deepEqual(service.runDue(nextDayMs), { checkedRules: 1, sent: 3, failed: 0 })
    assert.equal(getPlayerMailsSync(playerA.id, 1, 10).length, 2)
})

test("ScheduledMailService resolves account targets and skips disabled or deleted targets", async () => {
    const service = new ScheduledMailService({ getNowMs: () => 0 })
    const calendar = getGameCalendar()
    const existing = responseJson(await app.inject({ method: "GET", url: "/api/mail/schedules" }))
    for (const item of existing) {
        const removed = await app.inject({ method: "DELETE", url: `/api/mail/schedules/${item.id}` })
        assert.equal(removed.statusCode, 200, removed.payload)
    }
    const accountD = newAccount("d")
    const playerD = insertDefaultPlayerSync(accountD.id)
    const playerAMailsBefore = getPlayerMailsSync(playerA.id, 1, 10).length
    const created = await createRule({
        targetType: "account",
        accountId: String(accountD.id),
        sendHour: 11,
        sendMinute: 0,
    })
    assert.equal(created.statusCode, 201, created.payload)
    const rule = responseJson(created)
    const dueMs = calendar.parseMasterTimestamp("2026-12-21 11:00:00")

    assert.deepEqual(service.runDue(dueMs), { checkedRules: 1, sent: 1, failed: 0 })
    assert.equal(getPlayerMailsSync(playerD.id, 1, 10).length, 1)
    assert.equal(getPlayerMailsSync(playerA.id, 1, 10).length, playerAMailsBefore)

    const disabled = await app.inject({
        method: "PATCH",
        url: `/api/mail/schedules/${rule.id}/enabled`,
        payload: { enabled: false },
    })
    assert.equal(disabled.statusCode, 200, disabled.payload)
    const nextDayMs = calendar.parseMasterTimestamp("2026-12-22 11:00:00")
    assert.deepEqual(service.runDue(nextDayMs), { checkedRules: 0, sent: 0, failed: 0 })
    assert.equal(getPlayerMailsSync(playerD.id, 1, 10).length, 1)
})
