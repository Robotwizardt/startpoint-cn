require("ts-node/register/transpile-only")

const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const test = require("node:test")
const Fastify = require("fastify")

const {
    parseDlcNodeConfig,
    DlcNodeConfigError,
    SUPPORTED_DLC_NODE_CONTRACT,
} = require("../src/runtime/dlc-node-config")
const { CdnNodeClient, DlcNodeClientError } = require("../src/dlc/cdn-node-client")
const { installRemoteRelease } = require("../src/dlc/remote-release-installer")
const { registerDlcRoutes } = require("../src/routes/web_api/dlc")
const { ContentObjectStore } = require("../src/content/sync/object-store")
const { canonicalJsonBuffer, sha256Object } = require("../src/content/sync/canonical-json")
const { createReleaseManifest } = require("../src/content/sync/schema")

function buildBundle(assetVersion, tableValue, offset = 480) {
    const tableDigest = sha256Object(canonicalJsonBuffer(tableValue))
    const catalogValue = { targetVersion: assetVersion }
    const catalogDigest = sha256Object(canonicalJsonBuffer(catalogValue))
    const summaryValue = { assetVersion }
    const summaryDigest = sha256Object(canonicalJsonBuffer(summaryValue))
    const manifest = createReleaseManifest({
        schemaVersion: 1,
        assetVersion,
        runtimeSchemaVersion: 1,
        generatorVersion: 3,
        gameCalendarUtcOffsetMinutes: offset,
        tables: {
            "unit.json": {
                object: tableDigest,
                scope: "cdn",
                converterId: "unit",
                converterVersion: 1,
                sources: ["character/character.orderedmap"],
            },
        },
        catalog: { object: catalogDigest },
        summary: { object: summaryDigest },
    })
    return {
        contractVersion: SUPPORTED_DLC_NODE_CONTRACT,
        targetVersion: assetVersion,
        manifest,
        objects: {
            [tableDigest]: tableValue,
            [catalogDigest]: catalogValue,
            [summaryDigest]: summaryValue,
        },
    }
}

test("parseDlcNodeConfig handles optional, valid, and locked states", () => {
    assert.equal(parseDlcNodeConfig({}), null)
    const cfg = parseDlcNodeConfig({
        DLC_NODE_URL: "https://dlc.example.invalid/",
        DLC_NODE_TOKEN: "secret-token-value-123456",
        DLC_NODE_TIMEOUT_MS: "8000",
    })
    assert.equal(cfg.baseUrl, "https://dlc.example.invalid")
    assert.equal(cfg.clientProfile, "official")
    assert.equal(cfg.timeoutMs, 8000)

    const prefixed = parseDlcNodeConfig({
        DLC_NODE_URL: "https://cdn.example.invalid/dlc-node/",
        DLC_NODE_TOKEN: "secret-token-value-123456",
    })
    assert.equal(prefixed.baseUrl, "https://cdn.example.invalid/dlc-node")

    assert.throws(
        () => parseDlcNodeConfig({ DLC_NODE_URL: "https://dlc.example.invalid" }),
        err => err instanceof DlcNodeConfigError && err.code === "MISSING_DLC_NODE_TOKEN",
    )
    assert.throws(
        () => parseDlcNodeConfig({
            DLC_NODE_URL: "https://dlc.example.invalid",
            DLC_NODE_TOKEN: "secret-token-value-123456",
            DLC_NODE_CLIENT_PROFILE: "test-v35e",
        }),
        err => err instanceof DlcNodeConfigError && err.code === "CLIENT_PROFILE_LOCKED",
    )
    assert.throws(
        () => parseDlcNodeConfig({
            DLC_NODE_URL: "https://user:pass@dlc.example.invalid",
            DLC_NODE_TOKEN: "secret-token-value-123456",
        }),
        err => err instanceof DlcNodeConfigError && err.code === "INVALID_DLC_NODE_URL",
    )
})

test("CdnNodeClient enforces handshake and redacts token in errors", async () => {
    const config = parseDlcNodeConfig({
        DLC_NODE_URL: "http://127.0.0.1:8790",
        DLC_NODE_TOKEN: "super-secret-node-token",
    })
    let seenAuth = null
    const badClient = new CdnNodeClient(config, async (_url, init) => {
        seenAuth = init.headers.Authorization
        return new Response(JSON.stringify({
            contractVersion: "dlc-node-v99",
            baseVersion: "1.4.54",
            clientProfile: "official",
            baselineReady: true,
            storeReady: true,
            clientsReady: true,
            latestDiskVersion: "1.4.54",
            busy: false,
        }), { status: 200, headers: { "content-type": "application/json" } })
    })
    await assert.rejects(
        () => badClient.health(),
        err => err instanceof DlcNodeClientError && err.code === "CONTRACT_MISMATCH",
    )
    assert.equal(seenAuth, "Bearer super-secret-node-token")

    const leakClient = new CdnNodeClient(config, async () => {
        throw new Error("boom super-secret-node-token")
    })
    await assert.rejects(
        () => leakClient.health(),
        err => !err.message.includes("super-secret-node-token") && err.message.includes("[REDACTED]"),
    )
})

test("installRemoteRelease validates integrity, monotonicity, and rolls back current pointer on reload failure", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-dlc-test-"))
    try {
        const store = new ContentObjectStore({
            contentStoreDir: path.join(tmp, "store"),
            contentStateDir: path.join(tmp, "state"),
        })

        // Install initial 1.4.55
        const b55 = buildBundle("1.4.55", { hp: 100 })
        let cacheResets = 0
        const ok55 = await installRemoteRelease({
            bundle: b55,
            store,
            currentVersion: "1.4.54",
            expectedGameCalendarUtcOffsetMinutes: 480,
            reload: async () => ({}),
            resetCaches: () => { cacheResets += 1 },
        })
        assert.equal(ok55.applied, true)
        assert.equal(ok55.currentVersion, "1.4.55")
        assert.equal(cacheResets, 1)

        // Reject downgrade / same version
        const dup55 = await installRemoteRelease({
            bundle: b55,
            store,
            currentVersion: "1.4.55",
            expectedGameCalendarUtcOffsetMinutes: 480,
            reload: async () => ({}),
        })
        assert.equal(dup55.applied, false)
        assert.equal(dup55.stage, "verify")

        // Reject calendar mismatch
        const wrongCal = await installRemoteRelease({
            bundle: buildBundle("1.4.56", { hp: 200 }, 540),
            store,
            currentVersion: "1.4.55",
            expectedGameCalendarUtcOffsetMinutes: 480,
            reload: async () => ({}),
        })
        assert.equal(wrongCal.applied, false)
        assert.equal(wrongCal.stage, "verify")

        // Reject tampered object digest
        const b56 = buildBundle("1.4.56", { hp: 200 })
        const tableDigest = b56.manifest.tables["unit.json"].object
        const tampered = {
            ...b56,
            objects: { ...b56.objects, [tableDigest]: { hp: 999 } },
        }
        const badDigest = await installRemoteRelease({
            bundle: tampered,
            store,
            currentVersion: "1.4.55",
            expectedGameCalendarUtcOffsetMinutes: 480,
            reload: async () => ({}),
        })
        assert.equal(badDigest.applied, false)
        assert.equal(badDigest.stage, "store")

        // Rollback current.json when reload fails
        const failReload = await installRemoteRelease({
            bundle: b56,
            store,
            currentVersion: "1.4.55",
            expectedGameCalendarUtcOffsetMinutes: 480,
            reload: async () => { throw new Error("smoke failed") },
        })
        assert.equal(failReload.applied, false)
        assert.equal(failReload.stage, "reload")
        const cur = await store.readCurrent()
        assert.equal(cur.assetVersion, "1.4.55")
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

test("/api/dlc routes enforce active-room guard and proxy clients/rollback", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-dlc-route-"))
    const store = new ContentObjectStore({
        contentStoreDir: path.join(tmp, "store"),
        contentStateDir: path.join(tmp, "state"),
    })
    let currentVersion = "1.4.54"
    let activeRooms = 2
    let notified = null
    const b55 = buildBundle("1.4.55", { atk: 50 })

    const fakeClient = {
        config: { baseUrl: "http://127.0.0.1:8790" },
        health: async () => ({
            contractVersion: SUPPORTED_DLC_NODE_CONTRACT,
            baseVersion: "1.4.54",
            clientProfile: "official",
            baselineReady: true,
            storeReady: true,
            clientsReady: true,
            latestDiskVersion: "1.4.55",
            busy: false,
        }),
        state: async () => ({
            contractVersion: SUPPORTED_DLC_NODE_CONTRACT,
            baseVersion: "1.4.54",
            clientProfile: "official",
            baselineReady: true,
            storeReady: true,
            latestDiskVersion: "1.4.55",
            patches: [],
            releases: ["1.4.55"],
            clientsCount: 2,
            busy: false,
        }),
        clients: async () => ({
            downloadPrefix: "/downloads",
            clients: [
                {
                    filename: "WF-Android.apk",
                    platform: "android",
                    bytes: 123,
                    sha256: "a".repeat(64),
                    downloadPath: "/downloads/WF-Android.apk",
                },
            ],
        }),
        validate: async () => ({ ok: true, clientProfile: "official", baseVersion: "1.4.54", checks: [] }),
        getReleaseBundle: async () => b55,
        rollbackForward: async () => ({
            targetVersion: "1.4.56",
            fromVersion: "1.4.55",
            compatibleClient: "CN 1.8.1",
            manifestSha256: "b".repeat(64),
            edgeVerified: false,
            edgeNote: "edge 404",
            hasReleaseBundle: true,
        }),
    }

    const app = Fastify()
    app.register(async instance => {
        registerDlcRoutes(instance, {
            projectRoot: tmp,
            getGameCalendarUtcOffsetMinutes: () => 480,
            getActiveRoomCount: () => activeRooms,
            clientFactory: () => fakeClient,
            storeFactory: () => store,
            getCurrentVersion: () => currentVersion,
            reload: async () => { currentVersion = "1.4.55"; return {} },
            validateSnapshot: () => {},
            resetCaches: () => {},
            onContentApplied: (prev, next) => { notified = [prev, next] },
        })
    }, { prefix: "/api/dlc" })

    try {
        const clientsRes = await app.inject({ method: "GET", url: "/api/dlc/clients" })
        assert.equal(clientsRes.statusCode, 200)
        assert.equal(clientsRes.json().clients[0].platform, "android")

        // Blocked while activeRooms > 0 without force
        const guarded = await app.inject({ method: "POST", url: "/api/dlc/apply", payload: {} })
        assert.equal(guarded.statusCode, 409)
        assert.equal(guarded.json().code, "ACTIVE_ROOMS_GUARD")

        // Force succeeds and notifies listeners
        const forced = await app.inject({ method: "POST", url: "/api/dlc/apply", payload: { force: true } })
        assert.equal(forced.statusCode, 200)
        assert.equal(forced.json().data.applied, true)
        assert.deepEqual(notified, ["1.4.54", "1.4.55"])

        // Rollback aborts if edge verification failed
        activeRooms = 0
        const rb = await app.inject({
            method: "POST",
            url: "/api/dlc/rollback",
            payload: { sourceVersion: "1.4.55", targetVersion: "1.4.56" },
        })
        assert.equal(rb.statusCode, 502)
        assert.equal(rb.json().code, "EDGE_VERIFY_FAILED")
    } finally {
        await app.close()
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})
