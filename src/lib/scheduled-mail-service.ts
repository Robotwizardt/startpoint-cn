import {
    getAllAccountsSync,
    getAccountPlayersSync,
    getAccountSync,
} from "../data/domains/account"
import { getPlayerSync } from "../data/domains/player"
import {
    getScheduledMailDeliverySync,
    insertScheduledMailDeliverySync,
    listEnabledScheduledMailRulesSync,
    type ScheduledMailRule,
} from "../data/domains/scheduled-mail"
import { getGameTimeContext } from "../runtime/time/game-time"
import { getGameCalendar } from "../time/game-calendar-provider"
import { insertAdminMailForPlayers } from "./admin-mail-send"

export interface ScheduledMailRunSummary {
    readonly checkedRules: number
    readonly sent: number
    readonly failed: number
}

interface GameClockParts {
    readonly dateKey: string
    readonly hour: number
    readonly minute: number
}

function readGameClock(nowMs: number): GameClockParts {
    const calendar = getGameCalendar()
    const formatted = calendar.formatMasterTimestamp(nowMs)
    return {
        dateKey: formatted.slice(0, 10),
        hour: Number(formatted.slice(11, 13)),
        minute: Number(formatted.slice(14, 16)),
    }
}

function resolveRulePlayerIds(rule: ScheduledMailRule): number[] {
    if (rule.targetType === "all") {
        const ids = getAllAccountsSync().flatMap(account => getAccountPlayersSync(account.id))
        return [...new Set(ids)]
    }
    if (rule.targetType === "account") {
        if (rule.accountId === null || !getAccountSync(rule.accountId)) return []
        return [...new Set(getAccountPlayersSync(rule.accountId))]
    }
    if (rule.playerId === null || !getPlayerSync(rule.playerId)) return []
    return [rule.playerId]
}

export function computeNextScheduledMailAt(
    rule: Pick<ScheduledMailRule, "enabled" | "sendHour" | "sendMinute">,
    nowMs = Date.now(),
): string | null {
    if (!rule.enabled) return null
    const calendar = getGameCalendar()
    const clock = readGameClock(nowMs)
    const hh = String(rule.sendHour).padStart(2, "0")
    const mm = String(rule.sendMinute).padStart(2, "0")
    let nextMs = calendar.parseMasterTimestamp(`${clock.dateKey} ${hh}:${mm}:00`)
    if (nextMs <= nowMs) nextMs += 24 * 60 * 60 * 1000
    return new Date(nextMs).toISOString()
}

export class ScheduledMailService {
    private timer: NodeJS.Timeout | null = null
    private running = false
    private readonly intervalMs: number
    private readonly getNowMs: () => number
    private readonly onError: (error: unknown) => void

    constructor(options: {
        intervalMs?: number
        getNowMs?: () => number
        onError?: (error: unknown) => void
    } = {}) {
        this.intervalMs = options.intervalMs ?? 30_000
        this.getNowMs = options.getNowMs ?? (() => Date.now())
        this.onError = options.onError ?? (error => {
            console.error("[scheduled-mail] tick failed:", error)
        })
    }

    start(intervalMs = this.intervalMs): void {
        if (this.timer !== null) return
        this.runOnce()
        this.timer = setInterval(() => this.runOnce(), intervalMs)
        this.timer.unref?.()
    }

    stop(): void {
        if (this.timer === null) return
        clearInterval(this.timer)
        this.timer = null
    }

    private runOnce(): void {
        if (this.running) return
        this.running = true
        try {
            this.runDue(this.getNowMs())
        } catch (error) {
            this.onError(error)
        } finally {
            this.running = false
        }
    }

    runDue(nowMs = this.getNowMs()): ScheduledMailRunSummary {
        const clock = readGameClock(nowMs)
        const currentMinuteOfDay = clock.hour * 60 + clock.minute
        let sent = 0
        let failed = 0
        let checkedRules = 0
        const rules = listEnabledScheduledMailRulesSync()
        for (const rule of rules) {
            if (currentMinuteOfDay < rule.sendHour * 60 + rule.sendMinute) continue
            checkedRules++
            const playerIds = resolveRulePlayerIds(rule)
            if (playerIds.length === 0) continue
            const content = {
                mailType: rule.mailType,
                typeId: rule.typeId,
                count: rule.count,
                subject: rule.subject,
                description: rule.description,
                expirationDays: rule.expirationDays,
            }
            const time = getGameTimeContext(nowMs)
            for (const playerId of playerIds) {
                if (getScheduledMailDeliverySync(rule.id, clock.dateKey, playerId) !== null) continue
                try {
                    const result = insertAdminMailForPlayers([playerId], content, time)
                    if (result.sent !== 1) throw new Error("邮件写入失败")
                    insertScheduledMailDeliverySync({
                        ruleId: rule.id,
                        sendDate: clock.dateKey,
                        playerId,
                        status: "sent",
                        error: null,
                    }, new Date(nowMs))
                    sent++
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    try {
                        insertScheduledMailDeliverySync({
                            ruleId: rule.id,
                            sendDate: clock.dateKey,
                            playerId,
                            status: "failed",
                            error: message,
                        }, new Date(nowMs))
                    } catch {
                        // A concurrent tick may have recorded the same delivery.
                    }
                    failed++
                }
            }
        }
        return { checkedRules, sent, failed }
    }
}
