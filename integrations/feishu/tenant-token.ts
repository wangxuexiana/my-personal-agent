import { addAbortListener } from "node:events";

const endpoint = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal";

// 每个应用实例单独缓存。飞书自建应用用自己的凭证重新申请，不使用用户的 refresh_token。
export function createTenantTokens(appId: string, appSecret: string) {
  let cached: { token: string; refreshAt: number } | undefined;
  let refreshing: Promise<string> | undefined;

  async function issue() {
    const start = Date.now();
    const response = await fetch(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("飞书应用认证失败，HTTP " + response.status);
    const result = await response.json().catch(() => null);
    if (typeof result?.code !== "number") throw new Error("飞书应用认证响应无效。");
    if (result.code !== 0) throw new Error("飞书应用认证失败，错误码 " + result.code);
    const { tenant_access_token: token, expire } = result;
    if (typeof token !== "string" || !token.trim() || !Number.isFinite(expire) || expire <= 0) {
      throw new Error("飞书未返回有效的应用凭证或有效期。");
    }
    // 正常提前 5 分钟更新，短期凭证最多提前有效期的 10%。
    const lead = Math.min(300, expire / 10);
    cached = { token, refreshAt: start + (expire - lead) * 1000 };
    return token;
  }

  async function getToken(signal: AbortSignal) {
    signal.throwIfAborted();
    if (cached && Date.now() < cached.refreshAt) return cached.token;
    refreshing ??= issue().finally(() => { refreshing = undefined; });

    // 取消一个工具调用只停止它自己的等待，其他调用仍可拿到同一次认证的结果。
    const cancelled = Promise.withResolvers<never>();
    const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
    try {
      return await Promise.race([refreshing, cancelled.promise]);
    } finally {
      listener[Symbol.dispose]();
    }
  }

  function invalidate(token: string) {
    // 迟到的失败响应不能清除其他请求刚换到的新凭证。
    if (cached?.token === token) cached = undefined;
  }
  return { getToken, invalidate };
}
