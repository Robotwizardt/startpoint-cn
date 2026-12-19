import { useState } from "react"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
    Alert,
    Button,
    Card,
    Checkbox,
    Descriptions,
    Input,
    Space,
    Table,
    Tag,
    Typography,
} from "antd"

import { AdminPage } from "../components/AdminPage"
import { apiGet, apiPost } from "../api/client"

interface DlcStatusResponse {
    configured: boolean
    serverVersion: string
    clientProfile: string
    activeRooms: number | null
    busy: boolean
    node: null | {
        connected: boolean
        baseUrl: string
        error?: string
        code?: string
        latestDiskVersion?: string
        releasesCount?: number
        patchesCount?: number
        clientsCount?: number
        updateAvailable?: boolean
        health?: {
            contractVersion: string
            baseVersion: string
            clientProfile: string
            baselineReady: boolean
            storeReady: boolean
            clientsReady: boolean
        }
    }
}

interface PatchEdge {
    baseVersion?: string | null
    targetVersion: string
    compatibleClient: string
    archiveCount: number
    manifestSha256: string
    hasReleaseBundle?: boolean
}

interface DlcReleasesResponse {
    serverVersion: string
    baseVersion: string
    latestDiskVersion: string
    patches: PatchEdge[]
    releases: string[]
}

interface DlcClientPackage {
    filename: string
    platform: "android" | "ios"
    bytes: number
    sha256: string
    downloadPath: string
    version?: string | null
    label?: string | null
}

interface DlcClientsResponse {
    downloadPrefix: string
    clients: DlcClientPackage[]
}

interface ValidateResult {
    ok: boolean
    checks: Array<{ name: string; ok: boolean; detail: string }>
}

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${bytes} B`
}

function getStudioUrl(baseUrl: string | undefined): string | null {
    if (!baseUrl) return null
    try {
        return `${new URL(baseUrl).origin}/`
    } catch {
        return null
    }
}

export default function DlcCenter() {
    const queryClient = useQueryClient()
    const [forceApply, setForceApply] = useState(false)
    const [feedback, setFeedback] = useState<{ type: "success" | "warning" | "error"; text: string } | null>(null)
    const [rollbackSource, setRollbackSource] = useState("")
    const [rollbackTarget, setRollbackTarget] = useState("")

    const status = useQuery({
        queryKey: ["dlc", "status"],
        queryFn: () => apiGet<DlcStatusResponse>("/api/dlc/status"),
    })

    const releases = useQuery({
        queryKey: ["dlc", "releases"],
        queryFn: () => apiGet<DlcReleasesResponse>("/api/dlc/releases"),
        enabled: status.data?.configured === true && status.data?.node?.connected === true,
    })

    const clients = useQuery({
        queryKey: ["dlc", "clients"],
        queryFn: () => apiGet<DlcClientsResponse>("/api/dlc/clients"),
        enabled: status.data?.configured === true && status.data?.node?.connected === true,
    })

    const refreshAll = () => {
        queryClient.invalidateQueries({ queryKey: ["dlc"] })
    }

    const validateMutation = useMutation({
        mutationFn: () => apiPost<ValidateResult>("/api/dlc/validate", {}),
        onSuccess: data => {
            const summary = data.checks.map(c => `${c.name}:${c.ok ? "OK" : "FAIL"}`).join(" / ")
            setFeedback({
                type: data.ok ? "success" : "warning",
                text: data.ok ? `门禁通过（${summary}）` : `门禁存在未通过项（${summary}）`,
            })
        },
        onError: err => setFeedback({ type: "error", text: err instanceof Error ? err.message : String(err) }),
    })

    const applyMutation = useMutation({
        mutationFn: (targetVersion?: string) =>
            apiPost<{ data: { applied: boolean; previousVersion: string; currentVersion: string; note?: string } }>(
                "/api/dlc/apply",
                { targetVersion, force: forceApply },
            ),
        onSuccess: res => {
            const d = res.data
            setFeedback({
                type: d.applied ? "success" : "warning",
                text: d.applied
                    ? `已热更至 ${d.currentVersion}（原 ${d.previousVersion}）`
                    : (d.note ?? "热更未应用"),
            })
            refreshAll()
        },
        onError: err => {
            setFeedback({ type: "error", text: err instanceof Error ? err.message : String(err) })
            refreshAll()
        },
    })

    const rollbackMutation = useMutation({
        mutationFn: () =>
            apiPost<{ data: { applied: boolean; currentVersion?: string; note?: string } }>(
                "/api/dlc/rollback",
                {
                    sourceVersion: rollbackSource.trim(),
                    targetVersion: rollbackTarget.trim(),
                    force: forceApply,
                },
            ),
        onSuccess: res => {
            setFeedback({
                type: res.data.applied ? "success" : "warning",
                text: res.data.applied
                    ? `前滚回滚已上线：${res.data.currentVersion}`
                    : (res.data.note ?? "前滚回滚未应用"),
            })
            setRollbackSource("")
            setRollbackTarget("")
            refreshAll()
        },
        onError: err => setFeedback({ type: "error", text: err instanceof Error ? err.message : String(err) }),
    })

    const data = status.data
    const connected = data?.configured === true && data.node?.connected === true
    const hasActiveRooms = (data?.activeRooms ?? 0) > 0
    const studioUrl = getStudioUrl(data?.node?.baseUrl)

    return (
        <AdminPage
            eyebrow="DLC NODE"
            title="DLC 中心"
            description="连接独立 CDN / DLC 节点，执行门禁校验、差量热更与前滚回滚，查看客户端下载包。"
            onRefresh={refreshAll}
            refreshing={status.isFetching || releases.isFetching || clients.isFetching}
        >
            <Space direction="vertical" size={16} style={{ width: "100%" }}>
                {feedback && (
                    <Alert
                        type={feedback.type}
                        showIcon
                        message={feedback.text}
                        closable
                        onClose={() => setFeedback(null)}
                    />
                )}

                <Card title="节点连接与护栏">
                    {data && !data.configured && (
                        <Alert
                            type="info"
                            showIcon
                            message="尚未配置 DLC_NODE_URL"
                            description="在服务端 .env 中配置 DLC_NODE_URL 与 DLC_NODE_TOKEN 后即可接入独立 startpoint-cn-cdn 节点。"
                        />
                    )}
                    {data?.configured && data.node && !data.node.connected && (
                        <Alert
                            type="error"
                            showIcon
                            message={`节点连接失败（${data.node.code ?? "ERROR"}）`}
                            description={data.node.error}
                        />
                    )}
                    {data && (
                        <Descriptions column={2} size="small" style={{ marginTop: 12 }}>
                            <Descriptions.Item label="线上版本">{data.serverVersion}</Descriptions.Item>
                            <Descriptions.Item label="客户端档案">
                                <Tag color="blue">{data.clientProfile}</Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label="活跃共斗房间">
                                {data.activeRooms === null
                                    ? "未知"
                                    : hasActiveRooms
                                        ? <Tag color="orange">{data.activeRooms} 个进行中</Tag>
                                        : <Tag color="green">0（可安全热更）</Tag>}
                            </Descriptions.Item>
                            <Descriptions.Item label="节点状态">
                                {connected ? (
                                    <Tag color="green">已连接（{data.node?.health?.contractVersion}）</Tag>
                                ) : (
                                    <Tag>{data.configured ? "不可达" : "未配置"}</Tag>
                                )}
                            </Descriptions.Item>
                            {connected && (
                                <>
                                    <Descriptions.Item label="节点最新版本">
                                        {data.node?.latestDiskVersion}
                                    </Descriptions.Item>
                                    <Descriptions.Item label="目录就绪">
                                        {`cn:${data.node?.health?.baselineReady ? "OK" : "缺"} / store:${data.node?.health?.storeReady ? "OK" : "缺"} / clients:${data.node?.health?.clientsReady ? "OK" : "缺"}`}
                                    </Descriptions.Item>
                                </>
                            )}
                        </Descriptions>
                    )}

                    {connected && (
                        <Space wrap style={{ marginTop: 16 }}>
                            <Checkbox checked={forceApply} onChange={e => setForceApply(e.target.checked)}>
                                忽略活跃共斗房间护栏
                            </Checkbox>
                            <Button
                                onClick={() => validateMutation.mutate()}
                                loading={validateMutation.isPending}
                            >
                                运行门禁校验
                            </Button>
                            <Button
                                type="primary"
                                onClick={() => applyMutation.mutate(undefined)}
                                loading={applyMutation.isPending}
                                disabled={!data?.node?.updateAvailable || (hasActiveRooms && !forceApply)}
                            >
                                拉取并热更最新版本
                            </Button>
                            {studioUrl && (
                                <Button href={studioUrl} target="_blank" rel="noopener noreferrer">
                                    打开 CDN 编辑台
                                </Button>
                            )}
                        </Space>
                    )}
                </Card>

                {connected && (
                    <Card title="补丁版本链与前滚回滚">
                        <Table<PatchEdge>
                            rowKey="targetVersion"
                            size="small"
                            pagination={false}
                            loading={releases.isFetching}
                            dataSource={releases.data?.patches ?? []}
                            columns={[
                                { title: "版本", dataIndex: "targetVersion" },
                                { title: "基线", dataIndex: "baseVersion", render: v => v ?? "-" },
                                { title: "客户端", dataIndex: "compatibleClient" },
                                { title: "归档数", dataIndex: "archiveCount" },
                                {
                                    title: "差量 Release",
                                    dataIndex: "hasReleaseBundle",
                                    render: v => v ? <Tag color="green">可热更</Tag> : <Tag>无</Tag>,
                                },
                                {
                                    title: "操作",
                                    render: (_, row) => (
                                        <Button
                                            size="small"
                                            disabled={!row.hasReleaseBundle || (hasActiveRooms && !forceApply)}
                                            onClick={() => applyMutation.mutate(row.targetVersion)}
                                        >
                                            应用
                                        </Button>
                                    ),
                                },
                            ]}
                        />
                        <Space wrap style={{ marginTop: 16 }}>
                            <Input
                                placeholder="源版本号（如 1.4.55）"
                                value={rollbackSource}
                                onChange={e => setRollbackSource(e.target.value)}
                                style={{ width: 180 }}
                            />
                            <Input
                                placeholder="新目标版本（须更高，如 1.4.56）"
                                value={rollbackTarget}
                                onChange={e => setRollbackTarget(e.target.value)}
                                style={{ width: 220 }}
                            />
                            <Button
                                danger
                                loading={rollbackMutation.isPending}
                                disabled={!rollbackSource.trim() || !rollbackTarget.trim()}
                                onClick={() => rollbackMutation.mutate()}
                            >
                                前滚回滚
                            </Button>
                        </Space>
                    </Card>
                )}

                {connected && (
                    <Card title="客户端下载包（APK / IPA）">
                        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
                            {`下载路径前缀：${clients.data?.downloadPrefix ?? "/clients"}`}
                        </Typography.Paragraph>
                        <Table<DlcClientPackage>
                            rowKey="filename"
                            size="small"
                            pagination={false}
                            loading={clients.isFetching}
                            dataSource={clients.data?.clients ?? []}
                            columns={[
                                { title: "文件名", dataIndex: "filename" },
                                { title: "平台", dataIndex: "platform", render: v => <Tag>{String(v).toUpperCase()}</Tag> },
                                { title: "版本", dataIndex: "version", render: v => v ?? "-" },
                                { title: "大小", dataIndex: "bytes", render: v => formatBytes(v) },
                                { title: "下载路径", dataIndex: "downloadPath", render: v => <Typography.Text code>{v}</Typography.Text> },
                                {
                                    title: "SHA-256",
                                    dataIndex: "sha256",
                                    render: v => <Typography.Text code style={{ fontSize: 11 }}>{`${String(v).slice(0, 16)}…`}</Typography.Text>,
                                },
                            ]}
                        />
                    </Card>
                )}
            </Space>
        </AdminPage>
    )
}
