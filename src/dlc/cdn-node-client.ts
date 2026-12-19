import {
    LOCKED_DLC_CLIENT_PROFILE,
    SUPPORTED_DLC_NODE_CONTRACT,
    type DlcNodeConfig,
} from "../runtime/dlc-node-config"
import type { ContentReleaseManifest } from "../content/sync/schema"

export interface DlcNodeHealth {
    readonly contractVersion: string
    readonly baseVersion: string
    readonly clientProfile: string
    readonly baselineReady: boolean
    readonly storeReady: boolean
    readonly clientsReady: boolean
    readonly latestDiskVersion: string
    readonly busy: boolean
    readonly diskFreeBytes?: number | null
    readonly engineAvailable?: boolean
}

export interface DlcPatchEdge {
    readonly baseVersion?: string | null
    readonly targetVersion: string
    readonly compatibleClient: string
    readonly archiveCount: number
    readonly manifestSha256: string
    readonly hasReleaseBundle?: boolean
}

export interface DlcNodeState {
    readonly contractVersion: string
    readonly baseVersion: string
    readonly clientProfile: string
    readonly baselineReady: boolean
    readonly storeReady: boolean
    readonly latestDiskVersion: string
    readonly patches: readonly DlcPatchEdge[]
    readonly releases: readonly string[]
    readonly clientsCount: number
    readonly busy: boolean
    readonly diskFreeBytes?: number | null
}

export interface DlcClientPackage {
    readonly filename: string
    readonly platform: "android" | "ios"
    readonly bytes: number
    readonly sha256: string
    readonly downloadPath: string
    readonly version?: string | null
    readonly label?: string | null
    readonly notes?: string | null
}

export interface DlcClientsListing {
    readonly downloadPrefix: string
    readonly clients: readonly DlcClientPackage[]
}

export interface DlcValidationCheck {
    readonly name: string
    readonly ok: boolean
    readonly detail: string
}

export interface DlcValidationResult {
    readonly ok: boolean
    readonly clientProfile: string
    readonly baseVersion: string
    readonly targetVersion?: string | null
    readonly checks: readonly DlcValidationCheck[]
}

export interface DlcReleaseArtifact {
    readonly targetVersion: string
    readonly fromVersion: string
    readonly compatibleClient: string
    readonly manifestSha256: string
    readonly bundleSha256?: string | null
    readonly bundleBytes?: number | null
    readonly edgeVerified: boolean
    readonly edgeNote?: string | null
    readonly hasReleaseBundle: boolean
}

export interface DlcRemoteReleaseBundle {
    readonly contractVersion: string
    readonly targetVersion: string
    readonly manifest: ContentReleaseManifest
    readonly objects: Readonly<Record<string, unknown>>
    readonly omittedObjects?: readonly string[]
}

export class DlcNodeClientError extends Error {
    readonly code: string
    readonly status: number

    constructor(code: string, message: string, status = 502) {
        super(message)
        this.name = "DlcNodeClientError"
        this.code = code
        this.status = status
    }
}

export interface DlcNodeClientContract {
    readonly config: DlcNodeConfig
    health(): Promise<DlcNodeHealth>
    state(): Promise<DlcNodeState>
    clients(): Promise<DlcClientsListing>
    validate(targetVersion?: string): Promise<DlcValidationResult>
    getReleaseBundle(version: string, haveDigests?: readonly string[]): Promise<DlcRemoteReleaseBundle>
    rollbackForward(input: {
        readonly sourceVersion: string
        readonly targetVersion: string
        readonly note?: string
    }): Promise<DlcReleaseArtifact>
}

const SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/

function sanitizeToken(message: string, token: string): string {
    return token ? message.split(token).join("[REDACTED]") : message
}

function assertSemver(version: string): void {
    if (!SEMVER_PATTERN.test(version)) {
        throw new DlcNodeClientError("INVALID_VERSION", "版本号必须是 X.Y.Z 格式", 400)
    }
}

export function verifyHandshake(config: DlcNodeConfig, health: DlcNodeHealth): void {
    if (health.contractVersion !== SUPPORTED_DLC_NODE_CONTRACT) {
        throw new DlcNodeClientError(
            "CONTRACT_MISMATCH",
            `CDN 节点契约不兼容：期望 ${SUPPORTED_DLC_NODE_CONTRACT}，实际 ${String(health.contractVersion)}`,
            502,
        )
    }
    if (health.clientProfile !== LOCKED_DLC_CLIENT_PROFILE) {
        throw new DlcNodeClientError(
            "CLIENT_PROFILE_MISMATCH",
            `CDN 节点未锁定 official 客户端档案：实际 ${String(health.clientProfile)}`,
            502,
        )
    }
    if (health.baseVersion !== config.expectedBaseVersion) {
        throw new DlcNodeClientError(
            "BASE_VERSION_MISMATCH",
            `CDN 节点基线版本不匹配：期望 ${config.expectedBaseVersion}，实际 ${String(health.baseVersion)}`,
            502,
        )
    }
}

export class CdnNodeClient implements DlcNodeClientContract {
    readonly config: DlcNodeConfig
    private readonly fetchImpl: typeof fetch

    constructor(config: DlcNodeConfig, fetchImpl: typeof fetch = fetch) {
        this.config = config
        this.fetchImpl = fetchImpl
    }

    private async request<T>(
        method: "GET" | "POST",
        routePath: string,
        body?: unknown,
    ): Promise<T> {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), this.config.timeoutMs)
        const headers: Record<string, string> = {
            Accept: "application/json",
            Authorization: `Bearer ${this.config.token}`,
        }
        if (body !== undefined) headers["Content-Type"] = "application/json"

        try {
            const response = await this.fetchImpl(`${this.config.baseUrl}${routePath}`, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: controller.signal,
            })
            const text = await response.text()
            let parsed: unknown = null
            try {
                parsed = text ? JSON.parse(text) : null
            } catch {
                parsed = null
            }
            if (!response.ok) {
                const record = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null
                const code = typeof record?.code === "string" ? record.code : `HTTP_${response.status}`
                const rawMsg = typeof record?.error === "string"
                    ? record.error
                    : `CDN 节点返回 HTTP ${response.status}`
                throw new DlcNodeClientError(code, sanitizeToken(rawMsg, this.config.token), response.status)
            }
            if (parsed === null || typeof parsed !== "object") {
                throw new DlcNodeClientError("INVALID_RESPONSE", "CDN 节点返回了非 JSON 对象响应", 502)
            }
            return parsed as T
        } catch (error) {
            if (error instanceof DlcNodeClientError) throw error
            const raw = error instanceof Error ? error.message : String(error)
            const code = raw.toLowerCase().includes("abort") ? "TIMEOUT" : "NETWORK_ERROR"
            throw new DlcNodeClientError(code, sanitizeToken(`连接 CDN 节点失败：${raw}`, this.config.token), 502)
        } finally {
            clearTimeout(timer)
        }
    }

    async health(): Promise<DlcNodeHealth> {
        const result = await this.request<DlcNodeHealth>("GET", "/internal/v1/health")
        verifyHandshake(this.config, result)
        return result
    }

    async state(): Promise<DlcNodeState> {
        const result = await this.request<DlcNodeState>("GET", "/internal/v1/state")
        if (result.contractVersion !== SUPPORTED_DLC_NODE_CONTRACT) {
            throw new DlcNodeClientError("CONTRACT_MISMATCH", "CDN 节点 state 契约版本不匹配", 502)
        }
        return result
    }

    async clients(): Promise<DlcClientsListing> {
        return this.request<DlcClientsListing>("GET", "/internal/v1/clients")
    }

    async validate(targetVersion?: string): Promise<DlcValidationResult> {
        if (targetVersion !== undefined) assertSemver(targetVersion)
        return this.request<DlcValidationResult>("POST", "/internal/v1/validate", {
            clientProfile: LOCKED_DLC_CLIENT_PROFILE,
            ...(targetVersion !== undefined ? { targetVersion } : {}),
        })
    }

    async getReleaseBundle(
        version: string,
        haveDigests: readonly string[] = [],
    ): Promise<DlcRemoteReleaseBundle> {
        assertSemver(version)
        const query = haveDigests.length > 0
            ? `?have=${encodeURIComponent(haveDigests.join(","))}`
            : ""
        const bundle = await this.request<DlcRemoteReleaseBundle>(
            "GET",
            `/internal/v1/releases/${version}/bundle${query}`,
        )
        if (bundle.contractVersion !== SUPPORTED_DLC_NODE_CONTRACT) {
            throw new DlcNodeClientError("CONTRACT_MISMATCH", "Release bundle 契约版本不匹配", 502)
        }
        if (bundle.targetVersion !== version) {
            throw new DlcNodeClientError("VERSION_MISMATCH", "Release bundle 版本与请求不一致", 502)
        }
        return bundle
    }

    async rollbackForward(input: {
        readonly sourceVersion: string
        readonly targetVersion: string
        readonly note?: string
    }): Promise<DlcReleaseArtifact> {
        assertSemver(input.sourceVersion)
        assertSemver(input.targetVersion)
        return this.request<DlcReleaseArtifact>("POST", "/internal/v1/releases/rollback", {
            sourceVersion: input.sourceVersion,
            targetVersion: input.targetVersion,
            ...(input.note ? { note: input.note } : {}),
        })
    }
}
