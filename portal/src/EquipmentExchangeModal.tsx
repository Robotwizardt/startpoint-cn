import { useEffect, useMemo, useState } from "react"
import {
    ApiError,
    describeError,
    portalApi,
    type PortalAccount,
    type PortalEquipmentSelectorExchangeOptions,
    type PortalEquipmentSelectorOption,
} from "./api"

type Notify = (kind: "success" | "error", message: string) => void

const EQUIPMENT_ICON_BASE = "/portal/equipment"

function equipmentIconUrl(id: number): string {
    return `${EQUIPMENT_ICON_BASE}/${id}.webp`
}

export default function EquipmentExchangeModal({ account, accountName, notify, onClose, onRedeemed, onUnauthorized }: {
    account: PortalAccount
    accountName: string
    notify: Notify
    onClose: () => void
    onRedeemed: () => Promise<void>
    onUnauthorized: () => void
}) {
    const [data, setData] = useState<PortalEquipmentSelectorExchangeOptions | null>(null)
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [selectedTicketId, setSelectedTicketId] = useState<number | null>(null)
    const [selectedEquipmentId, setSelectedEquipmentId] = useState<number | null>(null)
    const [query, setQuery] = useState("")
    const [rarityFilter, setRarityFilter] = useState<number | null>(null)
    const [categoryFilter, setCategoryFilter] = useState<string | null>(null)
    const [unownedOnly, setUnownedOnly] = useState(false)
    const [redeeming, setRedeeming] = useState(false)
    const [actionError, setActionError] = useState<string | null>(null)

    useEffect(() => {
        let cancelled = false
        setLoading(true)
        setLoadError(null)
        void portalApi.getEquipmentSelectorExchange(account.gameAccountId)
            .then(result => {
                if (cancelled) return
                setData(result)
                const firstAvailable = result.tickets.find(t => t.count > 0) ?? result.tickets[0] ?? null
                setSelectedTicketId(firstAvailable ? firstAvailable.itemId : null)
            })
            .catch(err => {
                if (cancelled) return
                if (err instanceof ApiError && err.status === 401) {
                    onUnauthorized()
                    return
                }
                setLoadError(describeError(err))
            })
            .finally(() => {
                if (!cancelled) setLoading(false)
            })
        return () => { cancelled = true }
    }, [account.gameAccountId, onUnauthorized])

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !redeeming) onClose()
        }
        window.addEventListener("keydown", onKeyDown)
        return () => window.removeEventListener("keydown", onKeyDown)
    }, [redeeming, onClose])

    const activeTicket = useMemo(() => {
        if (!data || selectedTicketId === null) return null
        return data.tickets.find(t => t.itemId === selectedTicketId) ?? null
    }, [data, selectedTicketId])

    const totalTicketCount = useMemo(
        () => (data ? data.tickets.reduce((sum, ticket) => sum + ticket.count, 0) : 0),
        [data],
    )

    const categories = useMemo(() => {
        if (!data) return []
        return [...new Set(data.equipments.map(equipment => equipment.category))]
    }, [data])

    const rarities = useMemo(() => {
        if (!data) return []
        return [...new Set(data.equipments.map(equipment => equipment.rarity))].sort((a, b) => b - a)
    }, [data])

    const filteredEquipments = useMemo(() => {
        if (!data) return []
        const needle = query.trim().toLowerCase()
        return data.equipments.filter(equipment => {
            if (rarityFilter !== null && equipment.rarity !== rarityFilter) return false
            if (categoryFilter !== null && equipment.category !== categoryFilter) return false
            if (unownedOnly && equipment.owned) return false
            if (needle.length > 0) {
                const hay = `${equipment.name} ${equipment.category} ${equipment.id}`.toLowerCase()
                if (!hay.includes(needle)) return false
            }
            return true
        })
    }, [data, categoryFilter, rarityFilter, unownedOnly, query])

    const selectedEquipment: PortalEquipmentSelectorOption | null = useMemo(() => {
        if (!data || selectedEquipmentId === null) return null
        return data.equipments.find(equipment => equipment.id === selectedEquipmentId) ?? null
    }, [data, selectedEquipmentId])

    const canRedeem = Boolean(
        data
        && !data.isInActiveRoom
        && activeTicket
        && activeTicket.count > 0
        && selectedEquipment
        && !redeeming,
    )

    const handleRedeem = async () => {
        if (!data || !activeTicket || !selectedEquipment || !canRedeem) return
        setActionError(null)
        setRedeeming(true)
        try {
            const result = await portalApi.redeemEquipmentSelectorTicket(
                account.gameAccountId,
                activeTicket.itemId,
                selectedEquipment.id,
            )
            setData(previous => {
                if (!previous) return previous
                const nextTickets = previous.tickets.map(ticket => (
                    ticket.itemId === result.ticketItemId
                        ? { ...ticket, count: result.ticketCountAfter }
                        : ticket
                ))
                const nextEquipments = previous.equipments.map(equipment => (
                    equipment.id === result.equipment.id
                        ? { ...equipment, owned: true }
                        : equipment
                ))
                return { ...previous, tickets: nextTickets, equipments: nextEquipments }
            })
            if (result.ticketCountAfter <= 0) {
                const nextAvailable = data.tickets.find(
                    ticket => ticket.itemId !== result.ticketItemId && ticket.count > 0,
                )
                if (nextAvailable) setSelectedTicketId(nextAvailable.itemId)
            }
            setSelectedEquipmentId(null)
            notify(
                "success",
                `已消耗「${result.ticketName}」兑换 ★${result.equipment.rarity} ${result.equipment.name}，大退重开游戏客户端生效`,
            )
            await onRedeemed()
        } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
                onUnauthorized()
                return
            }
            setActionError(describeError(err))
        } finally {
            setRedeeming(false)
        }
    }

    return (
        <div
            className="modal-backdrop"
            role="presentation"
            onMouseDown={event => {
                if (event.target === event.currentTarget && !redeeming) onClose()
            }}
        >
            <div className="modal modal-selector" role="dialog" aria-modal="true" aria-labelledby="equipment-selector-modal-title">
                <div className="modal-head">
                    <h2 id="equipment-selector-modal-title" className="modal-title">
                        装备自选券兑换 · {accountName}
                    </h2>
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label="关闭"
                        onClick={onClose}
                        disabled={redeeming}
                    >
                        ×
                    </button>
                </div>

                {loading ? (
                    <div className="selector-state">加载装备自选券与装备目录中…</div>
                ) : loadError ? (
                    <p className="form-error" role="alert">{loadError}</p>
                ) : data ? (
                    <>
                        <div className="selector-tickets" role="radiogroup" aria-label="选择要消耗的装备自选券">
                            {data.tickets.map(ticket => {
                                const selected = selectedTicketId === ticket.itemId
                                return (
                                    <button
                                        key={ticket.itemId}
                                        type="button"
                                        role="radio"
                                        aria-checked={selected}
                                        className={`ticket-pill${selected ? " active" : ""}${ticket.count === 0 ? " empty-ticket" : ""}`}
                                        disabled={redeeming || ticket.count === 0}
                                        onClick={() => {
                                            setSelectedTicketId(ticket.itemId)
                                            setActionError(null)
                                        }}
                                    >
                                        <span className="ticket-pill-name">{ticket.name}</span>
                                        <span className="ticket-pill-count">×{ticket.count}</span>
                                    </button>
                                )
                            })}
                        </div>

                        {data.isInActiveRoom && (
                            <p className="form-error" role="alert">该存档正在共斗房间中，请先退出房间后再兑换</p>
                        )}
                        {!data.isInActiveRoom && totalTicketCount === 0 && (
                            <p className="bind-hint">当前存档背包暂无可用装备自选券（请先在游戏邮箱领取后刷新）。</p>
                        )}

                        <div className="selector-filters">
                            <input
                                type="search"
                                className="selector-search"
                                value={query}
                                onChange={event => setQuery(event.target.value)}
                                placeholder="搜索装备名、分类或编号…"
                                aria-label="搜索装备"
                                disabled={redeeming}
                            />
                            <div className="filter-row">
                                <div className="filter-group" role="group" aria-label="分类筛选">
                                    <button
                                        type="button"
                                        className={`filter-chip${categoryFilter === null ? " active" : ""}`}
                                        onClick={() => setCategoryFilter(null)}
                                    >
                                        全分类
                                    </button>
                                    {categories.map(category => (
                                        <button
                                            key={category}
                                            type="button"
                                            className={`filter-chip${categoryFilter === category ? " active" : ""}`}
                                            onClick={() => setCategoryFilter(cur => (cur === category ? null : category))}
                                        >
                                            {category}
                                        </button>
                                    ))}
                                </div>
                                <div className="filter-group" role="group" aria-label="星级与范围筛选">
                                    {[null, ...rarities].map(rarity => (
                                        <button
                                            key={rarity === null ? "all" : rarity}
                                            type="button"
                                            className={`filter-chip${rarityFilter === rarity ? " active" : ""}`}
                                            onClick={() => setRarityFilter(rarity)}
                                        >
                                            {rarity === null ? "全星级" : `★${rarity}`}
                                        </button>
                                    ))}
                                    <button
                                        type="button"
                                        className={`filter-chip${unownedOnly ? " active" : ""}`}
                                        onClick={() => setUnownedOnly(value => !value)}
                                    >
                                        未拥有
                                    </button>
                                </div>
                                <span className="selector-count">{filteredEquipments.length} / {data.equipments.length}</span>
                            </div>
                        </div>

                        <div className="selector-grid equip-grid" role="listbox" aria-label="可选装备列表">
                            {filteredEquipments.length === 0 ? (
                                <div className="selector-state">没有匹配的装备</div>
                            ) : (
                                filteredEquipments.map(equipment => {
                                    const isSelected = selectedEquipmentId === equipment.id
                                    return (
                                        <button
                                            key={equipment.id}
                                            type="button"
                                            role="option"
                                            aria-selected={isSelected}
                                            className={`char-option equip-option${isSelected ? " selected" : ""}${equipment.owned ? " owned" : ""}`}
                                            disabled={redeeming}
                                            onClick={() => {
                                                setSelectedEquipmentId(cur => (cur === equipment.id ? null : equipment.id))
                                                setActionError(null)
                                            }}
                                        >
                                            <div className="equip-option-main">
                                                <img
                                                    className="equip-option-thumb"
                                                    src={equipmentIconUrl(equipment.id)}
                                                    alt=""
                                                    loading="lazy"
                                                    onError={event => { event.currentTarget.style.visibility = "hidden" }}
                                                />
                                                <div className="equip-option-copy">
                                                    <div className="equip-option-top">
                                                        <span className={`rarity-tag rarity-${equipment.rarity}`}>★{equipment.rarity}</span>
                                                        <span className="equip-category-tag">{equipment.category}</span>
                                                        {equipment.owned && <span className="char-flag char-flag-owned">已拥有</span>}
                                                    </div>
                                                    <div className="char-option-name">{equipment.name}</div>
                                                    <div className="char-option-sub">
                                                        <span className="char-option-id">#{equipment.id}</span>
                                                    </div>
                                                </div>
                                            </div>
                                        </button>
                                    )
                                })
                            )}
                        </div>

                        {actionError && <p className="form-error" role="alert">{actionError}</p>}

                        <div className="selector-footer">
                            <div className="selector-summary">
                                {selectedEquipment && activeTicket && activeTicket.count > 0 ? (
                                    <>
                                        <span>
                                            消耗 1 张 <strong>{activeTicket.name}</strong> →{" "}
                                            <strong>★{selectedEquipment.rarity} {selectedEquipment.name}</strong>
                                            （{selectedEquipment.category}）
                                        </span>
                                        {selectedEquipment.owned && (
                                            <span className="selector-dup-warn">已拥有该装备，将累加持有数量</span>
                                        )}
                                    </>
                                ) : (
                                    <span className="selector-placeholder">
                                        {totalTicketCount === 0 ? "暂无可用装备自选券" : "请选择要兑换的装备"}
                                    </span>
                                )}
                            </div>
                            <div className="modal-actions">
                                <button
                                    type="button"
                                    className="btn btn-ghost"
                                    onClick={onClose}
                                    disabled={redeeming}
                                >
                                    关闭
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-primary"
                                    onClick={() => void handleRedeem()}
                                    disabled={!canRedeem}
                                >
                                    {redeeming ? "兑换中…" : "确认兑换"}
                                </button>
                            </div>
                        </div>
                    </>
                ) : null}
            </div>
        </div>
    )
}
