# 玩家账号中心（Player Portal）

## 范围与隔离边界

玩家账号中心是独立的玩家自助前端，用于绑定游戏存档、管理受信任设备、切换设备当前存档、消耗存档内的角色自选券自选兑换角色、一键跳过已拥有角色的全部未读角色剧情领取首通奖励、下载本人已绑定存档的 V2 备份快照，以及自助删除本人已绑定存档（删后大退重开游戏自动创建新存档）；不提供存档上传恢复/导入、管理端入口、邀请码或邮件发送功能。视觉样式对齐后台 `Starpoint CN` 白昼/黑夜双主题设计规范。

- 源码位于 `portal/`，使用根仓已提升的 React + Vite + TypeScript 构建，不新增 npm 依赖、不改动根 `workspaces`。
- 构建输出到 `web/portal/`（`base: "/portal/"`），与后台 `web/dist/` 完全分离。
- 前端只请求 `/api/portal/*`，携带 `credentials: "same-origin"` 与 `X-Portal-Request: 1`；源码与产物中不得出现 `/admin/`、`/api/server`、`/api/player`、`/api/mail`、`/api/dlc`、`adminApiToken`。
- 静态挂载由 `src/runtime/portal.ts` 负责：`web/portal` 目录不存在时 `registerPortalUi` 返回 `false`，根路径回退到 `/admin/` 重定向；目录存在但 `index.html` 或 `/portal/...` 入口资源缺失/非法时启动失败。
- 挂载成功时 `/`、`/portal`、`/portal/` 返回玩家门户 HTML，`/portal/assets/*` 提供静态资源；不拦截 `/api/*`、`/admin/*`、`/healthz` 或未知路径。后台仍由 `/admin` 与 `/admin/*` 提供。

## 数据库表（schema 版本 35）

| 表 | 用途 |
|---|---|
| `web_users` | 门户账号，保存用户名与密码哈希（bcrypt） |
| `web_user_sessions` | 门户登录会话，Cookie `wf_portal_session`（HttpOnly、SameSite=Lax） |
| `web_user_accounts` | 门户账号与游戏存档（`accounts`）的绑定关系、活跃设备 `active_device_id` 与备注 `label` |
| `web_user_devices` | 受信任设备绑定、真实 `bound_udid`、设备名称 `device_name` 与最后活跃时间 |
| `web_bind_codes` | 游戏内邮箱验证码挑战：目标、过期时间、尝试次数、冷却与使用状态 |
| `web_account_audit` | 门户绑定、解绑、切换、改名等操作审计 |
| `players_quest_best_parties` | 试炼（`section = 11`）、摇曳的迷宫（`section = 13`）、领主（`section = 2`）与降临（单人 `section = 7`、多人 `section = 8`）最快通关阵容快照，按 `mode`（`solo`/`multi`）区分单人多人；用于排行榜展示与一键抄作业；排除在 V2 存档导入导出外（`reason: "serverOperation"`），随玩家删档外键级联清理 |

上述表仅属于门户控制面，不参与 V2 存档导入/导出，也不在账号清理流程中被误删已绑定存档。

## `/api/portal/*` 接口

| 接口 | 用途 |
|---|---|
| `POST /auth/register` | 注册并登录（用户名 3-32 位字母/数字/`_`/`-`，密码 8-72 位） |
| `POST /auth/login` | 登录 |
| `POST /auth/logout` | 退出登录并失效当前会话 |
| `GET /auth/me` | 查询当前登录用户 |
| `GET /overview` | 查询账号摘要、游戏存档列表与受信任设备列表 |
| `POST /bind/request-code` | 以玩家 ID 请求验证码；`mode: "account"` 绑定已有存档，`mode: "device"` 添加新设备 |
| `POST /bind/confirm` | 提交 6 位邮箱验证码与可选备注/设备名，完成绑定 |
| `POST /devices/switch-account` | 切换设备当前生效存档 |
| `POST /devices/rename` | 修改设备名称 |
| `POST /devices/unbind` | 解绑受信任设备（不影响游戏存档） |
| `POST /accounts/rename-label` | 修改存档备注 |
| `POST /accounts/unbind` | 解除门户与存档的关联（游戏存档仍保留在服务器） |
| `POST /accounts/delete` | 输入当前门户密码永久删除本人已绑定存档（级联清理游戏存档与 `device_bindings`，保留受信任设备记录，重开游戏自动建新档） |
| `POST /accounts/skip-character-stories` | 跳过本人已绑定存档内**已拥有角色**的全部未读角色剧情（`category = 3`），一次性领取首通奖励并同步任务/称号进度（幂等，共斗房中 `409`） |
| `GET /accounts/:gameAccountId/save` | 下载本人已绑定存档对应玩家的 V2 备份快照（附件 JSON，`Cache-Control: no-store`，上限 64 MiB；不包含账号/会话/设备绑定/门户控制面表与进行中关卡数据；审计 `download_save`） |
| `GET /accounts/:gameAccountId/selector-exchange` | 查询本人已绑定存档内角色自选券余量与全卡池可选角色目录（含称号、星级、属性、限定及是否已拥有标记） |
| `POST /accounts/redeem-selector-ticket` | 消耗本人已绑定存档内 1 张角色自选券（`999002`/`999010`/`999009`/`990007`）兑换指定卡池角色（单事务原子扣券发奖，共斗房中 `409`） |
| `GET /leaderboards` | 查询试炼、领主（单人/多人）、降临（单人/多人）与摇曳的迷宫榜单目录及上榜/快照计数；领主与降临只列出存在完整阵容快照的关卡 |
| `GET /leaderboards/:section/:questId?mode=solo\|multi` | 查询指定关卡排行榜（按耗时升序、分数降序；领主与降临仅展示有完整快照的记录，并按 `mode` 区分单人多人） |
| `POST /leaderboards/copy-party` | 一键抄作业（请求体带 `mode`）：校验目标存档归属、非共斗房与编队槽位范围，跳过未拥有/重复/魂珠不足项置空写入 `players_parties`，并返回缺项明细（审计 `copy_leaderboard_party`） |

非 GET 请求要求 `X-Portal-Request: 1`，存在 `Origin` 时校验同源。错误统一返回 `{ error, code }`；常见状态码：`400` 验证码过期或无效，`401` 未登录/会话失效，`404` 玩家不存在，`409` 目标已在共斗房间或绑定冲突，`429` 发送冷却/尝试次数超限。

## 绑定与切换语义

- 绑定查号优先匹配 9 位 `sessions.token`（`type = 2`），未命中再回退匹配 `accounts.id`（兼容 `/load` 下发的 `user_info.viewer_id`），且一律需通过游戏内邮箱验证码校验（`reason_id = 999998`，象征性 `1` 玛纳 + `::item::`）。邮件过期时间使用虚拟时钟，验证码有效期（10 分钟）与冷却使用真实时钟；错 5 次锁定；同一目标 60 秒冷却、每小时 5 次，单门户用户每小时 10 次。
- **自动顶号**：同一门户账号下的另一台已绑定受信任设备冷启动调用 `/tool/signup` 时，服务端自动将 `active_device_id` 与 `takeover_udid` 切至新设备并推进经济幂等世代；旧设备若未关闭继续请求，由 `installTakeoverUdidGuard` 返回 `result_code: 516`。未绑定门户的老玩家流程零变化，非受信设备调用已绑定账号 `/tool/signup` 返回 `403`。
- **共斗护栏**：`POST /devices/switch-account` 与跨设备 `/tool/signup` 自动顶号遇到源/目标存档处于活跃共斗房间时返回 `409`（`ACTIVE_MULTI_ROOM`），前端禁用切换按钮并提示。
- **切号生效与 `516` 兜底**：设备切换成功后需大退并重开游戏客户端重新走 `/tool/signup` → `/load`；若客户端未重启携带旧 `viewer_id` 直接请求 `/load`，且 `device_bindings` 已指向其他账号，服务端返回 `result_code: 516`。
- **防误删保护**：旧 `/take_over/*` 流程拒绝迁移或删除已被门户绑定的源/目标账号；`account-cleanup` 自动清理跳过已绑定门户的账号。
- **解绑与自助删档语义**：解绑设备/存档仅移除门户关联并清除对应 `takeover_udid`（若有），不会删除游戏存档本身。`POST /accounts/delete` 仅允许删除当前门户账号已绑定的存档，需验证当前门户登录密码（走 `PORTAL_AUTH` 限速）且不在活跃共斗房间中（否则 `409`）；事务内先写 `account_cleanup_audit`（`reason = 'portal_self_delete'`）和 `web_account_audit`（`action = 'delete_account'`），再级联删除账号/存档/`device_bindings`，保留 `web_user_devices` 以便重开游戏自动建新档后复用设备。
- **一键跳过角色剧情语义**：`POST /accounts/skip-character-stories` 仅处理当前已持有角色名下 `category = 3` 且 `finished !== true` 的纯剧情关（不碰未拥有角色、主线/活动或紫色卡池试读）；事务内一次性汇总发放首通奖励并调用 `settleCharacterStoryFactMissions`、`reconcileActiveMissionFacts` 与 `publishCharacterGrowthOwnerStateBestEffort`，审计记录 `action = 'skip_character_stories'`。重复点击幂等返回 `skippedCount: 0`；操作完成后需大退重开游戏客户端刷新显示。
- **存档备份下载语义**：`GET /accounts/:gameAccountId/save` 仅允许下载当前门户用户已绑定存档对应玩家的 V2 快照（`starpoint-cn-save`、`formatVersion = 2`），复用 `exportPlayerSaveV2Sync` 与 `serializePlayerSaveDownload`，响应为附件 JSON（`Content-Disposition: attachment`、`Cache-Control: no-store`），超过 64 MiB 返回 `413`；快照不导出 `accounts`、`sessions`、`device_bindings`、`players_active_quests` 及 `web_*` 等控制面数据，也不包含进行中的关卡状态；下载不修改存档数据，门户不提供上传恢复，恢复仍走管理端；每次成功下载写入 `web_account_audit`（`action = 'download_save'`，`detail` 记录 `playerId` 与字节数）。
- **自选券兑换角色语义**：`GET /accounts/:gameAccountId/selector-exchange` 与 `POST /accounts/redeem-selector-ticket` 仅允许消耗存档内持有的角色自选券白名单（`999002` 特别角色自选券、`999010` 新手限定角色自选券、`999009` 【赠礼】角色交换券、`990007` 新手冲刺自选券），兑换范围锁定为 `gacha_pool.json` 全部卡池角色（含常驻与周年/季节/联动限定，天然排除协助 NPC）。兑换在单 SQLite 事务内复用 `withDeferredInventoryBatchContextWithinTransactionSync` 与 `RewardGrant` 原子扣券并发放角色（重复角色自动走游戏原生突破/补偿与溢出邮箱规则），同步调用 `reconcileActiveMissionFacts` 与 `publishCharacterGrowthOwnerStateBestEffort`，写入 `web_account_audit`（`action = 'redeem_selector_ticket'`）并推进经济幂等世代；存档处于活跃共斗房时返回 `409`，兑换完成后需大退重开游戏客户端生效。

## 干净重建与部署

`npm run build:server` 会依次执行后台构建（校验 `web/dist/index.html`）、门户构建（校验 `web/portal/index.html`）、服务端 TypeScript 编译与产物校验。`web/dist` 与 `web/portal` 均为本地构建产物（已在 `.gitignore` 中忽略），因此从源码重新部署只需：

```bash
npm ci
npm run build:server
```

随后重启服务端进程即可。无需单独安装门户依赖；若只需单独调试门户可使用 `npm run build:portal`。

## 上线前真机验证清单

- [ ] 手机与桌面浏览器打开 `/` 与 `/portal/`，登录/注册表单校验与错误提示正常，移动端布局无横向滚动。
- [ ] 绑定已有存档：输入 9 位好友码或游戏内玩家 ID，游戏内邮箱收到 6 位验证码（验证 `reason_id = 999998` 正文渲染与 `1` 玛纳附件），确认后概览出现该存档且备注可编辑。
- [ ] 添加新设备：新设备完成验证码确认后出现在受信任设备列表，原临时存档未被删除，设备名可编辑。
- [ ] 自动顶号：双设备（iOS `1.8.4` / Android `1.8.1`）绑定同一存档后，设备 B 重开游戏自动顶号并确认 `udid` 稳定，旧设备 A 发请求返回 `516` 并观察客户端回标题表现。
- [ ] 切换存档：设备当前存档显示更新，提示“大退重开游戏客户端生效”，重启客户端后加载目标存档；未重启直接调 `/load` 收到 `516`。
- [ ] 共斗房间中切换存档与跨设备自动顶号均被 `409` 拒绝，前端给出明确提示且不破坏进行中房间。
- [ ] 解绑设备/存档后游戏存档仍在服务器，可重新绑定；未登录访问概览返回 `401` 并回到登录页。
- [ ] 已绑定存档的卡片出现“下载存档”按钮，点击后下载 `save_<存档编号>_<玩家ID>_<时间>.json` 附件，内容为可导入的 V2 快照；未绑定/非本人访问接口返回对应 `404`/`403`，下载不改变存档且不包含账号/会话/门户数据。
- [ ] 管理员访问 `/admin/` 正常且玩家 Cookie 无法访问 `/api/server/*`；构建产物中无管理端路径/接口引用。
