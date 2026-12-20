import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { generateDataHeaders, generateViewerId } from "../../utils";
import { deleteAccountSessionsOfTypeSync, deleteDeviceBindingSync, getAccountSessionsOfTypeSync, getDeviceBindingSync, insertDeviceBindingSync, insertSessionWithToken } from "../../data/domains/session"
import { getAccountSync, insertAccountSync, updateAccountSync } from "../../data/domains/account"
import { insertDefaultPlayerSync } from "../../data/domains/player"
import { SessionType } from "../../data/types";
import { saveAccountDefaultPlayer, resolvePlayerIdSync } from "../../data/activeAccount";
import { createRateLimiter, enforceRateLimit, rateLimitRule } from "../../lib/rate-limit";
import { bumpEconomyGenerationForPlayer } from "../../lib/economy-response-cache";
import { getAccountIdentityProvider } from "../../lib/account-identity-provider";
import { isGiftCodeEnabledSync } from "../../lib/gift-code/capability";
import { getRealNow, getRealNowMs } from "../../runtime/time/game-time";
import { getDb } from "../../data/db";
import { getWebBoundAccountInfoSync, getWebUserDeviceSync, insertWebAccountAuditSync, updateWebUserAccountActiveDeviceSync, updateWebUserDeviceSeenAndUdidSync } from "../../data/domains/portal";
import { normalizeRealUdid } from "../../lib/portal/auth";
import { isAccountInActiveMultiRoom } from "../../lib/portal/service";

interface CnSignupBody {
    device_id: number;
    channelNo: string;
    media?: string;
    androidId?: string;
    oaid?: string;
    mac?: string;
    terminInfo?: string;
    osVer?: string;
    storage_directory_path?: string;
    first_viewer_id?: number;
    advertise_id?: string;
}

interface GetHeaderResponseBody {
    viewer_id: number
}

const routes = async (fastify: FastifyInstance) => {
    const identityProvider = getAccountIdentityProvider()
    fastify.post("/get_header_response", (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as GetHeaderResponseBody;
        reply.header("content-type", "application/x-msgpack");
        reply.status(200).send({
            "data_headers": generateDataHeaders({
                viewer_id: body.viewer_id
            }),
            "data": []
        });
    });

    fastify.post("/check_enable_gift", async (_request, reply) => {
        reply.header("content-type", "application/x-msgpack");
        reply.status(200).send({
            data_headers: generateDataHeaders(),
            data: { enable_gift: isGiftCodeEnabledSync() },
        });
    });

    fastify.post("/auth", async (_request: FastifyRequest, reply: FastifyReply) => {
        reply.header("content-type", "application/x-msgpack");
        reply.status(200).send({
            data_headers: generateDataHeaders(),
            data: {}
        });
    });

    const signupRateLimiter = createRateLimiter(rateLimitRule("SIGNUP", 10))
    fastify.post("/signup", {
        preHandler: (request, reply) => enforceRateLimit(request, reply, signupRateLimiter),
    }, async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as CnSignupBody;
        const realUdid = normalizeRealUdid(request.headers["udid"]);
        const udid = realUdid ?? "unknown";
        const shortUdid = 0;
        const deviceId = body.device_id

        let accountId: number;
        let newAccount = true;
        let viewerId: number | undefined;   // set when reusing existing session

        if (!deviceId) {
            return reply.status(400).send({ error: "Missing device_id" })
        }

        // Device binding: each device gets its own account
        const binding = getDeviceBindingSync(deviceId)

        if (binding) {
            // Known device — verify account still exists
            const accountExists = getAccountSync(binding.account_id)
            if (accountExists) {
                accountId = binding.account_id
                newAccount = false
                const bound = getWebBoundAccountInfoSync(accountId)
                if (bound) {
                    const webDevice = getWebUserDeviceSync(deviceId)
                    if (!webDevice || webDevice.web_user_id !== bound.webUserId) {
                        insertWebAccountAuditSync({
                            webUserId: bound.webUserId,
                            gameAccountId: accountId,
                            deviceId,
                            action: "denied_untrusted_device",
                            detail: "device is not in web_user_devices",
                            createdAt: getRealNow().toISOString(),
                        })
                        return reply.status(403).send({ error: "Untrusted device for this account" })
                    }
                    if (bound.activeDeviceId !== null
                        && bound.activeDeviceId !== deviceId
                        && isAccountInActiveMultiRoom(accountId)) {
                        insertWebAccountAuditSync({
                            webUserId: bound.webUserId,
                            gameAccountId: accountId,
                            deviceId,
                            action: "denied_coop_active",
                            detail: `active_device_id=${bound.activeDeviceId}`,
                            createdAt: getRealNow().toISOString(),
                        })
                        return reply.status(409).send({ error: "Account is currently in an active multiplayer room" })
                    }
                    const nowIso = getRealNow().toISOString()
                    getDb().transaction(() => {
                        updateWebUserAccountActiveDeviceSync(bound.webUserId, accountId, deviceId)
                        updateWebUserDeviceSeenAndUdidSync(bound.webUserId, deviceId, nowIso, realUdid)
                        if (realUdid !== null) {
                            getDb().prepare(`UPDATE accounts SET takeover_udid = ? WHERE id = ?`)
                                .run(realUdid, accountId)
                        }
                        getDb().prepare(`UPDATE device_bindings SET last_seen = ? WHERE device_id = ?`)
                            .run(nowIso, deviceId)
                        getDb().prepare(`UPDATE accounts SET last_login_time = ? WHERE id = ?`)
                            .run(nowIso, accountId)
                        if (bound.activeDeviceId !== deviceId) {
                            insertWebAccountAuditSync({
                                webUserId: bound.webUserId,
                                gameAccountId: accountId,
                                deviceId,
                                action: "auto_kick",
                                detail: `from=${bound.activeDeviceId ?? "none"};to=${deviceId}`,
                                createdAt: nowIso,
                            })
                        }
                    })()
                } else {
                    updateAccountSync({ id: accountId, lastLoginTime: getRealNow() })
                }
                // Clean all old sessions for this account, reuse first token
                const sessions = getAccountSessionsOfTypeSync(accountId, SessionType.VIEWER)
                if (sessions.length > 0) {
                    viewerId = parseInt(sessions[0].token)
                    deleteAccountSessionsOfTypeSync(accountId, SessionType.VIEWER)
                }
            } else {
                // Account was deleted — clean up stale binding and create new account
                deleteDeviceBindingSync(deviceId)
                const identity = identityProvider.resolveCnSignup({ appId: "wf_cn" })
                const account = insertAccountSync({
                    appId: "wf_cn", ...identity, status: "normal"
                })
                accountId = account.id
                const player = insertDefaultPlayerSync(accountId)
                saveAccountDefaultPlayer(accountId, player.id)
                insertDeviceBindingSync(deviceId, accountId)
            }
        } else {
            // New device → create account
            const identity = identityProvider.resolveCnSignup({ appId: "wf_cn" })
            const account = insertAccountSync({
                appId: "wf_cn", ...identity, status: "normal"
            })
            accountId = account.id
            const player = insertDefaultPlayerSync(accountId)
            saveAccountDefaultPlayer(accountId, player.id)
            insertDeviceBindingSync(deviceId, accountId)
        }

        if (!viewerId) {
            viewerId = generateViewerId()
        }
        await insertSessionWithToken({
            token: String(viewerId),
            accountId: accountId,
            type: SessionType.VIEWER,
            expires: new Date(getRealNowMs() + 365 * 24 * 60 * 60 * 1000)
        });

        // 新登录会话：推进经济幂等世代——客户端 api_count 回标题归零，重登后
        // 同计数请求不得回放旧会话响应（跨会话误回放=静默跳过业务执行）
        const signupPlayerId = resolvePlayerIdSync(accountId)
        if (signupPlayerId !== null) {
            bumpEconomyGenerationForPlayer(signupPlayerId)
        }

        reply.header("content-type", "application/x-msgpack");
        reply.status(200).send({
            data_headers: generateDataHeaders({
                viewer_id: viewerId,
                short_udid: shortUdid,
                udid: udid,
            }),
            data: {
                newAccount: newAccount ? 1 : 0,
                roleName: `Player${accountId}`,
                accountName: `Player${accountId}`,
                sign: "dummy_sign",
                createDate: getRealNow().toISOString(),
                serverName: "StarPoint CN",
                serverId: 1,
            }
        });
    });
};

export default routes;
