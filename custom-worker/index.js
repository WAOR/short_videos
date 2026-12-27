/**
 * 薄壳路由入口（零上游冲突包装器）：
 * - 上游 api/douyin-cloudflare workers/workers.js 保持 100% 原版不改，Sync fork 零冲突；
 * - 命中 X（推特）域名（x.com / twitter.com / t.co 等）→ 交由 ./x-parser.js 解析；
 * - 其余请求（抖音等）→ 原封不动透传给上游 douyinWorker.fetch(request, env, ctx)。
 */

import douyinWorker from "../api/douyin-cloudflare workers/workers.js";
import {extractFirstUrl, isTwitterUrl, parseTwitterShareText} from "./x-parser.js";

const CORS_HEADERS = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "Content-Type",
    "cache-control": "no-cache, no-store, must-revalidate",
    "content-type": "application/json; charset=utf-8",
};

export default {
    async fetch(request, env, ctx) {
        if (request.method === "OPTIONS") {
            return new Response(null, {status: 204, headers: CORS_HEADERS});
        }

        try {
            // 使用 clone() 探测输入链接，确保 POST 请求体完好保留给下游 douyinWorker
            const input = await peekInputUrl(request.clone());
            const shareUrl = extractFirstUrl(input);

            if (shareUrl && isTwitterUrl(shareUrl)) {
                const parsed = await parseTwitterShareText(input);

                // 若 t.co 短链展开后实际指向抖音等非 X 域名，交回上游 douyinWorker 处理
                if (parsed && parsed.redirectedNonTwitter && parsed.resolvedUrl) {
                    const reqUrl = new URL(request.url);
                    reqUrl.searchParams.set("url", parsed.resolvedUrl);
                    return douyinWorker.fetch(new Request(reqUrl.toString(), {method: "GET"}), env, ctx);
                }

                return new Response(JSON.stringify(parsed), {
                    status: parsed.code >= 500 ? 500 : 200,
                    headers: CORS_HEADERS,
                });
            }

            return douyinWorker.fetch(request, env, ctx);
        } catch (error) {
            const msg = error instanceof Error && error.message ? error.message : String(error || "unknown");
            return new Response(
                JSON.stringify({code: 500, msg: `服务异常：${msg}`, data: []}),
                {status: 500, headers: CORS_HEADERS}
            );
        }
    },
};

async function peekInputUrl(request) {
    const url = new URL(request.url);
    const fromQuery = url.searchParams.get("url");
    if (fromQuery && fromQuery.trim()) {
        return fromQuery.trim();
    }

    if (request.method === "POST") {
        const contentType = request.headers.get("content-type") || "";

        if (contentType.includes("application/json")) {
            const body = await request.json().catch(() => null);
            if (body && typeof body.url === "string" && body.url.trim()) {
                return body.url.trim();
            }
        }

        if (
            contentType.includes("application/x-www-form-urlencoded") ||
            contentType.includes("multipart/form-data")
        ) {
            const form = await request.formData().catch(() => null);
            const value = form?.get("url");
            if (typeof value === "string" && value.trim()) {
                return value.trim();
            }
        }

        if (contentType.startsWith("text/plain")) {
            const text = (await request.text().catch(() => "")).trim();
            if (text) {
                return text;
            }
        }
    }

    return "";
}
