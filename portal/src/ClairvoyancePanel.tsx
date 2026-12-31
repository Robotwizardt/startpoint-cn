import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
    ApiError,
    describeError,
    portalApi,
    type PortalClairvoyanceActivityEvent,
    type PortalClairvoyanceActivityTimeline,
    type PortalClairvoyanceCharacter,
    type PortalClairvoyanceGacha,
    type PortalClairvoyanceGachaTimeline,
} from "./api"

type ClairvoyanceTab = "gacha" | "activity"
type GachaStateFilter = "all" | "live" | "upcoming" | "ended"
type ActivityStateFilter = "all" | "live" | "upcoming" | "ended"

const CHARACTER_AVATAR_BASE = "/portal/avatars"
const PAGE_SIZE = 20

const ELEMENT_LABELS: Readonly<Record<number, string>> = Object.freeze({
    0: "火",
    1: "水",
    2: "雷",
    3: "风",
    4: "光",
    5: "暗",
})

const ELEMENT_TONES: Readonly<Record<number, string>> = Object.freeze({
    0: "fire",
    1: "water",
    2: "thunder",
    3: "wind",
    4: "light",
    5: "dark",
})

const GAME_UTC_OFFSET_MS = 8 * 3600_000

function formatDateTime(iso: string | null): string {
    if (iso === null) return "常驻"
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return iso
    return new Date(ms + GAME_UTC_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")
}

function formatRange(startIso: string, endIso: string | null): string {
    return `${formatDateTime(startIso)} ~ ${formatDateTime(endIso)}`
}

function formatRelative(nowMs: number, targetIso: string, prefix: "剩余" | "还有"): string {
    const diff = Date.parse(targetIso) - nowMs
    if (!Number.isFinite(diff) || diff <= 0) return ""
    const totalHours = Math.floor(diff / 3600_000)
    const days = Math.floor(totalHours / 24)
    const hours = totalHours % 24
    if (days >= 1) return `${prefix} ${days} 天`
    if (hours >= 1) return `${prefix} ${hours} 小时`
    return `${prefix}不足 1 小时`
}

function gachaState(gacha: PortalClairvoyanceGacha, nowMs: number): "live" | "upcoming" | "ended" {
    if (Date.parse(gacha.startTime) > nowMs) return "upcoming"
    if (Date.parse(gacha.endTime) < nowMs) return "ended"
    return "live"
}

function activityState(activity: PortalClairvoyanceActivityEvent, nowMs: number): "live" | "upcoming" | "ended" {
    if (Date.parse(activity.startTime) > nowMs) return "upcoming"
    const activeEnd = activity.activeEndTime === null ? Number.POSITIVE_INFINITY : Date.parse(activity.activeEndTime)
    const closeEnd = activity.closeEndTime === null ? Number.POSITIVE_INFINITY : Date.parse(activity.closeEndTime)
    if (activeEnd >= nowMs) return "live"
    if (closeEnd >= nowMs) return "live"
    return "ended"
}

function stateBadgeLabel(state: "live" | "upcoming" | "ended"): string {
    if (state === "live") return "进行中"
    if (state === "upcoming") return "即将开始"
    return "已结束"
}


function getPageItems(current: number, pageCount: number): Array<number | "ellipsis"> {
    if (pageCount <= 7) return Array.from({ length: pageCount }, (_, index) => index + 1)
    const pages = new Set<number>([1, pageCount, current - 1, current, current + 1])
    if (current <= 3) {
        pages.add(2)
        pages.add(3)
        pages.add(4)
    }
    if (current >= pageCount - 2) {
        pages.add(pageCount - 1)
        pages.add(pageCount - 2)
        pages.add(pageCount - 3)
    }
    const sorted = [...pages].filter(page => page >= 1 && page <= pageCount).sort((a, b) => a - b)
    const items: Array<number | "ellipsis"> = []
    let previous = 0
    for (const page of sorted) {
        if (page - previous > 1) items.push("ellipsis")
        items.push(page)
        previous = page
    }
    return items
}

function PaginationBar({ page, pageCount, total, onPageChange }: {
    page: number
    pageCount: number
    total: number
    onPageChange: (page: number) => void
}) {
    if (pageCount <= 1) return null
    return (
        <nav className="cv-pagination" aria-label="千里眼分页">
            <span className="cv-pagination-info">共 {total} 条 · 第 {page} / {pageCount} 页</span>
            <div className="cv-pagination-pages">
                <button
                    type="button"
                    className="btn btn-sm"
                    disabled={page <= 1}
                    onClick={() => onPageChange(page - 1)}
                >
                    上一页
                </button>
                {getPageItems(page, pageCount).map((item, index) => (
                    item === "ellipsis"
                        ? <span key={`ellipsis-${index}`} className="cv-pagination-ellipsis">…</span>
                        : (
                            <button
                                key={item}
                                type="button"
                                className={`btn btn-sm cv-page-btn${item === page ? " active" : ""}`}
                                aria-current={item === page ? "page" : undefined}
                                onClick={() => onPageChange(item)}
                            >
                                {item}
                            </button>
                        )
                ))}
                <button
                    type="button"
                    className="btn btn-sm"
                    disabled={page >= pageCount}
                    onClick={() => onPageChange(page + 1)}
                >
                    下一页
                </button>
            </div>
        </nav>
    )
}

function CharacterChip({ character }: { character: PortalClairvoyanceCharacter }) {
    const elementLabel = character.element !== null
        ? ELEMENT_LABELS[character.element] ?? null
        : null
    const elementTone = character.element !== null ? ELEMENT_TONES[character.element] ?? "dark" : "dark"
    return (
        <div className="cv-char-chip">
            <img
                className="cv-char-avatar"
                src={`${CHARACTER_AVATAR_BASE}/${character.id}.webp`}
                alt=""
                loading="lazy"
                onError={event => { event.currentTarget.style.visibility = "hidden" }}
            />
            <div className="cv-char-copy">
                <div className="cv-char-top">
                    {character.rank > 0 && (
                        <span className={`rarity-tag rarity-${character.rank}`}>★{character.rank}</span>
                    )}
                    {elementLabel !== null && (
                        <span className={`elem-tag elem-${elementTone}`}>{elementLabel}</span>
                    )}
                    {character.isLimited && <span className="char-flag char-flag-limited">限定</span>}
                    {character.isExchangeable && <span className="char-flag cv-flag-exchange">可井</span>}
                </div>
                <div className="cv-char-name">{character.name}</div>
                {character.title && <div className="cv-char-title">{character.title}</div>}
                <div className="cv-char-meta">
                    <span>#{character.id}</span>
                </div>
            </div>
        </div>
    )
}

function GachaPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
    const [data, setData] = useState<PortalClairvoyanceGachaTimeline | null>(null)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [attempted, setAttempted] = useState(false)
    const [query, setQuery] = useState("")
    const [stateFilter, setStateFilter] = useState<GachaStateFilter>("all")
    const [page, setPage] = useState(1)
    const panelRef = useRef<HTMLDivElement>(null)

    const load = useCallback(async () => {
        setLoading(true)
        setError(null)
        try {
            setData(await portalApi.getClairvoyanceGacha())
        } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
                onUnauthorized()
                return
            }
            setError(describeError(err))
        } finally {
            setLoading(false)
        }
    }, [onUnauthorized])

    useEffect(() => {
        if (attempted) return
        setAttempted(true)
        void load()
    }, [attempted, load])

    const nowMs = data ? Date.parse(data.currentTime) : Date.now()
    const needle = query.trim().toLowerCase()

    const filtered = useMemo(() => {
        if (!data) return []
        return data.timeline.filter(gacha => {
            const state = gachaState(gacha, nowMs)
            if (stateFilter !== "all" && state !== stateFilter) return false
            if (needle.length === 0) return true
            if (gacha.name.toLowerCase().includes(needle)) return true
            if (String(gacha.id).includes(needle)) return true
            return gacha.rateUpCharacters.some(character => (
                `${character.name} ${character.title} ${character.id}`.toLowerCase().includes(needle)
            ))
        })
    }, [data, needle, stateFilter, nowMs])

    const grouped = useMemo(() => {
        const live: PortalClairvoyanceGacha[] = []
        const upcoming: PortalClairvoyanceGacha[] = []
        const ended: PortalClairvoyanceGacha[] = []
        for (const gacha of filtered) {
            const state = gachaState(gacha, nowMs)
            if (state === "live") live.push(gacha)
            else if (state === "upcoming") upcoming.push(gacha)
            else ended.push(gacha)
        }
        live.sort((a, b) => Date.parse(a.endTime) - Date.parse(b.endTime) || a.id - b.id)
        upcoming.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime) || a.id - b.id)
        ended.sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime) || b.id - a.id)
        return { live, upcoming, ended }
    }, [filtered, nowMs])

    useEffect(() => {
        setPage(1)
    }, [query, stateFilter])

    const ordered = useMemo(
        () => [...grouped.live, ...grouped.upcoming, ...grouped.ended],
        [grouped],
    )
    const pageCount = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE))
    const currentPage = Math.min(page, pageCount)
    const pageGroups = useMemo(() => {
        const start = (currentPage - 1) * PAGE_SIZE
        const slice = ordered.slice(start, start + PAGE_SIZE)
        const live: PortalClairvoyanceGacha[] = []
        const upcoming: PortalClairvoyanceGacha[] = []
        const ended: PortalClairvoyanceGacha[] = []
        for (const gacha of slice) {
            const state = gachaState(gacha, nowMs)
            if (state === "live") live.push(gacha)
            else if (state === "upcoming") upcoming.push(gacha)
            else ended.push(gacha)
        }
        return { live, upcoming, ended }
    }, [currentPage, nowMs, ordered])
    const goToPage = (next: number) => {
        setPage(Math.min(Math.max(1, next), pageCount))
        panelRef.current?.scrollIntoView({ block: "start" })
    }

    const renderCard = (gacha: PortalClairvoyanceGacha) => {
        const state = gachaState(gacha, nowMs)
        const relative = state === "live"
            ? formatRelative(nowMs, gacha.endTime, "剩余")
            : state === "upcoming"
                ? formatRelative(nowMs, gacha.startTime, "还有")
                : ""
        return (
            <article key={gacha.id} className={`card cv-card cv-state-${state}`}>
                <div className="cv-card-head">
                    <div className="cv-card-title-wrap">
                        <h3 className="cv-card-title">{gacha.name}</h3>
                        <div className="cv-card-meta">
                            <span className="cv-meta-id">#{gacha.id}</span>
                            <span>{formatRange(gacha.startTime, gacha.endTime)}</span>
                            <span>{gacha.durationDays} 天</span>
                        </div>
                    </div>
                    <div className="cv-card-badges">
                        <span className={`badge cv-badge-${state}`}>{stateBadgeLabel(state)}</span>
                        {relative && <span className="cv-relative">{relative}</span>}
                    </div>
                </div>
                <div className="cv-char-grid">
                    {gacha.rateUpCharacters.map(character => (
                        <CharacterChip key={character.id} character={character} />
                    ))}
                </div>
            </article>
        )
    }

    return (
        <div className="cv-tab-panel" ref={panelRef}>
            <div className="card cv-controls">
                <input
                    type="search"
                    className="selector-search"
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                    placeholder="搜索卡池名、UP 角色名、称号或编号…"
                    aria-label="搜索卡池"
                />
                <div className="filter-row">
                    <div className="filter-group" role="group" aria-label="卡池状态筛选">
                        {([
                            ["all", "全部"],
                            ["live", "进行中"],
                            ["upcoming", "即将开始"],
                            ["ended", "已结束"],
                        ] as const).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                className={`filter-chip${stateFilter === value ? " active" : ""}`}
                                onClick={() => setStateFilter(value)}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                    <span className="selector-count">{filtered.length} / {data?.timeline.length ?? 0}</span>
                </div>
            </div>

            {loading && data === null ? (
                <div className="selector-state">加载卡池千里眼中…</div>
            ) : error ? (
                <div className="cv-error">
                    <p className="form-error" role="alert">{error}</p>
                    <button type="button" className="btn btn-sm" onClick={() => void load()}>重试</button>
                </div>
            ) : data ? (
                <>
                    <PaginationBar page={currentPage} pageCount={pageCount} total={filtered.length} onPageChange={goToPage} />
                    {pageGroups.live.length > 0 && (
                        <section aria-labelledby="cv-gacha-live-heading">
                            <h2 id="cv-gacha-live-heading" className="cv-group-title">
                                进行中 <span className="section-count">{grouped.live.length}</span>
                            </h2>
                            <div className="cv-card-list">{pageGroups.live.map(renderCard)}</div>
                        </section>
                    )}
                    {pageGroups.upcoming.length > 0 && (
                        <section aria-labelledby="cv-gacha-upcoming-heading">
                            <h2 id="cv-gacha-upcoming-heading" className="cv-group-title">
                                即将开始 <span className="section-count">{grouped.upcoming.length}</span>
                            </h2>
                            <div className="cv-card-list">{pageGroups.upcoming.map(renderCard)}</div>
                        </section>
                    )}
                    {pageGroups.ended.length > 0 && (
                        <section aria-labelledby="cv-gacha-ended-heading">
                            <h2 id="cv-gacha-ended-heading" className="cv-group-title">
                                已结束 <span className="section-count">{grouped.ended.length}</span>
                            </h2>
                            <div className="cv-card-list">{pageGroups.ended.map(renderCard)}</div>
                        </section>
                    )}
                    {filtered.length === 0 && <div className="empty">没有匹配的卡池</div>}
                    <PaginationBar page={currentPage} pageCount={pageCount} total={filtered.length} onPageChange={goToPage} />
                </>
            ) : null}
        </div>
    )
}

function ActivityPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
    const [data, setData] = useState<PortalClairvoyanceActivityTimeline | null>(null)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [attempted, setAttempted] = useState(false)
    const [query, setQuery] = useState("")
    const [stateFilter, setStateFilter] = useState<ActivityStateFilter>("all")
    const [familyFilter, setFamilyFilter] = useState<string | null>(null)
    const [page, setPage] = useState(1)
    const panelRef = useRef<HTMLDivElement>(null)

    const load = useCallback(async () => {
        setLoading(true)
        setError(null)
        try {
            setData(await portalApi.getClairvoyanceActivity())
        } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
                onUnauthorized()
                return
            }
            setError(describeError(err))
        } finally {
            setLoading(false)
        }
    }, [onUnauthorized])

    useEffect(() => {
        if (attempted) return
        setAttempted(true)
        void load()
    }, [attempted, load])

    const nowMs = data ? Date.parse(data.currentTime) : Date.now()
    const needle = query.trim().toLowerCase()

    const families = useMemo(() => {
        if (!data) return []
        const byFamily = new Map<string, string>()
        for (const event of data.timeline) {
            if (!byFamily.has(event.family)) byFamily.set(event.family, event.familyLabel)
        }
        return [...byFamily.entries()].map(([family, label]) => ({ family, label }))
    }, [data])

    const aliasByEvent = useMemo(() => {
        const map = new Map<string, string[]>()
        if (!data) return map
        for (const row of data.searchIndex) {
            map.set(`${row.family}:${row.eventId}`, row.aliases)
        }
        return map
    }, [data])

    const filtered = useMemo(() => {
        if (!data) return []
        return data.timeline.filter(event => {
            if (familyFilter !== null && event.family !== familyFilter) return false
            const state = activityState(event, nowMs)
            if (stateFilter !== "all" && state !== stateFilter) return false
            if (needle.length === 0) return true
            if (`${event.name} ${event.familyLabel} ${event.stringId} ${event.eventId}`.toLowerCase().includes(needle)) {
                return true
            }
            const aliases = aliasByEvent.get(`${event.family}:${event.eventId}`) ?? []
            return aliases.some(alias => alias.toLowerCase().includes(needle))
        })
    }, [data, aliasByEvent, familyFilter, needle, stateFilter, nowMs])

    const grouped = useMemo(() => {
        const live: PortalClairvoyanceActivityEvent[] = []
        const upcoming: PortalClairvoyanceActivityEvent[] = []
        const ended: PortalClairvoyanceActivityEvent[] = []
        for (const event of filtered) {
            const state = activityState(event, nowMs)
            if (state === "live") live.push(event)
            else if (state === "upcoming") upcoming.push(event)
            else ended.push(event)
        }
        live.sort((a, b) => {
            const aEnd = a.activeEndTime === null ? Number.POSITIVE_INFINITY : Date.parse(a.activeEndTime)
            const bEnd = b.activeEndTime === null ? Number.POSITIVE_INFINITY : Date.parse(b.activeEndTime)
            return aEnd - bEnd || Date.parse(a.startTime) - Date.parse(b.startTime) || a.eventId - b.eventId
        })
        upcoming.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime) || a.eventId - b.eventId)
        ended.sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime) || b.eventId - a.eventId)
        return { live, upcoming, ended }
    }, [filtered, nowMs])

    useEffect(() => {
        setPage(1)
    }, [query, stateFilter, familyFilter])

    const ordered = useMemo(
        () => [...grouped.live, ...grouped.upcoming, ...grouped.ended],
        [grouped],
    )
    const pageCount = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE))
    const currentPage = Math.min(page, pageCount)
    const pageGroups = useMemo(() => {
        const start = (currentPage - 1) * PAGE_SIZE
        const slice = ordered.slice(start, start + PAGE_SIZE)
        const live: PortalClairvoyanceActivityEvent[] = []
        const upcoming: PortalClairvoyanceActivityEvent[] = []
        const ended: PortalClairvoyanceActivityEvent[] = []
        for (const event of slice) {
            const state = activityState(event, nowMs)
            if (state === "live") live.push(event)
            else if (state === "upcoming") upcoming.push(event)
            else ended.push(event)
        }
        return { live, upcoming, ended }
    }, [currentPage, nowMs, ordered])
    const goToPage = (next: number) => {
        setPage(Math.min(Math.max(1, next), pageCount))
        panelRef.current?.scrollIntoView({ block: "start" })
    }

    const renderCard = (event: PortalClairvoyanceActivityEvent) => {
        const state = activityState(event, nowMs)
        const relative = state === "live" && event.activeEndTime !== null
            ? formatRelative(nowMs, event.activeEndTime, "剩余")
            : state === "upcoming"
                ? formatRelative(nowMs, event.startTime, "还有")
                : ""
        const exchanging = state === "live"
            && event.activeEndTime !== null
            && Date.parse(event.activeEndTime) < nowMs
            && (event.closeEndTime === null || Date.parse(event.closeEndTime) >= nowMs)
        return (
            <article key={`${event.family}:${event.eventId}`} className={`card cv-card cv-state-${state}`}>
                <div className="cv-card-head">
                    <div className="cv-card-title-wrap">
                        <h3 className="cv-card-title">{event.name}</h3>
                        <div className="cv-card-meta">
                            <span className="cv-family-tag">{event.familyLabel}</span>
                            <span className="cv-meta-id">#{event.eventId}</span>
                            <span>{formatRange(event.startTime, event.activeEndTime)}</span>
                            {event.closeEndTime !== null && (
                                <span>兑换截止 {formatDateTime(event.closeEndTime)}</span>
                            )}
                        </div>
                    </div>
                    <div className="cv-card-badges">
                        <span className={`badge cv-badge-${exchanging ? "exchanging" : state}`}>
                            {exchanging ? "兑换中" : stateBadgeLabel(state)}
                        </span>
                        {relative && <span className="cv-relative">{relative}</span>}
                    </div>
                </div>
            </article>
        )
    }

    return (
        <div className="cv-tab-panel" ref={panelRef}>
            <div className="card cv-controls">
                <input
                    type="search"
                    className="selector-search"
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                    placeholder="搜索活动名、活动类型、别名或编号…"
                    aria-label="搜索活动"
                />
                <div className="filter-row">
                    <div className="filter-group" role="group" aria-label="活动状态筛选">
                        {([
                            ["all", "全部"],
                            ["live", "进行中"],
                            ["upcoming", "即将开始"],
                            ["ended", "已结束"],
                        ] as const).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                className={`filter-chip${stateFilter === value ? " active" : ""}`}
                                onClick={() => setStateFilter(value)}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                    <span className="selector-count">{filtered.length} / {data?.timeline.length ?? 0}</span>
                </div>
                <div className="filter-group cv-family-row" role="group" aria-label="活动类型筛选">
                    <button
                        type="button"
                        className={`filter-chip${familyFilter === null ? " active" : ""}`}
                        onClick={() => setFamilyFilter(null)}
                    >
                        全类型
                    </button>
                    {families.map(({ family, label }) => (
                        <button
                            key={family}
                            type="button"
                            className={`filter-chip${familyFilter === family ? " active" : ""}`}
                            onClick={() => setFamilyFilter(cur => (cur === family ? null : family))}
                        >
                            {label}
                        </button>
                    ))}
                </div>
            </div>

            {loading && data === null ? (
                <div className="selector-state">加载活动千里眼中…</div>
            ) : error ? (
                <div className="cv-error">
                    <p className="form-error" role="alert">{error}</p>
                    <button type="button" className="btn btn-sm" onClick={() => void load()}>重试</button>
                </div>
            ) : data ? (
                <>
                    <PaginationBar page={currentPage} pageCount={pageCount} total={filtered.length} onPageChange={goToPage} />
                    {pageGroups.live.length > 0 && (
                        <section aria-labelledby="cv-activity-live-heading">
                            <h2 id="cv-activity-live-heading" className="cv-group-title">
                                进行中 <span className="section-count">{grouped.live.length}</span>
                            </h2>
                            <div className="cv-card-list">{pageGroups.live.map(renderCard)}</div>
                        </section>
                    )}
                    {pageGroups.upcoming.length > 0 && (
                        <section aria-labelledby="cv-activity-upcoming-heading">
                            <h2 id="cv-activity-upcoming-heading" className="cv-group-title">
                                即将开始 <span className="section-count">{grouped.upcoming.length}</span>
                            </h2>
                            <div className="cv-card-list">{pageGroups.upcoming.map(renderCard)}</div>
                        </section>
                    )}
                    {pageGroups.ended.length > 0 && (
                        <section aria-labelledby="cv-activity-ended-heading">
                            <h2 id="cv-activity-ended-heading" className="cv-group-title">
                                已结束 <span className="section-count">{grouped.ended.length}</span>
                            </h2>
                            <div className="cv-card-list">{pageGroups.ended.map(renderCard)}</div>
                        </section>
                    )}
                    {filtered.length === 0 && <div className="empty">没有匹配的活动</div>}
                    <PaginationBar page={currentPage} pageCount={pageCount} total={filtered.length} onPageChange={goToPage} />
                </>
            ) : null}
        </div>
    )
}

export default function ClairvoyancePanel({ onUnauthorized }: {
    onUnauthorized: () => void
}) {
    const [tab, setTab] = useState<ClairvoyanceTab>("gacha")
    return (
        <div className="cv-panel">
            <div className="tabs cv-subtabs" role="tablist" aria-label="千里眼视图切换">
                <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "gacha"}
                    className={`tab${tab === "gacha" ? " active" : ""}`}
                    onClick={() => setTab("gacha")}
                >
                    卡池千里眼
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "activity"}
                    className={`tab${tab === "activity" ? " active" : ""}`}
                    onClick={() => setTab("activity")}
                >
                    活动千里眼
                </button>
            </div>
            {tab === "gacha"
                ? <GachaPanel onUnauthorized={onUnauthorized} />
                : <ActivityPanel onUnauthorized={onUnauthorized} />}
        </div>
    )
}
