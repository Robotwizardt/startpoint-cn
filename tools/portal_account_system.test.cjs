"use strict"

const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const test = require("node:test")
const Fastify = require("fastify")
const bcrypt = require("bcryptjs")
const { pack, unpack } = require("msgpackr")

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "portal-account-system-"))
process.env.DATA_DIR = databaseDirectory
process.env.RATE_LIMIT_PORTAL_AUTH_MAX = "1000"
process.env.RATE_LIMIT_PORTAL_BIND_MAX = "1000"
process.env.RATE_LIMIT_SIGNUP_MAX = "1000"
process.env.RATE_LIMIT_TAKEOVER_MAX = "1000"

require("./test-workflow/bootstrap.cjs").bootstrap()

const restoreContentSnapshot = require("./helpers/install-bundled-gameplay-snapshot.cjs")
    .installBundledGameplaySnapshot({
        additionalTableNames: [
            "gacha.json",
            "gacha_pool.json",
            "gacha_campaign_definitions.json",
            "stars_gacha_campaign.json",
            "gacha_exchange_rate.json",
            "cdndata/character_text.json",
            "event_activity.json",
            "special_exchange_campaign.json",
            "special_exchange_campaign_character.json",
            "special_exchange_campaign_equipment.json",
        ],
    })
process.once("exit", () => { restoreContentSnapshot() })

const data = require("../src/data")
const { getDb } = require("../src/data/db")
const { insertAccountSync, getAccountSync } = require("../src/data/domains/account")
const { insertDefaultPlayerSync, getPlayerSync } = require("../src/data/domains/player")
const { insertDeviceBindingSync, getDeviceBindingSync } = require("../src/data/domains/session")
const { getWebUserAccountByGameAccountIdSync, getWebUserDeviceSync, listWebUserOverviewSync } = require("../src/data/domains/portal")
const { MailType } = require("../src/data/domains/mail")
const { runDueAccountCleanupSync, setAccountAdminNoteSync, setAccountCleanupPolicySync } = require("../src/lib/account-cleanup")
const { installTakeoverUdidGuard } = require("../src/lib/takeover-access")
const { requireAdminApiToken } = require("../src/runtime/admin-auth")
const { setServerTimeOffset, getTimeOffset } = require("../src/utils")
const { createRoom, disbandRoom, addRoomMember } = require("../src/multi/room/manager")
const { discoverPlayerOwnedTablesSync } = require("../src/data/player-save/registry")
const { exportPlayerSaveV2Sync } = require("../src/data/player-save/v2")
const { encodeCnMsgpackPayload, registerCnMsgpackOnSend } = require("../src/routes/cn/msgpack")
const portalApiPlugin = require("../src/routes/portal/index").default
const cnToolRoutes = require("../src/routes/cn/tool").default
const cnLoadRoutes = require("../src/routes/cn/load").default
const takeoverRoutes = require("../src/routes/cn/takeOver").default

const previousTimeOffset = getTimeOffset()
setServerTimeOffset(Date.parse("2024-08-14T12:00:00.000Z") - Date.now())

let seq = 0
function createAccount(label) {
    const account = insertAccountSync({
        appId: "wf_cn",
        idpAlias: "",
        idpCode: "test",
        idpId: `${label}-${++seq}-${Date.now()}`,
        status: "normal",
    })
    const player = insertDefaultPlayerSync(account.id)
    return { account, player }
}

function createViewer(accountId, viewerId) {
    getDb().prepare(`
        INSERT INTO sessions (token, account_id, expires, type)
        VALUES (?, ?, ?, 2)
    `).run(String(viewerId), accountId, "2099-12-31T23:59:59.000Z")
}

function responseJson(response) {
    return JSON.parse(response.payload)
}

function decodeResponse(response) {
    const contentType = String(response.headers["content-type"] ?? "")
    return contentType.includes("application/x-msgpack")
        ? unpack(Buffer.from(response.body, "base64"))
        : response.json()
}

function extractSessionCookie(response) {
    const raw = response.headers["set-cookie"]
    const first = Array.isArray(raw) ? raw[0] : raw
    assert.ok(first, `missing set-cookie: ${response.payload}`)
    const match = /wf_portal_session=([^;]+)/.exec(String(first))
    assert.ok(match, `missing session cookie in ${first}`)
    return `wf_portal_session=${match[1]}`
}

function portalRequest(method, url, body, cookie, extraHeaders = {}) {
    const headers = { ...extraHeaders }
    if (cookie) headers.cookie = cookie
    if (body !== undefined) headers["content-type"] = "application/json"
    if (method !== "GET") headers["x-portal-request"] = "1"
    return app.inject({
        method,
        url,
        headers,
        payload: body === undefined ? undefined : JSON.stringify(body),
    })
}

async function registerPortal(username, password = "Passw0rd!") {
    const response = await portalRequest("POST", "/api/portal/auth/register", { username, password }, null)
    assert.equal(response.statusCode, 200, response.payload)
    return {
        response,
        cookie: extractSessionCookie(response),
        user: responseJson(response).user,
    }
}

function latestBindMail(playerId) {
    return getDb().prepare(`
        SELECT * FROM players_mails
        WHERE player_id = ? AND reason_id = 999998
        ORDER BY id DESC LIMIT 1
    `).get(playerId)
}

function codeFromMail(mail) {
    const match = /验证码为：(\d{6})/.exec(String(mail.description))
    assert.ok(match, `code missing from mail: ${mail.description}`)
    return match[1]
}

async function requestBindCode(cookie, playerInput, mode) {
    const response = await portalRequest("POST", "/api/portal/bind/request-code", { playerInput, mode }, cookie)
    return { response, body: responseJson(response) }
}

async function confirmBindCode(cookie, challengeId, code, extra = {}) {
    return portalRequest("POST", "/api/portal/bind/confirm", { challengeId, code, ...extra }, cookie)
}

let app

test.before(async () => {
    data.initializeDatabase()
    app = Fastify({ logger: false })
    registerCnMsgpackOnSend(app, encodeCnMsgpackPayload)
    app.addContentTypeParser(
        "application/x-www-form-urlencoded",
        { parseAs: "string" },
        (_request, body, done) => done(null, unpack(Buffer.from(body, "base64"))),
    )
    installTakeoverUdidGuard(app)
    await app.register(portalApiPlugin, { prefix: "/api/portal" })
    await app.register(cnToolRoutes, { prefix: "/api/index.php/tool" })
    await app.register(cnLoadRoutes, { prefix: "/api/index.php", assetProvider: { mode: "client-owned" } })
    await app.register(takeoverRoutes, { prefix: "/api/index.php" })
    await app.ready()
})

test.after(async () => {
    await app.close()
    data.closeDatabase()
    restoreContentSnapshot()
    setServerTimeOffset(previousTimeOffset)
    fs.rmSync(databaseDirectory, { recursive: true, force: true })
})

test("portal auth register/login/logout/me and uniform credential errors", async () => {
    const registered = await registerPortal("Alice_User")
    assert.equal(registered.user.username, "alice_user")
    const setCookie = String(registered.response.headers["set-cookie"])
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Lax/)
    assert.match(setCookie, /Path=\//)

    const duplicate = await portalRequest("POST", "/api/portal/auth/register", {
        username: "ALICE_USER",
        password: "AnotherPass1!",
    }, null)
    assert.equal(duplicate.statusCode, 409)
    assert.equal(responseJson(duplicate).code, "USERNAME_TAKEN")

    const shortPassword = await portalRequest("POST", "/api/portal/auth/register", {
        username: "shortpass",
        password: "1234567",
    }, null)
    assert.equal(shortPassword.statusCode, 400)
    assert.equal(responseJson(shortPassword).code, "INVALID_PASSWORD")

    const badUsername = await portalRequest("POST", "/api/portal/auth/register", {
        username: "Bad User!",
        password: "Passw0rd!",
    }, null)
    assert.equal(badUsername.statusCode, 400)
    assert.equal(responseJson(badUsername).code, "INVALID_USERNAME")

    const wrongPassword = await portalRequest("POST", "/api/portal/auth/login", {
        username: "alice_user",
        password: "WrongPass1!",
    }, null)
    const unknownUser = await portalRequest("POST", "/api/portal/auth/login", {
        username: "nobody_here",
        password: "WrongPass1!",
    }, null)
    assert.equal(wrongPassword.statusCode, 401)
    assert.equal(unknownUser.statusCode, 401)
    assert.deepEqual(responseJson(wrongPassword), responseJson(unknownUser))
    assert.equal(responseJson(wrongPassword).code, "INVALID_CREDENTIALS")

    const login = await portalRequest("POST", "/api/portal/auth/login", {
        username: "ALICE_USER",
        password: "Passw0rd!",
    }, null)
    assert.equal(login.statusCode, 200, login.payload)
    const loginCookie = extractSessionCookie(login)

    const me = await portalRequest("GET", "/api/portal/auth/me", undefined, loginCookie)
    assert.equal(me.statusCode, 200)
    assert.deepEqual(responseJson(me), {
        authenticated: true,
        user: { id: registered.user.id, username: "alice_user" },
    })

    const noCookie = await portalRequest("GET", "/api/portal/auth/me", undefined, null)
    assert.equal(noCookie.statusCode, 401)

    const logout = await portalRequest("POST", "/api/portal/auth/logout", {}, loginCookie)
    assert.equal(logout.statusCode, 200)
    assert.match(String(logout.headers["set-cookie"]), /Max-Age=0/)
    const afterLogout = await portalRequest("GET", "/api/portal/auth/me", undefined, loginCookie)
    assert.equal(afterLogout.statusCode, 401)
})

test("portal CSRF rejects missing header and mismatched Origin", async () => {
    const missingHeader = await app.inject({
        method: "POST",
        url: "/api/portal/auth/register",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ username: "csrf_user", password: "Passw0rd!" }),
    })
    assert.equal(missingHeader.statusCode, 403)
    assert.equal(responseJson(missingHeader).code, "CSRF_REJECTED")

    const badOrigin = await app.inject({
        method: "POST",
        url: "/api/portal/auth/register",
        headers: {
            "content-type": "application/json",
            "x-portal-request": "1",
            host: "portal.example.com",
            origin: "http://evil.example",
        },
        payload: JSON.stringify({ username: "csrf_user2", password: "Passw0rd!" }),
    })
    assert.equal(badOrigin.statusCode, 403)
    assert.equal(responseJson(badOrigin).code, "CSRF_REJECTED")

    const sameOrigin = await app.inject({
        method: "POST",
        url: "/api/portal/auth/register",
        headers: {
            "content-type": "application/json",
            "x-portal-request": "1",
            host: "portal.example.com",
            origin: "http://portal.example.com",
        },
        payload: JSON.stringify({ username: "csrf_user3", password: "Passw0rd!" }),
    })
    assert.equal(sameOrigin.statusCode, 200, sameOrigin.payload)
})

test("admin API scope rejects player portal cookie while portal stays outside admin auth", async (t) => {
    const { cookie } = await registerPortal("admin_iso_user")
    const adminApp = Fastify({ logger: false })
    adminApp.register(async (scope) => {
        requireAdminApiToken(scope, "test-admin-token")
        scope.get("/api/server/accounts", async () => ({ ok: true }))
        scope.get("/api/player/list", async () => ({ ok: true }))
        scope.get("/api/dlc/status", async () => ({ ok: true }))
    })
    adminApp.register(portalApiPlugin, { prefix: "/api/portal" })
    await adminApp.ready()
    t.after(() => adminApp.close())

    for (const url of ["/api/server/accounts", "/api/player/list", "/api/dlc/status"]) {
        const response = await adminApp.inject({
            method: "GET",
            url,
            headers: { cookie, authorization: `Bearer ${cookie}` },
        })
        assert.equal(response.statusCode, 401, `${url}: ${response.payload}`)
    }

    const adminOk = await adminApp.inject({
        method: "GET",
        url: "/api/server/accounts",
        headers: { authorization: "Bearer test-admin-token" },
    })
    assert.equal(adminOk.statusCode, 200)

    const portalMe = await adminApp.inject({
        method: "GET",
        url: "/api/portal/auth/me",
        headers: { cookie },
    })
    assert.equal(portalMe.statusCode, 200, portalMe.payload)
})

test("bind account flow: mail, attempts lockout, real-time expiry, replay, ownership protection", async () => {
    const { cookie, user } = await registerPortal("bind_owner")
    const { account, player } = createAccount("bind-account")
    const viewerId = 910000001
    createViewer(account.id, viewerId)
    insertDeviceBindingSync(710001, account.id)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("udid-bind-account", account.id)

    const first = await requestBindCode(cookie, String(viewerId), "account")
    assert.equal(first.response.statusCode, 200, first.response.payload)
    assert.equal(first.body.mode, "account")
    assert.equal(first.body.expiresInSeconds, 600)
    const challengeId = first.body.challengeId
    const mail = latestBindMail(player.id)
    assert.ok(mail)
    assert.equal(mail.type, MailType.FREE_MANA)
    assert.equal(mail.number, 1)
    assert.equal(mail.type_id, null)
    assert.equal(mail.reward_period_limited, 1)
    assert.equal(mail.receive_time, "0000-00-00 00:00:00")
    assert.match(mail.description, /::item::/)
    assert.match(mail.create_time, /^2024-08-14/)
    assert.match(mail.reward_limit_time, /^2024-08-15/)
    const code = codeFromMail(mail)
    const audit = getDb().prepare(`
        SELECT detail FROM web_account_audit
        WHERE web_user_id = ? AND action = 'bind_code_requested'
        ORDER BY id DESC LIMIT 1
    `).get(user.id)
    assert.ok(audit)
    assert.ok(!String(audit.detail).includes(code))

    const wrongCode = code === "000000" ? "111111" : "000000"
    for (let i = 1; i <= 5; i++) {
        const wrong = await confirmBindCode(cookie, challengeId, wrongCode)
        assert.equal(wrong.statusCode, 400, wrong.payload)
        assert.equal(responseJson(wrong).code, "CODE_INVALID")
        const row = getDb().prepare("SELECT attempts FROM web_bind_codes WHERE id = ?").get(challengeId)
        assert.equal(row.attempts, i)
    }
    const locked = await confirmBindCode(cookie, challengeId, code)
    assert.equal(locked.statusCode, 429)
    assert.equal(responseJson(locked).code, "CODE_TOO_MANY_ATTEMPTS")

    const cooldown = await requestBindCode(cookie, String(viewerId), "account")
    assert.equal(cooldown.response.statusCode, 429)
    assert.equal(cooldown.body.code, "CODE_RATE_LIMITED")

    getDb().prepare("UPDATE web_bind_codes SET created_at_ms = created_at_ms - ? WHERE id = ?")
        .run(61_000, challengeId)
    const second = await requestBindCode(cookie, String(viewerId), "account")
    assert.equal(second.response.statusCode, 200, second.response.payload)
    const secondMail = latestBindMail(player.id)
    const secondCode = codeFromMail(secondMail)
    const confirmed = await confirmBindCode(cookie, second.body.challengeId, secondCode, { label: "主账号" })
    assert.equal(confirmed.statusCode, 200, confirmed.payload)
    assert.equal(responseJson(confirmed).mode, "account")
    assert.equal(responseJson(confirmed).gameAccountId, account.id)

    const boundAccount = getWebUserAccountByGameAccountIdSync(account.id)
    assert.ok(boundAccount)
    assert.equal(boundAccount.web_user_id, user.id)
    assert.equal(boundAccount.active_device_id, 710001)
    assert.equal(boundAccount.label, "主账号")
    const boundDevice = getWebUserDeviceSync(710001)
    assert.ok(boundDevice)
    assert.equal(boundDevice.web_user_id, user.id)
    assert.equal(boundDevice.bound_udid, "udid-bind-account")

    const replay = await confirmBindCode(cookie, second.body.challengeId, secondCode)
    assert.equal(replay.statusCode, 409)
    assert.equal(responseJson(replay).code, "CODE_ALREADY_USED")

    const other = await registerPortal("bind_other")
    const steal = await requestBindCode(other.cookie, String(viewerId), "account")
    assert.equal(steal.response.statusCode, 409)
    assert.equal(steal.body.code, "ACCOUNT_ALREADY_BOUND")
    const duplicateOwn = await requestBindCode(cookie, String(viewerId), "account")
    assert.equal(duplicateOwn.response.statusCode, 409)
    assert.equal(duplicateOwn.body.code, "ACCOUNT_ALREADY_BOUND_TO_YOU")

    const overview = listWebUserOverviewSync(user.id)
    assert.equal(overview.accounts.length, 1)
    assert.equal(overview.accounts[0].gameAccountId, account.id)
    assert.equal(overview.accounts[0].viewerId, viewerId)
    assert.equal(overview.devices.length, 1)
    assert.equal(overview.devices[0].deviceId, 710001)

    // Real-time expiry must reject even while the virtual game clock is in 2024.
    const { account: expAccount, player: expPlayer } = createAccount("bind-expiry")
    const expViewer = 910000002
    createViewer(expAccount.id, expViewer)
    insertDeviceBindingSync(710002, expAccount.id)
    const expRequest = await requestBindCode(cookie, String(expViewer), "account")
    assert.equal(expRequest.response.statusCode, 200, expRequest.response.payload)
    const expCode = codeFromMail(latestBindMail(expPlayer.id))
    getDb().prepare("UPDATE web_bind_codes SET expires_at_ms = ? WHERE id = ?")
        .run(Date.now() - 1000, expRequest.body.challengeId)
    const expired = await confirmBindCode(cookie, expRequest.body.challengeId, expCode)
    assert.equal(expired.statusCode, 400)
    assert.equal(responseJson(expired).code, "CODE_EXPIRED")

    // accounts.id lookup works when no viewer session token matches.
    const { account: idAccount } = createAccount("bind-by-account-id")
    const byId = await requestBindCode(cookie, idAccount.id, "account")
    assert.equal(byId.response.statusCode, 200, byId.response.payload)
    const idRow = getDb().prepare("SELECT target_game_account_id FROM web_bind_codes WHERE id = ?")
        .get(byId.body.challengeId)
    assert.equal(idRow.target_game_account_id, idAccount.id)
})

test("bind second device flow preserves temporary shell account", async () => {
    const { cookie, user } = await registerPortal("device_owner")
    const { account: shell, player: shellPlayer } = createAccount("device-shell")
    const viewerId = 910000011
    createViewer(shell.id, viewerId)
    insertDeviceBindingSync(710011, shell.id)

    const request = await requestBindCode(cookie, String(viewerId), "device")
    assert.equal(request.response.statusCode, 200, request.response.payload)
    const mail = latestBindMail(shellPlayer.id)
    assert.equal(mail.subject, "新设备验证验证码")
    const code = codeFromMail(mail)
    const confirmed = await confirmBindCode(cookie, request.body.challengeId, code, { deviceName: "备用设备" })
    assert.equal(confirmed.statusCode, 200, confirmed.payload)
    assert.equal(responseJson(confirmed).mode, "device")
    assert.equal(responseJson(confirmed).deviceId, 710011)

    assert.ok(getAccountSync(shell.id), "shell account must be preserved")
    assert.ok(getPlayerSync(shellPlayer.id), "shell player save must be preserved")
    const device = getWebUserDeviceSync(710011)
    assert.ok(device)
    assert.equal(device.web_user_id, user.id)
    assert.equal(device.device_name, "备用设备")
    assert.equal(getWebUserAccountByGameAccountIdSync(shell.id), null)
    const audit = getDb().prepare(`
        SELECT 1 FROM web_account_audit WHERE web_user_id = ? AND action = 'bind_device'
    `).get(user.id)
    assert.ok(audit)
})

test("auto-kick on /tool/signup, untrusted device 403, co-op 409, legacy 516 guard", async (t) => {
    const { cookie, user } = await registerPortal("autokick_owner")
    const { account, player } = createAccount("autokick-main")
    const viewerId = 910000021
    createViewer(account.id, viewerId)
    insertDeviceBindingSync(710021, account.id)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("udid-device-A", account.id)

    const bindMain = await requestBindCode(cookie, String(viewerId), "account")
    assert.equal(bindMain.response.statusCode, 200, bindMain.response.payload)
    const bindMainCode = codeFromMail(latestBindMail(player.id))
    const bindMainConfirm = await confirmBindCode(cookie, bindMain.body.challengeId, bindMainCode)
    assert.equal(bindMainConfirm.statusCode, 200, bindMainConfirm.payload)

    const { account: shell, player: shellPlayer } = createAccount("autokick-shell")
    const shellViewer = 910000022
    createViewer(shell.id, shellViewer)
    insertDeviceBindingSync(710022, shell.id)
    const bindShell = await requestBindCode(cookie, String(shellViewer), "device")
    assert.equal(bindShell.response.statusCode, 200, bindShell.response.payload)
    const bindShellCode = codeFromMail(latestBindMail(shellPlayer.id))
    const bindShellConfirm = await confirmBindCode(cookie, bindShell.body.challengeId, bindShellCode, { deviceName: "Device B" })
    assert.equal(bindShellConfirm.statusCode, 200, bindShellConfirm.payload)

    // Device B is trusted for this web user and now points at the web-bound main account.
    getDb().prepare("UPDATE device_bindings SET account_id = ? WHERE device_id = ?").run(account.id, 710022)

    // Untrusted device C rejected with 403.
    insertDeviceBindingSync(710023, account.id)
    const untrusted = await app.inject({
        method: "POST",
        url: "/api/index.php/tool/signup",
        headers: { "content-type": "application/json", udid: "udid-device-C" },
        payload: { device_id: 710023, channelNo: "test" },
    })
    assert.equal(untrusted.statusCode, 403)
    assert.match(responseJson(untrusted).error, /Untrusted device/)
    const deniedAudit = getDb().prepare(`
        SELECT 1 FROM web_account_audit WHERE web_user_id = ? AND action = 'denied_untrusted_device'
    `).get(user.id)
    assert.ok(deniedAudit)

    // Co-op active room guard on cross-device auto-kick.
    const room = createRoom(viewerId, player.id, 1, 1, 1001001, 0, 341005)
    try {
        const coopRejected = await app.inject({
            method: "POST",
            url: "/api/index.php/tool/signup",
            headers: { "content-type": "application/json", udid: "udid-device-B" },
            payload: { device_id: 710022, channelNo: "test" },
        })
        assert.equal(coopRejected.statusCode, 409, coopRejected.body)
        assert.match(responseJson(coopRejected).error, /multiplayer room/)
    } finally {
        disbandRoom(room.room_number)
    }
    const coopAudit = getDb().prepare(`
        SELECT 1 FROM web_account_audit WHERE web_user_id = ? AND action = 'denied_coop_active'
    `).get(user.id)
    assert.ok(coopAudit)

    // Auto-kick: device B logs into the web-bound account.
    const autoKick = await app.inject({
        method: "POST",
        url: "/api/index.php/tool/signup",
        headers: { "content-type": "application/json", udid: "udid-device-B-real" },
        payload: { device_id: 710022, channelNo: "test" },
    })
    assert.equal(autoKick.statusCode, 200, autoKick.body)
    const decoded = decodeResponse(autoKick)
    assert.ok(decoded.data_headers.viewer_id)
    const bound = getWebUserAccountByGameAccountIdSync(account.id)
    assert.equal(bound.active_device_id, 710022)
    assert.equal(getAccountSync(account.id).takeoverUdid, "udid-device-B-real")
    assert.equal(getWebUserDeviceSync(710022).bound_udid, "udid-device-B-real")
    assert.ok(getDb().prepare(`
        SELECT 1 FROM web_account_audit WHERE web_user_id = ? AND action = 'auto_kick'
    `).get(user.id))

    const oldAccess = await app.inject({
        method: "POST",
        url: "/api/index.php/tool/get_header_response",
        headers: { "content-type": "application/json", udid: "udid-device-A" },
        payload: { viewer_id: viewerId },
    })
    assert.equal(oldAccess.statusCode, 200)
    assert.equal(decodeResponse(oldAccess).data_headers.result_code, 516)

    const newAccess = await app.inject({
        method: "POST",
        url: "/api/index.php/tool/get_header_response",
        headers: { "content-type": "application/json", udid: "udid-device-B-real" },
        payload: { viewer_id: viewerId },
    })
    assert.equal(newAccess.statusCode, 200)
    assert.notEqual(decodeResponse(newAccess).data_headers.result_code, 516)
})

test("legacy unbound /tool/signup behavior is unchanged", async () => {
    const legacyDevice = 710031
    const first = await app.inject({
        method: "POST",
        url: "/api/index.php/tool/signup",
        headers: { "content-type": "application/json", udid: "legacy-udid" },
        payload: { device_id: legacyDevice, channelNo: "test" },
    })
    assert.equal(first.statusCode, 200, first.body)
    const firstDecoded = decodeResponse(first)
    assert.equal(firstDecoded.data.newAccount, 1)
    const viewerId = firstDecoded.data_headers.viewer_id
    assert.ok(viewerId)
    const binding = getDeviceBindingSync(legacyDevice)
    assert.ok(binding)

    const second = await app.inject({
        method: "POST",
        url: "/api/index.php/tool/signup",
        headers: { "content-type": "application/json", udid: "legacy-udid" },
        payload: { device_id: legacyDevice, channelNo: "test" },
    })
    assert.equal(second.statusCode, 200, second.body)
    const secondDecoded = decodeResponse(second)
    assert.equal(secondDecoded.data.newAccount, 0)
    assert.equal(secondDecoded.data_headers.viewer_id, viewerId)
    assert.equal(getAccountSync(binding.account_id).takeoverUdid, null)
})

test("switch device account updates bindings, blocks active room, and /load returns 516", async (t) => {
    const { cookie, user } = await registerPortal("switch_owner")
    const { account: accountA, player: playerA } = createAccount("switch-A")
    const { account: accountB, player: playerB } = createAccount("switch-B")
    const viewerA = 910000041
    const viewerB = 910000042
    createViewer(accountA.id, viewerA)
    createViewer(accountB.id, viewerB)
    insertDeviceBindingSync(710041, accountA.id)
    insertDeviceBindingSync(710042, accountB.id)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("udid-switch-A", accountA.id)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("udid-switch-B", accountB.id)

    for (const [viewer, player, account] of [
        [viewerA, playerA, accountA],
        [viewerB, playerB, accountB],
    ]) {
        const request = await requestBindCode(cookie, String(viewer), "account")
        assert.equal(request.response.statusCode, 200, request.response.payload)
        const code = codeFromMail(latestBindMail(player.id))
        const confirmed = await confirmBindCode(cookie, request.body.challengeId, code)
        assert.equal(confirmed.statusCode, 200, confirmed.payload)
        assert.equal(getWebUserAccountByGameAccountIdSync(account.id).web_user_id, user.id)
    }

    const room = createRoom(viewerA, playerA.id, 1, 1, 1001001, 0, 341005)
    try {
        const blocked = await portalRequest("POST", "/api/portal/devices/switch-account", {
            deviceId: 710042,
            gameAccountId: accountA.id,
        }, cookie)
        assert.equal(blocked.statusCode, 409, blocked.payload)
        assert.equal(responseJson(blocked).code, "ACTIVE_MULTI_ROOM")
    } finally {
        disbandRoom(room.room_number)
    }

    const switched = await portalRequest("POST", "/api/portal/devices/switch-account", {
        deviceId: 710042,
        gameAccountId: accountA.id,
    }, cookie)
    assert.equal(switched.statusCode, 200, switched.payload)
    assert.equal(responseJson(switched).previousGameAccountId, accountB.id)
    assert.equal(getDeviceBindingSync(710042).account_id, accountA.id)
    assert.equal(getWebUserAccountByGameAccountIdSync(accountA.id).active_device_id, 710042)
    assert.equal(getAccountSync(accountA.id).takeoverUdid, "udid-switch-B")
    assert.equal(getWebUserAccountByGameAccountIdSync(accountB.id).active_device_id, null)
    assert.equal(getAccountSync(accountB.id).takeoverUdid, null)

    const staleLoad = await app.inject({
        method: "POST",
        url: "/api/index.php/load",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            res_ver: "1.4.54",
        },
        payload: pack({ keychain: viewerB, device_id: 710042, device_token: "test" }).toString("base64"),
    })
    assert.equal(staleLoad.statusCode, 200, staleLoad.body)
    assert.equal(decodeResponse(staleLoad).data_headers.result_code, 516)
})

test("cleanup skips web-bound accounts and legacy takeover rejects web-bound target/source", async () => {
    const { user } = await registerPortal("cleanup_owner")
    const { account: boundAccount } = createAccount("cleanup-bound")
    getDb().prepare("INSERT INTO web_user_accounts (game_account_id, web_user_id, linked_at) VALUES (?, ?, ?)")
        .run(boundAccount.id, user.id, new Date().toISOString())
    setAccountAdminNoteSync(boundAccount.id, null)
    setAccountCleanupPolicySync(boundAccount.id, "delete_after_timeout", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000))
    assert.equal(getAccountSync(boundAccount.id).adminNote, null)
    assert.equal(runDueAccountCleanupSync(new Date()), 0)
    assert.ok(getAccountSync(boundAccount.id))

    // Target is web-bound.
    const { account: target } = createAccount("takeover-web-target")
    const targetViewer = 910000051
    createViewer(target.id, targetViewer)
    getDb().prepare("UPDATE accounts SET takeover_password_hash = ?, takeover_udid = ? WHERE id = ?")
        .run(bcrypt.hashSync("Abc12345", 4), "takeover-target-udid", target.id)
    getDb().prepare("INSERT INTO web_user_accounts (game_account_id, web_user_id, linked_at) VALUES (?, ?, ?)")
        .run(target.id, user.id, new Date().toISOString())

    const { account: source } = createAccount("takeover-web-source")
    const sourceViewer = 910000052
    createViewer(source.id, sourceViewer)
    insertDeviceBindingSync(710052, source.id)

    const rejectedTarget = await app.inject({
        method: "POST",
        url: "/api/index.php/take_over/take_over_by_take_over_data",
        headers: { "content-type": "application/json", udid: "new-udid" },
        payload: {
            viewer_id: sourceViewer,
            input_viewer_id: targetViewer,
            input_password: "Abc12345",
            device_id: 710052,
        },
    })
    assert.equal(rejectedTarget.statusCode, 200)
    assert.equal(decodeResponse(rejectedTarget).data_headers.result_code, 3204)
    assert.ok(getAccountSync(target.id))
    assert.ok(getAccountSync(source.id))

    // Source is web-bound; target is not.
    const { account: unboundTarget } = createAccount("takeover-unbound-target")
    const unboundTargetViewer = 910000053
    createViewer(unboundTarget.id, unboundTargetViewer)
    getDb().prepare("UPDATE accounts SET takeover_password_hash = ?, takeover_udid = ? WHERE id = ?")
        .run(bcrypt.hashSync("Abc12345", 4), "takeover-unbound-target-udid", unboundTarget.id)

    const { account: boundSource } = createAccount("takeover-bound-source")
    const boundSourceViewer = 910000054
    createViewer(boundSource.id, boundSourceViewer)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("bound-source-udid", boundSource.id)
    insertDeviceBindingSync(710054, boundSource.id)
    getDb().prepare("INSERT INTO web_user_accounts (game_account_id, web_user_id, linked_at) VALUES (?, ?, ?)")
        .run(boundSource.id, user.id, new Date().toISOString())

    const rejectedSource = await app.inject({
        method: "POST",
        url: "/api/index.php/take_over/take_over_by_take_over_data",
        headers: { "content-type": "application/json", udid: "bound-source-udid" },
        payload: {
            viewer_id: boundSourceViewer,
            input_viewer_id: unboundTargetViewer,
            input_password: "Abc12345",
            device_id: 710054,
        },
    })
    assert.equal(rejectedSource.statusCode, 200)
    assert.equal(decodeResponse(rejectedSource).data_headers.result_code, 3204)
    assert.ok(getAccountSync(boundSource.id))
    assert.ok(getAccountSync(unboundTarget.id))
})

test("rename/unbind never touch admin_note or delete accounts and saves", async () => {
    const { cookie, user } = await registerPortal("manage_owner")
    const { account, player } = createAccount("manage-account")
    const viewerId = 910000061
    createViewer(account.id, viewerId)
    insertDeviceBindingSync(710061, account.id)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("udid-manage", account.id)
    setAccountAdminNoteSync(account.id, "管理员备注")

    const bind = await requestBindCode(cookie, String(viewerId), "account")
    const code = codeFromMail(latestBindMail(player.id))
    const confirmed = await confirmBindCode(cookie, bind.body.challengeId, code, { label: "初始" })
    assert.equal(confirmed.statusCode, 200, confirmed.payload)

    const renameDevice = await portalRequest("POST", "/api/portal/devices/rename", {
        deviceId: 710061,
        deviceName: "  新设备名  ",
    }, cookie)
    assert.equal(renameDevice.statusCode, 200, renameDevice.payload)
    assert.equal(responseJson(renameDevice).deviceName, "新设备名")
    assert.equal(getWebUserDeviceSync(710061).device_name, "新设备名")

    const renameLabel = await portalRequest("POST", "/api/portal/accounts/rename-label", {
        gameAccountId: account.id,
        label: "  新标签  ",
    }, cookie)
    assert.equal(renameLabel.statusCode, 200, renameLabel.payload)
    assert.equal(responseJson(renameLabel).label, "新标签")
    assert.equal(getWebUserAccountByGameAccountIdSync(account.id).label, "新标签")
    assert.equal(getAccountSync(account.id).adminNote, "管理员备注")

    const unbindDevice = await portalRequest("POST", "/api/portal/devices/unbind", {
        deviceId: 710061,
    }, cookie)
    assert.equal(unbindDevice.statusCode, 200, unbindDevice.payload)
    assert.equal(getWebUserDeviceSync(710061), null)
    assert.equal(getWebUserAccountByGameAccountIdSync(account.id).active_device_id, null)
    assert.equal(getAccountSync(account.id).takeoverUdid, null)
    assert.ok(getDeviceBindingSync(710061), "device_bindings must be preserved")
    assert.ok(getAccountSync(account.id))
    assert.ok(getPlayerSync(player.id))
    assert.equal(getAccountSync(account.id).adminNote, "管理员备注")

    const unbindAccount = await portalRequest("POST", "/api/portal/accounts/unbind", {
        gameAccountId: account.id,
    }, cookie)
    assert.equal(unbindAccount.statusCode, 200, unbindAccount.payload)
    assert.equal(getWebUserAccountByGameAccountIdSync(account.id), null)
    assert.ok(getAccountSync(account.id))
    assert.ok(getPlayerSync(player.id))
    assert.equal(getAccountSync(account.id).adminNote, "管理员备注")
    const overview = listWebUserOverviewSync(user.id)
    assert.equal(overview.accounts.length, 0)
})

test("player-owned table discovery and V2 save export exclude all web_* tables", () => {
    const tables = discoverPlayerOwnedTablesSync(getDb())
    assert.ok(tables.length > 0)
    assert.equal(tables.filter(name => name.startsWith("web_")).length, 0)
    for (const table of ["web_users", "web_user_sessions", "web_user_accounts", "web_user_devices", "web_bind_codes", "web_account_audit"]) {
        assert.ok(!tables.includes(table), `${table} must not be player-owned`)
    }

    const { player } = createAccount("save-export")
    const snapshot = exportPlayerSaveV2Sync(player.id)
    for (const domain of Object.values(snapshot.domains)) {
        for (const tableName of Object.keys(domain.tables)) {
            assert.ok(!tableName.startsWith("web_"), `${tableName} leaked into V2 save export`)
        }
    }
})

test("self-service delete bound account enforces password, ownership, co-op guard, cascades, and allows fresh signup", async () => {
    const owner = await registerPortal("delowner", "Passw0rd!")
    const other = await registerPortal("delother", "Passw0rd!")
    const owned = createAccount("del-owned")
    const ownedViewerId = 910000081
    createViewer(owned.account.id, ownedViewerId)
    insertDeviceBindingSync(881001, owned.account.id)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("del-udid-1", owned.account.id)

    const unbound = createAccount("del-unbound")
    const unboundViewerId = 910000082
    createViewer(unbound.account.id, unboundViewerId)
    insertDeviceBindingSync(881002, unbound.account.id)

    const bind = await requestBindCode(owner.cookie, String(ownedViewerId), "account")
    assert.equal(bind.response.statusCode, 200, bind.response.payload)
    const code = codeFromMail(latestBindMail(owned.player.id))
    const confirmed = await confirmBindCode(owner.cookie, bind.body.challengeId, code, { label: "待删存档" })
    assert.equal(confirmed.statusCode, 200, confirmed.payload)

    // Wrong password rejected
    const badPw = await portalRequest("POST", "/api/portal/accounts/delete", {
        gameAccountId: owned.account.id,
        password: "WrongPassword1!",
    }, owner.cookie)
    assert.equal(badPw.statusCode, 401, badPw.payload)
    assert.ok(getAccountSync(owned.account.id))

    // Another web user cannot delete owner's account
    const forbidden = await portalRequest("POST", "/api/portal/accounts/delete", {
        gameAccountId: owned.account.id,
        password: "Passw0rd!",
    }, other.cookie)
    assert.equal(forbidden.statusCode, 403, forbidden.payload)
    assert.ok(getAccountSync(owned.account.id))

    // Unbound account cannot be deleted from portal
    const unboundRes = await portalRequest("POST", "/api/portal/accounts/delete", {
        gameAccountId: unbound.account.id,
        password: "Passw0rd!",
    }, owner.cookie)
    assert.equal(unboundRes.statusCode, 404, unboundRes.payload)
    assert.ok(getAccountSync(unbound.account.id))

    // Active co-op room blocks deletion with 409
    const room = createRoom(1, 1001001, owned.player.id, ownedViewerId, 1, 0, 101)
    addRoomMember(room.room_number, { nodeSessionId: "embedded", viewerId: ownedViewerId })
    try {
        const roomBlocked = await portalRequest("POST", "/api/portal/accounts/delete", {
            gameAccountId: owned.account.id,
            password: "Passw0rd!",
        }, owner.cookie)
        assert.equal(roomBlocked.statusCode, 409, roomBlocked.payload)
        assert.equal(responseJson(roomBlocked).code, "ACTIVE_MULTI_ROOM")
        assert.ok(getAccountSync(owned.account.id))
    } finally {
        disbandRoom(room.room_number)
    }

    // Valid deletion cascades account/player/session/device_bindings, keeps web_user_devices, writes audits
    const deleted = await portalRequest("POST", "/api/portal/accounts/delete", {
        gameAccountId: owned.account.id,
        password: "Passw0rd!",
    }, owner.cookie)
    assert.equal(deleted.statusCode, 200, deleted.payload)
    const deletedJson = responseJson(deleted)
    assert.equal(deletedJson.ok, true)
    assert.equal(deletedJson.deletedGameAccountId, owned.account.id)
    assert.deepEqual(deletedJson.deletedPlayerIds, [owned.player.id])

    assert.equal(getAccountSync(owned.account.id), null)
    assert.equal(getPlayerSync(owned.player.id), null)
    assert.equal(getDeviceBindingSync(881001), null)
    assert.equal(getWebUserAccountByGameAccountIdSync(owned.account.id), null)
    assert.ok(getWebUserDeviceSync(881001), "trusted device record must remain after save deletion")

    const cleanupAudit = getDb().prepare(
        "SELECT reason, player_count FROM account_cleanup_audit WHERE account_id = ? ORDER BY id DESC LIMIT 1",
    ).get(owned.account.id)
    assert.equal(cleanupAudit.reason, "portal_self_delete")
    assert.equal(cleanupAudit.player_count, 1)
    const webAudit = getDb().prepare(
        "SELECT action FROM web_account_audit WHERE web_user_id = ? AND game_account_id = ? AND action = 'delete_account'",
    ).get(owner.user.id, owned.account.id)
    assert.ok(webAudit)

    // Reopening the game on the same device creates a brand-new fresh account/save
    const res = await app.inject({
        method: "POST",
        url: "/api/index.php/tool/signup",
        headers: { udid: "del-udid-1" },
        payload: { device_id: 881001, channelNo: "1" },
    })
    assert.equal(res.statusCode, 200, res.payload)
    const newBinding = getDeviceBindingSync(881001)
    assert.ok(newBinding)
    assert.notEqual(newBinding.account_id, owned.account.id)
    assert.equal(getWebUserAccountByGameAccountIdSync(newBinding.account_id), null)
})

test("skip owned character stories clears only owned unread episodes idempotently with rewards and guards", async () => {
    const { insertDefaultPlayerCharacterSync } = require("../src/data/domains/character")
    const { getPlayerSingleQuestProgressSync, insertPlayerQuestProgressSync } = require("../src/data/domains/quest")
    const { getCharacterStoryQuestIds } = require("../src/lib/mission")

    const owner = await registerPortal("storyowner", "Passw0rd!")
    const other = await registerPortal("storyother", "Passw0rd!")

    const owned = createAccount("story-owned")
    const ownedViewerId = 910000091
    createViewer(owned.account.id, ownedViewerId)
    insertDeviceBindingSync(882001, owned.account.id)
    const unbound = createAccount("story-unbound")

    // Bind owner's account
    const bind = await requestBindCode(owner.cookie, String(ownedViewerId), "account")
    assert.equal(bind.response.statusCode, 200, bind.response.payload)
    const code = codeFromMail(latestBindMail(owned.player.id))
    const confirmed = await confirmBindCode(owner.cookie, bind.body.challengeId, code, { label: "剧情测试号" })
    assert.equal(confirmed.statusCode, 200, confirmed.payload)

    // Ensure player owns character 1 (Alk) and NOT character 111001
    // (or pick a known character with story quests that isn't already owned)
    const { getPlayerCharactersSync } = require("../src/data/domains/character")
    const ownedBeforeMap = getPlayerCharactersSync(owned.player.id)
    if (!ownedBeforeMap[1]) insertDefaultPlayerCharacterSync(owned.player.id, 1)
    const allOwnedIds = Object.keys(getPlayerCharactersSync(owned.player.id))
    const ownedStoryIds = []
    for (const cid of allOwnedIds) {
        for (const qid of getCharacterStoryQuestIds(cid)) ownedStoryIds.push(qid)
    }
    const uniqueOwnedStoryIds = [...new Set(ownedStoryIds)].sort((a, b) => a - b)
    assert.ok(uniqueOwnedStoryIds.length >= 2, `expected owned character story quests, got ${uniqueOwnedStoryIds.length}`)

    // Mark the first owned episode already finished; remaining should be skipped
    const preFinishedQuestId = uniqueOwnedStoryIds[0]
    insertPlayerQuestProgressSync(owned.player.id, 3, {
        questId: preFinishedQuestId,
        finished: true,
        clearRank: 5,
    })

    // Pick one unowned character's story quest to confirm it is NOT touched
    const candidateUnownedChar = [111001, 111002, 111003, 121001, 131001, 211001]
        .find(cid => !getPlayerCharactersSync(owned.player.id)[cid] && getCharacterStoryQuestIds(cid).length > 0)
    assert.ok(candidateUnownedChar, "expected at least one unowned character with story quests")
    const unownedQuestId = getCharacterStoryQuestIds(candidateUnownedChar)[0]

    // Another web user rejected 403
    const forbidden = await portalRequest("POST", "/api/portal/accounts/skip-character-stories", {
        gameAccountId: owned.account.id,
    }, other.cookie)
    assert.equal(forbidden.statusCode, 403, forbidden.payload)

    // Unbound account rejected 404
    const notBound = await portalRequest("POST", "/api/portal/accounts/skip-character-stories", {
        gameAccountId: unbound.account.id,
    }, owner.cookie)
    assert.equal(notBound.statusCode, 404, notBound.payload)

    // Active co-op room blocks skipping with 409
    const room = createRoom(1, 1001001, owned.player.id, ownedViewerId, 1, 0, 101)
    addRoomMember(room.room_number, { nodeSessionId: "embedded", viewerId: ownedViewerId })
    try {
        const roomBlocked = await portalRequest("POST", "/api/portal/accounts/skip-character-stories", {
            gameAccountId: owned.account.id,
        }, owner.cookie)
        assert.equal(roomBlocked.statusCode, 409, roomBlocked.payload)
        assert.equal(responseJson(roomBlocked).code, "ACTIVE_MULTI_ROOM")
    } finally {
        disbandRoom(room.room_number)
    }

    const beforeVmoney = getPlayerSync(owned.player.id).freeVmoney
    const expectedSkipped = uniqueOwnedStoryIds.length - 1
    const firstRun = await portalRequest("POST", "/api/portal/accounts/skip-character-stories", {
        gameAccountId: owned.account.id,
    }, owner.cookie)
    assert.equal(firstRun.statusCode, 200, firstRun.payload)
    const firstJson = responseJson(firstRun)
    const afterFirstVmoney = getPlayerSync(owned.player.id).freeVmoney
    assert.equal(firstJson.ok, true)
    assert.equal(firstJson.skippedCount, expectedSkipped)
    assert.ok(firstJson.freeVmoneyGranted >= expectedSkipped * 15, `expected at least ${expectedSkipped * 15} beads, got ${firstJson.freeVmoneyGranted}`)
    assert.equal(firstJson.freeVmoneyGranted, afterFirstVmoney - beforeVmoney)

    for (const qid of uniqueOwnedStoryIds) {
        assert.equal(getPlayerSingleQuestProgressSync(owned.player.id, 3, qid)?.finished, true)
    }
    assert.equal(getPlayerSingleQuestProgressSync(owned.player.id, 3, unownedQuestId), null)

    const audit = getDb().prepare(
        "SELECT detail FROM web_account_audit WHERE web_user_id = ? AND game_account_id = ? AND action = 'skip_character_stories'",
    ).get(owner.user.id, owned.account.id)
    assert.ok(audit)
    assert.match(audit.detail, new RegExp(`skipped=${expectedSkipped}`))

    // Second run is strictly idempotent: 0 skipped, 0 extra rewards
    const secondRun = await portalRequest("POST", "/api/portal/accounts/skip-character-stories", {
        gameAccountId: owned.account.id,
    }, owner.cookie)
    assert.equal(secondRun.statusCode, 200, secondRun.payload)
    const secondJson = responseJson(secondRun)
    assert.equal(secondJson.skippedCount, 0)
    assert.equal(secondJson.freeVmoneyGranted, 0)
    assert.equal(getPlayerSync(owned.player.id).freeVmoney, afterFirstVmoney)
})

test("redeem character selector ticket enforces ownership, co-op guard, ticket stock, pool whitelist, new & duplicate grants, and audit", async () => {
    const { getPlayerCharacterSync, getPlayerCharactersSync } = require("../src/data/domains/character")
    const { getPlayerItemSync } = require("../src/data/domains/item")
    const { setPlayerItemForMaintenanceSync } = require("../src/data/domains/item-maintenance")

    const owner = await registerPortal("selowner", "Passw0rd!")
    const other = await registerPortal("selother", "Passw0rd!")
    const owned = createAccount("sel-owned")
    const ownedViewerId = 910000101
    createViewer(owned.account.id, ownedViewerId)
    insertDeviceBindingSync(881021, owned.account.id)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("sel-udid-1", owned.account.id)

    const unbound = createAccount("sel-unbound")

    const bind = await requestBindCode(owner.cookie, String(ownedViewerId), "account")
    assert.equal(bind.response.statusCode, 200, bind.response.payload)
    const code = codeFromMail(latestBindMail(owned.player.id))
    const confirmed = await confirmBindCode(owner.cookie, bind.body.challengeId, code, { label: "自选测试号" })
    assert.equal(confirmed.statusCode, 200, confirmed.payload)

    // Give 1x 999002 (特别角色自选券) and 1x 999010 (新手限定角色自选券)
    setPlayerItemForMaintenanceSync(owned.player.id, 999002, 1)
    setPlayerItemForMaintenanceSync(owned.player.id, 999010, 1)

    // Overview reflects combined selector ticket count = 2
    const overviewResp = await portalRequest("GET", "/api/portal/overview", undefined, owner.cookie)
    assert.equal(overviewResp.statusCode, 200, overviewResp.payload)
    const accountSummary = responseJson(overviewResp).accounts.find(a => a.gameAccountId === owned.account.id)
    assert.equal(accountSummary.selectorTicketCount, 2)

    // Access control on GET selector-exchange
    assert.equal(
        (await portalRequest("GET", `/api/portal/accounts/${owned.account.id}/selector-exchange`, undefined, null)).statusCode,
        401,
    )
    assert.equal(
        (await portalRequest("GET", `/api/portal/accounts/${owned.account.id}/selector-exchange`, undefined, other.cookie)).statusCode,
        403,
    )
    assert.equal(
        (await portalRequest("GET", `/api/portal/accounts/${unbound.account.id}/selector-exchange`, undefined, owner.cookie)).statusCode,
        404,
    )

    const optionsResp = await portalRequest(
        "GET",
        `/api/portal/accounts/${owned.account.id}/selector-exchange`,
        undefined,
        owner.cookie,
    )
    assert.equal(optionsResp.statusCode, 200, optionsResp.payload)
    const options = responseJson(optionsResp)
    assert.equal(options.tickets.length, 4)
    assert.equal(options.tickets.find(t => t.itemId === 999002).count, 1)
    assert.equal(options.tickets.find(t => t.itemId === 999010).count, 1)
    assert.equal(options.tickets.find(t => t.itemId === 990007).count, 0)
    assert.ok(options.characters.length >= 400, `expected full gacha pool, got ${options.characters.length}`)
    assert.equal(options.characters.some(c => c.id === 700001), false, "assist NPC must not be selectable")

    const ownedMap = getPlayerCharactersSync(owned.player.id)
    const targetNew = options.characters.find(c => c.rarity === 5 && !ownedMap[c.id])
    assert.ok(targetNew, "expected an unowned 5-star gacha character")
    assert.equal(targetNew.owned, false)

    // Forbidden & invalid inputs
    const forbidden = await portalRequest("POST", "/api/portal/accounts/redeem-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999002,
        characterId: targetNew.id,
    }, other.cookie)
    assert.equal(forbidden.statusCode, 403)

    const invalidTicket = await portalRequest("POST", "/api/portal/accounts/redeem-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999001,
        characterId: targetNew.id,
    }, owner.cookie)
    assert.equal(invalidTicket.statusCode, 400)
    assert.equal(responseJson(invalidTicket).code, "INVALID_TICKET")

    const invalidNpc = await portalRequest("POST", "/api/portal/accounts/redeem-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999002,
        characterId: 700001,
    }, owner.cookie)
    assert.equal(invalidNpc.statusCode, 400)
    assert.equal(responseJson(invalidNpc).code, "INVALID_CHARACTER")

    const noStock = await portalRequest("POST", "/api/portal/accounts/redeem-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 990007,
        characterId: targetNew.id,
    }, owner.cookie)
    assert.equal(noStock.statusCode, 409)
    assert.equal(responseJson(noStock).code, "INSUFFICIENT_TICKET")

    // Active co-op room blocks redemption with 409
    const room = createRoom(1, 1001001, owned.player.id, ownedViewerId, 1, 0, 101)
    addRoomMember(room.room_number, { nodeSessionId: "embedded", viewerId: ownedViewerId })
    try {
        const roomBlocked = await portalRequest("POST", "/api/portal/accounts/redeem-selector-ticket", {
            gameAccountId: owned.account.id,
            ticketItemId: 999002,
            characterId: targetNew.id,
        }, owner.cookie)
        assert.equal(roomBlocked.statusCode, 409, roomBlocked.payload)
        assert.equal(responseJson(roomBlocked).code, "ACTIVE_MULTI_ROOM")
    } finally {
        disbandRoom(room.room_number)
    }

    // Redeem unowned 5-star character using 999002
    const redeemNew = await portalRequest("POST", "/api/portal/accounts/redeem-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999002,
        characterId: targetNew.id,
    }, owner.cookie)
    assert.equal(redeemNew.statusCode, 200, redeemNew.payload)
    const redeemNewJson = responseJson(redeemNew)
    assert.equal(redeemNewJson.ok, true)
    assert.equal(redeemNewJson.ticketItemId, 999002)
    assert.equal(redeemNewJson.ticketCountAfter, 0)
    assert.equal(redeemNewJson.character.id, targetNew.id)
    assert.equal(redeemNewJson.isNew, true)
    assert.equal(redeemNewJson.compensationItem, null)
    assert.equal(getPlayerItemSync(owned.player.id, 999002), 0)
    assert.ok(getPlayerCharacterSync(owned.player.id, targetNew.id), "redeemed character must exist in save")

    // Reusing depleted 999002 is rejected 409
    const depleted = await portalRequest("POST", "/api/portal/accounts/redeem-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999002,
        characterId: targetNew.id,
    }, owner.cookie)
    assert.equal(depleted.statusCode, 409)
    assert.equal(responseJson(depleted).code, "INSUFFICIENT_TICKET")

    // Redeem the SAME (now owned) character using 999010 -> duplicate handling
    const charBeforeDup = getPlayerCharacterSync(owned.player.id, targetNew.id)
    const redeemDup = await portalRequest("POST", "/api/portal/accounts/redeem-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999010,
        characterId: targetNew.id,
    }, owner.cookie)
    assert.equal(redeemDup.statusCode, 200, redeemDup.payload)
    const redeemDupJson = responseJson(redeemDup)
    assert.equal(redeemDupJson.ok, true)
    assert.equal(redeemDupJson.ticketItemId, 999010)
    assert.equal(redeemDupJson.ticketCountAfter, 0)
    assert.equal(redeemDupJson.isNew, false)
    assert.equal(getPlayerItemSync(owned.player.id, 999010), 0)
    const charAfterDup = getPlayerCharacterSync(owned.player.id, targetNew.id)
    assert.ok(
        charAfterDup.entryCount > charBeforeDup.entryCount || redeemDupJson.compensationItem !== null,
        "duplicate character should advance entryCount or yield compensation item",
    )

    // Audit records exist for both redemptions
    const audits = getDb().prepare(
        "SELECT detail FROM web_account_audit WHERE web_user_id = ? AND game_account_id = ? AND action = 'redeem_selector_ticket' ORDER BY id ASC",
    ).all(owner.user.id, owned.account.id)
    assert.equal(audits.length, 2)
    assert.equal(audits[0].detail, `ticket=999002;character=${targetNew.id};is_new=1`)
    assert.equal(audits[1].detail, `ticket=999010;character=${targetNew.id};is_new=0`)

    // Overview ticket count is now 0
    const overviewAfter = await portalRequest("GET", "/api/portal/overview", undefined, owner.cookie)
    assert.equal(
        responseJson(overviewAfter).accounts.find(a => a.gameAccountId === owned.account.id).selectorTicketCount,
        0,
    )
})

test("redeem equipment selector ticket enforces ownership, co-op guard, ticket stock, catalog whitelist, duplicate stacks, and audit", async () => {
    const { getPlayerEquipmentSync } = require("../src/data/domains/equipment")
    const { getPlayerItemSync } = require("../src/data/domains/item")
    const { setPlayerItemForMaintenanceSync } = require("../src/data/domains/item-maintenance")

    const owner = await registerPortal("eqselowner", "Passw0rd!")
    const other = await registerPortal("eqselother", "Passw0rd!")
    const owned = createAccount("eqsel-owned")
    const ownedViewerId = 910000201
    createViewer(owned.account.id, ownedViewerId)
    insertDeviceBindingSync(881022, owned.account.id)
    getDb().prepare("UPDATE accounts SET takeover_udid = ? WHERE id = ?").run("eqsel-udid-1", owned.account.id)

    const unbound = createAccount("eqsel-unbound")

    const bind = await requestBindCode(owner.cookie, String(ownedViewerId), "account")
    assert.equal(bind.response.statusCode, 200, bind.response.payload)
    const code = codeFromMail(latestBindMail(owned.player.id))
    const confirmed = await confirmBindCode(owner.cookie, bind.body.challengeId, code, { label: "装备券测试号" })
    assert.equal(confirmed.statusCode, 200, confirmed.payload)

    // Give 1x 999006 (特别装备自选券); 999011 (新手限定装备自选券) remains at 0
    setPlayerItemForMaintenanceSync(owned.player.id, 999006, 1)

    const overviewResp = await portalRequest("GET", "/api/portal/overview", undefined, owner.cookie)
    assert.equal(overviewResp.statusCode, 200, overviewResp.payload)
    const accountSummary = responseJson(overviewResp).accounts.find(a => a.gameAccountId === owned.account.id)
    assert.equal(accountSummary.equipmentSelectorTicketCount, 1)

    // Access control on GET equipment-selector-exchange
    assert.equal(
        (await portalRequest("GET", `/api/portal/accounts/${owned.account.id}/equipment-selector-exchange`, undefined, null)).statusCode,
        401,
    )
    assert.equal(
        (await portalRequest("GET", `/api/portal/accounts/${owned.account.id}/equipment-selector-exchange`, undefined, other.cookie)).statusCode,
        403,
    )
    assert.equal(
        (await portalRequest("GET", `/api/portal/accounts/${unbound.account.id}/equipment-selector-exchange`, undefined, owner.cookie)).statusCode,
        404,
    )

    const optionsResp = await portalRequest(
        "GET",
        `/api/portal/accounts/${owned.account.id}/equipment-selector-exchange`,
        undefined,
        owner.cookie,
    )
    assert.equal(optionsResp.statusCode, 200, optionsResp.payload)
    const options = responseJson(optionsResp)
    assert.equal(options.tickets.length, 2)
    assert.equal(options.tickets.find(t => t.itemId === 999006).count, 1)
    assert.ok(options.tickets.find(t => t.itemId === 999006).name.length > 0)
    assert.equal(options.tickets.find(t => t.itemId === 999011).count, 0)
    assert.equal(options.equipments.length, 416, `expected all equippable equipment, got ${options.equipments.length}`)
    assert.equal(new Set(options.equipments.map(e => e.id)).size, options.equipments.length, "装备目录不得重复")
    assert.ok(options.equipments.some(e => e.id === 5010028), "武器应可兑换")
    assert.ok(options.equipments.some(e => e.id === 5090001 && e.category === "饰品"), "饰品应可兑换")
    assert.ok(options.equipments.some(e => e.id === 5095001 && e.category === "CN专属"), "CN专属应可兑换")
    assert.equal(options.equipments.some(e => e.id === 700001), false, "非装备条目不得进入目录")
    for (const excludedId of [100001, 200001, 200006, 300001]) {
        assert.equal(options.equipments.some(e => e.id === excludedId), false, `非可装备条目 ${excludedId} 不得进入目录`)
    }

    // 使用不在原 40 件特殊活动阵容中的饰品验证可装备目录全量可兑换。
    const targetNew = options.equipments.find(e => e.id === 5090001)
    assert.ok(targetNew, "expected 5-star accessory 5090001")
    assert.equal(targetNew.category, "饰品")
    assert.equal(targetNew.owned, false)
    assert.ok(targetNew.name.length > 0)
    assert.ok(targetNew.category.length > 0)

    // Forbidden & invalid inputs
    const forbidden = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999006,
        equipmentId: targetNew.id,
    }, other.cookie)
    assert.equal(forbidden.statusCode, 403)

    const invalidTicket = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999002,
        equipmentId: targetNew.id,
    }, owner.cookie)
    assert.equal(invalidTicket.statusCode, 400)
    assert.equal(responseJson(invalidTicket).code, "INVALID_TICKET")

    const invalidEquipment = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999006,
        equipmentId: 999999,
    }, owner.cookie)
    assert.equal(invalidEquipment.statusCode, 400)
    assert.equal(responseJson(invalidEquipment).code, "INVALID_EQUIPMENT")

    const nonSelectable = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999006,
        equipmentId: 300001,
    }, owner.cookie)
    assert.equal(nonSelectable.statusCode, 400)
    assert.equal(responseJson(nonSelectable).code, "INVALID_EQUIPMENT")

    const noStock = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999011,
        equipmentId: targetNew.id,
    }, owner.cookie)
    assert.equal(noStock.statusCode, 409)
    assert.equal(responseJson(noStock).code, "INSUFFICIENT_TICKET")

    // Active co-op room blocks redemption with 409
    const room = createRoom(1, 1001002, owned.player.id, ownedViewerId, 1, 0, 102)
    addRoomMember(room.room_number, { nodeSessionId: "embedded", viewerId: ownedViewerId })
    try {
        const roomBlocked = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
            gameAccountId: owned.account.id,
            ticketItemId: 999006,
            equipmentId: targetNew.id,
        }, owner.cookie)
        assert.equal(roomBlocked.statusCode, 409, roomBlocked.payload)
        assert.equal(responseJson(roomBlocked).code, "ACTIVE_MULTI_ROOM")
    } finally {
        disbandRoom(room.room_number)
    }

    // Redeem unowned 5-star equipment using 999006
    const redeemNew = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999006,
        equipmentId: targetNew.id,
    }, owner.cookie)
    assert.equal(redeemNew.statusCode, 200, redeemNew.payload)
    const redeemNewJson = responseJson(redeemNew)
    assert.equal(redeemNewJson.ok, true)
    assert.equal(redeemNewJson.ticketItemId, 999006)
    assert.ok(redeemNewJson.ticketName.length > 0)
    assert.equal(redeemNewJson.ticketCountAfter, 0)
    assert.equal(redeemNewJson.equipment.id, targetNew.id)
    assert.equal(redeemNewJson.equipment.name, targetNew.name)
    assert.equal(redeemNewJson.equipment.rarity, targetNew.rarity)
    assert.equal(redeemNewJson.equipment.category, targetNew.category)
    assert.equal(redeemNewJson.stackAfter, 0)
    assert.equal(getPlayerItemSync(owned.player.id, 999006), 0)
    const equipmentNew = getPlayerEquipmentSync(owned.player.id, targetNew.id)
    assert.ok(equipmentNew, "redeemed equipment must exist in save")
    assert.equal(equipmentNew.stack, 0)

    // Reusing depleted 999006 is rejected 409
    const depleted = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999006,
        equipmentId: targetNew.id,
    }, owner.cookie)
    assert.equal(depleted.statusCode, 409)
    assert.equal(responseJson(depleted).code, "INSUFFICIENT_TICKET")

    // Redeem the SAME (now owned) equipment using 999011 -> stack increments
    setPlayerItemForMaintenanceSync(owned.player.id, 999011, 1)
    const redeemDup = await portalRequest("POST", "/api/portal/accounts/redeem-equipment-selector-ticket", {
        gameAccountId: owned.account.id,
        ticketItemId: 999011,
        equipmentId: targetNew.id,
    }, owner.cookie)
    assert.equal(redeemDup.statusCode, 200, redeemDup.payload)
    const redeemDupJson = responseJson(redeemDup)
    assert.equal(redeemDupJson.ok, true)
    assert.equal(redeemDupJson.ticketItemId, 999011)
    assert.equal(redeemDupJson.ticketCountAfter, 0)
    assert.equal(redeemDupJson.stackAfter, 1)
    assert.equal(getPlayerItemSync(owned.player.id, 999011), 0)
    const equipmentAfterDup = getPlayerEquipmentSync(owned.player.id, targetNew.id)
    assert.equal(equipmentAfterDup.stack, 1)

    // Audit records exist for both redemptions
    const audits = getDb().prepare(
        "SELECT detail FROM web_account_audit WHERE web_user_id = ? AND game_account_id = ? AND action = 'redeem_equipment_selector_ticket' ORDER BY id ASC",
    ).all(owner.user.id, owned.account.id)
    assert.equal(audits.length, 2)
    assert.equal(audits[0].detail, `ticket=999006;equipment=${targetNew.id}`)
    assert.equal(audits[1].detail, `ticket=999011;equipment=${targetNew.id}`)

    // Overview equipment ticket count is now 0
    const overviewAfter = await portalRequest("GET", "/api/portal/overview", undefined, owner.cookie)
    assert.equal(
        responseJson(overviewAfter).accounts.find(a => a.gameAccountId === owned.account.id).equipmentSelectorTicketCount,
        0,
    )
})

test("portal clairvoyance endpoints require portal session and serve gacha and activity timelines", async () => {
    const user = await registerPortal("clairvoyant", "Passw0rd!")

    assert.equal((await portalRequest("GET", "/api/portal/clairvoyance/gacha", undefined, null)).statusCode, 401)
    assert.equal((await portalRequest("GET", "/api/portal/clairvoyance/activity", undefined, null)).statusCode, 401)

    const gachaResp = await portalRequest("GET", "/api/portal/clairvoyance/gacha", undefined, user.cookie)
    assert.equal(gachaResp.statusCode, 200, gachaResp.payload)
    const gacha = responseJson(gachaResp)
    assert.equal(gacha.scope, "short-up-character-gacha")
    assert.ok(Number.isFinite(Date.parse(gacha.currentTime)))
    assert.ok(Array.isArray(gacha.timeline) && gacha.timeline.length > 0)
    assert.ok(Array.isArray(gacha.searchIndex) && gacha.searchIndex.length > 0)
    assert.equal(typeof gacha.searchIndex[0].characterId, "number")
    assert.ok(Array.isArray(gacha.searchIndex[0].gachas))
    const sampleGacha = gacha.timeline[0]
    assert.equal(typeof sampleGacha.id, "number")
    assert.equal(typeof sampleGacha.name, "string")
    assert.ok(Number.isFinite(Date.parse(sampleGacha.startTime)))
    assert.ok(Number.isFinite(Date.parse(sampleGacha.endTime)))
    assert.ok(Array.isArray(sampleGacha.rateUpCharacters))
    const sampleRateUp = sampleGacha.rateUpCharacters[0]
    assert.equal(typeof sampleRateUp.id, "number")
    assert.equal(typeof sampleRateUp.rank, "number")
    assert.ok(sampleRateUp.rank >= 3 && sampleRateUp.rank <= 5)

    const activityResp = await portalRequest("GET", "/api/portal/clairvoyance/activity", undefined, user.cookie)
    assert.equal(activityResp.statusCode, 200, activityResp.payload)
    const activity = responseJson(activityResp)
    assert.equal(activity.scope, "event-quest")
    assert.equal(activity.timeline.length, 243, "13 族主表共 243 行日程")
    assert.equal(activity.timeline.length, activity.searchIndex.length)
    const sampleActivity = activity.timeline[0]
    assert.equal(typeof sampleActivity.family, "string")
    assert.equal(typeof sampleActivity.name, "string")
    assert.ok(Number.isFinite(Date.parse(sampleActivity.startTime)))
})

test("portal save download exports bound player's V2 snapshot with guards and audit", async () => {
    const owner = await registerPortal("save_owner")
    const other = await registerPortal("save_other")
    const owned = createAccount("save-owned")
    const unbound = createAccount("save-unbound")
    const noPlayer = insertAccountSync({
        appId: "wf_cn",
        idpAlias: "",
        idpCode: "test",
        idpId: `save-no-player-${++seq}-${Date.now()}`,
        status: "normal",
    })
    const now = new Date().toISOString()
    const insertBind = getDb().prepare(`
        INSERT INTO web_user_accounts (game_account_id, web_user_id, label, active_device_id, linked_at)
        VALUES (?, ?, ?, NULL, ?)
    `)
    insertBind.run(owned.account.id, owner.user.id, "下载测试", now)
    insertBind.run(noPlayer.id, owner.user.id, "无玩家", now)
    getDb().prepare("UPDATE players SET name = ? WHERE id = ?").run("备份玩家", owned.player.id)

    assert.equal((await portalRequest("GET", `/api/portal/accounts/${owned.account.id}/save`, undefined, null)).statusCode, 401)

    const forbidden = await portalRequest("GET", `/api/portal/accounts/${owned.account.id}/save`, undefined, other.cookie)
    assert.equal(forbidden.statusCode, 403)
    assert.equal(responseJson(forbidden).code, "ACCOUNT_FORBIDDEN")

    const notBound = await portalRequest("GET", `/api/portal/accounts/${unbound.account.id}/save`, undefined, owner.cookie)
    assert.equal(notBound.statusCode, 404)
    assert.equal(responseJson(notBound).code, "ACCOUNT_NOT_FOUND")

    const missingPlayer = await portalRequest("GET", `/api/portal/accounts/${noPlayer.id}/save`, undefined, owner.cookie)
    assert.equal(missingPlayer.statusCode, 404)
    assert.equal(responseJson(missingPlayer).code, "PLAYER_NOT_FOUND")

    const invalidId = await portalRequest("GET", "/api/portal/accounts/0/save", undefined, owner.cookie)
    assert.equal(invalidId.statusCode, 400)
    assert.equal(responseJson(invalidId).code, "INVALID_ACCOUNT")

    const response = await portalRequest("GET", `/api/portal/accounts/${owned.account.id}/save`, undefined, owner.cookie)
    assert.equal(response.statusCode, 200, response.payload)
    assert.match(String(response.headers["content-type"]), /application\/json/)
    assert.match(
        String(response.headers["content-disposition"]),
        new RegExp(`^attachment; filename="save_${owned.account.id}_${owned.player.id}_\\d{8}T\\d{6}Z\\.json"$`),
    )
    assert.equal(response.headers["cache-control"], "no-store")

    const snapshot = responseJson(response)
    assert.equal(snapshot.schema, "starpoint-cn-save")
    assert.equal(snapshot.formatVersion, 2)
    assert.equal(snapshot.playerId, owned.player.id)
    const tableNames = Object.values(snapshot.domains).flatMap(domain => Object.keys(domain.tables))
    for (const table of ["web_users", "web_user_sessions", "web_user_accounts", "web_user_devices", "web_bind_codes", "web_account_audit"]) {
        assert.ok(!tableNames.includes(table), `${table} must be excluded from portal save download`)
    }
    assert.ok(!tableNames.includes("players_quest_best_parties"))
    const exportedPlayer = snapshot.domains.core.tables.players.find(player => player.id === owned.player.id)
    assert.equal(exportedPlayer.name, "备份玩家")

    const audits = getDb().prepare(`
        SELECT detail FROM web_account_audit
        WHERE web_user_id = ? AND game_account_id = ? AND action = 'download_save'
        ORDER BY id ASC
    `).all(owner.user.id, owned.account.id)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].detail, `player=${owned.player.id};bytes=${Buffer.byteLength(response.payload, "utf8")}`)
    assert.equal(getPlayerSync(owned.player.id).name, "备份玩家")
})

test("portal leaderboards rank trials and mazes, record best snapshots, exclude V2 save, and copy parties safely", async () => {
    const {
        isLeaderboardQuest,
        recordPlayerQuestBestPartySync,
        getPlayerQuestBestPartySync,
    } = require("../src/data/domains/quest-leaderboard")
    const { getPlayerCharactersSync, insertPlayerCharacterSync } = require("../src/data/domains/character")
    const { insertPlayerEquipmentSync } = require("../src/data/domains/equipment")
    const { setPlayerItemForMaintenanceSync } = require("../src/data/domains/item-maintenance")
    const { getPlayerPartyGroupListSync, updatePlayerPartySync } = require("../src/data/domains/party")
    const { upsertPlayerQuestProgressSync } = require("../src/data/domains/quest")
    const { PartyCategory } = require("../src/data/types")
    const seedCharacter = (playerId, characterId) => {
        const now = new Date("2026-12-24T08:00:00.000Z")
        insertPlayerCharacterSync(playerId, characterId, {
            entryCount: 1,
            evolutionLevel: 0,
            overLimitStep: 0,
            protection: false,
            joinTime: now,
            updateTime: now,
            exp: 0,
            stack: 1,
            manaBoardIndex: 0,
            bondTokenList: [],
            manaNodeList: [],
        })
    }
    const seedEquipment = (playerId, equipmentId) => {
        insertPlayerEquipmentSync(playerId, equipmentId, {
            level: 1,
            enhancementLevel: 0,
            protection: false,
            stack: 1,
        })
    }

    const fastOwner = await registerPortal("lb_fast")
    const copier = await registerPortal("lb_copy")
    const fastAcc = createAccount("lb-fast")
    const legacyAcc = createAccount("lb-legacy")
    const emptyAcc = createAccount("lb-empty")
    const copyAcc = createAccount("lb-copy")
    const orphanAcc = createAccount("lb-orphan")
    const gearOnlyAcc = createAccount("lb-gear-only")
    const unboundAcc = createAccount("lb-unbound")

    const fastViewerId = 900001001
    const copyViewerId = 900001002
    createViewer(fastAcc.account.id, fastViewerId)
    createViewer(copyAcc.account.id, copyViewerId)
    getDb().prepare(`
        INSERT INTO web_user_accounts (game_account_id, web_user_id, label, active_device_id, linked_at)
        VALUES (?, ?, ?, NULL, ?)
    `).run(fastAcc.account.id, fastOwner.user.id, "榜首", new Date().toISOString())
    getDb().prepare(`
        INSERT INTO web_user_accounts (game_account_id, web_user_id, label, active_device_id, linked_at)
        VALUES (?, ?, ?, NULL, ?)
    `).run(copyAcc.account.id, copier.user.id, "抄作业号", new Date().toISOString())
    getDb().prepare(`
        INSERT INTO web_user_accounts (game_account_id, web_user_id, label, active_device_id, linked_at)
        VALUES (?, ?, ?, NULL, ?)
    `).run(emptyAcc.account.id, copier.user.id, "空号", new Date().toISOString())
    getDb().prepare(`
        INSERT INTO web_user_accounts (game_account_id, web_user_id, label, active_device_id, linked_at)
        VALUES (?, ?, ?, NULL, ?)
    `).run(orphanAcc.account.id, copier.user.id, "主位缺失号", new Date().toISOString())
    getDb().prepare(`
        INSERT INTO web_user_accounts (game_account_id, web_user_id, label, active_device_id, linked_at)
        VALUES (?, ?, ?, NULL, ?)
    `).run(gearOnlyAcc.account.id, copier.user.id, "仅装备魂珠号", new Date().toISOString())

    // Unauthenticated access rejected with 401
    assert.equal((await portalRequest("GET", "/api/portal/leaderboards", undefined, null)).statusCode, 401)
    assert.equal((await portalRequest("GET", "/api/portal/leaderboards/11/3001", undefined, null)).statusCode, 401)
    assert.equal((await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: fastAcc.player.id,
        partyCategory: 1,
        groupId: 1,
        slot: 1,
    }, null)).statusCode, 401)

    // Scope guard: trials, mazes, boss battle and advent boards
    assert.equal(isLeaderboardQuest(11, 3001), true)
    assert.equal(isLeaderboardQuest(13, 1004), true)
    assert.equal(isLeaderboardQuest(2, 1001001), true)
    assert.equal(isLeaderboardQuest(7, 1002), true)
    assert.equal(isLeaderboardQuest(8, 1002), true)
    assert.equal(isLeaderboardQuest(1, 1001), false)
    assert.equal(isLeaderboardQuest(20, 1001), false)

    // Pick valid unowned characters, equipment, and souls from catalog
    const sampleChars = Object.keys(getPlayerCharactersSync(fastAcc.player.id))
    const ownedCopySet = new Set(Object.keys(getPlayerCharactersSync(copyAcc.player.id)).map(Number))
    const allPoolChars = responseJson(await portalRequest(
        "GET",
        `/api/portal/accounts/${fastAcc.account.id}/selector-exchange`,
        undefined,
        fastOwner.cookie,
    )).characters.filter(c => !ownedCopySet.has(c.id))
    const c1 = allPoolChars[0].id
    const c2 = allPoolChars[1].id
    const u1 = allPoolChars[2].id
    const eqTable = require("../assets/equipment_lookup.json")
    const eqIds = Object.keys(eqTable).map(Number).filter(id => Number.isSafeInteger(id) && id > 0)
    const eq1 = eqIds[0]
    const eq2 = eqIds[1]
    const soul1 = 5010058
    assert.ok(c1 && c2 && u1 && eq1 && eq2 && sampleChars.length > 0)

    // Snapshot monotonic update rule: faster beats slower; equal time higher score beats lower score
    assert.equal(recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 11,
        questId: 3001,
        elapsedTimeMs: 30000,
        score: 1000,
        clearRank: 5,
        characterIds: [c1, c2, null],
        unisonCharacterIds: [u1, null, null],
        equipmentIds: [eq1, eq2, null],
        abilitySoulIds: [soul1, soul1, null],
        recordedAt: "2026-12-24T08:00:00.000Z",
    }), true)
    assert.equal(recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 11,
        questId: 3001,
        elapsedTimeMs: 35000,
        score: 9999,
        clearRank: 6,
        characterIds: [c2, null, null],
        unisonCharacterIds: [null, null, null],
        equipmentIds: [null, null, null],
        abilitySoulIds: [null, null, null],
        recordedAt: "2026-12-24T08:05:00.000Z",
    }), false)
    assert.equal(recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 11,
        questId: 3001,
        elapsedTimeMs: 25000,
        score: 5000,
        clearRank: 6,
        characterIds: [c1, c2, null],
        unisonCharacterIds: [u1, null, null],
        equipmentIds: [eq1, eq2, null],
        abilitySoulIds: [soul1, soul1, null],
        recordedAt: "2026-12-24T08:10:00.000Z",
    }), true)
    assert.equal(recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 11,
        questId: 3001,
        elapsedTimeMs: 25000,
        score: 4000,
        clearRank: 6,
        characterIds: [c2, null, null],
        unisonCharacterIds: [null, null, null],
        equipmentIds: [null, null, null],
        abilitySoulIds: [null, null, null],
        recordedAt: "2026-12-24T08:11:00.000Z",
    }), false)
    assert.equal(recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 11,
        questId: 3001,
        elapsedTimeMs: 25000,
        score: 8000,
        clearRank: 6,
        characterIds: [c1, c2, null],
        unisonCharacterIds: [u1, null, null],
        equipmentIds: [eq1, eq2, null],
        abilitySoulIds: [soul1, soul1, null],
        recordedAt: "2026-12-24T08:12:00.000Z",
    }), true)
    assert.equal(getPlayerQuestBestPartySync(fastAcc.player.id, 11, 3001).score, 8000)

    // Boss / advent boards keep solo and multi snapshots separate
    recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 2,
        questId: 1001001,
        mode: "solo",
        elapsedTimeMs: 20000,
        score: 5000,
        clearRank: 6,
        characterIds: [c1, null, null],
        unisonCharacterIds: [u1, null, null],
        equipmentIds: [eq1, null, null],
        abilitySoulIds: [soul1, null, null],
        recordedAt: "2026-12-24T08:13:00.000Z",
    })
    recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 2,
        questId: 1001001,
        mode: "multi",
        elapsedTimeMs: 30000,
        score: 6000,
        clearRank: 6,
        characterIds: [c2, null, null],
        unisonCharacterIds: [null, null, null],
        equipmentIds: [eq2, null, null],
        abilitySoulIds: [null, null, null],
        recordedAt: "2026-12-24T08:14:00.000Z",
    })
    for (const [questId, elapsedTimeMs] of [[1003001, 23000], [1003002, 24000], [1003003, 25000]]) {
        recordPlayerQuestBestPartySync({
            playerId: fastAcc.player.id,
            section: 2,
            questId,
            mode: "solo",
            elapsedTimeMs,
            score: 5500,
            clearRank: 6,
            characterIds: [c1, null, null],
            unisonCharacterIds: [null, null, null],
            equipmentIds: [null, null, null],
            abilitySoulIds: [null, null, null],
            recordedAt: "2026-12-24T08:14:30.000Z",
        })
    }
    recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 7,
        questId: 1002,
        mode: "solo",
        elapsedTimeMs: 21000,
        score: 5100,
        clearRank: 5,
        characterIds: [c1, null, null],
        unisonCharacterIds: [null, null, null],
        equipmentIds: [null, null, null],
        abilitySoulIds: [null, null, null],
        recordedAt: "2026-12-24T08:15:00.000Z",
    })
    recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 7,
        questId: 1002,
        mode: "multi",
        elapsedTimeMs: 22000,
        score: 5200,
        clearRank: 5,
        characterIds: [c2, null, null],
        unisonCharacterIds: [null, null, null],
        equipmentIds: [null, null, null],
        abilitySoulIds: [null, null, null],
        recordedAt: "2026-12-24T08:16:00.000Z",
    })

    // Pre-feature faster progress + slower snapshot preserves both times cleanly
    upsertPlayerQuestProgressSync(fastAcc.player.id, 13, {
        questId: 1004,
        finished: true,
        bestElapsedTimeMs: 15000,
        highScore: 3000,
        clearRank: 6,
        leaderCharacterId: c1,
    })
    recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 13,
        questId: 1004,
        elapsedTimeMs: 22000,
        score: 2000,
        clearRank: 5,
        characterIds: [c1, null, null],
        unisonCharacterIds: [null, null, null],
        equipmentIds: [eq1, null, null],
        abilitySoulIds: [soul1, null, null],
        recordedAt: "2026-12-24T08:15:00.000Z",
    })

    // Legacy progress-only record (no snapshot)
    upsertPlayerQuestProgressSync(legacyAcc.player.id, 11, {
        questId: 3001,
        finished: true,
        bestElapsedTimeMs: 40000,
        highScore: 1200,
        clearRank: 4,
        leaderCharacterId: c1,
    })
    upsertPlayerQuestProgressSync(legacyAcc.player.id, 2, {
        questId: 1001001,
        finished: true,
        bestElapsedTimeMs: 10000,
        highScore: 9000,
        clearRank: 6,
        leaderCharacterId: c1,
    })
    upsertPlayerQuestProgressSync(legacyAcc.player.id, 7, {
        questId: 1002,
        finished: true,
        bestElapsedTimeMs: 10000,
        highScore: 9000,
        clearRank: 6,
        leaderCharacterId: c1,
    })

    // Excluded from V2 player-save export so imported saves cannot spoof leaderboard
    assert.ok(discoverPlayerOwnedTablesSync(getDb()).includes("players_quest_best_parties"))
    const exportedSave = exportPlayerSaveV2Sync(fastAcc.player.id)
    for (const domain of Object.values(exportedSave.domains)) {
        assert.equal(Object.prototype.hasOwnProperty.call(domain.tables, "players_quest_best_parties"), false)
    }

    // Catalog checks: 旋风试炼 first, 7 trials, 46 mazes, duplicate Abyss names disambiguated
    const catalogResp = await portalRequest("GET", "/api/portal/leaderboards", undefined, copier.cookie)
    assert.equal(catalogResp.statusCode, 200, catalogResp.payload)
    const catalog = responseJson(catalogResp)
    const trialGroup = catalog.groups.find(g => g.key === "ranking_event")
    const mazeGroup = catalog.groups.find(g => g.key === "challenge_dungeon")
    assert.equal(trialGroup.quests.length, 7)
    assert.equal(trialGroup.quests[0].questId, 3001)
    assert.equal(trialGroup.quests[0].name, "旋风试炼")
    assert.equal(trialGroup.quests[0].entryCount, 2)
    assert.equal(trialGroup.quests[0].snapshotCount, 1)
    assert.equal(mazeGroup.quests.length, 46)
    const mazeNames = mazeGroup.quests.map(q => q.name)
    assert.equal(new Set(mazeNames).size, mazeNames.length, "maze display names must be unique")
    assert.deepEqual(catalog.groups.map(g => g.key), ["ranking_event", "boss_battle", "advent_event", "challenge_dungeon"])
    const bossGroup = catalog.groups.find(g => g.key === "boss_battle")
    const adventGroup = catalog.groups.find(g => g.key === "advent_event")
    const bossSoloMeta = bossGroup.quests.find(q => q.questId === 1001001 && q.mode === "solo")
    const bossMultiMeta = bossGroup.quests.find(q => q.questId === 1001001 && q.mode === "multi")
    assert.ok(bossSoloMeta)
    assert.ok(bossMultiMeta)
    assert.equal(bossSoloMeta.name, "维·索拉斯 · 初级")
    assert.equal(bossMultiMeta.name, "维·索拉斯 · 初级")
    assert.equal(bossSoloMeta.subGroup, "单人")
    assert.equal(bossMultiMeta.subGroup, "多人")
    assert.equal(bossSoloMeta.entryCount, 1)
    assert.equal(bossSoloMeta.snapshotCount, 1)
    assert.equal(bossGroup.quests.find(q => q.questId === 1003001 && q.mode === "solo")?.name, "不死王瑞西塔尔 · 中级")
    assert.equal(bossGroup.quests.find(q => q.questId === 1003002 && q.mode === "solo")?.name, "不死王瑞西塔尔 · 高级")
    assert.equal(bossGroup.quests.find(q => q.questId === 1003003 && q.mode === "solo")?.name, "不死王瑞西塔尔 · 高级+")
    const adventSoloMeta = adventGroup.quests.find(q => q.questId === 1002 && q.mode === "solo")
    const adventMultiMeta = adventGroup.quests.find(q => q.questId === 1002 && q.mode === "multi")
    assert.ok(adventSoloMeta)
    assert.ok(adventMultiMeta)
    assert.equal(adventSoloMeta.name, "黑雷的荒龙讨伐 · 伊尔考普斯 · 中级")
    assert.equal(adventSoloMeta.subGroup, "单人")
    assert.equal(adventMultiMeta.subGroup, "多人")
    for (const group of catalog.groups) {
        for (const quest of group.quests) {
            assert.equal(quest.name.includes("::quest_rank::"), false, `placeholder leaked: ${quest.name}`)
        }
    }

    // Detail ordering & legacy fallback
    const trialDetail = responseJson(await portalRequest("GET", "/api/portal/leaderboards/11/3001", undefined, copier.cookie))
    assert.equal(trialDetail.entries.length, 2)
    assert.equal(trialDetail.entries[0].playerId, fastAcc.player.id)
    assert.equal(trialDetail.entries[0].elapsedTimeMs, 25000)
    assert.equal(trialDetail.entries[0].hasPartySnapshot, true)
    assert.equal(trialDetail.entries[1].playerId, legacyAcc.player.id)
    assert.equal(trialDetail.entries[1].hasPartySnapshot, false)
    assert.equal(trialDetail.entries[1].party, null)

    const mazeDetail = responseJson(await portalRequest("GET", "/api/portal/leaderboards/13/1004", undefined, copier.cookie))
    assert.equal(mazeDetail.entries[0].elapsedTimeMs, 15000)
    assert.equal(mazeDetail.entries[0].snapshotElapsedTimeMs, 22000)
    assert.equal(mazeDetail.entries[0].hasPartySnapshot, true)

    // Boss / advent detail: snapshot-only, solo and multi separated
    const bossSoloDetail = responseJson(await portalRequest("GET", "/api/portal/leaderboards/2/1001001?mode=solo", undefined, copier.cookie))
    assert.equal(bossSoloDetail.quest.mode, "solo")
    assert.equal(bossSoloDetail.quest.name, "维·索拉斯 · 初级")
    assert.equal(bossSoloDetail.quest.subGroup, "单人")
    assert.equal(bossSoloDetail.entries.length, 1)
    assert.equal(bossSoloDetail.entries[0].playerId, fastAcc.player.id)
    assert.equal(bossSoloDetail.entries[0].elapsedTimeMs, 20000)
    assert.equal(bossSoloDetail.entries[0].party.characters[0].id, c1)
    const bossMultiDetail = responseJson(await portalRequest("GET", "/api/portal/leaderboards/2/1001001?mode=multi", undefined, copier.cookie))
    assert.equal(bossMultiDetail.quest.mode, "multi")
    assert.equal(bossMultiDetail.quest.subGroup, "多人")
    assert.equal(bossMultiDetail.entries.length, 1)
    assert.equal(bossMultiDetail.entries[0].elapsedTimeMs, 30000)
    assert.equal(bossMultiDetail.entries[0].party.characters[0].id, c2)
    assert.equal(bossSoloDetail.entries[0].party.characters[0].id, c1)
    const adventSoloDetail = responseJson(await portalRequest("GET", "/api/portal/leaderboards/7/1002?mode=solo", undefined, copier.cookie))
    assert.equal(adventSoloDetail.quest.mode, "solo")
    assert.equal(adventSoloDetail.entries.length, 1)
    assert.equal(adventSoloDetail.entries[0].elapsedTimeMs, 21000)
    const adventMultiDetail = responseJson(await portalRequest("GET", "/api/portal/leaderboards/7/1002?mode=multi", undefined, copier.cookie))
    assert.equal(adventMultiDetail.quest.mode, "multi")
    assert.equal(adventMultiDetail.quest.section, 8)
    assert.equal(adventMultiDetail.entries.length, 1)
    assert.equal(adventMultiDetail.entries[0].elapsedTimeMs, 22000)

    // Validation & access guardrails on copy-party
    assert.equal((await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 1,
        questId: 1001,
        sourcePlayerId: fastAcc.player.id,
        groupId: 1,
        slot: 1,
    }, copier.cookie)).statusCode, 400)
    assert.equal((await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: fastAcc.player.id,
        partyCategory: PartyCategory.CARNIVAL,
        groupId: 7,
        slot: 1,
    }, copier.cookie)).statusCode, 400)
    assert.equal((await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: fastAcc.player.id,
        groupId: 1,
        slot: 11,
    }, copier.cookie)).statusCode, 400)
    assert.equal((await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: fastAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: fastAcc.player.id,
        groupId: 1,
        slot: 1,
    }, copier.cookie)).statusCode, 403)
    assert.equal((await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: unboundAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: fastAcc.player.id,
        groupId: 1,
        slot: 1,
    }, copier.cookie)).statusCode, 404)
    assert.equal((await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: legacyAcc.player.id,
        groupId: 1,
        slot: 1,
    }, copier.cookie)).statusCode, 404)

    // Zero owned units does NOT overwrite existing slot
    updatePlayerPartySync(emptyAcc.player.id, 1, {
        name: "原有编队",
        characterIds: [Number(sampleChars[0]), null, null],
        unisonCharacterIds: [null, null, null],
        equipmentIds: [null, null, null],
        abilitySoulIds: [null, null, null],
        edited: true,
        options: { allowOtherPlayersToHealMe: true },
        category: PartyCategory.NORMAL,
    }, 1)
    const noOwnedResp = await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: emptyAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: fastAcc.player.id,
        partyCategory: PartyCategory.NORMAL,
        groupId: 1,
        slot: 1,
    }, copier.cookie)
    assert.equal(noOwnedResp.statusCode, 409)
    assert.equal(responseJson(noOwnedResp).code, "NO_OWNED_UNITS")
    assert.equal(getPlayerPartyGroupListSync(emptyAcc.player.id, PartyCategory.NORMAL)["1"].list["1"].name, "原有编队")

    // Active co-op room blocks copy-party with 409
    const room = createRoom(1, 1001001, copyAcc.player.id, copyViewerId, 1, 0, 101)
    addRoomMember(room.room_number, { nodeSessionId: "embedded", viewerId: copyViewerId })
    try {
        const roomBlocked = await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
            gameAccountId: copyAcc.account.id,
            section: 11,
            questId: 3001,
            sourcePlayerId: fastAcc.player.id,
            groupId: 1,
            slot: 1,
        }, copier.cookie)
        assert.equal(roomBlocked.statusCode, 409)
        assert.equal(responseJson(roomBlocked).code, "ACTIVE_MULTI_ROOM")
    } finally {
        disbandRoom(room.room_number)
    }

    // Option A: partial ownership skips missing/shortage items cleanly
    seedCharacter(copyAcc.player.id, c1)
    seedEquipment(copyAcc.player.id, eq1)
    setPlayerItemForMaintenanceSync(copyAcc.player.id, soul1, 1)

    const partialResp = await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: fastAcc.player.id,
        partyCategory: PartyCategory.NORMAL,
        groupId: 2,
        slot: 3,
    }, copier.cookie)
    assert.equal(partialResp.statusCode, 200, partialResp.payload)
    const partial = responseJson(partialResp)
    assert.equal(partial.ok, true)
    assert.equal(partial.globalPartyId, 13)
    assert.equal(partial.allOwned, false)
    assert.deepEqual(partial.copied, {
        characters: 1,
        unisonCharacters: 0,
        equipments: 1,
        abilitySouls: 1,
    })
    assert.equal(partial.missing.length, 2)
    assert.ok(partial.missing.some(m => m.kind === "character" && m.slot === 2 && m.reason === "not_owned"))
    assert.ok(partial.missing.some(m => m.kind === "unison" && m.slot === 1 && m.reason === "not_owned"))
    assert.equal(partial.missing.some(m => m.kind === "equipment" || m.kind === "ability_soul"), false, "missing main slot must not copy its equipment or soul")

    const savedPartial = getPlayerPartyGroupListSync(copyAcc.player.id, PartyCategory.NORMAL)["2"].list["3"]
    assert.deepEqual(savedPartial.characterIds, [c1, null, null])
    assert.deepEqual(savedPartial.unisonCharacterIds, [null, null, null])
    assert.deepEqual(savedPartial.equipmentIds, [eq1, null, null])
    assert.deepEqual(savedPartial.abilitySoulIds, [soul1, null, null])

    // Full ownership copies every slot completely
    seedCharacter(copyAcc.player.id, c2)
    seedCharacter(copyAcc.player.id, u1)
    seedEquipment(copyAcc.player.id, eq2)
    setPlayerItemForMaintenanceSync(copyAcc.player.id, soul1, 2)

    const fullResp = await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 11,
        questId: 3001,
        sourcePlayerId: fastAcc.player.id,
        partyCategory: PartyCategory.NORMAL,
        groupId: 2,
        slot: 4,
    }, copier.cookie)
    assert.equal(fullResp.statusCode, 200, fullResp.payload)
    const full = responseJson(fullResp)
    assert.equal(full.allOwned, true)
    assert.equal(full.missing.length, 0)
    const savedFull = getPlayerPartyGroupListSync(copyAcc.player.id, PartyCategory.NORMAL)["2"].list["4"]
    assert.deepEqual(savedFull.characterIds, [c1, c2, null])
    assert.deepEqual(savedFull.unisonCharacterIds, [u1, null, null])
    assert.deepEqual(savedFull.equipmentIds, [eq1, eq2, null])
    assert.deepEqual(savedFull.abilitySoulIds, [soul1, soul1, null])

    // Copying boss snapshots honors the selected solo / multi mode
    const bossSoloCopyResp = await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 2,
        questId: 1001001,
        mode: "solo",
        sourcePlayerId: fastAcc.player.id,
        partyCategory: PartyCategory.NORMAL,
        groupId: 3,
        slot: 1,
    }, copier.cookie)
    assert.equal(bossSoloCopyResp.statusCode, 200, bossSoloCopyResp.payload)
    assert.deepEqual(getPlayerPartyGroupListSync(copyAcc.player.id, PartyCategory.NORMAL)["3"].list["1"].characterIds, [c1, null, null])
    const bossMultiCopyResp = await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: copyAcc.account.id,
        section: 2,
        questId: 1001001,
        mode: "multi",
        sourcePlayerId: fastAcc.player.id,
        partyCategory: PartyCategory.NORMAL,
        groupId: 3,
        slot: 2,
    }, copier.cookie)
    assert.equal(bossMultiCopyResp.statusCode, 200, bossMultiCopyResp.payload)
    assert.deepEqual(getPlayerPartyGroupListSync(copyAcc.player.id, PartyCategory.NORMAL)["3"].list["2"].characterIds, [c2, null, null])

    // Audit records exist for all copies
    const copyAudits = getDb().prepare(
        "SELECT detail FROM web_account_audit WHERE web_user_id = ? AND action = 'copy_leaderboard_party' ORDER BY id ASC",
    ).all(copier.user.id)
    assert.equal(copyAudits.length, 4)
    assert.ok(copyAudits[0].detail.includes("missing=2"))
    assert.ok(copyAudits[1].detail.includes("missing=0"))
    assert.ok(copyAudits[2].detail.includes("mode=solo"))
    assert.ok(copyAudits[3].detail.includes("mode=multi"))

    // 主位缺失时整槽清空并紧凑到 1 号位，不保留无主战的副位/装备/魂珠
    seedCharacter(orphanAcc.player.id, c1)
    seedCharacter(orphanAcc.player.id, u1)
    seedEquipment(orphanAcc.player.id, eq1)
    setPlayerItemForMaintenanceSync(orphanAcc.player.id, soul1, 1)
    recordPlayerQuestBestPartySync({
        playerId: fastAcc.player.id,
        section: 2,
        questId: 1001002,
        mode: "solo",
        elapsedTimeMs: 20000,
        score: 100,
        clearRank: 6,
        characterIds: [c2, c1, null],
        unisonCharacterIds: [u1, null, null],
        equipmentIds: [eq1, eq2, null],
        abilitySoulIds: [soul1, null, null],
        recordedAt: "2026-12-24T08:20:00.000Z",
    })
    const orphanResp = await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: orphanAcc.account.id,
        section: 2,
        questId: 1001002,
        mode: "solo",
        sourcePlayerId: fastAcc.player.id,
        partyCategory: PartyCategory.NORMAL,
        groupId: 4,
        slot: 1,
    }, copier.cookie)
    assert.equal(orphanResp.statusCode, 200, orphanResp.payload)
    const orphanJson = responseJson(orphanResp)
    assert.equal(orphanJson.allOwned, false)
    assert.deepEqual(orphanJson.copied, {
        characters: 1,
        unisonCharacters: 0,
        equipments: 0,
        abilitySouls: 0,
    })
    assert.equal(orphanJson.missing.length, 2)
    assert.ok(orphanJson.missing.some(m => m.kind === "character" && m.slot === 1 && m.id === c2 && m.reason === "not_owned"))
    assert.ok(orphanJson.missing.some(m => m.kind === "equipment" && m.slot === 2 && m.id === eq2 && m.reason === "not_owned"))
    assert.equal(orphanJson.missing.some(m => m.kind === "unison" || m.kind === "ability_soul"), false)
    const savedOrphan = getPlayerPartyGroupListSync(orphanAcc.player.id, PartyCategory.NORMAL)["4"].list["1"]
    assert.deepEqual(savedOrphan.characterIds, [c1, null, null])
    assert.deepEqual(savedOrphan.unisonCharacterIds, [null, null, null])
    assert.deepEqual(savedOrphan.equipmentIds, [null, null, null])
    assert.deepEqual(savedOrphan.abilitySoulIds, [null, null, null])

    // 仅拥有装备/魂珠、没有可复制主战角色时必须拒绝，不覆盖原编队
    seedEquipment(gearOnlyAcc.player.id, eq1)
    setPlayerItemForMaintenanceSync(gearOnlyAcc.player.id, soul1, 1)
    const gearPartyBefore = getPlayerPartyGroupListSync(gearOnlyAcc.player.id, PartyCategory.NORMAL)["1"].list["1"].name
    const gearOnlyResp = await portalRequest("POST", "/api/portal/leaderboards/copy-party", {
        gameAccountId: gearOnlyAcc.account.id,
        section: 2,
        questId: 1001002,
        mode: "solo",
        sourcePlayerId: fastAcc.player.id,
        partyCategory: PartyCategory.NORMAL,
        groupId: 1,
        slot: 1,
    }, copier.cookie)
    assert.equal(gearOnlyResp.statusCode, 409)
    assert.equal(responseJson(gearOnlyResp).code, "NO_OWNED_UNITS")
    assert.equal(
        getPlayerPartyGroupListSync(gearOnlyAcc.player.id, PartyCategory.NORMAL)["1"].list["1"].name,
        gearPartyBefore,
    )

    // 历史脏编队修复：清空无主战槽位残留并紧凑，且幂等
    const { sanitizeInvalidPartyLoadoutsSync } = require("../src/lib/party-group-persistence")
    const dirtyParty = (name, characterIds, unisonCharacterIds, equipmentIds, abilitySoulIds) => ({
        name,
        characterIds,
        unisonCharacterIds,
        equipmentIds,
        abilitySoulIds,
        edited: true,
        options: { allowOtherPlayersToHealMe: true },
        category: PartyCategory.NORMAL,
    })
    updatePlayerPartySync(orphanAcc.player.id, 6, dirtyParty(
        "脏编队1",
        [null, c1, null],
        [u1, u1, null],
        [eq1, eq1, null],
        [soul1, soul1, null],
    ), 1)
    updatePlayerPartySync(orphanAcc.player.id, 7, dirtyParty(
        "脏编队2",
        [c1, null, null],
        [null, u1, null],
        [null, eq1, null],
        [null, soul1, null],
    ), 1)
    assert.equal(sanitizeInvalidPartyLoadoutsSync(getDb()), 2)
    assert.equal(sanitizeInvalidPartyLoadoutsSync(getDb()), 0)
    const repairedCompacted = getPlayerPartyGroupListSync(orphanAcc.player.id, PartyCategory.NORMAL)["1"].list["6"]
    assert.deepEqual(repairedCompacted.characterIds, [c1, null, null])
    assert.deepEqual(repairedCompacted.unisonCharacterIds, [u1, null, null])
    assert.deepEqual(repairedCompacted.equipmentIds, [eq1, null, null])
    assert.deepEqual(repairedCompacted.abilitySoulIds, [soul1, null, null])
    const repairedOrphan = getPlayerPartyGroupListSync(orphanAcc.player.id, PartyCategory.NORMAL)["1"].list["7"]
    assert.deepEqual(repairedOrphan.characterIds, [c1, null, null])
    assert.deepEqual(repairedOrphan.unisonCharacterIds, [null, null, null])
    assert.deepEqual(repairedOrphan.equipmentIds, [null, null, null])
    assert.deepEqual(repairedOrphan.abilitySoulIds, [null, null, null])

    // Deleting source player cascades best-party snapshot rows
    getDb().prepare("DELETE FROM players WHERE id = ?").run(fastAcc.player.id)
    assert.equal(getPlayerQuestBestPartySync(fastAcc.player.id, 11, 3001), null)
})
