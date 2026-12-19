import { ReactNode, useMemo } from "react"
import { Form, Input, InputNumber, Radio, Select, Space, Typography } from "antd"
import type { FormInstance } from "antd"
import { useQuery } from "@tanstack/react-query"

import { apiGet } from "../api/client"
import { getMailAttachmentRule } from "../lib/mailRules"

const { TextArea } = Input
const { Text } = Typography

// 新后台只暴露常用且客户端领取校验稳定的附件类型。
export const MAIL_TYPES = [
    { value: 1, label: "道具", needsId: true },
    { value: 3, label: "付费星导石" },
    { value: 4, label: "免费星导石" },
    { value: 5, label: "角色", needsId: true, singleOnly: true },
    { value: 6, label: "装备", needsId: true, singleOnly: true },
    { value: 7, label: "星之碎片" },
    { value: 8, label: "玛纳" },
    { value: 9, label: "经验值" },
    { value: 10, label: "羁绊之证" },
]

export const TYPE_LABEL: Record<number, string> = Object.fromEntries(
    MAIL_TYPES.map(t => [t.value, t.label]),
)

export function requiresTypeId(type: number | undefined): boolean {
    return !!MAIL_TYPES.find(t => t.value === type)?.needsId
}

interface CharacterLookupRow { name: string; title: string; rarity: string; element: string }
interface EquipmentLookupRow { name: string; rarity: string; category: string }
type ItemLookup = Record<string, string>
type CharacterLookup = Record<string, CharacterLookupRow>
type EquipmentLookup = Record<string, EquipmentLookupRow>
type AttachmentLookup = ItemLookup | CharacterLookup | EquipmentLookup

interface AttachmentOption {
    value: number
    label: ReactNode
    searchText: string
    titleText: string
}

function norm(value: unknown): string {
    return String(value ?? "").normalize("NFKC").trim().toLowerCase()
}

function lookupEndpoint(type: number | undefined): string | null {
    if (type === 1) return "/api/lookup/items"
    if (type === 5) return "/api/lookup/characters"
    if (type === 6) return "/api/lookup/equipment"
    return null
}

export function attachmentTitle(
    type: number | undefined,
    id: number | null | undefined,
    lookup: AttachmentLookup | undefined,
): string {
    if (id == null || !lookup) return id == null ? "" : `#${id}`
    const row = lookup[String(id)]
    if (!row) return `#${id}`
    if (type === 1 && typeof row === "string") return `${row} #${id}`
    if (type === 5 && typeof row !== "string") {
        const character = row as CharacterLookupRow
        return `${character.name}${character.title ? ` · ${character.title}` : ""} #${id}`
    }
    if (type === 6 && typeof row !== "string") return `${(row as EquipmentLookupRow).name} #${id}`
    return `#${id}`
}

function buildAttachmentOptions(type: number | undefined, lookup: AttachmentLookup | undefined): AttachmentOption[] {
    if (!type || !lookup) return []
    return Object.entries(lookup)
        .map(([rawId, row]): AttachmentOption | null => {
            const id = Number(rawId)
            if (type === 1 && typeof row === "string") {
                const titleText = `${row} #${id}`
                return {
                    value: id,
                    titleText,
                    searchText: norm(`${id} ${row}`),
                    label: (
                        <Space direction="vertical" size={0}>
                            <Text>{row}</Text>
                            <Text type="secondary">#{id}</Text>
                        </Space>
                    ),
                }
            }
            if (type === 5 && typeof row !== "string") {
                const character = row as CharacterLookupRow
                const titleText = `${character.name}${character.title ? ` · ${character.title}` : ""} #${id}`
                return {
                    value: id,
                    titleText,
                    searchText: norm(`${id} ${character.name} ${character.title} ${character.rarity} ${character.element}`),
                    label: (
                        <Space direction="vertical" size={0}>
                            <Text>{character.name}</Text>
                            <Text type="secondary">#{id} · {character.title || "无称号"} · {character.rarity} · {character.element}</Text>
                        </Space>
                    ),
                }
            }
            if (type === 6 && typeof row !== "string") {
                const equipment = row as EquipmentLookupRow
                const titleText = `${equipment.name} #${id}`
                return {
                    value: id,
                    titleText,
                    searchText: norm(`${id} ${equipment.name} ${equipment.rarity} ${equipment.category}`),
                    label: (
                        <Space direction="vertical" size={0}>
                            <Text>{equipment.name}</Text>
                            <Text type="secondary">#{id} · {equipment.rarity} · {equipment.category}</Text>
                        </Space>
                    ),
                }
            }
            return null
        })
        .filter((option): option is AttachmentOption => option !== null)
        .sort((a, b) => a.value - b.value)
}

function filterAttachmentOption(input: string, option?: AttachmentOption): boolean {
    if (!option) return false
    const query = norm(input)
    if (!query) return true
    if (/^[0-9]+$/.test(query)) return String(option.value) === query
    return option.searchText.includes(query)
}

export function useMailAttachmentFields(form: FormInstance) {
    const type = Form.useWatch("type", form)
    const typeId = Form.useWatch("type_id", form)
    const number = Form.useWatch("number", form)
    const needsId = requiresTypeId(type)
    const attachmentEndpoint = lookupEndpoint(type)

    const { data: attachmentLookup, isLoading: attachmentLoading, isError: attachmentError } = useQuery({
        queryKey: ["mailAttachmentLookup", type],
        queryFn: () => apiGet<AttachmentLookup>(attachmentEndpoint!),
        enabled: needsId && !!attachmentEndpoint,
        staleTime: Infinity,
    })
    const { data: itemMaxCounts } = useQuery({
        queryKey: ["itemMaxCounts"],
        queryFn: () => apiGet<Record<string, number>>("/api/lookup/item-max-counts"),
        enabled: type === 1,
        staleTime: Infinity,
    })
    const quantityRule = getMailAttachmentRule(type, typeId, itemMaxCounts?.[String(typeId)])
    const attachmentOptions = useMemo(
        () => buildAttachmentOptions(type, attachmentLookup),
        [type, attachmentLookup],
    )
    const attachmentName = attachmentTitle(type, typeId, attachmentLookup)
    const attachmentSummary = type == null
        ? null
        : requiresTypeId(type)
            ? `${TYPE_LABEL[type] ?? type} · ${attachmentName || "未选对象"} × ${number ?? 1}`
            : `${TYPE_LABEL[type] ?? type} × ${number ?? 1}`

    return {
        type,
        typeId,
        number,
        needsId,
        attachmentLookup,
        attachmentLoading,
        attachmentError,
        quantityRule,
        attachmentOptions,
        attachmentName,
        attachmentSummary,
        filterAttachmentOption,
    }
}

export function MailContentFields({ form }: { form: FormInstance }) {
    const {
        type,
        needsId,
        attachmentLoading,
        attachmentError,
        quantityRule,
        attachmentOptions,
        filterAttachmentOption,
    } = useMailAttachmentFields(form)

    return (
        <>
            <div className="admin-form-section">
                <div className="admin-form-section-title">附件</div>
                <Form.Item name="type" rules={[{ required: true, message: "请选择附件类型" }]}>
                    <Radio.Group
                        className="admin-mail-type-group"
                        optionType="button"
                        buttonStyle="solid"
                        onChange={(event) => {
                            const nextRule = getMailAttachmentRule(event.target.value, null)
                            form.setFieldsValue({
                                type_id: undefined,
                                number: nextRule.max === 1 ? 1 : 1,
                            })
                            form.setFields([
                                { name: "type_id", errors: [] },
                                { name: "number", errors: [] },
                            ])
                        }}
                    >
                        {MAIL_TYPES.map(t => (
                            <Radio.Button key={t.value} value={t.value} className="admin-mail-type-option">
                                {t.label}
                            </Radio.Button>
                        ))}
                    </Radio.Group>
                </Form.Item>

                <div className="mail-inline-row mail-attach-row">
                    <Form.Item
                        name="type_id"
                        rules={[
                            {
                                validator: async (_, value) => {
                                    if (needsId && attachmentError) throw new Error("附件索引加载失败，无法发送")
                                    if (needsId && value == null) throw new Error("请选择附件")
                                },
                            },
                        ]}
                        style={{ flex: "1 1 auto", marginBottom: 0 }}
                    >
                        <Select
                            showSearch
                            allowClear
                            placeholder={needsId ? `搜索${TYPE_LABEL[type] ?? ""}名称或 ID…` : "该类型无需选择对象"}
                            loading={attachmentLoading}
                            disabled={!needsId || attachmentError}
                            options={attachmentOptions}
                            filterOption={filterAttachmentOption}
                            optionLabelProp="titleText"
                            notFoundContent={attachmentLoading ? "正在加载附件索引" : "没有匹配附件"}
                            onChange={(nextTypeId) => {
                                const nextRule = getMailAttachmentRule(type, nextTypeId)
                                const currentNumber = form.getFieldValue("number") ?? 1
                                form.setFieldValue("number", Math.min(currentNumber, nextRule.max))
                                form.setFields([{ name: "type_id", errors: [] }])
                            }}
                        />
                    </Form.Item>
                    <div className="mail-fixed-group">
                        <span className="mail-inlbl">数量:</span>
                        <Form.Item name="number" style={{ marginBottom: 0, width: 96 }}>
                            <InputNumber
                                min={quantityRule.min}
                                max={quantityRule.max}
                                disabled={quantityRule.max === 1}
                            />
                        </Form.Item>
                    </div>
                </div>
            </div>

            <div className="admin-form-section">
                <div className="admin-form-section-title">正文</div>
                <div className="mail-inline-row mail-title-row">
                    <Form.Item name="subject" style={{ flex: "1 1 auto", minWidth: 0, marginBottom: 0 }}>
                        <Input maxLength={64} showCount placeholder="默认标题(留空使用游戏默认)" />
                    </Form.Item>
                </div>
                <Form.Item name="description" style={{ marginBottom: 0, marginTop: 8 }}>
                    <TextArea rows={3} maxLength={512} placeholder="默认内容(留空使用游戏默认)" />
                </Form.Item>
            </div>
        </>
    )
}
