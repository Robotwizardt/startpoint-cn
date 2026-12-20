"use strict"

const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const test = require("node:test")

require("./test-workflow/bootstrap.cjs").bootstrap()

const Fastify = require("fastify")
const repositoryRoot = path.resolve(__dirname, "..")
const portalRuntimePath = path.join(repositoryRoot, "src/runtime/portal.ts")
const adminRuntimePath = path.join(repositoryRoot, "src/runtime/admin.ts")
const portalSourceDirectory = path.join(repositoryRoot, "portal")
const portalBuildDirectory = path.join(repositoryRoot, "web/portal")

function loadPortalRuntime() {
    assert.equal(fs.existsSync(portalRuntimePath), true, "required portal runtime module must exist")
    return require(portalRuntimePath)
}

function loadAdminRuntime() {
    assert.equal(fs.existsSync(adminRuntimePath), true, "required admin runtime module must exist")
    return require(adminRuntimePath)
}

function projectFixture(t, {
    withAdmin = true,
    withPortal = true,
    withPortalIndex = true,
    withPortalAsset = true,
} = {}) {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "portal-ui-"))
    t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }))

    if (withAdmin) {
        const distDir = path.join(projectRoot, "web/dist")
        fs.mkdirSync(path.join(distDir, "assets"), { recursive: true })
        fs.writeFileSync(path.join(distDir, "index.html"), `
            <link rel="stylesheet" href="/admin/assets/app.css">
            <main>admin shell</main>
            <script type="module" src="/admin/assets/app.js"></script>
        `)
        fs.writeFileSync(path.join(distDir, "assets/app.js"), "globalThis.admin = true")
        fs.writeFileSync(path.join(distDir, "assets/app.css"), "main { display: block }")
    }

    if (withPortal) {
        const portalDir = path.join(projectRoot, "web/portal")
        fs.mkdirSync(path.join(portalDir, "assets"), { recursive: true })
        if (withPortalIndex) {
            fs.writeFileSync(path.join(portalDir, "index.html"), `
                <link rel="stylesheet" href="/portal/assets/app.css">
                <main>portal shell</main>
                <script type="module" src="/portal/assets/app.js"></script>
            `)
        }
        if (withPortalAsset) {
            fs.writeFileSync(path.join(portalDir, "assets/app.js"), "globalThis.portal = true")
        }
        fs.writeFileSync(path.join(portalDir, "assets/app.css"), "main { display: grid }")
    }

    return projectRoot
}

test("portal owns root and /portal while admin stays isolated under /admin", async t => {
    const { registerPortalUi } = loadPortalRuntime()
    const { registerAdminUi } = loadAdminRuntime()
    const projectRoot = projectFixture(t)
    const app = Fastify({ logger: false })
    app.get("/api/ping", () => ({ source: "api" }))
    app.get("/healthz", () => ({ status: "ready" }))
    const portalMounted = registerPortalUi(app, { projectRoot })
    registerAdminUi(app, { projectRoot, redirectRootToAdmin: !portalMounted })
    await app.ready()
    t.after(() => app.close())

    assert.equal(portalMounted, true)
    for (const url of ["/", "/portal", "/portal/"]) {
        const response = await app.inject({ method: "GET", url })
        assert.equal(response.statusCode, 200, url)
        assert.match(response.body, /portal shell/, url)
        assert.doesNotMatch(response.body, /admin shell/, url)
        assert.match(response.headers["content-type"], /text\/html/, url)
    }

    const asset = await app.inject({ method: "GET", url: "/portal/assets/app.js" })
    assert.equal(asset.statusCode, 200)
    assert.equal(asset.body, "globalThis.portal = true")

    const adminRedirect = await app.inject({ method: "GET", url: "/admin" })
    assert.equal(adminRedirect.statusCode, 302)
    assert.equal(adminRedirect.headers.location, "/admin/")

    const adminIndex = await app.inject({ method: "GET", url: "/admin/" })
    assert.equal(adminIndex.statusCode, 200)
    assert.match(adminIndex.body, /admin shell/)

    const adminDeepRoute = await app.inject({ method: "GET", url: "/admin/accounts" })
    assert.equal(adminDeepRoute.statusCode, 200)
    assert.match(adminDeepRoute.body, /admin shell/)

    for (const url of [
        "/api/index.php/missing",
        "/player",
        "/portal/assets/missing.js",
    ]) {
        const response = await app.inject({ method: "GET", url })
        assert.equal(response.statusCode, 404, url)
        assert.doesNotMatch(response.body, /portal shell/, url)
        assert.doesNotMatch(response.body, /admin shell/, url)
    }

    const api = await app.inject({ method: "GET", url: "/api/ping" })
    assert.equal(api.statusCode, 200)
    assert.deepEqual(api.json(), { source: "api" })

    const health = await app.inject({ method: "GET", url: "/healthz" })
    assert.equal(health.statusCode, 200)
    assert.deepEqual(health.json(), { status: "ready" })
})

test("root falls back to admin redirect when web/portal is absent", async t => {
    const { registerPortalUi } = loadPortalRuntime()
    const { registerAdminUi } = loadAdminRuntime()
    const projectRoot = projectFixture(t, { withPortal: false })
    const app = Fastify({ logger: false })
    const portalMounted = registerPortalUi(app, { projectRoot })
    registerAdminUi(app, { projectRoot, redirectRootToAdmin: !portalMounted })
    await app.ready()
    t.after(() => app.close())

    assert.equal(portalMounted, false)
    const root = await app.inject({ method: "GET", url: "/" })
    assert.equal(root.statusCode, 302)
    assert.equal(root.headers.location, "/admin/")

    const portal = await app.inject({ method: "GET", url: "/portal/" })
    assert.equal(portal.statusCode, 404)
    assert.doesNotMatch(portal.body, /portal shell/)

    const admin = await app.inject({ method: "GET", url: "/admin/" })
    assert.equal(admin.statusCode, 200)
    assert.match(admin.body, /admin shell/)
})

test("portal build validation rejects corrupt output but allows absent directory", t => {
    const { loadPortalBuild } = loadPortalRuntime()

    const absentRoot = projectFixture(t, { withPortal: false, withAdmin: false })
    assert.equal(loadPortalBuild(absentRoot), null)

    const missingIndexRoot = projectFixture(t, { withPortalIndex: false, withAdmin: false })
    assert.throws(
        () => loadPortalBuild(missingIndexRoot),
        /portal.*web\/portal\/index\.html/i,
    )

    const missingAssetRoot = projectFixture(t, { withPortalAsset: false, withAdmin: false })
    assert.throws(
        () => loadPortalBuild(missingAssetRoot),
        /portal.*assets\/app\.js/i,
    )

    const symlinkRoot = projectFixture(t, { withAdmin: false })
    const target = path.join(symlinkRoot, "outside.js")
    fs.writeFileSync(target, "globalThis.portal = true")
    fs.rmSync(path.join(symlinkRoot, "web/portal/assets/app.js"))
    fs.symlinkSync(target, path.join(symlinkRoot, "web/portal/assets/app.js"))
    assert.throws(
        () => loadPortalBuild(symlinkRoot),
        /portal.*assets\/app\.js.*regular file/i,
    )
})

const FORBIDDEN_REFERENCES = [
    "/admin/",
    "/api/server",
    "/api/player",
    "/api/mail",
    "/api/dlc",
    "adminApiToken",
]

function collectFiles(directory) {
    const files = []
    if (!fs.existsSync(directory)) return files
    const visit = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const entryPath = path.join(current, entry.name)
            if (entry.isDirectory()) visit(entryPath)
            else if (entry.isFile()) files.push(entryPath)
        }
    }
    visit(directory)
    return files.sort()
}

function assertIsolated(files, label) {
    assert.ok(files.length > 0, `${label} must contain files to scan`)
    for (const filePath of files) {
        const content = fs.readFileSync(filePath, "utf8")
        for (const forbidden of FORBIDDEN_REFERENCES) {
            assert.equal(
                content.includes(forbidden),
                false,
                `${label} file ${path.relative(repositoryRoot, filePath)} must not reference ${forbidden}`,
            )
        }
    }
}

test("portal source stays isolated from admin and server APIs", () => {
    assertIsolated(collectFiles(portalSourceDirectory), "portal/")
})

test("built web/portal output stays isolated when present", t => {
    if (!fs.existsSync(portalBuildDirectory)) {
        t.diagnostic("web/portal is not built; skipping built output isolation scan")
        return
    }
    assertIsolated(collectFiles(portalBuildDirectory), "web/portal/")
})
