import { getDb } from "../db"
import { getRealNow } from "../../runtime/time/game-time"

export type ScheduledMailTargetType = "all" | "account" | "player"
export type ScheduledMailDeliveryStatus = "sent" | "failed"

export interface ScheduledMailRuleInput {
    readonly enabled: boolean
    readonly targetType: ScheduledMailTargetType
    readonly accountId: number | null
    readonly playerId: number | null
    readonly mailType: number
    readonly typeId: number | null
    readonly count: number
    readonly subject: string | null
    readonly description: string | null
    readonly expirationDays: number
    readonly sendHour: number
    readonly sendMinute: number
}

export interface ScheduledMailRule extends ScheduledMailRuleInput {
    readonly id: number
    readonly createdAtReal: Date
    readonly updatedAtReal: Date
}

export interface ScheduledMailDelivery {
    readonly id: number
    readonly ruleId: number
    readonly sendDate: string
    readonly playerId: number
    readonly status: ScheduledMailDeliveryStatus
    readonly error: string | null
    readonly sentAtReal: Date
}

interface RawRule {
    id: number
    enabled: number
    target_type: ScheduledMailTargetType
    account_id: number | null
    player_id: number | null
    mail_type: number
    type_id: number | null
    number: number
    subject: string | null
    description: string | null
    expiration_days: number
    send_hour: number
    send_minute: number
    created_at_real: string
    updated_at_real: string
}

interface RawDelivery {
    id: number
    rule_id: number
    send_date: string
    player_id: number
    status: ScheduledMailDeliveryStatus
    error: string | null
    sent_at_real: string
}

const ruleColumns = `
    id, enabled, target_type, account_id, player_id, mail_type, type_id,
    number, subject, description, expiration_days, send_hour, send_minute,
    created_at_real, updated_at_real
`

const deliveryColumns = `
    id, rule_id, send_date, player_id, status, error, sent_at_real
`

function buildRule(raw: RawRule): ScheduledMailRule {
    return {
        id: raw.id,
        enabled: raw.enabled === 1,
        targetType: raw.target_type,
        accountId: raw.account_id,
        playerId: raw.player_id,
        mailType: raw.mail_type,
        typeId: raw.type_id,
        count: raw.number,
        subject: raw.subject,
        description: raw.description,
        expirationDays: raw.expiration_days,
        sendHour: raw.send_hour,
        sendMinute: raw.send_minute,
        createdAtReal: new Date(raw.created_at_real),
        updatedAtReal: new Date(raw.updated_at_real),
    }
}

function buildDelivery(raw: RawDelivery): ScheduledMailDelivery {
    return {
        id: raw.id,
        ruleId: raw.rule_id,
        sendDate: raw.send_date,
        playerId: raw.player_id,
        status: raw.status,
        error: raw.error,
        sentAtReal: new Date(raw.sent_at_real),
    }
}

function ruleParameters(input: ScheduledMailRuleInput, updatedAt: Date) {
    return {
        enabled: input.enabled ? 1 : 0,
        target_type: input.targetType,
        account_id: input.targetType === "account" ? input.accountId : null,
        player_id: input.targetType === "player" ? input.playerId : null,
        mail_type: input.mailType,
        type_id: input.typeId,
        number: input.count,
        subject: input.subject,
        description: input.description,
        expiration_days: input.expirationDays,
        send_hour: input.sendHour,
        send_minute: input.sendMinute,
        updated_at_real: updatedAt.toISOString(),
    }
}

export function getScheduledMailRuleSync(ruleId: number): ScheduledMailRule | null {
    const raw = getDb().prepare(`
        SELECT ${ruleColumns}
        FROM scheduled_mail_rules
        WHERE id = ?
    `).get(ruleId) as RawRule | undefined
    return raw === undefined ? null : buildRule(raw)
}

export function listScheduledMailRulesSync(): ScheduledMailRule[] {
    const rows = getDb().prepare(`
        SELECT ${ruleColumns}
        FROM scheduled_mail_rules
        ORDER BY id DESC
    `).all() as RawRule[]
    return rows.map(buildRule)
}

export function listEnabledScheduledMailRulesSync(): ScheduledMailRule[] {
    const rows = getDb().prepare(`
        SELECT ${ruleColumns}
        FROM scheduled_mail_rules
        WHERE enabled = 1
        ORDER BY id ASC
    `).all() as RawRule[]
    return rows.map(buildRule)
}

export function insertScheduledMailRuleSync(
    input: ScheduledMailRuleInput,
    now = getRealNow(),
): ScheduledMailRule {
    const parameters = ruleParameters(input, now)
    const result = getDb().prepare(`
        INSERT INTO scheduled_mail_rules (
            enabled, target_type, account_id, player_id, mail_type, type_id,
            number, subject, description, expiration_days, send_hour, send_minute,
            created_at_real, updated_at_real
        ) VALUES (
            @enabled, @target_type, @account_id, @player_id, @mail_type, @type_id,
            @number, @subject, @description, @expiration_days, @send_hour, @send_minute,
            @updated_at_real, @updated_at_real
        )
    `).run(parameters)
    const rule = getScheduledMailRuleSync(Number(result.lastInsertRowid))
    if (rule === null) throw new Error("scheduled mail rule insert did not persist")
    return rule
}

export function updateScheduledMailRuleSync(
    ruleId: number,
    input: ScheduledMailRuleInput,
    now = getRealNow(),
): ScheduledMailRule {
    const result = getDb().prepare(`
        UPDATE scheduled_mail_rules
        SET enabled = @enabled,
            target_type = @target_type,
            account_id = @account_id,
            player_id = @player_id,
            mail_type = @mail_type,
            type_id = @type_id,
            number = @number,
            subject = @subject,
            description = @description,
            expiration_days = @expiration_days,
            send_hour = @send_hour,
            send_minute = @send_minute,
            updated_at_real = @updated_at_real
        WHERE id = @id
    `).run({ id: ruleId, ...ruleParameters(input, now) })
    if (result.changes === 0) throw new Error(`scheduled mail rule ${ruleId} does not exist`)
    const rule = getScheduledMailRuleSync(ruleId)
    if (rule === null) throw new Error("scheduled mail rule update did not persist")
    return rule
}

export function deleteScheduledMailRuleSync(ruleId: number): boolean {
    return getDb().prepare("DELETE FROM scheduled_mail_rules WHERE id = ?")
        .run(ruleId).changes > 0
}

export function getScheduledMailDeliverySync(
    ruleId: number,
    sendDate: string,
    playerId: number,
): ScheduledMailDelivery | null {
    const raw = getDb().prepare(`
        SELECT ${deliveryColumns}
        FROM scheduled_mail_deliveries
        WHERE rule_id = ? AND send_date = ? AND player_id = ?
    `).get(ruleId, sendDate, playerId) as RawDelivery | undefined
    return raw === undefined ? null : buildDelivery(raw)
}

export function insertScheduledMailDeliverySync(
    input: {
        readonly ruleId: number
        readonly sendDate: string
        readonly playerId: number
        readonly status: ScheduledMailDeliveryStatus
        readonly error: string | null
    },
    now = getRealNow(),
): ScheduledMailDelivery {
    const result = getDb().prepare(`
        INSERT INTO scheduled_mail_deliveries (
            rule_id, send_date, player_id, status, error, sent_at_real
        ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
        input.ruleId,
        input.sendDate,
        input.playerId,
        input.status,
        input.error,
        now.toISOString(),
    )
    const raw = getDb().prepare(`
        SELECT ${deliveryColumns}
        FROM scheduled_mail_deliveries
        WHERE id = ?
    `).get(Number(result.lastInsertRowid)) as RawDelivery | undefined
    if (raw === undefined) throw new Error("scheduled mail delivery insert did not persist")
    return buildDelivery(raw)
}

export function getLatestScheduledMailDeliverySync(ruleId: number): ScheduledMailDelivery | null {
    const raw = getDb().prepare(`
        SELECT ${deliveryColumns}
        FROM scheduled_mail_deliveries
        WHERE rule_id = ?
        ORDER BY sent_at_real DESC, id DESC
        LIMIT 1
    `).get(ruleId) as RawDelivery | undefined
    return raw === undefined ? null : buildDelivery(raw)
}

export interface ScheduledMailDeliverySummary {
    readonly sendDate: string
    readonly sent: number
    readonly failed: number
    readonly error: string | null
    readonly sentAtReal: Date
}

export function getLatestScheduledMailDeliverySummarySync(
    ruleId: number,
): ScheduledMailDeliverySummary | null {
    const latestDate = getDb().prepare(`
        SELECT send_date
        FROM scheduled_mail_deliveries
        WHERE rule_id = ?
        ORDER BY send_date DESC
        LIMIT 1
    `).get(ruleId) as { send_date: string } | undefined
    if (latestDate === undefined) return null
    const counts = getDb().prepare(`
        SELECT status, COUNT(*) AS count
        FROM scheduled_mail_deliveries
        WHERE rule_id = ? AND send_date = ?
        GROUP BY status
    `).all(ruleId, latestDate.send_date) as Array<{ status: ScheduledMailDeliveryStatus; count: number }>
    const last = getDb().prepare(`
        SELECT error, sent_at_real
        FROM scheduled_mail_deliveries
        WHERE rule_id = ? AND send_date = ?
        ORDER BY id DESC
        LIMIT 1
    `).get(ruleId, latestDate.send_date) as { error: string | null; sent_at_real: string }
    const failedRow = getDb().prepare(`
        SELECT error
        FROM scheduled_mail_deliveries
        WHERE rule_id = ? AND send_date = ? AND status = 'failed' AND error IS NOT NULL
        ORDER BY id DESC
        LIMIT 1
    `).get(ruleId, latestDate.send_date) as { error: string } | undefined
    return {
        sendDate: latestDate.send_date,
        sent: counts.find(row => row.status === "sent")?.count ?? 0,
        failed: counts.find(row => row.status === "failed")?.count ?? 0,
        error: failedRow?.error ?? null,
        sentAtReal: new Date(last.sent_at_real),
    }
}
