import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify"
import { wantsJson } from "./http"
import {
    DEFAULT_MAIL_EXPIRATION_DAYS,
    insertAdminMailForPlayers,
    parseAdminMailContent,
    resolveAdminMailTargets,
} from "../../lib/admin-mail-send"

interface SendMailBody {
    type: string
    type_id?: string
    number: string
    subject?: string
    description?: string
    // 可选定向发送：playerId（指定存档）优先于 accountId（指定账号）；均不传则群发全体
    accountId?: string
    playerId?: string
    expirationDays?: string | number
}

// 群发历史（内存，最近 MAX_HISTORY 条；服务重启后清空）
interface MailSendRecord {
    time: string
    type: number
    typeId: number | null
    number: number
    subject: string | null
    target: string
    sent: number
    expirationDays: number
}
const MAX_HISTORY = 20
const sendHistory: MailSendRecord[] = []

const routes = async (fastify: FastifyInstance) => {
    fastify.post("/send", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as SendMailBody
        // 迁移期分流：SPA 返回 JSON，旧表单保留 redirect
        const json = wantsJson(request)
        const fail = (msg: string) => json
            ? reply.status(400).send({ error: msg })
            : reply.redirect("/mail?error=" + encodeURIComponent(msg))

        const parsedContent = parseAdminMailContent({
            type: body.type,
            type_id: body.type_id,
            number: body.number,
            subject: body.subject,
            description: body.description,
            expirationDays: body.expirationDays === undefined
                ? String(DEFAULT_MAIL_EXPIRATION_DAYS)
                : body.expirationDays,
        })
        if (!parsedContent.ok) return fail(parsedContent.error)
        const content = parsedContent.value

        // 发送对象解析：playerId（指定存档）> accountId（指定账号）> 全体存档
        // 旧 SSR 表单不带这两个参数，因此保持群发全体行为不变
        const parsedTarget = resolveAdminMailTargets({
            playerId: body.playerId,
            accountId: body.accountId,
        })
        if (!parsedTarget.ok) return fail(parsedTarget.error)
        const { playerIds: targetPlayerIds, label: targetLabel } = parsedTarget.value

        const result = insertAdminMailForPlayers(targetPlayerIds, content)
        const sentCount = result.sent

        // 记录群发历史（最近 MAX_HISTORY 条）
        sendHistory.unshift({
            time: result.timestamp,
            type: content.mailType,
            typeId: content.typeId,
            number: content.count,
            subject: content.subject,
            target: targetLabel,
            sent: sentCount,
            expirationDays: content.expirationDays,
        })
        if (sendHistory.length > MAX_HISTORY) sendHistory.length = MAX_HISTORY

        if (json) return reply.send({ ok: true, sent: sentCount })
        return reply.redirect("/mail?ok=" + encodeURIComponent(`已向 ${sentCount} 个角色发送邮件`))
    })

    // 群发历史（内存），供 SPA 展示最近几次群发
    fastify.get("/history", async (_request: FastifyRequest, reply: FastifyReply) => {
        return reply.send(sendHistory)
    })
}

export default routes
