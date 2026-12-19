import { useState } from "react"
import {
    Button,
    Card,
    Form,
    InputNumber,
    Modal,
    Radio,
    Select,
    Space,
    Switch,
    Table,
    TimePicker,
    Typography,
    message,
} from "antd"
import { Plus, Trash2 } from "lucide-react"
import dayjs, { type Dayjs } from "dayjs"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

import { apiDelete, apiGet, apiPatch, apiPost } from "../api/client"
import {
    MailContentFields,
    TYPE_LABEL,
    requiresTypeId,
} from "./MailContentFields"

interface PlayerBrief {
    id: number
    name: string
}

interface AccountBrief {
    id: number
    saveCount: number
    defaultPlayerName: string | null
}

export interface ScheduledMailRule {
    id: number
    enabled: boolean
    targetType: "all" | "account" | "player"
    accountId: number | null
    playerId: number | null
    mailType: number
    typeId: number | null
    count: number
    subject: string | null
    description: string | null
    expirationDays: number
    sendHour: number
    sendMinute: number
    createdAtReal: string
    updatedAtReal: string
    lastDelivery: {
        sendDate: string
        sent: number
        failed: number
        error: string | null
        sentAtReal: string
    } | null
    nextSendAt: string | null
}

interface RuleFormValues {
    enabled: boolean
    targetType: "all" | "account" | "player"
    accountId?: number
    playerId?: number
    type: number
    type_id?: number
    number: number
    subject?: string
    description?: string
    expirationDays: number
    sendTime: Dayjs
}

interface ScheduledMailRulesProps {
    accounts: readonly AccountBrief[]
    players: readonly PlayerBrief[]
}

function toRequest(values: RuleFormValues) {
    return {
        enabled: values.enabled !== false,
        targetType: values.targetType,
        accountId: values.targetType === "account" ? values.accountId : null,
        playerId: values.targetType === "player" ? values.playerId : null,
        type: String(values.type),
        type_id: requiresTypeId(values.type) && values.type_id != null ? String(values.type_id) : undefined,
        number: String(values.number ?? 1),
        subject: values.subject ?? "",
        description: values.description ?? "",
        expirationDays: String(values.expirationDays ?? 31),
        sendHour: values.sendTime.hour(),
        sendMinute: values.sendTime.minute(),
    }
}

export function ScheduledMailRules({ accounts, players }: ScheduledMailRulesProps) {
    const queryClient = useQueryClient()
    const [form] = Form.useForm<RuleFormValues>()
    const [editingRule, setEditingRule] = useState<ScheduledMailRule | null>(null)
    const [modalOpen, setModalOpen] = useState(false)
    const targetType = Form.useWatch("targetType", form)

    const rules = useQuery({
        queryKey: ["scheduledMailRules"],
        queryFn: () => apiGet<ScheduledMailRule[]>("/api/mail/schedules"),
    })
    const ruleList = rules.data ?? []
    const { data: itemLookup = {} } = useQuery({
        queryKey: ["mailAttachmentLookup", 1],
        queryFn: () => apiGet<Record<string, string>>("/api/lookup/items"),
        enabled: ruleList.some(rule => rule.mailType === 1),
        staleTime: Infinity,
    })
    const { data: characterLookup = {} } = useQuery({
        queryKey: ["mailAttachmentLookup", 5],
        queryFn: () => apiGet<Record<string, { name: string; title: string }>>("/api/lookup/characters"),
        enabled: ruleList.some(rule => rule.mailType === 5),
        staleTime: Infinity,
    })
    const { data: equipmentLookup = {} } = useQuery({
        queryKey: ["mailAttachmentLookup", 6],
        queryFn: () => apiGet<Record<string, { name: string }>>("/api/lookup/equipment"),
        enabled: ruleList.some(rule => rule.mailType === 6),
        staleTime: Infinity,
    })

    const targetText = (rule: ScheduledMailRule) => {
        if (rule.targetType === "account") {
            const account = accounts.find(item => item.id === rule.accountId)
            return account
                ? `账号 #${rule.accountId}（${account.saveCount} 个存档）`
                : `账号 #${rule.accountId}（已不存在）`
        }
        if (rule.targetType === "player") {
            const player = players.find(item => item.id === rule.playerId)
            return player
                ? `存档 #${rule.playerId}（${player.name}）`
                : `存档 #${rule.playerId}（已不存在）`
        }
        return "全体存档"
    }

    const attachmentText = (rule: ScheduledMailRule) => {
        const label = TYPE_LABEL[rule.mailType] ?? String(rule.mailType)
        if (rule.typeId == null) return `${label} × ${rule.count}`
        let name = `#${rule.typeId}`
        if (rule.mailType === 1) {
            name = `${itemLookup[String(rule.typeId)] ?? name} #${rule.typeId}`
        } else if (rule.mailType === 5) {
            const character = characterLookup[String(rule.typeId)]
            if (character) name = `${character.name}${character.title ? ` · ${character.title}` : ""} #${rule.typeId}`
        } else if (rule.mailType === 6) {
            const equipment = equipmentLookup[String(rule.typeId)]
            if (equipment) name = `${equipment.name} #${rule.typeId}`
        }
        return `${label} · ${name} × ${rule.count}`
    }

    const save = useMutation({
        mutationFn: ({ rule, values }: {
            rule: ScheduledMailRule | null
            values: RuleFormValues
        }) => rule
            ? apiPatch<ScheduledMailRule>(`/api/mail/schedules/${rule.id}`, toRequest(values))
            : apiPost<ScheduledMailRule>("/api/mail/schedules", toRequest(values)),
        onSuccess: () => {
            message.success(editingRule ? "定时邮件规则已保存" : "定时邮件规则已创建")
            setModalOpen(false)
            setEditingRule(null)
            queryClient.invalidateQueries({ queryKey: ["scheduledMailRules"] })
        },
        onError: (error: Error) => message.error(error.message),
    })
    const toggle = useMutation({
        mutationFn: (rule: ScheduledMailRule) => apiPatch<ScheduledMailRule>(
            `/api/mail/schedules/${rule.id}/enabled`,
            { enabled: !rule.enabled },
        ),
        onSuccess: () => queryClient.invalidateQueries({ queryKey: ["scheduledMailRules"] }),
        onError: (error: Error) => message.error(error.message),
    })
    const remove = useMutation({
        mutationFn: (ruleId: number) => apiDelete<{ ok: boolean }>(`/api/mail/schedules/${ruleId}`),
        onSuccess: () => {
            message.success("定时邮件规则已删除")
            queryClient.invalidateQueries({ queryKey: ["scheduledMailRules"] })
        },
        onError: (error: Error) => message.error(error.message),
    })

    const openCreate = () => {
        setEditingRule(null)
        form.setFieldsValue({
            enabled: true,
            targetType: "all",
            accountId: undefined,
            playerId: undefined,
            type: 1,
            type_id: undefined,
            number: 1,
            subject: "",
            description: "",
            expirationDays: 31,
            sendTime: dayjs().hour(12).minute(0).second(0),
        })
        setModalOpen(true)
    }

    const openEdit = (rule: ScheduledMailRule) => {
        setEditingRule(rule)
        form.setFieldsValue({
            enabled: rule.enabled,
            targetType: rule.targetType,
            accountId: rule.accountId ?? undefined,
            playerId: rule.playerId ?? undefined,
            type: rule.mailType,
            type_id: rule.typeId ?? undefined,
            number: rule.count,
            subject: rule.subject ?? "",
            description: rule.description ?? "",
            expirationDays: rule.expirationDays,
            sendTime: dayjs().hour(rule.sendHour).minute(rule.sendMinute).second(0),
        })
        setModalOpen(true)
    }

    const confirmDelete = (rule: ScheduledMailRule) => {
        Modal.confirm({
            title: `删除每日定时邮件规则 #${rule.id}？`,
            content: "删除后该规则将不再发送，已有的发送记录会一并清除。",
            okText: "删除",
            cancelText: "取消",
            okButtonProps: { danger: true },
            onOk: () => remove.mutateAsync(rule.id),
        })
    }

    return (
        <>
            <Card
                title="每日定时邮件"
                extra={(
                    <Button type="primary" icon={<Plus size={16} />} onClick={openCreate}>
                        新建规则
                    </Button>
                )}
                className="admin-mobile-list-card"
            >
                <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
                    按天在指定时刻自动发送邮件。与同页「定时资源补充」（余额自动补充）不同；本卡片用于每日邮件投放。
                </Typography.Paragraph>
                <Table<ScheduledMailRule>
                    rowKey="id"
                    size="small"
                    loading={rules.isLoading}
                    pagination={false}
                    dataSource={ruleList}
                    locale={{ emptyText: "暂无每日定时邮件规则" }}
                    scroll={{ x: "max-content" }}
                    tableLayout="fixed"
                    columns={[
                        { title: "目标", key: "target", render: (_: unknown, rule) => targetText(rule) },
                        { title: "附件", key: "attachment", render: (_: unknown, rule) => attachmentText(rule) },
                        {
                            title: "每天发送",
                            key: "sendTime",
                            width: 100,
                            render: (_: unknown, rule) => `${String(rule.sendHour).padStart(2, "0")}:${String(rule.sendMinute).padStart(2, "0")}`,
                        },
                        {
                            title: "启用",
                            key: "enabled",
                            width: 80,
                            render: (_: unknown, rule) => (
                                <Switch checked={rule.enabled} onChange={() => toggle.mutate(rule)} />
                            ),
                        },
                        {
                            title: "上次发送",
                            key: "lastDelivery",
                            render: (_: unknown, rule) => {
                                if (!rule.lastDelivery) return <Typography.Text type="secondary">尚未发送</Typography.Text>
                                const { sendDate, sent, failed, error } = rule.lastDelivery
                                return (
                                    <Space direction="vertical" size={0}>
                                        <span>{sendDate} · 成功 {sent}{failed > 0 ? ` / 失败 ${failed}` : ""}</span>
                                        {error && <Typography.Text type="danger">{error}</Typography.Text>}
                                    </Space>
                                )
                            },
                        },
                        {
                            title: "下次发送",
                            key: "nextSendAt",
                            render: (_: unknown, rule) => rule.nextSendAt
                                ? dayjs(rule.nextSendAt).format("YYYY-MM-DD HH:mm")
                                : "—",
                        },
                        {
                            title: "操作",
                            key: "actions",
                            render: (_: unknown, rule) => (
                                <Space>
                                    <Button size="small" onClick={() => openEdit(rule)}>编辑</Button>
                                    <Button
                                        size="small"
                                        danger
                                        aria-label="删除"
                                        title="删除"
                                        icon={<Trash2 size={14} />}
                                        onClick={() => confirmDelete(rule)}
                                    />
                                </Space>
                            ),
                        },
                    ]}
                />
            </Card>

            <Modal
                className="scheduled-resource-modal"
                open={modalOpen}
                title={editingRule ? "编辑每日定时邮件" : "新建每日定时邮件"}
                okText="保存"
                cancelText="取消"
                confirmLoading={save.isPending}
                onCancel={() => setModalOpen(false)}
                onOk={() => form.validateFields().then(values => save.mutate({ rule: editingRule, values }))}
                destroyOnClose
                width={720}
            >
                <Form form={form} layout="vertical" preserve={false}>
                    <div className="admin-form-section">
                        <div className="admin-form-section-title">发送目标</div>
                        <Form.Item name="targetType" label="目标范围" rules={[{ required: true }]}>
                            <Radio.Group optionType="button" buttonStyle="solid">
                                <Radio.Button value="all">全体存档</Radio.Button>
                                <Radio.Button value="account">指定账号</Radio.Button>
                                <Radio.Button value="player">指定存档</Radio.Button>
                            </Radio.Group>
                        </Form.Item>
                        {targetType === "account" && (
                            <Form.Item name="accountId" label="指定账号" rules={[{ required: true, message: "请选择账号" }]}>
                                <Select
                                    showSearch
                                    optionFilterProp="label"
                                    options={accounts.map(account => ({
                                        value: account.id,
                                        label: `账号 #${account.id}（${account.saveCount} 个存档${account.defaultPlayerName ? `，生效：${account.defaultPlayerName}` : ""}）`,
                                    }))}
                                    notFoundContent="暂无账号"
                                />
                            </Form.Item>
                        )}
                        {targetType === "player" && (
                            <Form.Item name="playerId" label="指定存档" rules={[{ required: true, message: "请选择存档" }]}>
                                <Select
                                    showSearch
                                    optionFilterProp="label"
                                    options={players.map(player => ({ value: player.id, label: `${player.name}（#${player.id}）` }))}
                                    notFoundContent="暂无存档"
                                />
                            </Form.Item>
                        )}
                    </div>

                    <MailContentFields form={form} />

                    <div className="admin-form-section">
                        <div className="admin-form-section-title">定时与有效期</div>
                        <div className="scheduled-resource-date-grid">
                            <Form.Item name="sendTime" label="每天发送时刻" rules={[{ required: true, message: "请选择发送时刻" }]}>
                                <TimePicker format="HH:mm" minuteStep={1} style={{ width: "100%" }} />
                            </Form.Item>
                            <Form.Item
                                name="expirationDays"
                                label="邮件有效期（天）"
                                rules={[
                                    { required: true, message: "请输入有效天数" },
                                    { type: "number", min: 1, max: 3650, message: "有效天数需在 1-3650 之间" },
                                ]}
                            >
                                <InputNumber min={1} max={3650} precision={0} style={{ width: "100%" }} />
                            </Form.Item>
                        </div>
                        <Form.Item name="enabled" label="启用" valuePropName="checked">
                            <Switch />
                        </Form.Item>
                        <Typography.Text type="secondary">
                            按游戏日历时区每天到点发送；服务当天到点后启动会补发一次，跨天不补发。
                        </Typography.Text>
                    </div>
                </Form>
            </Modal>
        </>
    )
}
