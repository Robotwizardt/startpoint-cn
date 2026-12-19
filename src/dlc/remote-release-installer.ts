import { canonicalJsonBuffer, sha256Object } from "../content/sync/canonical-json"
import { ContentObjectStore } from "../content/sync/object-store"
import {
    createReleaseManifest,
    type ContentReleaseManifest,
} from "../content/sync/schema"
import type { ContentSnapshot } from "../content/runtime/content-snapshot"
import type { DlcRemoteReleaseBundle } from "./cdn-node-client"

export interface InstallRemoteReleaseOptions {
    readonly bundle: DlcRemoteReleaseBundle
    readonly store: ContentObjectStore
    readonly currentVersion: string
    readonly expectedGameCalendarUtcOffsetMinutes: number
    readonly reload: (options: { validate?: (snapshot: ContentSnapshot) => void }) => Promise<unknown>
    readonly validateSnapshot?: (snapshot: ContentSnapshot) => void
    readonly resetCaches?: () => void
    readonly allowSameVersion?: boolean
}

export interface InstallRemoteReleaseResult {
    readonly applied: boolean
    readonly stage?: "verify" | "store" | "reload"
    readonly previousVersion: string
    readonly currentVersion: string
    readonly releaseDigest?: `sha256:${string}`
    readonly note?: string
}

const SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/

export function compareSemver(left: string, right: string): number {
    if (!SEMVER_PATTERN.test(left) || !SEMVER_PATTERN.test(right)) {
        throw new TypeError("version must be X.Y.Z semver")
    }
    const [la, lb, lc] = left.split(".").map(Number)
    const [ra, rb, rc] = right.split(".").map(Number)
    if (la !== ra) return la - ra
    if (lb !== rb) return lb - rb
    return lc - rc
}

function collectReferencedDigests(manifest: ContentReleaseManifest): readonly `sha256:${string}`[] {
    const set = new Set<`sha256:${string}`>([
        manifest.catalog.object,
        manifest.summary.object,
    ])
    for (const table of Object.values(manifest.tables)) {
        set.add(table.object)
    }
    return [...set]
}

/**
 * 远程差量 Release 安装器：
 * 1. 严格校验契约、版本号只进不退、日历偏移、releaseDigest 与逐对象 SHA-256；
 * 2. 写入缺失对象与 manifest 至 ContentObjectStore；
 * 3. 原子切换 current 指针并执行 reload（含目录级冒烟校验）；
 * 4. reload 失败时尽最大努力回切旧 current 指针，保证旧快照继续在线。
 */
export async function installRemoteRelease(
    options: InstallRemoteReleaseOptions,
): Promise<InstallRemoteReleaseResult> {
    const { bundle, store, currentVersion, expectedGameCalendarUtcOffsetMinutes } = options

    let validatedManifest: ContentReleaseManifest
    try {
        const raw = bundle.manifest
        if (!raw || typeof raw !== "object") {
            throw new Error("bundle.manifest 缺失")
        }
        const { releaseDigest: providedDigest, ...withoutDigest } = raw
        validatedManifest = createReleaseManifest(withoutDigest)
        if (providedDigest !== validatedManifest.releaseDigest) {
            throw new Error("releaseDigest 校验不匹配")
        }
        if (validatedManifest.assetVersion !== bundle.targetVersion) {
            throw new Error("manifest.assetVersion 与 targetVersion 不一致")
        }
        if (validatedManifest.gameCalendarUtcOffsetMinutes !== expectedGameCalendarUtcOffsetMinutes) {
            throw new Error(
                `日历偏移不匹配：期望 ${expectedGameCalendarUtcOffsetMinutes}，实际 ${validatedManifest.gameCalendarUtcOffsetMinutes}`,
            )
        }
        const cmp = compareSemver(validatedManifest.assetVersion, currentVersion)
        if (cmp < 0 || (cmp === 0 && !options.allowSameVersion)) {
            throw new Error(
                `版本必须只进不退：目标 ${validatedManifest.assetVersion} 不高于当前 ${currentVersion}`,
            )
        }
    } catch (error) {
        return {
            applied: false,
            stage: "verify",
            previousVersion: currentVersion,
            currentVersion,
            note: `差量包预检失败（旧内容继续服务）：${error instanceof Error ? error.message : String(error)}`,
        }
    }

    const previousRelease = await store.readCurrentRelease().catch(() => null)
    const referenced = collectReferencedDigests(validatedManifest)

    try {
        const supplied = bundle.objects ?? {}
        for (const [digest, value] of Object.entries(supplied)) {
            const actual = sha256Object(canonicalJsonBuffer(value))
            if (actual !== digest) {
                throw new Error(`对象摘要不匹配：${digest}`)
            }
        }

        for (const digest of referenced) {
            let existsLocally = false
            try {
                await store.readObject(digest)
                existsLocally = true
            } catch {
                existsLocally = false
            }
            if (existsLocally) continue
            if (!Object.prototype.hasOwnProperty.call(supplied, digest)) {
                throw new Error(`缺少必需的内容对象：${digest}`)
            }
            const written = await store.writeObject(supplied[digest])
            if (written !== digest) {
                throw new Error(`写入对象摘要不一致：${digest}`)
            }
        }

        const { releaseDigest: _unused, ...input } = validatedManifest
        const storedManifest = await store.writeRelease(input)
        await store.activate(storedManifest)
    } catch (error) {
        return {
            applied: false,
            stage: "store",
            previousVersion: currentVersion,
            currentVersion,
            note: `内容对象写入失败（旧内容继续服务）：${error instanceof Error ? error.message : String(error)}`,
        }
    }

    try {
        await options.reload({
            validate: options.validateSnapshot,
        })
    } catch (error) {
        let rollbackNote = ""
        if (previousRelease !== null) {
            try {
                await store.activate(previousRelease.manifest)
                rollbackNote = "（已恢复旧 current 指针）"
            } catch {
                rollbackNote = "（警告：恢复旧 current 指针失败，重启前请核查磁盘）"
            }
        }
        return {
            applied: false,
            stage: "reload",
            previousVersion: currentVersion,
            currentVersion,
            note: `热重载失败，旧快照继续服务${rollbackNote}：${error instanceof Error ? error.message : String(error)}`,
        }
    }

    options.resetCaches?.()
    return {
        applied: true,
        previousVersion: currentVersion,
        currentVersion: validatedManifest.assetVersion,
        releaseDigest: validatedManifest.releaseDigest,
    }
}
