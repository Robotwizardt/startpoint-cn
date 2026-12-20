import crypto from "node:crypto"
import type { FastifyReply, FastifyRequest } from "fastify"
import {
    deleteWebUserSessionByTokenHashSync,
    getValidWebUserSessionByTokenHashSync,
    getWebUserByIdSync,
} from "../../data/domains/portal"
import { getRealNowMs } from "../../runtime/time/game-time"

export const PORTAL_SESSION_COOKIE = "wf_portal_session"
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface PortalSessionUser {
    webUserId: number
    username: string
    sessionTokenHash: string
}

export function parseCookies(cookieHeader: string | string[] | undefined): Record<string, string> {
    const header = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader ?? ""
    const result: Record<string, string> = {}
    for (const part of header.split(";")) {
        const trimmed = part.trim()
        if (!trimmed) continue
        const index = trimmed.indexOf("=")
        if (index <= 0) continue
        const name = trimmed.slice(0, index).trim()
        const rawValue = trimmed.slice(index + 1).trim()
        if (!name) continue
        try {
            result[name] = decodeURIComponent(rawValue)
        } catch {
            result[name] = rawValue
        }
    }
    return result
}

export function readPortalSessionToken(request: FastifyRequest): string | null {
    const cookies = parseCookies(request.headers.cookie)
    const token = cookies[PORTAL_SESSION_COOKIE]
    return typeof token === "string" && token.length > 0 ? token : null
}

export function isSecurePortalRequest(request: FastifyRequest): boolean {
    if (request.protocol === "https") return true
    const forwarded = request.headers["x-forwarded-proto"]
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded
    if (typeof raw !== "string") return false
    return raw.split(",")[0].trim().toLowerCase() === "https"
}

export function buildSessionCookie(
    token: string,
    options: { secure: boolean; maxAgeSeconds: number },
): string {
    const parts = [
        `${PORTAL_SESSION_COOKIE}=${token}`,
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
    ]
    if (options.secure) parts.push("Secure")
    return parts.join("; ")
}

export function buildClearSessionCookie(options: { secure: boolean }): string {
    const parts = [
        `${PORTAL_SESSION_COOKIE}=`,
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        "Max-Age=0",
    ]
    if (options.secure) parts.push("Secure")
    return parts.join("; ")
}

export function hashSessionToken(token: string): string {
    return crypto.createHash("sha256").update(token).digest("hex")
}

export function generateSessionToken(): string {
    return crypto.randomBytes(32).toString("base64url")
}

function headerValue(value: string | string[] | undefined): string | null {
    if (Array.isArray(value)) return value.length > 0 ? value[0] : null
    return typeof value === "string" ? value : null
}

function hostMatchesOrigin(origin: URL, candidateHost: string | null): boolean {
    if (!candidateHost) return false
    const candidate = candidateHost.trim().toLowerCase()
    if (!candidate) return false
    if (origin.host.toLowerCase() === candidate) return true
    try {
        const parsed = new URL(`${origin.protocol}//${candidate}`)
        const originPort = origin.port || (origin.protocol === "https:" ? "443" : "80")
        const candidatePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80")
        return parsed.hostname.toLowerCase() === origin.hostname.toLowerCase()
            && candidatePort === originPort
    } catch {
        return false
    }
}

export function verifyPortalCsrf(request: FastifyRequest): boolean {
    const method = (request.method || "GET").toUpperCase()
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true
    const portalHeader = headerValue(request.headers["x-portal-request"])
    if (portalHeader !== "1") return false
    const originHeader = headerValue(request.headers.origin)
    if (originHeader === null || originHeader.trim() === "") return true
    let origin: URL
    try {
        origin = new URL(originHeader)
    } catch {
        return false
    }
    const hostHeader = headerValue(request.headers.host)
    if (hostMatchesOrigin(origin, hostHeader)) return true
    if (process.env.TRUST_PROXY_XFF === "1") {
        const forwardedHost = headerValue(request.headers["x-forwarded-host"])
        const firstHost = forwardedHost ? forwardedHost.split(",")[0] : null
        if (hostMatchesOrigin(origin, firstHost)) return true
    }
    return false
}

export function normalizePortalUsername(raw: unknown): string | null {
    if (typeof raw !== "string") return null
    const normalized = raw.trim().toLowerCase()
    return /^[a-z0-9_-]{3,32}$/.test(normalized) ? normalized : null
}

export function validatePortalPassword(raw: unknown): string | null {
    if (typeof raw !== "string") return null
    if (raw.length < 8 || raw.length > 72) return null
    if (raw.trim().length === 0) return null
    return raw
}

export function normalizeRealUdid(raw: unknown): string | null {
    let value: unknown = raw
    if (Array.isArray(value)) value = value[0]
    if (typeof value !== "string") return null
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    if (trimmed.toLowerCase() === "unknown") return null
    if (trimmed.length > 128) return null
    return trimmed
}

export function requirePortalUser(request: FastifyRequest, reply: FastifyReply): PortalSessionUser | null {
    const token = readPortalSessionToken(request)
    if (!token) {
        reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" })
        return null
    }
    const tokenHash = hashSessionToken(token)
    const session = getValidWebUserSessionByTokenHashSync(tokenHash, getRealNowMs())
    if (!session) {
        reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" })
        return null
    }
    const user = getWebUserByIdSync(session.web_user_id)
    if (!user || user.status !== "active") {
        deleteWebUserSessionByTokenHashSync(tokenHash)
        reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" })
        return null
    }
    return { webUserId: user.id, username: user.username, sessionTokenHash: tokenHash }
}
