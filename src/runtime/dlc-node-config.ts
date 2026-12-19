/**
 * 可选远程 DLC 节点配置（startpoint-cn-cdn / dlc-node-v1）。
 * 未设置 DLC_NODE_URL 时返回 null，现有单机或离线行为完全不受影响。
 */

export const SUPPORTED_DLC_NODE_CONTRACT = "dlc-node-v1" as const
export const LOCKED_DLC_CLIENT_PROFILE = "official" as const
export const DEFAULT_DLC_NODE_TIMEOUT_MS = 15_000

export interface DlcNodeConfig {
    readonly baseUrl: string
    readonly token: string
    readonly timeoutMs: number
    readonly clientProfile: typeof LOCKED_DLC_CLIENT_PROFILE
    readonly expectedBaseVersion: string
}

export class DlcNodeConfigError extends Error {
    readonly code: string

    constructor(code: string, message: string) {
        super(message)
        this.name = "DlcNodeConfigError"
        this.code = code
    }
}

export interface DlcNodeEnvironment {
    readonly [name: string]: string | undefined
    readonly DLC_NODE_URL?: string
    readonly DLC_NODE_TOKEN?: string
    readonly DLC_NODE_TIMEOUT_MS?: string
    readonly DLC_NODE_CLIENT_PROFILE?: string
    readonly DLC_NODE_BASE_VERSION?: string
}

const SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/

export function parseDlcNodeConfig(env: DlcNodeEnvironment = process.env): DlcNodeConfig | null {
    const rawUrl = env.DLC_NODE_URL?.trim()
    if (!rawUrl) return null

    let parsed: URL
    try {
        parsed = new URL(rawUrl)
    } catch {
        throw new DlcNodeConfigError("INVALID_DLC_NODE_URL", "DLC_NODE_URL 必须是合法的 http(s) URL")
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new DlcNodeConfigError("INVALID_DLC_NODE_URL", "DLC_NODE_URL 仅支持 http 或 https")
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new DlcNodeConfigError("INVALID_DLC_NODE_URL", "DLC_NODE_URL 不得包含凭据、查询参数或片段")
    }

    const token = env.DLC_NODE_TOKEN?.trim() ?? ""
    if (!token) {
        throw new DlcNodeConfigError("MISSING_DLC_NODE_TOKEN", "启用 DLC_NODE_URL 时必须配置 DLC_NODE_TOKEN")
    }

    const profile = env.DLC_NODE_CLIENT_PROFILE?.trim() || LOCKED_DLC_CLIENT_PROFILE
    if (profile !== LOCKED_DLC_CLIENT_PROFILE) {
        throw new DlcNodeConfigError(
            "CLIENT_PROFILE_LOCKED",
            "原版客户端兼容要求 DLC_NODE_CLIENT_PROFILE 锁定为 official",
        )
    }

    const expectedBaseVersion = env.DLC_NODE_BASE_VERSION?.trim() || "1.4.54"
    if (expectedBaseVersion.length > 64 || !SEMVER_PATTERN.test(expectedBaseVersion)) {
        throw new DlcNodeConfigError("INVALID_BASE_VERSION", "DLC_NODE_BASE_VERSION 必须是 X.Y.Z 版本号")
    }

    let timeoutMs = DEFAULT_DLC_NODE_TIMEOUT_MS
    const rawTimeout = env.DLC_NODE_TIMEOUT_MS?.trim()
    if (rawTimeout) {
        if (!/^[1-9]\d*$/.test(rawTimeout)) {
            throw new DlcNodeConfigError("INVALID_TIMEOUT", "DLC_NODE_TIMEOUT_MS 必须是正整数毫秒")
        }
        const value = Number(rawTimeout)
        if (!Number.isSafeInteger(value) || value > 300_000) {
            throw new DlcNodeConfigError("INVALID_TIMEOUT", "DLC_NODE_TIMEOUT_MS 超出合法范围（1..300000）")
        }
        timeoutMs = value
    }

    return Object.freeze({
        baseUrl: `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, ""),
        token,
        timeoutMs,
        clientProfile: LOCKED_DLC_CLIENT_PROFILE,
        expectedBaseVersion,
    })
}
