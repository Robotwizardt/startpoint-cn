export class ApiError extends Error {
    readonly status: number
    readonly code: string

    constructor(status: number, code: string, message: string) {
        super(message)
        this.name = "ApiError"
        this.status = status
        this.code = code
    }
}

export interface PortalUser {
    id: number
    username: string
}

export interface PortalAccount {
    gameAccountId: number
    playerId: number | null
    name: string | null
    rankPoint: number
    rank: number
    leaderCharacterId: number
    lastLoginTime: string | null
    viewerId: number
    activeDeviceId: number | null
    label: string | null
    isInActiveRoom: boolean
    selectorTicketCount: number
    equipmentSelectorTicketCount: number
}

export interface PortalSelectorTicketBalance {
    itemId: number
    name: string
    count: number
}

export interface PortalSelectorCharacterOption {
    id: number
    name: string
    title: string
    rarity: number
    element: number
    isLimited: boolean
    owned: boolean
}

export interface PortalSelectorExchangeOptions {
    gameAccountId: number
    playerId: number
    isInActiveRoom: boolean
    tickets: PortalSelectorTicketBalance[]
    characters: PortalSelectorCharacterOption[]
}

export interface PortalRedeemSelectorTicketResult {
    ok: true
    gameAccountId: number
    ticketItemId: number
    ticketName: string
    ticketCountAfter: number
    character: {
        id: number
        name: string
        title: string
        rarity: number
        element: number
    }
    isNew: boolean
    compensationItem: {
        itemId: number
        name: string
        amount: number
    } | null
}

export interface PortalEquipmentSelectorTicketBalance {
    itemId: number
    name: string
    count: number
}

export interface PortalEquipmentSelectorOption {
    id: number
    name: string
    rarity: number
    category: string
    owned: boolean
}

export interface PortalEquipmentSelectorExchangeOptions {
    gameAccountId: number
    playerId: number
    isInActiveRoom: boolean
    tickets: PortalEquipmentSelectorTicketBalance[]
    equipments: PortalEquipmentSelectorOption[]
}

export interface PortalRedeemEquipmentSelectorTicketResult {
    ok: true
    gameAccountId: number
    ticketItemId: number
    ticketName: string
    ticketCountAfter: number
    equipment: {
        id: number
        name: string
        rarity: number
        category: string
    }
    stackAfter: number
}

export interface PortalClairvoyanceCharacter {
    id: number
    name: string
    title: string
    rarity: number | null
    element: number | null
    rank: number
    odds: number
    isLimited: boolean
    isExchangeable: boolean
}

export interface PortalClairvoyanceGacha {
    id: number
    name: string
    type: "character"
    pageKind: number
    startDate: string
    endDate: string
    startTime: string
    endTime: string
    durationDays: number
    rateUpCharacters: PortalClairvoyanceCharacter[]
}

export interface PortalClairvoyanceGachaTimeline {
    scope: "short-up-character-gacha"
    currentTime: string
    current: PortalClairvoyanceGacha[]
    timeline: PortalClairvoyanceGacha[]
    searchIndex: Array<{
        characterId: number
        name: string
        title: string
        gachas: Array<Pick<PortalClairvoyanceGacha, "id" | "name" | "startDate" | "endDate">>
    }>
}

export interface PortalClairvoyanceActivityEvent {
    eventId: number
    family: string
    familyLabel: string
    stringId: string
    name: string
    startTime: string
    activeEndTime: string | null
    closeEndTime: string | null
}

export interface PortalClairvoyanceActivityTimeline {
    scope: "event-quest"
    currentTime: string
    timeline: PortalClairvoyanceActivityEvent[]
    searchIndex: Array<{
        eventId: number
        family: string
        familyLabel: string
        stringId: string
        name: string
        aliases: string[]
    }>
}

export interface PortalDevice {
    deviceId: number
    deviceName: string | null
    lastSeenAt: string
    linkedAt: string
    currentGameAccountId: number | null
    hasBoundUdid: boolean
    isCurrentActiveForBoundAccount: boolean
}

export interface PortalOverview {
    user: PortalUser
    accounts: PortalAccount[]
    devices: PortalDevice[]
}

export interface BindCodeChallenge {
    challengeId: number
    expiresInSeconds: number
    mode: "account" | "device"
    maskedHint: string
}

export interface BindConfirmInput {
    challengeId: number
    code: string
    label?: string
    deviceName?: string
}

export interface BindConfirmResult {
    ok: true
    mode: "account" | "device"
    gameAccountId: number
    deviceId: number | null
}

export type LeaderboardGroupKey = "ranking_event" | "boss_battle" | "advent_event" | "challenge_dungeon"
export type LeaderboardQuestMode = "solo" | "multi"

export interface PortalLeaderboardQuestMeta {
    section: number
    questId: number
    group: LeaderboardGroupKey
    mode: LeaderboardQuestMode
    subGroup: string
    name: string
    eventId: number | null
    element: number | null
    entryCount: number
    snapshotCount: number
}

export interface PortalLeaderboardGroup {
    key: LeaderboardGroupKey
    label: string
    quests: PortalLeaderboardQuestMeta[]
}

export interface PortalLeaderboardCatalog {
    groups: PortalLeaderboardGroup[]
}

export interface PortalLeaderboardCharacterSlot {
    id: number
    name: string
    title: string
    rarity: number
    element: number
}

export interface PortalLeaderboardEquipmentSlot {
    id: number
    name: string
    rarity: string
    category: string
}

export interface PortalLeaderboardParty {
    characters: (PortalLeaderboardCharacterSlot | null)[]
    unisonCharacters: (PortalLeaderboardCharacterSlot | null)[]
    equipments: (PortalLeaderboardEquipmentSlot | null)[]
    abilitySouls: (PortalLeaderboardEquipmentSlot | null)[]
}

export interface PortalLeaderboardEntry {
    rank: number
    playerId: number
    playerName: string
    rankLevel: number
    elapsedTimeMs: number
    score: number
    clearRank: number | null
    leader: PortalLeaderboardCharacterSlot | null
    hasPartySnapshot: boolean
    snapshotElapsedTimeMs: number | null
    recordedAt: string | null
    party: PortalLeaderboardParty | null
}

export interface PortalLeaderboardDetail {
    quest: PortalLeaderboardQuestMeta
    entries: PortalLeaderboardEntry[]
}

export interface PortalCopyPartyMissingItem {
    kind: "character" | "unison" | "equipment" | "ability_soul"
    slot: number
    id: number
    name: string
    reason: "not_owned" | "duplicate" | "shortage"
}

export interface PortalCopyLeaderboardPartyInput {
    gameAccountId: number
    section: number
    questId: number
    mode?: LeaderboardQuestMode
    sourcePlayerId: number
    partyCategory: number
    groupId: number
    slot: number
}

export interface PortalCopyLeaderboardPartyResult {
    ok: true
    gameAccountId: number
    section: number
    questId: number
    sourcePlayerId: number
    partyCategory: number
    groupId: number
    slot: number
    globalPartyId: number
    partyName: string
    copied: {
        characters: number
        unisonCharacters: number
        equipments: number
        abilitySouls: number
    }
    missing: PortalCopyPartyMissingItem[]
    allOwned: boolean
}

type RequestOptions = {
    method?: "GET" | "POST"
    body?: unknown
}

function apiErrorFromPayload(response: Response, payload: unknown): ApiError {
    const record = payload !== null && typeof payload === "object"
        ? payload as { error?: unknown; code?: unknown }
        : {}
    const message = typeof record.error === "string" && record.error.length > 0
        ? record.error
        : `请求失败（${response.status}）`
    const code = typeof record.code === "string" && record.code.length > 0
        ? record.code
        : "UNKNOWN"
    return new ApiError(response.status, code, message)
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const method = options.method ?? "GET"
    const headers: Record<string, string> = { "X-Portal-Request": "1" }
    if (method !== "GET") headers["Content-Type"] = "application/json"

    let response: Response
    try {
        response = await fetch(`/api/portal${path}`, {
            method,
            headers,
            credentials: "same-origin",
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
        })
    } catch {
        throw new ApiError(0, "NETWORK_ERROR", "网络连接失败，请稍后重试")
    }

    const text = await response.text()
    let payload: unknown = null
    if (text.length > 0) {
        try {
            payload = JSON.parse(text)
        } catch {
            payload = null
        }
    }

    if (!response.ok) {
        throw apiErrorFromPayload(response, payload)
    }

    return payload as T
}

export interface PortalSaveDownload {
    blob: Blob
    filename: string
}

export async function downloadPortalAccountSave(gameAccountId: number): Promise<PortalSaveDownload> {
    let response: Response
    try {
        response = await fetch(`/api/portal/accounts/${gameAccountId}/save`, {
            method: "GET",
            headers: { "X-Portal-Request": "1" },
            credentials: "same-origin",
        })
    } catch {
        throw new ApiError(0, "NETWORK_ERROR", "网络连接失败，请稍后重试")
    }

    if (!response.ok) {
        const text = await response.text()
        let payload: unknown = null
        if (text.length > 0) {
            try {
                payload = JSON.parse(text)
            } catch {
                payload = null
            }
        }
        throw apiErrorFromPayload(response, payload)
    }

    const disposition = response.headers.get("content-disposition") ?? ""
    const match = /filename="?([^";]+)"?/i.exec(disposition)
    const filename = match?.[1] ?? `save_${gameAccountId}.json`
    return { blob: await response.blob(), filename }
}

export function describeError(error: unknown): string {
    if (error instanceof ApiError) {
        switch (error.code) {
            case "ACTIVE_MULTI_ROOM":
                return "存档正在共斗房间中，请先退出房间后再操作"
            case "PARTY_SNAPSHOT_NOT_FOUND":
                return "该记录暂无可复制的阵容快照"
            case "NO_OWNED_UNITS":
                return error.message || "当前存档未拥有该阵容中的任何角色、装备或魂珠"
            case "INVALID_PARTY_SLOT":
                return error.message || "无效的编队槽位"
            case "INVALID_QUEST":
                return "该关卡不在排行榜开放范围内"
            case "INSUFFICIENT_TICKET":
                return error.message || "该自选券余额不足"
            case "INVALID_TICKET":
                return "不支持的自选券类型"
            case "INVALID_CHARACTER":
                return "目标角色不在可兑换范围内"
            case "INVALID_EQUIPMENT":
                return "目标装备不在可兑换范围内"
            case "CODE_RATE_LIMITED":
                return "验证码请求过于频繁，请稍后再试"
            case "RATE_LIMITED":
                return "操作过于频繁，请稍后再试"
            case "CODE_TOO_MANY_ATTEMPTS":
                return "验证码尝试次数过多，请重新获取"
            case "CODE_EXPIRED":
                return "验证码已过期，请重新获取"
            case "CODE_INVALID":
                return "验证码错误"
            case "CODE_ALREADY_USED":
                return "验证码已使用，请重新获取"
            case "INVALID_CREDENTIALS":
                return "用户名或密码错误"
            case "INVALID_PASSWORD":
                return "请输入当前门户登录密码"
            case "USERNAME_TAKEN":
                return "用户名已被使用"
            case "UNAUTHORIZED":
                return "登录已失效，请重新登录"
            default:
                return error.message
        }
    }
    return error instanceof Error ? error.message : "操作失败，请稍后重试"
}

export const portalApi = {
    register: (username: string, password: string) => request<{ user: PortalUser }>("/auth/register", {
        method: "POST",
        body: { username, password },
    }),
    login: (username: string, password: string) => request<{ user: PortalUser }>("/auth/login", {
        method: "POST",
        body: { username, password },
    }),
    logout: () => request<{ ok: true }>("/auth/logout", {
        method: "POST",
        body: {},
    }),
    overview: () => request<PortalOverview>("/overview"),
    requestCode: (mode: "account" | "device", playerInput: string) => request<BindCodeChallenge>("/bind/request-code", {
        method: "POST",
        body: { mode, playerInput },
    }),
    confirmBind: (input: BindConfirmInput) => request<BindConfirmResult>("/bind/confirm", {
        method: "POST",
        body: input,
    }),
    switchAccount: (deviceId: number, gameAccountId: number) => request<{
        ok: true
        deviceId: number
        gameAccountId: number
        previousGameAccountId: number | null
    }>("/devices/switch-account", {
        method: "POST",
        body: { deviceId, gameAccountId },
    }),
    renameDevice: (deviceId: number, deviceName: string) => request<{
        ok: true
        deviceId: number
        deviceName: string | null
    }>("/devices/rename", {
        method: "POST",
        body: { deviceId, deviceName },
    }),
    unbindDevice: (deviceId: number) => request<{ ok: true; clearedAccountIds: number[] }>("/devices/unbind", {
        method: "POST",
        body: { deviceId },
    }),
    renameAccountLabel: (gameAccountId: number, label: string) => request<{
        ok: true
        gameAccountId: number
        label: string | null
    }>("/accounts/rename-label", {
        method: "POST",
        body: { gameAccountId, label },
    }),
    unbindAccount: (gameAccountId: number) => request<{ ok: true }>("/accounts/unbind", {
        method: "POST",
        body: { gameAccountId },
    }),
    deleteAccount: (gameAccountId: number, password: string) => request<{
        ok: true
        deletedGameAccountId: number
        deletedPlayerIds: number[]
    }>("/accounts/delete", {
        method: "POST",
        body: { gameAccountId, password },
    }),
    skipCharacterStories: (gameAccountId: number) => request<{
        ok: true
        skippedCount: number
        freeVmoneyGranted: number
        freeManaGranted: number
        expPoolGranted: number
        itemRewardCount: number
    }>("/accounts/skip-character-stories", {
        method: "POST",
        body: { gameAccountId },
    }),
    getSelectorExchange: (gameAccountId: number) =>
        request<PortalSelectorExchangeOptions>(`/accounts/${gameAccountId}/selector-exchange`),
    getEquipmentSelectorExchange: (gameAccountId: number) =>
        request<PortalEquipmentSelectorExchangeOptions>(`/accounts/${gameAccountId}/equipment-selector-exchange`),
    redeemEquipmentSelectorTicket: (gameAccountId: number, ticketItemId: number, equipmentId: number) =>
        request<PortalRedeemEquipmentSelectorTicketResult>("/accounts/redeem-equipment-selector-ticket", {
            method: "POST",
            body: { gameAccountId, ticketItemId, equipmentId },
        }),
    getClairvoyanceGacha: () =>
        request<PortalClairvoyanceGachaTimeline>("/clairvoyance/gacha"),
    getClairvoyanceActivity: () =>
        request<PortalClairvoyanceActivityTimeline>("/clairvoyance/activity"),
    redeemSelectorTicket: (gameAccountId: number, ticketItemId: number, characterId: number) =>
        request<PortalRedeemSelectorTicketResult>("/accounts/redeem-selector-ticket", {
            method: "POST",
            body: { gameAccountId, ticketItemId, characterId },
        }),
    getLeaderboards: () =>
        request<PortalLeaderboardCatalog>("/leaderboards"),
    getLeaderboardDetail: (section: number, questId: number, mode: LeaderboardQuestMode = "solo", limit = 50) =>
        request<PortalLeaderboardDetail>(`/leaderboards/${section}/${questId}?mode=${mode}&limit=${limit}`),
    copyLeaderboardParty: (input: PortalCopyLeaderboardPartyInput) =>
        request<PortalCopyLeaderboardPartyResult>("/leaderboards/copy-party", {
            method: "POST",
            body: input,
        }),
}
