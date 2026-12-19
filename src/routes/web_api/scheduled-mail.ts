import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"

import { getAccountSync } from "../../data/domains/account"
import { getPlayerSync } from "../../data/domains/player"
import {
    deleteScheduledMailRuleSync,
    getScheduledMailRuleSync,
    getLatestScheduledMailDeliverySummarySync,
    insertScheduledMailRuleSync,
    listScheduledMailRulesSync,
    updateScheduledMailRuleSync,
    type ScheduledMailRule,
    type ScheduledMailRuleInput,
    type ScheduledMailTargetType,
} from "../../data/domains/scheduled-mail"
import {
    parseAdminMailContent,
    type AdminMailContentBody,
} from "../../lib/admin-mail-send"
import { parseAdminMailInteger } from "../../lib/admin-mail-rules"
import { computeNextScheduledMailAt } from "../../lib/scheduled-mail-service"

interface RuleParams {
    readonly id: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseRuleId(raw: string): number | null {
    if (!/^[1-9]\d*$/.test(raw)) return null
    const id = Number(raw)
    return Number.isSafeInteger(id) ? id : null
}

function badRequest(reply: FastifyReply, error: unknown) {
    const message = error instanceof Error ? error.message : "请求内容无效"
    return reply.status(400).send({ error: message })
}

function pick(body: Record<string, unknown>, key: string, fallback: unknown): unknown {
    return body[key] !== undefined ? body[key] : fallback
}

function validateRuleBody(body: unknown, existing: ScheduledMailRule | null): ScheduledMailRuleInput {
    if (!isPlainObject(body)) throw new Error("请求内容无效")

    const rawEnabled = pick(body, "enabled", existing?.enabled ?? true)
    if (typeof rawEnabled !== "boolean") throw new Error("启用状态无效")
    const enabled = rawEnabled

    const rawTargetType = pick(body, "targetType", existing?.targetType ?? "all")
    if (rawTargetType !== "all" && rawTargetType !== "account" && rawTargetType !== "player") {
        throw new Error("发送目标无效")
    }
    const targetType: ScheduledMailTargetType = rawTargetType

    let accountId: number | null = null
    let playerId: number | null = null
    if (targetType === "account") {
        const parsed = parseAdminMailInteger(pick(body, "accountId", existing?.accountId), "账号 ID", {
            min: 1,
            max: Number.MAX_SAFE_INTEGER,
        })
        if (!parsed.ok || parsed.value === null) {
            throw new Error(parsed.ok ? "账号 ID 无效" : parsed.error)
        }
        if (!getAccountSync(parsed.value)) throw new Error(`账号 ${parsed.value} 不存在`)
        accountId = parsed.value
    } else if (targetType === "player") {
        const parsed = parseAdminMailInteger(pick(body, "playerId", existing?.playerId), "存档 ID", {
            min: 1,
            max: Number.MAX_SAFE_INTEGER,
        })
        if (!parsed.ok || parsed.value === null) {
            throw new Error(parsed.ok ? "存档 ID 无效" : parsed.error)
        }
        if (!getPlayerSync(parsed.value)) throw new Error(`存档 ${parsed.value} 不存在`)
        playerId = parsed.value
    }

    const contentBody: AdminMailContentBody = {
        type: pick(body, "type", existing?.mailType),
        type_id: pick(body, "type_id", existing?.typeId ?? undefined),
        number: pick(body, "number", existing?.count),
        subject: pick(body, "subject", existing?.subject ?? undefined),
        description: pick(body, "description", existing?.description ?? undefined),
        expirationDays: pick(body, "expirationDays", existing?.expirationDays),
    }
    const content = parseAdminMailContent(contentBody)
    if (!content.ok) throw new Error(content.error)

    const parsedHour = parseAdminMailInteger(
        pick(body, "sendHour", existing?.sendHour),
        "发送时刻（时）",
        { min: 0, max: 23 },
    )
    if (!parsedHour.ok || parsedHour.value === null) {
        throw new Error(parsedHour.ok ? "发送时刻无效" : parsedHour.error)
    }
    const parsedMinute = parseAdminMailInteger(
        pick(body, "sendMinute", existing?.sendMinute),
        "发送时刻（分）",
        { min: 0, max: 59 },
    )
    if (!parsedMinute.ok || parsedMinute.value === null) {
        throw new Error(parsedMinute.ok ? "发送时刻无效" : parsedMinute.error)
    }

    return {
        enabled,
        targetType,
        accountId,
        playerId,
        mailType: content.value.mailType,
        typeId: content.value.typeId,
        count: content.value.count,
        subject: content.value.subject,
        description: content.value.description,
        expirationDays: content.value.expirationDays,
        sendHour: parsedHour.value,
        sendMinute: parsedMinute.value,
    }
}

function projectRule(rule: ScheduledMailRule) {
    const lastDelivery = getLatestScheduledMailDeliverySummarySync(rule.id)
    return {
        ...rule,
        lastDelivery: lastDelivery === null ? null : {
            sendDate: lastDelivery.sendDate,
            sent: lastDelivery.sent,
            failed: lastDelivery.failed,
            error: lastDelivery.error,
            sentAtReal: lastDelivery.sentAtReal.toISOString(),
        },
        nextSendAt: computeNextScheduledMailAt(rule),
    }
}

const routes = async (fastify: FastifyInstance) => {
    fastify.get("/", async (_request: FastifyRequest, reply: FastifyReply) => (
        reply.status(200).send(listScheduledMailRulesSync().map(projectRule))
    ))

    fastify.post("/", async (request: FastifyRequest, reply: FastifyReply) => {
        try {
            const input = validateRuleBody(request.body, null)
            return reply.status(201).send(projectRule(insertScheduledMailRuleSync(input)))
        } catch (error) {
            return badRequest(reply, error)
        }
    })

    fastify.patch("/:id", async (request: FastifyRequest<{ Params: RuleParams }>, reply: FastifyReply) => {
        const id = parseRuleId(request.params.id)
        if (id === null) return reply.status(404).send({ error: "定时邮件规则不存在" })
        const existing = getScheduledMailRuleSync(id)
        if (existing === null) return reply.status(404).send({ error: "定时邮件规则不存在" })
        try {
            const input = validateRuleBody(request.body, existing)
            return reply.status(200).send(projectRule(updateScheduledMailRuleSync(id, input)))
        } catch (error) {
            return badRequest(reply, error)
        }
    })

    fastify.patch("/:id/enabled", async (
        request: FastifyRequest<{ Params: RuleParams }>,
        reply: FastifyReply,
    ) => {
        const id = parseRuleId(request.params.id)
        if (id === null) return reply.status(404).send({ error: "定时邮件规则不存在" })
        const existing = getScheduledMailRuleSync(id)
        if (existing === null) return reply.status(404).send({ error: "定时邮件规则不存在" })
        if (!isPlainObject(request.body) || typeof request.body.enabled !== "boolean") {
            return reply.status(400).send({ error: "启用状态无效" })
        }
        return reply.status(200).send(projectRule(updateScheduledMailRuleSync(id, {
            enabled: request.body.enabled,
            targetType: existing.targetType,
            accountId: existing.accountId,
            playerId: existing.playerId,
            mailType: existing.mailType,
            typeId: existing.typeId,
            count: existing.count,
            subject: existing.subject,
            description: existing.description,
            expirationDays: existing.expirationDays,
            sendHour: existing.sendHour,
            sendMinute: existing.sendMinute,
        })))
    })

    fastify.delete("/:id", async (request: FastifyRequest<{ Params: RuleParams }>, reply: FastifyReply) => {
        const id = parseRuleId(request.params.id)
        if (id === null || !deleteScheduledMailRuleSync(id)) {
            return reply.status(404).send({ error: "定时邮件规则不存在" })
        }
        return reply.status(200).send({ ok: true })
    })
}

export default routes
