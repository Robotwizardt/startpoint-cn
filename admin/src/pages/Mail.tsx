import { useState } from "react"
import { Card, Form, Select, InputNumber, Button, message, Alert, Typography, Radio, Modal, Descriptions, Table, Space } from "antd"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { apiGet, apiPost } from "../api/client"
import { AdminPage } from "../components/AdminPage"
import {
    MailContentFields,
    TYPE_LABEL,
    attachmentTitle,
    requiresTypeId,
    useMailAttachmentFields,
} from "../components/MailContentFields"
import { ScheduledResourceRules } from "../components/ScheduledResourceRules"
import { ScheduledMailRules } from "../components/ScheduledMailRules"

const { Text } = Typography

type TargetMode = "all" | "account" | "player"

interface SendResult { ok: boolean; sent: number }
interface AccountRow { id: number; saveCount: number; defaultPlayerId: number | null; defaultPlayerName: string | null; playerIds: number[] }
interface PlayerBrief { id: number; name: string; lastLoginTime: string; degreeId: number }
interface MailRecord { time: string; type: number; typeId: number | null; number: number; subject: string | null; target: string; sent: number; expirationDays: number }

export default function Mail() {
    const qc = useQueryClient()
    const [form] = Form.useForm()
    const targetMode: TargetMode = Form.useWatch("targetMode", form) ?? "all"
    const { attachmentLookup, attachmentSummary } = useMailAttachmentFields(form)

    // 预览确认：暂存待发送的表单值 + 计算好的对象描述/角色数
    const [confirm, setConfirm] = useState<null | { values: any; count: number; targetText: string; attachmentText: string }>(null)

    const { data: accounts = [], isFetching: accountsFetching } = useQuery({ queryKey: ["accounts"], queryFn: () => apiGet<AccountRow[]>("/api/server/accounts") })
    const { data: players = [], isFetching: playersFetching } = useQuery({ queryKey: ["players"], queryFn: () => apiGet<PlayerBrief[]>("/api/player") })
    const { data: history = [], isFetching: historyFetching } = useQuery({ queryKey: ["mailHistory"], queryFn: () => apiGet<MailRecord[]>("/api/mail/history") })
    const totalSaves = accounts.reduce((n, a) => n + a.saveCount, 0)

    // 复制重发：按历史记录预填当前表单，不自动发送
    const prefillFromHistory = (record: MailRecord) => {
        form.setFieldsValue({
            type: record.type,
            type_id: requiresTypeId(record.type) ? record.typeId ?? undefined : undefined,
            number: record.number,
            subject: record.subject ?? undefined,
            expirationDays: record.expirationDays ?? 31,
        })
        form.validateFields(["type", "type_id", "number", "subject", "expirationDays"]).catch(() => {})
        message.info("已按该条记录预填表单，请确认后手动发送")
    }

    const refresh = () => {
        qc.invalidateQueries({ queryKey: ["accounts"] })
        qc.invalidateQueries({ queryKey: ["players"] })
        qc.invalidateQueries({ queryKey: ["mailHistory"] })
        qc.invalidateQueries({ queryKey: ["mailAttachmentLookup"] })
        qc.invalidateQueries({ queryKey: ["itemMaxCounts"] })
    }

    const send = useMutation({
        mutationFn: (v: any) => apiPost<SendResult>("/api/mail/send", {
            type: String(v.type),
            type_id: requiresTypeId(v.type) && v.type_id != null ? String(v.type_id) : undefined,
            number: String(v.number ?? 1),
            subject: v.subject ?? "",
            description: v.description ?? "",
            accountId: v.targetMode === "account" && v.accountId != null ? String(v.accountId) : "",
            playerId: v.targetMode === "player" && v.playerId != null ? String(v.playerId) : "",
            expirationDays: String(v.expirationDays ?? 31),
        }),
        onSuccess: (r) => {
            message.success(`已向 ${r.sent} 个角色发送邮件`)
            setConfirm(null)
            // 保留发送对象设置，仅清空附件与文案，便于连续操作
            form.resetFields(["type", "type_id", "number", "subject", "description"])
            qc.invalidateQueries({ queryKey: ["mailHistory"] })
        },
        onError: (e: Error) => message.error(e.message),
    })

    // 通过表单校验后，先算好预览再弹确认框
    const openConfirm = (v: any) => {
        let count = 0
        let targetText = ""
        if (v.targetMode === "player") {
            const p = players.find(pp => pp.id === v.playerId)
            count = 1
            targetText = p ? `存档 #${p.id}（${p.name}）` : `存档 #${v.playerId}`
        } else if (v.targetMode === "account") {
            const a = accounts.find(aa => aa.id === v.accountId)
            count = a?.saveCount ?? 0
            targetText = `账号 #${v.accountId}${a ? `（${a.saveCount} 个存档）` : ""}`
        } else {
            count = totalSaves
            targetText = `全体（${accounts.length} 个账号 / ${totalSaves} 个存档）`
        }
        const attachmentName = attachmentTitle(v.type, v.type_id, attachmentLookup)
        const attachmentText = attachmentName
            ? `${TYPE_LABEL[v.type] ?? v.type} · ${attachmentName}`
            : `${TYPE_LABEL[v.type] ?? v.type}`
        setConfirm({ values: v, count, targetText, attachmentText })
    }

    return (
        <AdminPage
            eyebrow="MAIL"
            title="邮件"
            description="按全体、账号或单个存档发送附件邮件。高风险发送动作会先展示目标和附件摘要。"
            onRefresh={refresh}
            refreshing={accountsFetching || playersFetching || historyFetching}
        >
        <Space direction="vertical" size="large" className="admin-stack">
            <div className="admin-mail-grid">
                <div className="admin-mail-grid-col">
                    <Card title="发送邮件">
                <Form form={form} layout="vertical" onFinish={openConfirm} initialValues={{ number: 1, expirationDays: 31, targetMode: "all" }}>
                    <div className="admin-form-section">
                        <div className="admin-form-section-title">收件人</div>
                        <Form.Item name="targetMode" className="mail-target-center">
                            <Radio.Group optionType="button" buttonStyle="solid">
                                <Radio.Button value="all">全体存档</Radio.Button>
                                <Radio.Button value="account">指定账号</Radio.Button>
                                <Radio.Button value="player">指定存档</Radio.Button>
                            </Radio.Group>
                        </Form.Item>

                        {targetMode === "all" && (
                            <div className="mail-cover-note">覆盖范围: 当前的全部存档,共 {totalSaves} 个</div>
                        )}
                        {targetMode === "account" && (
                            <Form.Item name="accountId" rules={[{ required: true, message: "请选择账号" }]}>
                                <Select
                                    showSearch
                                    placeholder="选择账号"
                                    optionFilterProp="label"
                                    options={accounts.map(a => ({
                                        value: a.id,
                                        label: `账号 #${a.id}（${a.saveCount} 个存档${a.defaultPlayerName ? `，生效：${a.defaultPlayerName}` : ""}）`,
                                    }))}
                                    notFoundContent="暂无账号"
                                />
                            </Form.Item>
                        )}

                        {targetMode === "player" && (
                            <Form.Item name="playerId" rules={[{ required: true, message: "请选择存档" }]}>
                                <Select
                                    showSearch
                                    placeholder="选择存档"
                                    optionFilterProp="label"
                                    options={players.map(p => ({ value: p.id, label: `${p.name}（#${p.id}）` }))}
                                    notFoundContent="暂无存档"
                                />
                            </Form.Item>
                        )}
                    </div>

                    <MailContentFields form={form} />

                    <div className="mail-send-row">
                        <span className="mail-send-preview">
                            <span className="mail-inlbl">
                                {targetMode === "all" ? "全体存档" : targetMode === "account" ? "指定账号" : "指定存档"}:
                            </span>
                            {attachmentSummary ? (
                                <span className="admin-attach-chip">
                                    <span className="admin-attach-chip-dot" />
                                    {attachmentSummary}
                                </span>
                            ) : (
                                <span className="hint">未选择附件</span>
                            )}
                        </span>
                        <span className="mail-send-expiry">
                            <span className="mail-inlbl">有效期:</span>
                            <Form.Item
                                name="expirationDays"
                                rules={[
                                    { required: true, message: "请输入有效天数" },
                                    { type: "number", min: 1, max: 3650, message: "有效天数需在 1-3650 之间" },
                                ]}
                                style={{ marginBottom: 0, width: 96 }}
                            >
                                <InputNumber min={1} max={3650} precision={0} />
                            </Form.Item>
                        </span>
                        <Button type="primary" htmlType="submit" style={{ marginLeft: "auto", flex: "none" }}>发送</Button>
                    </div>
                </Form>
                    </Card>
                </div>
                <div className="admin-mail-grid-col">
                    <Card title="最近群发记录" className="admin-table-card">
                        <Table<MailRecord & { key: number }>
                            rowKey="key"
                            size="small"
                            pagination={false}
                            dataSource={history.map((h, i) => ({ ...h, key: i }))}
                            locale={{ emptyText: "暂无记录" }}
                            scroll={{ x: "max-content" }}
                            tableLayout="fixed"
                            expandable={{
                                expandedRowRender: r => (
                                    <div className="admin-mail-history-detail">
                                        <Descriptions column={1} size="small">
                                            <Descriptions.Item label="目标摘要">{r.target}</Descriptions.Item>
                                            <Descriptions.Item label="附件快照">
                                                {`${TYPE_LABEL[r.type] ?? r.type}${r.typeId ? ` #${r.typeId}` : ""} × ${r.number}`}
                                            </Descriptions.Item>
                                            {r.subject && <Descriptions.Item label="标题">{r.subject}</Descriptions.Item>}
                                            <Descriptions.Item label="发送数">{r.sent}</Descriptions.Item>
                                            <Descriptions.Item label="有效期">{String(r.expirationDays ?? 31)} 天</Descriptions.Item>
                                        </Descriptions>
                                        <Button size="small" onClick={() => prefillFromHistory(r)}>复制重发</Button>
                                    </div>
                                ),
                            }}
                            columns={[
                                { title: "时间", dataIndex: "time", width: 160, responsive: ["sm"] as any },
                                { title: "对象", dataIndex: "target" },
                                {
                                    title: "附件", key: "attach",
                                    render: (_: unknown, r) => `${TYPE_LABEL[r.type] ?? r.type}${r.typeId ? ` #${r.typeId}` : ""} × ${r.number}`,
                                },
                                { title: "发送数", dataIndex: "sent", width: 80, responsive: ["sm"] as any, render: (n: number) => <span className="admin-badge-info">{n}</span> },
                                { title: "有效期", dataIndex: "expirationDays", width: 90, responsive: ["sm"] as any, render: (n: number) => String(n ?? 31) + " 天" },
                            ]}
                        />
                    </Card>
                </div>
            </div>

            <ScheduledResourceRules players={players} />
            <ScheduledMailRules accounts={accounts} players={players} />
            <div className="admin-page-note admin-page-note-footer">
                <Text strong>发送须知</Text>
                <Text type="secondary">
                    发送成功后会保留发送对象设置并清空附件与文案；邮件一旦送达无法撤回，群发前请在确认弹窗中核对目标和附件摘要。
                </Text>
            </div>
        </Space>

            <Modal
                open={!!confirm}
                title="确认群发"
                width="min(92vw, 560px)"
                onOk={() => confirm && send.mutate(confirm.values)}
                onCancel={() => setConfirm(null)}
                okText="确认发送"
                cancelText="取消"
                confirmLoading={send.isPending}
                okButtonProps={{ danger: true }}
            >
                {confirm && (
                    <>
                        <Descriptions column={1} size="small" bordered className="admin-detail-descriptions">
                            <Descriptions.Item label="发送对象">{confirm.targetText}</Descriptions.Item>
                            <Descriptions.Item label="角色数量">{confirm.count} 个</Descriptions.Item>
                            <Descriptions.Item label="附件">{confirm.attachmentText}</Descriptions.Item>
                            {confirm.values.type_id != null && (
                                <Descriptions.Item label="附件 ID">{confirm.values.type_id}</Descriptions.Item>
                            )}
                            <Descriptions.Item label="数量">× {confirm.values.number}</Descriptions.Item>
                            <Descriptions.Item label="有效期">{confirm.values.expirationDays} 天</Descriptions.Item>
                            {confirm.values.subject && (
                                <Descriptions.Item label="标题">{confirm.values.subject}</Descriptions.Item>
                            )}
                        </Descriptions>
                        <Alert style={{ marginTop: 12 }} type="warning" showIcon
                            message={`将向 ${confirm.count} 个角色发送 ${TYPE_LABEL[confirm.values.type] ?? confirm.values.type} × ${confirm.values.number}，发送后无法撤回`} />
                    </>
                )}
            </Modal>
        </AdminPage>
    )
}
