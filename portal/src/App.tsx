import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import logoUrl from "./assets/logo.png"
import EquipmentExchangeModal from "./EquipmentExchangeModal"
import ClairvoyancePanel from "./ClairvoyancePanel"
import {
    ApiError,
    describeError,
    downloadPortalAccountSave,
    portalApi,
    type BindCodeChallenge,
    type PortalAccount,
    type PortalCopyLeaderboardPartyResult,
    type PortalDevice,
    type PortalLeaderboardCatalog,
    type PortalLeaderboardDetail,
    type PortalLeaderboardEntry,
    type PortalLeaderboardGroup,
    type PortalLeaderboardQuestMeta,
    type LeaderboardQuestMode,
    type PortalOverview,
    type PortalSelectorCharacterOption,
    type PortalSelectorExchangeOptions,
} from "./api"

type Notify = (kind: "success" | "error", message: string) => void
type BindMode = "account" | "device"
type ThemeMode = "light" | "dark"
type PortalView = "accounts" | "leaderboards" | "clairvoyance"

const THEME_STORAGE_KEY = "starpoint-portal-theme"

function resolveInitialTheme(): ThemeMode {
    try {
        const saved = localStorage.getItem(THEME_STORAGE_KEY)
        if (saved === "light" || saved === "dark") return saved
    } catch { /* ignore storage errors */ }
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

function BrandMark({ subtitle }: { subtitle: string }) {
    return (
        <div className="portal-brand">
            <span className="portal-brand-mark">
                <img src={logoUrl} alt="Starpoint CN" />
            </span>
            <span className="portal-brand-copy">
                <span className="portal-brand-title">Starpoint CN</span>
                <span className="portal-brand-subtitle">{subtitle}</span>
            </span>
        </div>
    )
}

function ThemeToggle({ mode, onToggle }: { mode: ThemeMode; onToggle: () => void }) {
    return (
        <button type="button" className="portal-theme-toggle" onClick={onToggle}>
            {mode === "light" ? "◐ 黑夜" : "◐ 白昼"}
        </button>
    )
}

interface ToastState {
    id: number
    kind: "success" | "error"
    message: string
}

interface SharedCardProps {
    notify: Notify
    onRefresh: () => Promise<void>
    onUnauthorized: () => void
}

function friendlyAccountName(account: PortalAccount): string {
    return account.label || account.name || `存档 #${account.gameAccountId}`
}

export default function App() {
    const [overview, setOverview] = useState<PortalOverview | null>(null)
    const [themeMode, setThemeMode] = useState<ThemeMode>(resolveInitialTheme)
    const [checking, setChecking] = useState(true)
    const [refreshing, setRefreshing] = useState(false)
    const [loggingOut, setLoggingOut] = useState(false)
    const [bindMode, setBindMode] = useState<BindMode | null>(null)
    const [deletingAccount, setDeletingAccount] = useState<PortalAccount | null>(null)
    const [selectorAccount, setSelectorAccount] = useState<PortalAccount | null>(null)
    const [equipmentSelectorAccount, setEquipmentSelectorAccount] = useState<PortalAccount | null>(null)
    const [activeView, setActiveView] = useState<PortalView>("accounts")
    const [toast, setToast] = useState<ToastState | null>(null)
    const toastCounter = useRef(0)

    useEffect(() => {
        document.documentElement.dataset.theme = themeMode
        try { localStorage.setItem(THEME_STORAGE_KEY, themeMode) } catch { /* ignore */ }
        const themeMeta = document.querySelector('meta[name="theme-color"]')
        if (themeMeta) themeMeta.setAttribute("content", themeMode === "dark" ? "#0D1117" : "#F5F6F9")
    }, [themeMode])

    const toggleTheme = useCallback(() => {
        setThemeMode(current => (current === "light" ? "dark" : "light"))
    }, [])

    const notify = useCallback<Notify>((kind, message) => {
        toastCounter.current += 1
        setToast({ id: toastCounter.current, kind, message })
    }, [])

    useEffect(() => {
        if (!toast) return
        const timer = window.setTimeout(() => {
            setToast(current => (current?.id === toast.id ? null : current))
        }, 4500)
        return () => window.clearTimeout(timer)
    }, [toast])

    const refresh = useCallback(async () => {
        try {
            const next = await portalApi.overview()
            setOverview(next)
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) {
                setOverview(null)
            } else {
                notify("error", describeError(error))
            }
        } finally {
            setChecking(false)
        }
    }, [notify])

    useEffect(() => {
        void refresh()
    }, [refresh])

    const handleRefresh = useCallback(async () => {
        setRefreshing(true)
        await refresh()
        setRefreshing(false)
    }, [refresh])

    const handleUnauthorized = useCallback(() => {
        setOverview(null)
        notify("error", "登录已失效，请重新登录")
    }, [notify])

    const handleLogout = useCallback(async () => {
        setLoggingOut(true)
        try {
            await portalApi.logout()
            setOverview(null)
            notify("success", "已退出登录")
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) {
                setOverview(null)
            } else {
                notify("error", describeError(error))
            }
        } finally {
            setLoggingOut(false)
        }
    }, [notify])

    if (checking) {
        return <div className="boot">加载中…</div>
    }

    return (
        <>
            {overview === null ? (
                <AuthPanel
                    notify={notify}
                    onAuthed={refresh}
                    themeMode={themeMode}
                    onToggleTheme={toggleTheme}
                />
            ) : (
                <div>
                    <header className="portal-topbar">
                        <BrandMark subtitle="玩家账号中心" />
                        <div className="topbar-actions">
                            <span className="user-chip">@{overview.user.username}</span>
                            <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void handleRefresh()}
                                disabled={refreshing}
                            >
                                {refreshing ? "刷新中" : "刷新"}
                            </button>
                            <ThemeToggle mode={themeMode} onToggle={toggleTheme} />
                            <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void handleLogout()}
                                disabled={loggingOut}
                            >
                                退出登录
                            </button>
                        </div>
                    </header>

                    <main className="page-content">
                        <div className="page-header">
                            <div>
                                <span className="page-eyebrow">PLAYER PORTAL</span>
                                <h1 className="page-title">
                                    {activeView === "accounts" ? "存档与设备" : activeView === "leaderboards" ? "排行榜" : "千里眼"}
                                </h1>
                            </div>
                        </div>

                        <div className="tabs portal-nav-tabs" role="tablist" aria-label="功能切换">
                            <button
                                type="button"
                                role="tab"
                                aria-selected={activeView === "accounts"}
                                className={`tab${activeView === "accounts" ? " active" : ""}`}
                                onClick={() => setActiveView("accounts")}
                            >
                                存档与设备
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={activeView === "leaderboards"}
                                className={`tab${activeView === "leaderboards" ? " active" : ""}`}
                                onClick={() => setActiveView("leaderboards")}
                            >
                                排行榜
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={activeView === "clairvoyance"}
                                className={`tab${activeView === "clairvoyance" ? " active" : ""}`}
                                onClick={() => setActiveView("clairvoyance")}
                            >
                                千里眼
                            </button>
                        </div>

                        {activeView === "accounts" ? (
                        <div className="sections">
                            <section aria-labelledby="accounts-heading">
                                <div className="section-head">
                                    <h2 id="accounts-heading" className="section-title">
                                        游戏存档
                                        <span className="section-count">{overview.accounts.length}</span>
                                    </h2>
                                    <button type="button" className="btn btn-sm btn-primary" onClick={() => setBindMode("account")}>
                                        绑定存档
                                    </button>
                                </div>
                                {overview.accounts.length === 0 ? (
                                    <div className="empty">尚未绑定游戏存档</div>
                                ) : (
                                    <div className="card-grid">
                                        {overview.accounts.map(account => (
                                            <AccountCard
                                                key={account.gameAccountId}
                                                account={account}
                                                devices={overview.devices}
                                                notify={notify}
                                                onRefresh={refresh}
                                                onUnauthorized={handleUnauthorized}
                                                onRequestDelete={setDeletingAccount}
                                                onRequestSelector={setSelectorAccount}
                                                onRequestEquipmentSelector={setEquipmentSelectorAccount}
                                            />
                                        ))}
                                    </div>
                                )}
                            </section>

                            <section aria-labelledby="devices-heading">
                                <div className="section-head">
                                    <h2 id="devices-heading" className="section-title">
                                        受信任设备
                                        <span className="section-count">{overview.devices.length}</span>
                                    </h2>
                                    <button type="button" className="btn btn-sm btn-primary" onClick={() => setBindMode("device")}>
                                        添加设备
                                    </button>
                                </div>
                                {overview.devices.length === 0 ? (
                                    <div className="empty">尚未添加受信任设备</div>
                                ) : (
                                    <div className="card-grid">
                                        {overview.devices.map(device => (
                                            <DeviceCard
                                                key={device.deviceId}
                                                device={device}
                                                accounts={overview.accounts}
                                                notify={notify}
                                                onRefresh={refresh}
                                                onUnauthorized={handleUnauthorized}
                                            />
                                        ))}
                                    </div>
                                )}
                            </section>
                        </div>
                        ) : activeView === "leaderboards" ? (
                            <LeaderboardPanel
                                accounts={overview.accounts}
                                notify={notify}
                                onUnauthorized={handleUnauthorized}
                            />
                        ) : (
                            <ClairvoyancePanel onUnauthorized={handleUnauthorized} />
                        )}
                    </main>
                </div>
            )}

            {bindMode !== null && overview !== null && (
                <BindModal
                    initialMode={bindMode}
                    notify={notify}
                    onClose={() => setBindMode(null)}
                    onDone={async () => {
                        await refresh()
                    }}
                    onUnauthorized={() => {
                        setBindMode(null)
                        handleUnauthorized()
                    }}
                />
            )}

            {deletingAccount !== null && overview !== null && (
                <DeleteAccountModal
                    account={deletingAccount}
                    notify={notify}
                    onClose={() => setDeletingAccount(null)}
                    onDeleted={async () => {
                        setDeletingAccount(null)
                        await refresh()
                    }}
                    onUnauthorized={() => {
                        setDeletingAccount(null)
                        handleUnauthorized()
                    }}
                />
            )}

            {selectorAccount !== null && overview !== null && (
                <SelectorExchangeModal
                    account={selectorAccount}
                    notify={notify}
                    onClose={() => setSelectorAccount(null)}
                    onRedeemed={refresh}
                    onUnauthorized={() => {
                        setSelectorAccount(null)
                        handleUnauthorized()
                    }}
                />
            )}

            {equipmentSelectorAccount !== null && overview !== null && (
                <EquipmentExchangeModal
                    account={equipmentSelectorAccount}
                    accountName={friendlyAccountName(equipmentSelectorAccount)}
                    notify={notify}
                    onClose={() => setEquipmentSelectorAccount(null)}
                    onRedeemed={refresh}
                    onUnauthorized={() => {
                        setEquipmentSelectorAccount(null)
                        handleUnauthorized()
                    }}
                />
            )}

            {toast && (
                <div className={`toast toast-${toast.kind}`} role={toast.kind === "error" ? "alert" : "status"}>
                    {toast.message}
                </div>
            )}
        </>
    )
}

function AuthPanel({ onAuthed, notify, themeMode, onToggleTheme }: {
    onAuthed: () => Promise<void>
    notify: Notify
    themeMode: ThemeMode
    onToggleTheme: () => void
}) {
    const [tab, setTab] = useState<"login" | "register">("login")
    const [username, setUsername] = useState("")
    const [password, setPassword] = useState("")
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)

    const switchTab = (next: "login" | "register") => {
        if (busy) return
        setTab(next)
        setError(null)
    }

    const submit = async (event: FormEvent) => {
        event.preventDefault()
        setError(null)
        const normalized = username.trim()
        if (!/^[A-Za-z0-9_-]{3,32}$/.test(normalized)) {
            setError("用户名需为 3-32 位字母、数字、下划线或连字符")
            return
        }
        if (password.length < 8 || password.length > 72) {
            setError("密码长度需为 8-72 位")
            return
        }
        setBusy(true)
        try {
            if (tab === "login") {
                await portalApi.login(normalized, password)
            } else {
                await portalApi.register(normalized, password)
            }
            await onAuthed()
            notify("success", tab === "login" ? "登录成功" : "注册成功")
        } catch (err) {
            setError(describeError(err))
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="auth-shell">
            <div className="auth-theme-corner">
                <ThemeToggle mode={themeMode} onToggle={onToggleTheme} />
            </div>
            <BrandMark subtitle="World Flipper · 玩家账号中心" />
            <section className="card auth-card" aria-label="账号登录或注册">
                <div className="tabs" role="tablist" aria-label="账号操作">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab === "login"}
                        className={`tab${tab === "login" ? " active" : ""}`}
                        onClick={() => switchTab("login")}
                    >
                        登录
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab === "register"}
                        className={`tab${tab === "register" ? " active" : ""}`}
                        onClick={() => switchTab("register")}
                    >
                        注册
                    </button>
                </div>
                <form className="form" onSubmit={submit} noValidate>
                    <label className="field">
                        <span>用户名</span>
                        <input
                            value={username}
                            onChange={event => setUsername(event.target.value)}
                            autoComplete="username"
                            autoCapitalize="none"
                            spellCheck={false}
                            placeholder="3-32 位字母、数字、_ 或 -"
                            maxLength={32}
                            disabled={busy}
                        />
                    </label>
                    <label className="field">
                        <span>密码</span>
                        <input
                            type="password"
                            value={password}
                            onChange={event => setPassword(event.target.value)}
                            autoComplete={tab === "login" ? "current-password" : "new-password"}
                            placeholder="8-72 位"
                            maxLength={72}
                            disabled={busy}
                        />
                    </label>
                    {error && <p className="form-error" role="alert">{error}</p>}
                    <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                        {busy ? "请稍候…" : tab === "login" ? "登录" : "注册并登录"}
                    </button>
                </form>
            </section>
        </div>
    )
}

function InlineRename({ value, placeholder, ariaLabel, onSave }: {
    value: string
    placeholder: string
    ariaLabel: string
    onSave: (next: string) => Promise<boolean>
}) {
    const [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState(value)
    const [busy, setBusy] = useState(false)

    useEffect(() => {
        if (!editing) setDraft(value)
    }, [value, editing])

    if (!editing) {
        return (
            <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => {
                    setDraft(value)
                    setEditing(true)
                }}
            >
                重命名
            </button>
        )
    }

    const submit = async (event: FormEvent) => {
        event.preventDefault()
        setBusy(true)
        const saved = await onSave(draft.trim())
        setBusy(false)
        if (saved) setEditing(false)
    }

    return (
        <form className="inline-edit" onSubmit={submit}>
            <input
                aria-label={ariaLabel}
                value={draft}
                onChange={event => setDraft(event.target.value)}
                placeholder={placeholder}
                maxLength={32}
                autoFocus
                disabled={busy}
            />
            <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>
                {busy ? "保存中" : "保存"}
            </button>
            <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={busy}
                onClick={() => {
                    setEditing(false)
                    setDraft(value)
                }}
            >
                取消
            </button>
        </form>
    )
}

function AccountCard({ account, devices, notify, onRefresh, onUnauthorized, onRequestDelete, onRequestSelector, onRequestEquipmentSelector }: SharedCardProps & {
    account: PortalAccount
    devices: PortalDevice[]
    onRequestDelete: (account: PortalAccount) => void
    onRequestSelector: (account: PortalAccount) => void
    onRequestEquipmentSelector: (account: PortalAccount) => void
}) {
    const [confirming, setConfirming] = useState(false)
    const [confirmingSkip, setConfirmingSkip] = useState(false)
    const [unbinding, setUnbinding] = useState(false)
    const [skippingStories, setSkippingStories] = useState(false)
    const [downloadingSave, setDownloadingSave] = useState(false)
    const activeDevice = account.activeDeviceId !== null
        ? devices.find(device => device.deviceId === account.activeDeviceId) ?? null
        : null

    const rename = async (next: string) => {
        try {
            await portalApi.renameAccountLabel(account.gameAccountId, next)
            await onRefresh()
            notify("success", "备注已更新")
            return true
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) onUnauthorized()
            else notify("error", describeError(error))
            return false
        }
    }

    const unbind = async () => {
        setUnbinding(true)
        try {
            await portalApi.unbindAccount(account.gameAccountId)
            notify("success", "已解绑存档")
            await onRefresh()
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) onUnauthorized()
            else notify("error", describeError(error))
        } finally {
            setUnbinding(false)
        }
    }

    const skipCharacterStories = async () => {
        setSkippingStories(true)
        try {
            const result = await portalApi.skipCharacterStories(account.gameAccountId)
            setConfirmingSkip(false)
            if (result.skippedCount === 0) {
                notify("success", "没有可跳过的未读角色剧情")
            } else {
                const extras: string[] = []
                if (result.freeManaGranted > 0) extras.push(`${result.freeManaGranted} 玛纳`)
                if (result.expPoolGranted > 0) extras.push(`${result.expPoolGranted} 经验池`)
                if (result.itemRewardCount > 0) extras.push(`${result.itemRewardCount} 道具`)
                const extraText = extras.length > 0 ? `、${extras.join("、")}` : ""
                notify(
                    "success",
                    `已跳过 ${result.skippedCount} 话角色剧情，获得 ${result.freeVmoneyGranted} 免费星导石${extraText}，大退重开游戏客户端生效`,
                )
            }
            await onRefresh()
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) onUnauthorized()
            else notify("error", describeError(error))
        } finally {
            setSkippingStories(false)
        }
    }

    const downloadSave = async () => {
        setDownloadingSave(true)
        try {
            const { blob, filename } = await downloadPortalAccountSave(account.gameAccountId)
            const url = URL.createObjectURL(blob)
            const link = document.createElement("a")
            link.href = url
            link.download = filename
            document.body.appendChild(link)
            link.click()
            link.remove()
            window.setTimeout(() => URL.revokeObjectURL(url), 1000)
            notify("success", "存档备份已开始下载")
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) onUnauthorized()
            else notify("error", describeError(error))
        } finally {
            setDownloadingSave(false)
        }
    }

    return (
        <article className="card card-accent">
            <div className="card-head">
                <div className="card-heading">
                    <h3 className="card-title">{friendlyAccountName(account)}</h3>
                    <div className="badges">
                        {account.activeDeviceId !== null ? (
                            <span className="badge badge-success">
                                {activeDevice?.deviceName ? `生效设备 · ${activeDevice.deviceName}` : `生效设备 #${account.activeDeviceId}`}
                            </span>
                        ) : (
                            <span className="badge badge-muted">无生效设备</span>
                        )}
                        {account.isInActiveRoom && <span className="badge badge-warning">共斗中</span>}
                    </div>
                </div>
                <InlineRename
                    value={account.label ?? ""}
                    placeholder="存档备注"
                    ariaLabel="存档备注"
                    onSave={rename}
                />
            </div>
            <dl className="meta-grid">
                <div className="meta-item"><dt>玩家名称</dt><dd>{account.name ?? "—"}</dd></div>
                <div className="meta-item"><dt>Rank</dt><dd>{account.rank}</dd></div>
                <div className="meta-item"><dt>viewerId</dt><dd>{account.viewerId > 0 ? account.viewerId : "—"}</dd></div>
                <div className="meta-item"><dt>存档编号</dt><dd>#{account.gameAccountId}</dd></div>
            </dl>
            <div className="card-actions">
                <button
                    type="button"
                    className={`btn btn-sm${account.selectorTicketCount > 0 ? " btn-primary" : ""}`}
                    onClick={() => {
                        setConfirming(false)
                        setConfirmingSkip(false)
                        onRequestSelector(account)
                    }}
                    disabled={unbinding || skippingStories || confirming || confirmingSkip || account.isInActiveRoom}
                    title={account.isInActiveRoom ? "共斗房间中不可操作" : undefined}
                >
                    {account.selectorTicketCount > 0 ? `自选券兑换 (${account.selectorTicketCount})` : "自选券兑换"}
                </button>
                <button
                    type="button"
                    className={`btn btn-sm${account.equipmentSelectorTicketCount > 0 ? " btn-primary" : ""}`}
                    onClick={() => {
                        setConfirming(false)
                        setConfirmingSkip(false)
                        onRequestEquipmentSelector(account)
                    }}
                    disabled={unbinding || skippingStories || confirming || confirmingSkip || account.isInActiveRoom}
                    title={account.isInActiveRoom ? "共斗房间中不可操作" : undefined}
                >
                    {account.equipmentSelectorTicketCount > 0 ? `装备自选券兑换 (${account.equipmentSelectorTicketCount})` : "装备自选券兑换"}
                </button>
                <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => {
                        setConfirming(false)
                        setConfirmingSkip(true)
                    }}
                    disabled={unbinding || skippingStories || confirming || confirmingSkip || account.isInActiveRoom}
                    title={account.isInActiveRoom ? "共斗房间中不可操作" : undefined}
                >
                    跳过角色剧情
                </button>
                <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void downloadSave()}
                    disabled={downloadingSave || unbinding || skippingStories || confirming || confirmingSkip || account.playerId === null}
                    title={account.playerId === null ? "未找到游戏存档数据" : undefined}
                >
                    {downloadingSave ? "打包中" : "下载存档"}
                </button>
                <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                        setConfirmingSkip(false)
                        setConfirming(true)
                    }}
                    disabled={unbinding || skippingStories || confirming || confirmingSkip}
                >
                    解绑
                </button>
                <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => onRequestDelete(account)}
                    disabled={unbinding || skippingStories || confirming || confirmingSkip || account.isInActiveRoom}
                    title={account.isInActiveRoom ? "共斗房间中不可删除" : undefined}
                >
                    删除存档
                </button>
            </div>
            {confirmingSkip && (
                <div className="confirm confirm-info" role="group" aria-label="确认跳过角色剧情">
                    <span className="confirm-text">将跳过当前已拥有角色的全部未读剧情并领取首通奖励，完成后大退重开游戏客户端生效。</span>
                    <div className="confirm-actions">
                        <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => void skipCharacterStories()}
                            disabled={skippingStories}
                        >
                            {skippingStories ? "处理中" : "确认跳过"}
                        </button>
                        <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => setConfirmingSkip(false)}
                            disabled={skippingStories}
                        >
                            取消
                        </button>
                    </div>
                </div>
            )}
            {confirming && (
                <div className="confirm" role="group" aria-label="确认解绑存档">
                    <span className="confirm-text">仅解除门户关联，游戏存档仍保留在服务器。</span>
                    <div className="confirm-actions">
                        <button type="button" className="btn btn-sm btn-danger" onClick={() => void unbind()} disabled={unbinding}>
                            {unbinding ? "解绑中" : "确认解绑"}
                        </button>
                        <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => setConfirming(false)}
                            disabled={unbinding}
                        >
                            取消
                        </button>
                    </div>
                </div>
            )}
        </article>
    )
}

function DeviceCard({ device, accounts, notify, onRefresh, onUnauthorized }: SharedCardProps & {
    device: PortalDevice
    accounts: PortalAccount[]
}) {
    const [selectedId, setSelectedId] = useState("")
    const [switching, setSwitching] = useState(false)
    const [unbinding, setUnbinding] = useState(false)
    const [confirming, setConfirming] = useState(false)

    const currentAccount = device.currentGameAccountId !== null
        ? accounts.find(account => account.gameAccountId === device.currentGameAccountId) ?? null
        : null

    const currentAccountLabel = device.currentGameAccountId === null
        ? "未关联存档"
        : currentAccount
            ? `${friendlyAccountName(currentAccount)}（#${currentAccount.gameAccountId}）`
            : `临时存档 #${device.currentGameAccountId}`

    const selectedAccount = accounts.find(account => String(account.gameAccountId) === selectedId) ?? null
    const fallbackId = currentAccount
        ? String(currentAccount.gameAccountId)
        : accounts[0]
            ? String(accounts[0].gameAccountId)
            : ""
    const effectiveSelectedId = selectedAccount ? selectedId : fallbackId
    const targetAccount = accounts.find(account => String(account.gameAccountId) === effectiveSelectedId) ?? null
    const switchDisabled = switching || unbinding || targetAccount === null
        || targetAccount.isInActiveRoom || currentAccount?.isInActiveRoom === true

    const rename = async (next: string) => {
        try {
            await portalApi.renameDevice(device.deviceId, next)
            await onRefresh()
            notify("success", "设备名称已更新")
            return true
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) onUnauthorized()
            else notify("error", describeError(error))
            return false
        }
    }

    const switchAccount = async () => {
        if (!targetAccount) return
        setSwitching(true)
        try {
            await portalApi.switchAccount(device.deviceId, targetAccount.gameAccountId)
            notify("success", "切换成功，请大退重开游戏客户端生效")
            await onRefresh()
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) onUnauthorized()
            else notify("error", describeError(error))
        } finally {
            setSwitching(false)
        }
    }

    const unbind = async () => {
        setUnbinding(true)
        try {
            await portalApi.unbindDevice(device.deviceId)
            notify("success", "已解绑设备")
            await onRefresh()
        } catch (error) {
            if (error instanceof ApiError && error.status === 401) onUnauthorized()
            else notify("error", describeError(error))
        } finally {
            setUnbinding(false)
        }
    }

    return (
        <article className="card">
            <div className="card-head">
                <div className="card-heading">
                    <h3 className="card-title">{device.deviceName || `设备 #${device.deviceId}`}</h3>
                    <div className="badges">
                        {device.isCurrentActiveForBoundAccount ? (
                            <span className="badge badge-success">生效中</span>
                        ) : (
                            <span className="badge badge-muted">未生效</span>
                        )}
                        {currentAccount?.isInActiveRoom && <span className="badge badge-warning">共斗中</span>}
                    </div>
                </div>
                <InlineRename
                    value={device.deviceName ?? ""}
                    placeholder="设备名称"
                    ariaLabel="设备名称"
                    onSave={rename}
                />
            </div>
            <dl className="meta-grid">
                <div className="meta-item"><dt>设备编号</dt><dd>#{device.deviceId}</dd></div>
                <div className="meta-item"><dt>当前存档</dt><dd>{currentAccountLabel}</dd></div>
            </dl>
            <div className="switch-row">
                <label className="sr-only" htmlFor={`switch-account-${device.deviceId}`}>切换存档</label>
                <select
                    id={`switch-account-${device.deviceId}`}
                    value={effectiveSelectedId}
                    onChange={event => setSelectedId(event.target.value)}
                    disabled={accounts.length === 0 || switching || unbinding}
                >
                    {accounts.length === 0 ? (
                        <option value="">暂无可用存档</option>
                    ) : (
                        accounts.map(account => (
                            <option key={account.gameAccountId} value={String(account.gameAccountId)}>
                                {friendlyAccountName(account)}{account.isInActiveRoom ? "（共斗中）" : ""}
                            </option>
                        ))
                    )}
                </select>
                <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => void switchAccount()}
                    disabled={switchDisabled}
                >
                    {switching ? "切换中" : "切换存档"}
                </button>
            </div>
            {targetAccount?.isInActiveRoom && <p className="inline-hint">目标存档正在共斗房间中</p>}
            <div className="card-actions">
                <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => setConfirming(true)}
                    disabled={switching || unbinding || confirming}
                >
                    解绑
                </button>
            </div>
            {confirming && (
                <div className="confirm" role="group" aria-label="确认解绑设备">
                    <span className="confirm-text">解绑后该设备不再受信任，游戏存档不受影响。</span>
                    <div className="confirm-actions">
                        <button type="button" className="btn btn-sm btn-danger" onClick={() => void unbind()} disabled={unbinding}>
                            {unbinding ? "解绑中" : "确认解绑"}
                        </button>
                        <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => setConfirming(false)}
                            disabled={unbinding}
                        >
                            取消
                        </button>
                    </div>
                </div>
            )}
        </article>
    )
}

function BindModal({ initialMode, notify, onClose, onDone, onUnauthorized }: {
    initialMode: BindMode
    notify: Notify
    onClose: () => void
    onDone: () => Promise<void>
    onUnauthorized: () => void
}) {
    const [mode, setMode] = useState<BindMode>(initialMode)
    const [step, setStep] = useState<1 | 2>(1)
    const [playerInput, setPlayerInput] = useState("")
    const [code, setCode] = useState("")
    const [name, setName] = useState("")
    const [challenge, setChallenge] = useState<BindCodeChallenge | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !busy) onClose()
        }
        window.addEventListener("keydown", onKeyDown)
        return () => window.removeEventListener("keydown", onKeyDown)
    }, [busy, onClose])

    const switchMode = (next: BindMode) => {
        if (busy || next === mode) return
        setMode(next)
        setStep(1)
        setChallenge(null)
        setCode("")
        setName("")
        setError(null)
    }

    const handleFailure = (err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
            onUnauthorized()
            return
        }
        setError(describeError(err))
    }

    const requestCode = async (event: FormEvent) => {
        event.preventDefault()
        setError(null)
        const input = playerInput.trim()
        if (!/^\d+$/.test(input)) {
            setError("请输入 9 位好友码或游戏内玩家 ID")
            return
        }
        setBusy(true)
        try {
            const result = await portalApi.requestCode(mode, input)
            setChallenge(result)
            setCode("")
            setStep(2)
        } catch (err) {
            handleFailure(err)
        } finally {
            setBusy(false)
        }
    }

    const confirmCode = async (event: FormEvent) => {
        event.preventDefault()
        setError(null)
        if (!challenge) {
            setStep(1)
            return
        }
        const trimmedCode = code.trim()
        if (!/^\d{6}$/.test(trimmedCode)) {
            setError("请输入 6 位验证码")
            return
        }
        setBusy(true)
        try {
            await portalApi.confirmBind({
                challengeId: challenge.challengeId,
                code: trimmedCode,
                ...(mode === "account"
                    ? { label: name.trim() || undefined }
                    : { deviceName: name.trim() || undefined }),
            })
            notify("success", mode === "account" ? "存档绑定成功" : "新设备添加成功")
            await onDone()
            onClose()
        } catch (err) {
            handleFailure(err)
        } finally {
            setBusy(false)
        }
    }

    const backToStepOne = () => {
        if (busy) return
        setStep(1)
        setChallenge(null)
        setCode("")
        setError(null)
    }

    return (
        <div
            className="modal-backdrop"
            role="presentation"
            onMouseDown={event => {
                if (event.target === event.currentTarget && !busy) onClose()
            }}
        >
            <div className="modal" role="dialog" aria-modal="true" aria-labelledby="bind-modal-title">
                <div className="modal-head">
                    <h2 id="bind-modal-title" className="modal-title">
                        {mode === "account" ? "绑定已有游戏存档" : "添加新设备"}
                    </h2>
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label="关闭"
                        onClick={onClose}
                        disabled={busy}
                    >
                        ×
                    </button>
                </div>

                <div className="tabs mode-tabs" role="tablist" aria-label="绑定方式">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === "account"}
                        className={`tab${mode === "account" ? " active" : ""}`}
                        onClick={() => switchMode("account")}
                    >
                        绑定已有存档
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === "device"}
                        className={`tab${mode === "device" ? " active" : ""}`}
                        onClick={() => switchMode("device")}
                    >
                        添加新设备
                    </button>
                </div>

                {step === 1 ? (
                    <form className="form" onSubmit={requestCode} noValidate>
                        <label className="field">
                            <span>玩家 ID</span>
                            <input
                                value={playerInput}
                                onChange={event => setPlayerInput(event.target.value)}
                                placeholder="9 位好友码或游戏内玩家 ID"
                                inputMode="numeric"
                                autoComplete="off"
                                maxLength={20}
                                autoFocus
                                disabled={busy}
                            />
                        </label>
                        {error && <p className="form-error" role="alert">{error}</p>}
                        <div className="modal-actions">
                            <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
                                取消
                            </button>
                            <button type="submit" className="btn btn-primary" disabled={busy}>
                                {busy ? "发送中…" : "发送验证码"}
                            </button>
                        </div>
                    </form>
                ) : (
                    <form className="form" onSubmit={confirmCode} noValidate>
                        <p className="bind-hint">
                            {challenge?.maskedHint || "验证码已发送至游戏内邮箱"}
                            {challenge ? ` · ${Math.max(1, Math.round(challenge.expiresInSeconds / 60))} 分钟内有效` : ""}
                        </p>
                        <label className="field">
                            <span>验证码</span>
                            <input
                                value={code}
                                onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                                placeholder="6 位数字"
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                maxLength={6}
                                autoFocus
                                disabled={busy}
                            />
                        </label>
                        <label className="field">
                            <span>{mode === "account" ? "存档备注（可选）" : "设备名称（可选）"}</span>
                            <input
                                value={name}
                                onChange={event => setName(event.target.value)}
                                placeholder={mode === "account" ? "例如：主号" : "例如：我的手机"}
                                maxLength={32}
                                disabled={busy}
                            />
                        </label>
                        {error && <p className="form-error" role="alert">{error}</p>}
                        <div className="modal-actions">
                            <button type="button" className="btn btn-ghost" onClick={backToStepOne} disabled={busy}>
                                上一步
                            </button>
                            <button type="submit" className="btn btn-primary" disabled={busy}>
                                {busy ? "验证中…" : mode === "account" ? "确认绑定" : "确认添加"}
                            </button>
                        </div>
                    </form>
                )}
            </div>
        </div>
    )
}

function DeleteAccountModal({ account, notify, onClose, onDeleted, onUnauthorized }: {
    account: PortalAccount
    notify: Notify
    onClose: () => void
    onDeleted: () => Promise<void>
    onUnauthorized: () => void
}) {
    const [password, setPassword] = useState("")
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !busy) onClose()
        }
        window.addEventListener("keydown", onKeyDown)
        return () => window.removeEventListener("keydown", onKeyDown)
    }, [busy, onClose])

    const submit = async (event: FormEvent) => {
        event.preventDefault()
        setError(null)
        if (!password) {
            setError("请输入当前门户登录密码")
            return
        }
        setBusy(true)
        try {
            await portalApi.deleteAccount(account.gameAccountId, password)
            notify("success", "存档已删除，大退重开游戏客户端即可创建全新存档")
            await onDeleted()
        } catch (err) {
            if (err instanceof ApiError && err.status === 401 && err.code === "UNAUTHORIZED") {
                onUnauthorized()
                return
            }
            setError(describeError(err))
        } finally {
            setBusy(false)
        }
    }

    return (
        <div
            className="modal-backdrop"
            role="presentation"
            onMouseDown={event => {
                if (event.target === event.currentTarget && !busy) onClose()
            }}
        >
            <div className="modal modal-danger" role="dialog" aria-modal="true" aria-labelledby="delete-modal-title">
                <div className="modal-head">
                    <h2 id="delete-modal-title" className="modal-title">
                        删除存档：{friendlyAccountName(account)}（#{account.gameAccountId}）
                    </h2>
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label="关闭"
                        onClick={onClose}
                        disabled={busy}
                    >
                        ×
                    </button>
                </div>
                <p className="danger-hint">
                    将永久删除该存档及其全部角色、装备与进度，不可恢复。删除后大退重开游戏客户端会自动创建全新存档，已验证设备仍保留在列表中。
                </p>
                <form className="form" onSubmit={submit} noValidate>
                    <label className="field">
                        <span>当前门户登录密码</span>
                        <input
                            type="password"
                            value={password}
                            onChange={event => setPassword(event.target.value)}
                            autoComplete="current-password"
                            placeholder="输入密码确认删除"
                            maxLength={72}
                            autoFocus
                            disabled={busy}
                        />
                    </label>
                    {error && <p className="form-error" role="alert">{error}</p>}
                    <div className="modal-actions">
                        <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
                            取消
                        </button>
                        <button type="submit" className="btn btn-danger-solid" disabled={busy}>
                            {busy ? "删除中…" : "确认永久删除"}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    )
}

const ELEMENT_META: readonly { id: number; label: string; tone: string }[] = [
    { id: 0, label: "火", tone: "fire" },
    { id: 1, label: "水", tone: "water" },
    { id: 2, label: "雷", tone: "thunder" },
    { id: 3, label: "风", tone: "wind" },
    { id: 4, label: "光", tone: "light" },
    { id: 5, label: "暗", tone: "dark" },
]

const ELEMENT_BY_ID = new Map(ELEMENT_META.map(item => [item.id, item]))

function SelectorExchangeModal({ account, notify, onClose, onRedeemed, onUnauthorized }: {
    account: PortalAccount
    notify: Notify
    onClose: () => void
    onRedeemed: () => Promise<void>
    onUnauthorized: () => void
}) {
    const [data, setData] = useState<PortalSelectorExchangeOptions | null>(null)
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [selectedTicketId, setSelectedTicketId] = useState<number | null>(null)
    const [selectedCharacterId, setSelectedCharacterId] = useState<number | null>(null)
    const [query, setQuery] = useState("")
    const [elementFilter, setElementFilter] = useState<number | null>(null)
    const [rarityFilter, setRarityFilter] = useState<number | null>(null)
    const [limitedOnly, setLimitedOnly] = useState(false)
    const [unownedOnly, setUnownedOnly] = useState(false)
    const [redeeming, setRedeeming] = useState(false)
    const [actionError, setActionError] = useState<string | null>(null)

    useEffect(() => {
        let cancelled = false
        setLoading(true)
        setLoadError(null)
        void portalApi.getSelectorExchange(account.gameAccountId)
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

    const filteredCharacters = useMemo(() => {
        if (!data) return []
        const needle = query.trim().toLowerCase()
        return data.characters.filter(character => {
            if (elementFilter !== null && character.element !== elementFilter) return false
            if (rarityFilter !== null && character.rarity !== rarityFilter) return false
            if (limitedOnly && !character.isLimited) return false
            if (unownedOnly && character.owned) return false
            if (needle.length > 0) {
                const hay = `${character.name} ${character.title} ${character.id}`.toLowerCase()
                if (!hay.includes(needle)) return false
            }
            return true
        })
    }, [data, elementFilter, rarityFilter, limitedOnly, unownedOnly, query])

    const selectedCharacter: PortalSelectorCharacterOption | null = useMemo(() => {
        if (!data || selectedCharacterId === null) return null
        return data.characters.find(c => c.id === selectedCharacterId) ?? null
    }, [data, selectedCharacterId])

    const canRedeem = Boolean(
        data
        && !data.isInActiveRoom
        && activeTicket
        && activeTicket.count > 0
        && selectedCharacter
        && !redeeming,
    )

    const handleRedeem = async () => {
        if (!data || !activeTicket || !selectedCharacter || !canRedeem) return
        setActionError(null)
        setRedeeming(true)
        try {
            const result = await portalApi.redeemSelectorTicket(
                account.gameAccountId,
                activeTicket.itemId,
                selectedCharacter.id,
            )
            setData(previous => {
                if (!previous) return previous
                const nextTickets = previous.tickets.map(ticket => (
                    ticket.itemId === result.ticketItemId
                        ? { ...ticket, count: result.ticketCountAfter }
                        : ticket
                ))
                const nextCharacters = previous.characters.map(character => (
                    character.id === result.character.id
                        ? { ...character, owned: true }
                        : character
                ))
                return { ...previous, tickets: nextTickets, characters: nextCharacters }
            })
            if (result.ticketCountAfter <= 0 && data) {
                const nextAvailable = data.tickets.find(
                    ticket => ticket.itemId !== result.ticketItemId && ticket.count > 0,
                )
                if (nextAvailable) setSelectedTicketId(nextAvailable.itemId)
            }
            setSelectedCharacterId(null)
            const charLabel = result.character.title
                ? `★${result.character.rarity} ${result.character.name}（${result.character.title}）`
                : `★${result.character.rarity} ${result.character.name}`
            const dupSuffix = result.isNew
                ? ""
                : result.compensationItem
                    ? `（已拥有，补偿 ${result.compensationItem.name} ×${result.compensationItem.amount}）`
                    : "（已拥有，已按重复角色处理）"
            notify("success", `已消耗「${result.ticketName}」兑换 ${charLabel}${dupSuffix}，大退重开游戏客户端生效`)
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
            <div className="modal modal-selector" role="dialog" aria-modal="true" aria-labelledby="selector-modal-title">
                <div className="modal-head">
                    <h2 id="selector-modal-title" className="modal-title">
                        自选券兑换 · {friendlyAccountName(account)}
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
                    <div className="selector-state">加载自选券与角色目录中…</div>
                ) : loadError ? (
                    <p className="form-error" role="alert">{loadError}</p>
                ) : data ? (
                    <>
                        <div className="selector-tickets" role="radiogroup" aria-label="选择要消耗的自选券">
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
                            <p className="bind-hint">当前存档背包暂无可用角色自选券（请先在游戏邮箱领取后刷新）。</p>
                        )}

                        <div className="selector-filters">
                            <input
                                type="search"
                                className="selector-search"
                                value={query}
                                onChange={event => setQuery(event.target.value)}
                                placeholder="搜索角色名、称号或编号…"
                                aria-label="搜索角色"
                                disabled={redeeming}
                            />
                            <div className="filter-row">
                                <div className="filter-group" role="group" aria-label="属性筛选">
                                    <button
                                        type="button"
                                        className={`filter-chip${elementFilter === null ? " active" : ""}`}
                                        onClick={() => setElementFilter(null)}
                                    >
                                        全属性
                                    </button>
                                    {ELEMENT_META.map(elem => (
                                        <button
                                            key={elem.id}
                                            type="button"
                                            className={`filter-chip elem-chip-${elem.tone}${elementFilter === elem.id ? " active" : ""}`}
                                            onClick={() => setElementFilter(cur => (cur === elem.id ? null : elem.id))}
                                        >
                                            {elem.label}
                                        </button>
                                    ))}
                                </div>
                                <div className="filter-group" role="group" aria-label="星级与范围筛选">
                                    {([null, 5, 4, 3] as const).map(rarity => (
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
                                        className={`filter-chip${limitedOnly ? " active" : ""}`}
                                        onClick={() => setLimitedOnly(value => !value)}
                                    >
                                        限定
                                    </button>
                                    <button
                                        type="button"
                                        className={`filter-chip${unownedOnly ? " active" : ""}`}
                                        onClick={() => setUnownedOnly(value => !value)}
                                    >
                                        未拥有
                                    </button>
                                </div>
                                <span className="selector-count">{filteredCharacters.length} / {data.characters.length}</span>
                            </div>
                        </div>

                        <div className="selector-grid" role="listbox" aria-label="可选角色列表">
                            {filteredCharacters.length === 0 ? (
                                <div className="selector-state">没有匹配的角色</div>
                            ) : (
                                filteredCharacters.map(character => {
                                    const elem = ELEMENT_BY_ID.get(character.element)
                                    const isSelected = selectedCharacterId === character.id
                                    return (
                                        <button
                                            key={character.id}
                                            type="button"
                                            role="option"
                                            aria-selected={isSelected}
                                            className={`char-option${isSelected ? " selected" : ""}${character.owned ? " owned" : ""}`}
                                            disabled={redeeming}
                                            onClick={() => {
                                                setSelectedCharacterId(cur => (cur === character.id ? null : character.id))
                                                setActionError(null)
                                            }}
                                        >
                                            <div className="char-option-top">
                                                <span className={`elem-tag elem-${elem?.tone ?? "dark"}`}>
                                                    {elem?.label ?? "?"}
                                                </span>
                                                <span className={`rarity-tag rarity-${character.rarity}`}>
                                                    ★{character.rarity}
                                                </span>
                                                {character.isLimited && <span className="char-flag char-flag-limited">限定</span>}
                                                {character.owned && <span className="char-flag char-flag-owned">已拥有</span>}
                                            </div>
                                            <div className="char-option-name">{character.name}</div>
                                            <div className="char-option-sub">
                                                <span className="char-option-title">{character.title || "\u00a0"}</span>
                                                <span className="char-option-id">#{character.id}</span>
                                            </div>
                                        </button>
                                    )
                                })
                            )}
                        </div>

                        {actionError && <p className="form-error" role="alert">{actionError}</p>}

                        <div className="selector-footer">
                            <div className="selector-summary">
                                {selectedCharacter && activeTicket && activeTicket.count > 0 ? (
                                    <>
                                        <span>
                                            消耗 1 张 <strong>{activeTicket.name}</strong> →{" "}
                                            <strong>★{selectedCharacter.rarity} {selectedCharacter.name}</strong>
                                            {selectedCharacter.title ? `（${selectedCharacter.title}）` : ""}
                                        </span>
                                        {selectedCharacter.owned && (
                                            <span className="selector-dup-warn">已拥有该角色，将按重复角色规则突破/补偿</span>
                                        )}
                                    </>
                                ) : (
                                    <span className="selector-placeholder">
                                        {totalTicketCount === 0 ? "暂无可用自选券" : "请选择要兑换的角色"}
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

const CLEAR_RANK_LABELS: Readonly<Record<number, string>> = {
    1: "C",
    2: "B",
    3: "A",
    4: "S",
    5: "S+",
    6: "SS",
}

const PARTY_CATEGORY_OPTIONS: readonly { value: number; label: string; maxGroups: number }[] = [
    { value: 1, label: "常规编队（1-12组）", maxGroups: 12 },
    { value: 3, label: "领主共斗编队（1-12组）", maxGroups: 12 },
    { value: 2, label: "战阵编队（1-6组）", maxGroups: 6 },
    { value: 4, label: "活动/狂热编队（1-6组）", maxGroups: 6 },
]

function formatElapsedTime(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return "--"
    const totalMs = Math.round(ms)
    const minutes = Math.floor(totalMs / 60_000)
    const seconds = Math.floor((totalMs % 60_000) / 1000)
    const millis = totalMs % 1000
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`
}

function formatClearRank(clearRank: number | null): string | null {
    if (clearRank === null) return null
    return CLEAR_RANK_LABELS[clearRank] ?? `R${clearRank}`
}

function formatPartyPlainText(questName: string, entry: PortalLeaderboardEntry): string {
    const lines = [
        `【${questName}】#${entry.rank} ${entry.playerName} · ${formatElapsedTime(entry.elapsedTimeMs)}`,
    ]
    if (!entry.party) {
        if (entry.leader) lines.push(`队长：${entry.leader.name}`)
        lines.push("（暂无完整阵容快照）")
        return lines.join("\n")
    }
    const labelOf = (slot: { name: string } | null) => slot?.name ?? "空"
    for (let i = 0; i < 3; i += 1) {
        lines.push(
            `${i + 1}号位：${labelOf(entry.party.characters[i])} / 副 ${labelOf(entry.party.unisonCharacters[i])} / 装 ${labelOf(entry.party.equipments[i])} / 珠 ${labelOf(entry.party.abilitySouls[i])}`,
        )
    }
    return lines.join("\n")
}

async function copyTextSafe(text: string): Promise<boolean> {
    if (navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text)
            return true
        } catch { /* fallback below */ }
    }
    try {
        const textarea = document.createElement("textarea")
        textarea.value = text
        textarea.setAttribute("readonly", "")
        textarea.style.position = "fixed"
        textarea.style.opacity = "0"
        document.body.appendChild(textarea)
        textarea.select()
        const ok = document.execCommand("copy")
        document.body.removeChild(textarea)
        return ok
    } catch {
        return false
    }
}

function missingKindLabel(kind: PortalCopyLeaderboardPartyResult["missing"][number]["kind"], slot: number): string {
    switch (kind) {
        case "character": return `主位${slot}`
        case "unison": return `副位${slot}`
        case "equipment": return `装备${slot}`
        case "ability_soul": return `魂珠${slot}`
    }
}

function missingReasonLabel(reason: PortalCopyLeaderboardPartyResult["missing"][number]["reason"]): string {
    switch (reason) {
        case "not_owned": return "未拥有"
        case "duplicate": return "重复跳过"
        case "shortage": return "数量不足"
    }
}

const CHARACTER_AVATAR_BASE = "/portal/avatars"
const EQUIPMENT_ICON_BASE = "/portal/equipment"
const ABILITY_SOUL_ICON_BASE = "/portal/ability-souls"

function characterAvatarUrl(id: number): string {
    return `${CHARACTER_AVATAR_BASE}/${id}.webp`
}

function equipmentIconUrl(id: number): string {
    return `${EQUIPMENT_ICON_BASE}/${id}.webp`
}

function abilitySoulIconUrl(id: number): string {
    return `${ABILITY_SOUL_ICON_BASE}/${id}.webp`
}

function SlotThumb({ src, alt, className }: { src: string; alt: string; className: string }) {
    const [failed, setFailed] = useState(false)
    useEffect(() => {
        setFailed(false)
    }, [src])
    if (failed) return null
    return (
        <img
            className={className}
            src={src}
            alt={alt}
            loading="lazy"
            onError={() => setFailed(true)}
        />
    )
}

type LeaderboardSelection = {
    section: number
    questId: number
    mode: LeaderboardQuestMode
}

function LeaderboardPanel({ accounts, notify, onUnauthorized }: {
    accounts: PortalAccount[]
    notify: Notify
    onUnauthorized: () => void
}) {
    const [catalog, setCatalog] = useState<PortalLeaderboardCatalog | null>(null)
    const [catalogLoading, setCatalogLoading] = useState(true)
    const [catalogError, setCatalogError] = useState<string | null>(null)
    const [groupKey, setGroupKey] = useState<PortalLeaderboardGroup["key"]>("ranking_event")
    const [subGroupFilter, setSubGroupFilter] = useState<string>("全部")
    const [selectedQuest, setSelectedQuest] = useState<LeaderboardSelection | null>(null)
    const [detail, setDetail] = useState<PortalLeaderboardDetail | null>(null)
    const [detailLoading, setDetailLoading] = useState(false)
    const [detailError, setDetailError] = useState<string | null>(null)
    const [copyTarget, setCopyTarget] = useState<{ quest: PortalLeaderboardQuestMeta; entry: PortalLeaderboardEntry } | null>(null)

    const loadCatalog = useCallback(async (preserveSelection = true) => {
        setCatalogLoading(true)
        setCatalogError(null)
        try {
            const next = await portalApi.getLeaderboards()
            setCatalog(next)
            if (!preserveSelection) return
            setSelectedQuest(current => {
                if (current !== null) return current
                const firstQuest = next.groups[0]?.quests[0] ?? null
                return firstQuest
                    ? { section: firstQuest.section, questId: firstQuest.questId, mode: firstQuest.mode }
                    : null
            })
        } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
                onUnauthorized()
                return
            }
            setCatalogError(describeError(err))
        } finally {
            setCatalogLoading(false)
        }
    }, [onUnauthorized])

    useEffect(() => {
        void loadCatalog(true)
    }, [loadCatalog])

    const activeGroup = useMemo(() => {
        return catalog?.groups.find(g => g.key === groupKey) ?? null
    }, [catalog, groupKey])

    const subGroups = useMemo(() => {
        if (!activeGroup || activeGroup.key === "ranking_event") return []
        return ["全部", ...Array.from(new Set(activeGroup.quests.map(q => q.subGroup)))]
    }, [activeGroup])

    const visibleQuests = useMemo(() => {
        if (!activeGroup) return []
        if (activeGroup.key === "ranking_event" || subGroupFilter === "全部") {
            return activeGroup.quests
        }
        return activeGroup.quests.filter(q => q.subGroup === subGroupFilter)
    }, [activeGroup, subGroupFilter])

    const switchGroup = (nextKey: PortalLeaderboardGroup["key"]) => {
        setGroupKey(nextKey)
        setSubGroupFilter("全部")
        const nextGroup = catalog?.groups.find(g => g.key === nextKey)
        const first = nextGroup?.quests[0] ?? null
        setSelectedQuest(first
            ? { section: first.section, questId: first.questId, mode: first.mode }
            : null)
    }

    const loadDetail = useCallback(async (section: number, questId: number, mode: LeaderboardQuestMode) => {
        setDetailLoading(true)
        setDetailError(null)
        try {
            const next = await portalApi.getLeaderboardDetail(section, questId, mode, 50)
            setDetail(next)
        } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
                onUnauthorized()
                return
            }
            setDetailError(describeError(err))
            setDetail(null)
        } finally {
            setDetailLoading(false)
        }
    }, [onUnauthorized])

    useEffect(() => {
        if (!selectedQuest) {
            setDetail(null)
            return
        }
        void loadDetail(selectedQuest.section, selectedQuest.questId, selectedQuest.mode)
    }, [selectedQuest, loadDetail])

    const handleCopyText = async (questName: string, entry: PortalLeaderboardEntry) => {
        const ok = await copyTextSafe(formatPartyPlainText(questName, entry))
        notify(ok ? "success" : "error", ok ? "已复制阵容文本" : "复制失败，请手动选中文本")
    }

    const hasLegacyOnlyEntries = detail ? detail.entries.some(entry => !entry.hasPartySnapshot) : false
    const modeSplitGroup = detail
        ? detail.quest.group === "boss_battle" || detail.quest.group === "advent_event"
        : false

    if (catalogLoading && !catalog) {
        return <div className="empty">正在加载排行榜目录…</div>
    }
    if (catalogError && !catalog) {
        return (
            <div className="lb-error-box">
                <p className="form-error" role="alert">{catalogError}</p>
                <button type="button" className="btn btn-sm" onClick={() => void loadCatalog(true)}>
                    重试
                </button>
            </div>
        )
    }
    if (!catalog) return null

    return (
        <div className="lb-panel">
            <div className="card lb-controls">
                <div className="lb-group-row">
                    <div className="filter-group" role="tablist" aria-label="榜单分类">
                        {catalog.groups.map(group => (
                            <button
                                key={group.key}
                                type="button"
                                role="tab"
                                aria-selected={group.key === groupKey}
                                className={`filter-chip lb-group-chip${group.key === groupKey ? " active" : ""}`}
                                onClick={() => switchGroup(group.key)}
                            >
                                {group.label}
                                <span className="lb-chip-count">{group.quests.length}</span>
                            </button>
                        ))}
                    </div>
                    {selectedQuest && (
                        <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                                void loadCatalog(false)
                                void loadDetail(selectedQuest.section, selectedQuest.questId, selectedQuest.mode)
                            }}
                            disabled={detailLoading}
                        >
                            {detailLoading ? "刷新中" : "刷新榜单"}
                        </button>
                    )}
                </div>

                {subGroups.length > 0 && (
                    <div className="filter-group" aria-label="榜单分组筛选">
                        {subGroups.map(name => (
                            <button
                                key={name}
                                type="button"
                                className={`filter-chip${subGroupFilter === name ? " active" : ""}`}
                                onClick={() => {
                                    setSubGroupFilter(name)
                                    const filtered = name === "全部"
                                        ? activeGroup?.quests ?? []
                                        : (activeGroup?.quests ?? []).filter(q => q.subGroup === name)
                                    if (filtered.length > 0 && !filtered.some(q => q.section === selectedQuest?.section && q.questId === selectedQuest?.questId && q.mode === selectedQuest?.mode)) {
                                        setSelectedQuest({ section: filtered[0].section, questId: filtered[0].questId, mode: filtered[0].mode })
                                    }
                                }}
                            >
                                {name}
                            </button>
                        ))}
                    </div>
                )}

                {groupKey === "ranking_event" ? (
                    <div className="lb-quest-pills" role="listbox" aria-label="试炼关卡">
                        {visibleQuests.map(quest => {
                            const active = selectedQuest?.section === quest.section
                                && selectedQuest?.questId === quest.questId
                                && selectedQuest?.mode === quest.mode
                            return (
                                <button
                                    key={`${quest.section}:${quest.questId}:${quest.mode}`}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    className={`ticket-pill${active ? " active" : ""}`}
                                    onClick={() => setSelectedQuest({ section: quest.section, questId: quest.questId, mode: quest.mode })}
                                >
                                    <span>{quest.name}</span>
                                    <span className="ticket-pill-count">{quest.entryCount}</span>
                                </button>
                            )
                        })}
                    </div>
                ) : visibleQuests.length === 0 ? (
                    <p className="lb-notice">
                        该分类暂无已保存完整阵容快照的通关记录。
                    </p>
                ) : (
                    <label className="field">
                        <span>
                            {groupKey === "challenge_dungeon"
                                ? "选择迷宫关卡"
                                : groupKey === "boss_battle"
                                    ? "选择领主关卡"
                                    : "选择降临关卡"}
                        </span>
                        <select
                            className="lb-select"
                            value={selectedQuest ? `${selectedQuest.section}:${selectedQuest.questId}:${selectedQuest.mode}` : ""}
                            onChange={event => {
                                const [sec, qid, mode] = event.target.value.split(":")
                                const sectionNum = Number(sec)
                                const questIdNum = Number(qid)
                                if (Number.isSafeInteger(sectionNum) && Number.isSafeInteger(questIdNum) && (mode === "solo" || mode === "multi")) {
                                    setSelectedQuest({ section: sectionNum, questId: questIdNum, mode })
                                }
                            }}
                        >
                            {visibleQuests.map(quest => (
                                <option
                                    key={`${quest.section}:${quest.questId}:${quest.mode}`}
                                    value={`${quest.section}:${quest.questId}:${quest.mode}`}
                                >
                                    [{quest.subGroup}] {quest.name}（{quest.entryCount} 人 / {quest.snapshotCount} 套可抄）
                                </option>
                            ))}
                        </select>
                    </label>
                )}
            </div>

            {detailLoading && !detail ? (
                <div className="empty">正在加载榜单记录…</div>
            ) : detailError ? (
                <div className="lb-error-box">
                    <p className="form-error" role="alert">{detailError}</p>
                </div>
            ) : detail ? (
                <div className="lb-list-wrap">
                    <div className="lb-meta-bar">
                        <div>
                            <h2 className="lb-quest-title">{detail.quest.name}</h2>
                            <span className="lb-quest-sub">
                                {modeSplitGroup ? `${detail.quest.subGroup} · ` : ""}
                                共 {detail.quest.entryCount} 名玩家上榜 · {detail.quest.snapshotCount} 套可抄阵容
                            </span>
                        </div>
                    </div>

                    {modeSplitGroup && (
                        <p className="lb-notice">
                            领主与降临排行榜仅展示已保存完整阵容快照的通关记录，历史无快照记录不展示。
                        </p>
                    )}

                    {hasLegacyOnlyEntries && (
                        <p className="lb-notice">
                            部分早期通关记录未保存完整阵容快照，重新通关后即可支持一键抄作业。
                        </p>
                    )}

                    {detail.entries.length === 0 ? (
                        <div className="empty">该关卡暂无通关记录，欢迎成为首位上榜玩家</div>
                    ) : (
                        <div className="lb-entries">
                            {detail.entries.map(entry => {
                                const rankBadge = formatClearRank(entry.clearRank)
                                const snapshotDiffers = entry.snapshotElapsedTimeMs !== null
                                    && entry.snapshotElapsedTimeMs !== entry.elapsedTimeMs
                                return (
                                    <article key={entry.playerId} className={`card lb-entry${entry.rank <= 3 ? ` lb-top-${entry.rank}` : ""}`}>
                                        <div className="lb-entry-head">
                                            <div className="lb-entry-player">
                                                <span className={`lb-rank-badge rank-${entry.rank <= 3 ? entry.rank : "other"}`}>
                                                    #{entry.rank}
                                                </span>
                                                <div className="lb-player-info">
                                                    <span className="lb-player-name">{entry.playerName}</span>
                                                    <span className="lb-player-sub">Rank {entry.rankLevel}</span>
                                                </div>
                                            </div>
                                            <div className="lb-entry-score">
                                                <span className="lb-time">{formatElapsedTime(entry.elapsedTimeMs)}</span>
                                                <div className="lb-score-meta">
                                                    {rankBadge && <span className="lb-clear-rank">{rankBadge}</span>}
                                                    <span>{entry.score.toLocaleString()} 分</span>
                                                </div>
                                            </div>
                                        </div>

                                        {entry.party ? (
                                            <div className="lb-party-grid">
                                                {[0, 1, 2].map(index => {
                                                    const main = entry.party!.characters[index]
                                                    const unison = entry.party!.unisonCharacters[index]
                                                    const equip = entry.party!.equipments[index]
                                                    const soul = entry.party!.abilitySouls[index]
                                                    const mainElem = main ? ELEMENT_BY_ID.get(main.element) : null
                                                    const unisonElem = unison ? ELEMENT_BY_ID.get(unison.element) : null
                                                    return (
                                                        <div key={index} className="lb-party-col">
                                                            <div className="lb-slot-row lb-slot-main">
                                                                <span className="lb-slot-tag">{index + 1}主</span>
                                                                {main ? (
                                                                    <>
                                                                        <SlotThumb
                                                                            src={characterAvatarUrl(main.id)}
                                                                            alt=""
                                                                            className="lb-slot-img lb-char-img"
                                                                        />
                                                                        <span className={`elem-tag elem-${mainElem?.tone ?? "dark"}`}>
                                                                            {mainElem?.label ?? "?"}
                                                                        </span>
                                                                        <span className="lb-unit-name">{main.name}</span>
                                                                    </>
                                                                ) : (
                                                                    <span className="lb-empty-slot">空</span>
                                                                )}
                                                            </div>
                                                            <div className="lb-slot-row">
                                                                <span className="lb-slot-tag">副</span>
                                                                {unison ? (
                                                                    <>
                                                                        <SlotThumb
                                                                            src={characterAvatarUrl(unison.id)}
                                                                            alt=""
                                                                            className="lb-slot-img lb-char-img"
                                                                        />
                                                                        <span className={`elem-tag elem-${unisonElem?.tone ?? "dark"}`}>
                                                                            {unisonElem?.label ?? "?"}
                                                                        </span>
                                                                        <span className="lb-unit-name">{unison.name}</span>
                                                                    </>
                                                                ) : (
                                                                    <span className="lb-empty-slot">空</span>
                                                                )}
                                                            </div>
                                                            <div className="lb-slot-row">
                                                                <span className="lb-slot-tag">装</span>
                                                                {equip ? (
                                                                    <>
                                                                        <SlotThumb
                                                                            src={equipmentIconUrl(equip.id)}
                                                                            alt=""
                                                                            className="lb-slot-img lb-item-img"
                                                                        />
                                                                        <span className="lb-unit-name">{equip.name}</span>
                                                                    </>
                                                                ) : (
                                                                    <span className="lb-empty-slot">空</span>
                                                                )}
                                                            </div>
                                                            <div className="lb-slot-row">
                                                                <span className="lb-slot-tag">珠</span>
                                                                {soul ? (
                                                                    <>
                                                                        <SlotThumb
                                                                            src={abilitySoulIconUrl(soul.id)}
                                                                            alt=""
                                                                            className="lb-slot-img lb-item-img"
                                                                        />
                                                                        <span className="lb-unit-name">{soul.name}</span>
                                                                    </>
                                                                ) : (
                                                                    <span className="lb-empty-slot">空</span>
                                                                )}
                                                            </div>
                                                        </div>
                                                    )
                                                })}
                                            </div>
                                        ) : (
                                            <div className="lb-legacy-row">
                                                <span>
                                                    队长：{entry.leader ? `${entry.leader.name}` : "未知"}
                                                </span>
                                                <span className="lb-legacy-tag">暂无完整阵容快照</span>
                                            </div>
                                        )}

                                        <div className="lb-entry-foot">
                                            <span className="lb-foot-note">
                                                {snapshotDiffers
                                                    ? `快照对应耗时 ${formatElapsedTime(entry.snapshotElapsedTimeMs!)}`
                                                    : entry.recordedAt
                                                        ? `记录于 ${entry.recordedAt.slice(0, 10)}`
                                                        : ""}
                                            </span>
                                            <div className="lb-entry-actions">
                                                <button
                                                    type="button"
                                                    className="btn btn-sm"
                                                    onClick={() => void handleCopyText(detail.quest.name, entry)}
                                                >
                                                    复制文本
                                                </button>
                                                <button
                                                    type="button"
                                                    className="btn btn-sm btn-primary"
                                                    disabled={!entry.hasPartySnapshot || accounts.length === 0}
                                                    title={
                                                        !entry.hasPartySnapshot
                                                            ? "暂无完整阵容快照"
                                                            : accounts.length === 0
                                                                ? "请先在「存档与设备」中绑定存档"
                                                                : "写入指定编队槽位"
                                                    }
                                                    onClick={() => setCopyTarget({ quest: detail.quest, entry })}
                                                >
                                                    一键抄作业
                                                </button>
                                            </div>
                                        </div>
                                    </article>
                                )
                            })}
                        </div>
                    )}
                </div>
            ) : null}

            {copyTarget && (
                <CopyPartyModal
                    quest={copyTarget.quest}
                    entry={copyTarget.entry}
                    accounts={accounts}
                    notify={notify}
                    onClose={() => setCopyTarget(null)}
                    onUnauthorized={() => {
                        setCopyTarget(null)
                        onUnauthorized()
                    }}
                />
            )}
        </div>
    )
}

function CopyPartyModal({ quest, entry, accounts, notify, onClose, onUnauthorized }: {
    quest: PortalLeaderboardQuestMeta
    entry: PortalLeaderboardEntry
    accounts: PortalAccount[]
    notify: Notify
    onClose: () => void
    onUnauthorized: () => void
}) {
    const defaultAccount = accounts.find(a => !a.isInActiveRoom) ?? accounts[0]
    const [gameAccountId, setGameAccountId] = useState<number>(defaultAccount?.gameAccountId ?? 0)
    const [partyCategory, setPartyCategory] = useState<number>(1)
    const [groupId, setGroupId] = useState<number>(1)
    const [slot, setSlot] = useState<number>(1)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [result, setResult] = useState<PortalCopyLeaderboardPartyResult | null>(null)

    const selectedAccount = accounts.find(a => a.gameAccountId === gameAccountId) ?? null
    const categoryOption = PARTY_CATEGORY_OPTIONS.find(o => o.value === partyCategory) ?? PARTY_CATEGORY_OPTIONS[0]

    useEffect(() => {
        if (groupId > categoryOption.maxGroups) setGroupId(1)
    }, [categoryOption.maxGroups, groupId])

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !busy) onClose()
        }
        window.addEventListener("keydown", onKeyDown)
        return () => window.removeEventListener("keydown", onKeyDown)
    }, [busy, onClose])

    const handleSubmit = async (event: FormEvent) => {
        event.preventDefault()
        if (!selectedAccount) {
            setError("请选择目标存档")
            return
        }
        setBusy(true)
        setError(null)
        try {
            const res = await portalApi.copyLeaderboardParty({
                gameAccountId: selectedAccount.gameAccountId,
                section: quest.section,
                questId: quest.questId,
                mode: quest.mode,
                sourcePlayerId: entry.playerId,
                partyCategory,
                groupId,
                slot,
            })
            setResult(res)
            notify(
                "success",
                res.allOwned
                    ? `已完整写入第 ${res.groupId} 组 · ${res.slot} 号位`
                    : `已写入可用阵容（跳过 ${res.missing.length} 项缺项）`,
            )
        } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
                onUnauthorized()
                return
            }
            setError(describeError(err))
        } finally {
            setBusy(false)
        }
    }

    return (
        <div
            className="modal-backdrop"
            role="presentation"
            onMouseDown={event => {
                if (event.target === event.currentTarget && !busy) onClose()
            }}
        >
            <div className="modal" role="dialog" aria-modal="true" aria-labelledby="copy-party-title">
                <div className="modal-head">
                    <h2 id="copy-party-title" className="modal-title">
                        一键抄作业 · {quest.name}
                        {quest.group === "boss_battle" || quest.group === "advent_event" ? `（${quest.subGroup}）` : ""}
                    </h2>
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label="关闭"
                        onClick={onClose}
                        disabled={busy}
                    >
                        ×
                    </button>
                </div>

                {result ? (
                    <div className="copy-result">
                        <p className="copy-result-head">
                            已写入 <strong>{result.partyName}</strong>（第 {result.groupId} 组 · {result.slot} 号位）：
                            主位 {result.copied.characters}、副位 {result.copied.unisonCharacters}、装备 {result.copied.equipments}、魂珠 {result.copied.abilitySouls}。
                        </p>
                        {result.missing.length > 0 && (
                            <div className="copy-missing-box">
                                <p className="copy-missing-title">以下缺项已置空跳过（{result.missing.length} 项）：</p>
                                <ul className="copy-missing-list">
                                    {result.missing.map((item, idx) => (
                                        <li key={`${item.kind}-${item.slot}-${idx}`}>
                                            {missingKindLabel(item.kind, item.slot)}：{item.name}（{missingReasonLabel(item.reason)}）
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                        <p className="lb-notice">
                            若游戏客户端正在运行，请重新进入编队界面或大退重开游戏查看最新阵容。
                        </p>
                        <div className="modal-actions">
                            <button type="button" className="btn btn-primary" onClick={onClose}>
                                完成
                            </button>
                        </div>
                    </div>
                ) : (
                    <form className="form" onSubmit={event => void handleSubmit(event)}>
                        <p className="copy-source-note">
                            来源：<strong>#{entry.rank} {entry.playerName}</strong>（{formatElapsedTime(entry.elapsedTimeMs)}）。
                            将覆盖目标槽位现有编队；若缺少部分角色、装备或魂珠，将跳过缺项置空并列出明细。
                        </p>

                        <label className="field">
                            <span>目标存档</span>
                            <select
                                className="lb-select"
                                value={gameAccountId}
                                onChange={event => setGameAccountId(Number(event.target.value))}
                                disabled={busy}
                            >
                                {accounts.map(account => (
                                    <option key={account.gameAccountId} value={account.gameAccountId}>
                                        {friendlyAccountName(account)}（#{account.gameAccountId}）
                                        {account.isInActiveRoom ? " · 共斗房中" : ""}
                                    </option>
                                ))}
                            </select>
                        </label>

                        <label className="field">
                            <span>编队分类</span>
                            <select
                                className="lb-select"
                                value={partyCategory}
                                onChange={event => setPartyCategory(Number(event.target.value))}
                                disabled={busy}
                            >
                                {PARTY_CATEGORY_OPTIONS.map(option => (
                                    <option key={option.value} value={option.value}>
                                        {option.label}
                                    </option>
                                ))}
                            </select>
                        </label>

                        <div className="copy-slot-grid">
                            <label className="field">
                                <span>编队分组</span>
                                <select
                                    className="lb-select"
                                    value={groupId}
                                    onChange={event => setGroupId(Number(event.target.value))}
                                    disabled={busy}
                                >
                                    {Array.from({ length: categoryOption.maxGroups }, (_, idx) => idx + 1).map(num => (
                                        <option key={num} value={num}>
                                            第 {num} 组
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <label className="field">
                                <span>槽位</span>
                                <select
                                    className="lb-select"
                                    value={slot}
                                    onChange={event => setSlot(Number(event.target.value))}
                                    disabled={busy}
                                >
                                    {Array.from({ length: 10 }, (_, idx) => idx + 1).map(num => (
                                        <option key={num} value={num}>
                                            {num} 号位
                                        </option>
                                    ))}
                                </select>
                            </label>
                        </div>

                        {selectedAccount?.isInActiveRoom && (
                            <p className="form-error" role="alert">
                                该存档正在共斗房间中，请先退出房间后再抄作业
                            </p>
                        )}
                        {error && <p className="form-error" role="alert">{error}</p>}

                        <div className="modal-actions">
                            <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
                                取消
                            </button>
                            <button
                                type="submit"
                                className="btn btn-primary"
                                disabled={busy || !selectedAccount || selectedAccount.isInActiveRoom}
                            >
                                {busy ? "写入中…" : `写入第 ${groupId} 组 · ${slot} 号位`}
                            </button>
                        </div>
                    </form>
                )}
            </div>
        </div>
    )
}
