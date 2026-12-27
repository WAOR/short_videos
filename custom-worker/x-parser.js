/**
 * X (Twitter) 免 Cookie 解析模块（双通道互备：api.fxtwitter.com 主通道 + 官方 api.x.com GraphQL 游客兜底）
 * 输出结构严格对齐 api/douyin-cloudflare workers/workers.js 的统一 JSON 3.0 契约，
 * 以便 dy-parser / wx-dy-parser 网关与全部三套 iOS 快捷指令零改动无缝兼容。
 */

const BROWSER_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const FX_UA = "ShortVideosWorker/1.0 (+https://github.com/WAOR/short_videos)";

const X_WEB_BEARER =
    "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

const X_GQL_TWEET_ENDPOINT =
    "https://api.x.com/graphql/0hWvDhmW8YQ-S_ib3azIrw/TweetResultByRestId";

const X_GQL_FEATURES = JSON.stringify({
    creator_subscriptions_tweet_preview_api_enabled: true,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    articles_preview_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    tweet_awards_web_tipping_enabled: false,
    creator_subscriptions_quote_tweet_preview_api_enabled: false,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    rweb_video_timestamps_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: true,
    responsive_web_enhance_cards_enabled: false,
    responsive_web_graphql_exclude_directive_enabled: true,
    verified_phone_label_enabled: false,
    responsive_web_graphql_skip_user_profile_image_enabled: false,
    responsive_web_graphql_timeline_navigation_enabled: true,
    tweetypie_unmention_optimization_enabled: true,
    rweb_tipjar_consumption_enabled: true,
    responsive_web_media_download_video_enabled: false,
});

const X_ROOT_DOMAINS = [
    "x.com",
    "twitter.com",
    "t.co",
    "fxtwitter.com",
    "vxtwitter.com",
    "fixupx.com",
    "fixvx.com",
    "twittpr.com",
];

// Isolate 内缓存游客 guest_token（30 分钟有效，遇 401/403/429 自动刷新一次）
let cachedGuestToken = "";
let cachedGuestTokenAt = 0;
const GUEST_TOKEN_TTL_MS = 30 * 60 * 1000;

export function extractFirstUrl(text) {
    if (typeof text !== "string" || !text.trim()) {
        return null;
    }
    const match = text.match(
        /\bhttps?:\/\/(?:www\.|[-a-zA-Z0-9.@:%_+~#=]{1,256}\.[a-zA-Z0-9()]{1,6})\b(?:[-a-zA-Z0-9()@:%_+.~#?&/=]*)?/i
    );
    return match ? match[0].replace(/['"，。；,.;)\]]+$/, "") : null;
}

export function getHost(url) {
    try {
        return new URL(url).hostname.toLowerCase();
    } catch {
        return "";
    }
}

export function isTwitterHost(hostname) {
    if (!hostname) {
        return false;
    }
    const lower = hostname.toLowerCase();
    return X_ROOT_DOMAINS.some((root) => lower === root || lower.endsWith(`.${root}`));
}

export function isTwitterUrl(url) {
    return isTwitterHost(getHost(url));
}

export async function parseTwitterShareText(text) {
    const shareUrl = extractFirstUrl(text);
    if (!shareUrl) {
        return output(400, "未在文本中识别到有效链接");
    }

    let resolvedUrl = shareUrl;
    if (getHost(resolvedUrl) === "t.co") {
        const expanded = await expandShortUrl(resolvedUrl, 5);
        if (!expanded) {
            return output(400, "无法展开 t.co 短链");
        }
        resolvedUrl = expanded;
    }

    const finalHost = getHost(resolvedUrl);
    if (!isTwitterHost(finalHost)) {
        return {
            redirectedNonTwitter: true,
            resolvedUrl,
            response: output(400, "该链接不是 X（推特）推文链接"),
        };
    }

    const parsedRef = extractTweetRef(resolvedUrl);
    if (!parsedRef) {
        return output(400, "无法从链接中提取推文 ID，请复制包含 /status/ 的推文分享链接");
    }

    const {tweetId, mediaType: requestedType, mediaIndex: requestedIndex} = parsedRef;
    const errors = [];

    // 主通道：api.fxtwitter.com（维护方跟进 X 协议变化，含受限/敏感推文凭据池）
    const fxResult = await fetchViaFxTwitter(tweetId);
    if (fxResult.ok) {
        const formatted = await buildResponseFromMedia(fxResult.tweet, {
            tweetId,
            requestedType,
            requestedIndex,
            source: "fxtwitter",
        });
        if (formatted.ok) {
            return output(200, "解析成功", formatted.data);
        }
        errors.push(`fxtwitter: ${formatted.reason}`);
    } else {
        errors.push(`fxtwitter: ${fxResult.reason}`);
    }

    // 备用通道：直连 X 官方 GraphQL + 游客 guest_token（零第三方依赖）
    const gqlResult = await fetchViaXGraphQL(tweetId);
    if (gqlResult.ok) {
        const formatted = await buildResponseFromMedia(gqlResult.tweet, {
            tweetId,
            requestedType,
            requestedIndex,
            source: "x_graphql",
        });
        if (formatted.ok) {
            return output(200, "解析成功", formatted.data);
        }
        errors.push(`x_graphql: ${formatted.reason}`);
    } else {
        errors.push(`x_graphql: ${gqlResult.reason}`);
    }

    // 如果两端都明确表示推文存在但无媒体，返回 404；否则返回明确原因
    const noMedia = errors.some((e) => e.includes("未找到视频或图片"));
    if (noMedia) {
        return output(404, "该推文中未找到可下载的视频或图片", []);
    }
    const notFound = errors.some((e) => e.includes("HTTP 404") || e.includes("不存在") || e.includes("受保护"));
    if (notFound) {
        return output(404, "推文不存在、已被删除，或为仅登录/受保护账号可见内容", []);
    }
    return output(500, `X 解析失败（${errors.join("；")}）`, []);
}

export function extractTweetRef(url) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    const match = parsed.pathname.match(/\/(?:status|statuses)\/(\d+)(?:\/(video|photo)\/(\d+))?/i);
    if (!match) {
        return null;
    }
    const mediaIndex = match[3] ? Math.max(0, Number.parseInt(match[3], 10) - 1) : null;
    return {
        tweetId: match[1],
        mediaType: match[2] ? match[2].toLowerCase() : null,
        mediaIndex: Number.isFinite(mediaIndex) ? mediaIndex : null,
    };
}

async function expandShortUrl(startUrl, maxHops = 5) {
    let current = startUrl;
    for (let i = 0; i < maxHops; i += 1) {
        if (getHost(current) !== "t.co") {
            return current;
        }
        const res = await fetchWithTimeout(
            current,
            {
                method: "GET",
                redirect: "manual",
                headers: {"user-agent": BROWSER_UA},
            },
            8000
        ).catch(() => null);
        if (!res || res.status < 300 || res.status >= 400) {
            break;
        }
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) {
            break;
        }
        try {
            current = new URL(location, current).toString();
        } catch {
            break;
        }
    }
    return current !== startUrl ? current : null;
}

async function fetchViaFxTwitter(tweetId) {
    try {
        const res = await fetchWithTimeout(
            `https://api.fxtwitter.com/status/${encodeURIComponent(tweetId)}`,
            {
                method: "GET",
                redirect: "follow",
                headers: {
                    "user-agent": FX_UA,
                    accept: "application/json",
                },
            },
            12000
        );
        if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return {ok: false, reason: `HTTP ${res.status}`};
        }
        const json = await res.json().catch(() => null);
        if (!json || typeof json !== "object" || !json.tweet || typeof json.tweet !== "object") {
            return {ok: false, reason: json?.message || "返回缺少 tweet 字段"};
        }
        return {ok: true, tweet: normalizeFxTweet(json.tweet)};
    } catch (error) {
        return {ok: false, reason: safeErrorMessage(error)};
    }
}

function normalizeFxTweet(tw) {
    const pickMedia = (node) => {
        if (!node || typeof node !== "object" || !node.media || typeof node.media !== "object") {
            return {videos: [], photos: []};
        }
        const m = node.media;
        const videos = [];
        const photos = [];

        const rawVideos = Array.isArray(m.videos)
            ? m.videos
            : Array.isArray(m.all)
                ? m.all.filter((x) => x && (x.type === "video" || x.type === "gif"))
                : [];

        for (const v of rawVideos) {
            if (!v || typeof v !== "object") continue;
            const variants = [];
            if (Array.isArray(v.variants)) {
                for (const item of v.variants) {
                    if (!item || typeof item !== "object") continue;
                    const ct = String(item.content_type || "").toLowerCase();
                    if (ct !== "video/mp4") continue;
                    const u = toHttps(item.url);
                    if (!u) continue;
                    variants.push({
                        url: u,
                        bitrate: Number(item.bitrate) || 0,
                        pixels: parseResolutionPixels(u),
                    });
                }
            }
            const mainUrl = toHttps(v.url);
            if (mainUrl && (String(v.format || "").toLowerCase().includes("mp4") || /\.mp4(?:$|\?)/i.test(mainUrl))) {
                if (!variants.some((x) => x.url === mainUrl)) {
                    variants.push({
                        url: mainUrl,
                        bitrate: Number.MAX_SAFE_INTEGER,
                        pixels: (Number(v.width) || 0) * (Number(v.height) || 0) || parseResolutionPixels(mainUrl),
                    });
                }
            }
            if (variants.length > 0) {
                videos.push({
                    variants,
                    cover: toHttps(v.thumbnail_url) || "",
                    duration: Number.isFinite(Number(v.duration)) ? Number(v.duration) : null,
                });
            }
        }

        const rawPhotos = Array.isArray(m.photos)
            ? m.photos
            : Array.isArray(m.all)
                ? m.all.filter((x) => x && x.type === "photo")
                : [];
        for (const p of rawPhotos) {
            const u = normalizeTwitterPhotoOrig(p?.url);
            if (u && !photos.includes(u)) {
                photos.push(u);
            }
        }
        return {videos, photos};
    };

    let media = pickMedia(tw);
    let mediaOwner = tw;
    if (!media.videos.length && !media.photos.length && tw.quote) {
        const quotedMedia = pickMedia(tw.quote);
        if (quotedMedia.videos.length || quotedMedia.photos.length) {
            media = quotedMedia;
            mediaOwner = tw.quote;
        }
    }

    const author = mediaOwner.author || tw.author || {};
    const stats = {};
    if (Number.isFinite(Number(tw.views))) stats.play_count = Number(tw.views);
    if (Number.isFinite(Number(tw.likes))) stats.digg_count = Number(tw.likes);
    if (Number.isFinite(Number(tw.replies))) stats.comment_count = Number(tw.replies);
    if (Number.isFinite(Number(tw.retweets))) stats.share_count = Number(tw.retweets);
    if (Number.isFinite(Number(tw.bookmarks))) stats.collect_count = Number(tw.bookmarks);

    return {
        text: String(tw.text || mediaOwner.text || "").trim(),
        author: {
            name: String(author.name || author.screen_name || ""),
            id: String(author.id || author.screen_name || ""),
            avatar: toHttps(author.avatar_url) || "",
        },
        createTime: normalizeCreateTime(tw.created_timestamp),
        statistics: Object.keys(stats).length ? stats : null,
        videos: media.videos,
        photos: media.photos,
    };
}

async function getGuestToken(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedGuestToken && now - cachedGuestTokenAt < GUEST_TOKEN_TTL_MS) {
        return cachedGuestToken;
    }
    const res = await fetchWithTimeout(
        "https://api.x.com/1.1/guest/activate.json",
        {
            method: "POST",
            headers: {
                authorization: X_WEB_BEARER,
                "user-agent": BROWSER_UA,
            },
        },
        8000
    );
    if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`guest activate HTTP ${res.status}`);
    }
    const json = await res.json().catch(() => null);
    const token = json?.guest_token;
    if (typeof token !== "string" || !token) {
        throw new Error("guest_token 缺失");
    }
    cachedGuestToken = token;
    cachedGuestTokenAt = now;
    return token;
}

async function fetchViaXGraphQL(tweetId) {
    const variables = JSON.stringify({
        tweetId: String(tweetId),
        withCommunity: false,
        includePromotedContent: false,
        withVoice: false,
    });
    const params = new URLSearchParams({
        variables,
        features: X_GQL_FEATURES,
    });
    const reqUrl = `${X_GQL_TWEET_ENDPOINT}?${params.toString()}`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const guestToken = await getGuestToken(attempt > 0);
            const res = await fetchWithTimeout(
                reqUrl,
                {
                    method: "GET",
                    headers: {
                        authorization: X_WEB_BEARER,
                        "x-guest-token": guestToken,
                        "user-agent": BROWSER_UA,
                        accept: "application/json",
                    },
                },
                10000
            );
            if ((res.status === 401 || res.status === 403 || res.status === 429) && attempt === 0) {
                await res.body?.cancel().catch(() => {});
                cachedGuestToken = "";
                continue;
            }
            if (!res.ok) {
                await res.body?.cancel().catch(() => {});
                return {ok: false, reason: `HTTP ${res.status}`};
            }
            const json = await res.json().catch(() => null);
            let result = json?.data?.tweetResult?.result;
            if (result?.__typename === "TweetWithVisibilityResults" && result.tweet) {
                result = result.tweet;
            }
            if (!result || typeof result !== "object") {
                return {ok: false, reason: "推文不存在或仅登录可见"};
            }
            if (result.__typename === "TweetTombstone") {
                return {ok: false, reason: "推文受保护或需登录查看"};
            }
            if (!result.legacy || typeof result.legacy !== "object") {
                return {ok: false, reason: "缺少 legacy 推文数据"};
            }
            return {ok: true, tweet: normalizeGqlTweet(result)};
        } catch (error) {
            if (attempt === 1) {
                return {ok: false, reason: safeErrorMessage(error)};
            }
            cachedGuestToken = "";
        }
    }
    return {ok: false, reason: "GraphQL 请求失败"};
}

function normalizeGqlTweet(node) {
    const unwrap = (n) => (n?.__typename === "TweetWithVisibilityResults" && n.tweet ? n.tweet : n);
    const extractMedia = (n) => {
        const list = n?.legacy?.extended_entities?.media || n?.legacy?.entities?.media || [];
        const videos = [];
        const photos = [];
        if (!Array.isArray(list)) {
            return {videos, photos};
        }
        for (const item of list) {
            if (!item || typeof item !== "object") continue;
            const t = String(item.type || "").toLowerCase();
            if (t === "video" || t === "animated_gif") {
                const rawVariants = Array.isArray(item.video_info?.variants) ? item.video_info.variants : [];
                const variants = [];
                for (const v of rawVariants) {
                    if (!v || String(v.content_type || "").toLowerCase() !== "video/mp4") continue;
                    const u = toHttps(v.url);
                    if (!u) continue;
                    variants.push({
                        url: u,
                        bitrate: Number(v.bitrate) || 0,
                        pixels: parseResolutionPixels(u),
                    });
                }
                if (variants.length > 0) {
                    const durationMs = Number(item.video_info?.duration_millis);
                    videos.push({
                        variants,
                        cover: toHttps(item.media_url_https) || "",
                        duration: Number.isFinite(durationMs) && durationMs > 0 ? Math.round((durationMs / 1000) * 100) / 100 : null,
                    });
                }
            } else if (t === "photo") {
                const u = normalizeTwitterPhotoOrig(item.media_url_https);
                if (u && !photos.includes(u)) {
                    photos.push(u);
                }
            }
        }
        return {videos, photos};
    };

    let media = extractMedia(node);
    const quoted = unwrap(node?.quoted_status_result?.result);
    if (!media.videos.length && !media.photos.length && quoted?.legacy) {
        const quotedMedia = extractMedia(quoted);
        if (quotedMedia.videos.length || quotedMedia.photos.length) {
            media = quotedMedia;
        }
    }

    const legacy = node.legacy || {};
    const userLegacy = node?.core?.user_results?.result?.legacy || {};
    const userCore = node?.core?.user_results?.result?.core || {};
    const userRestId = node?.core?.user_results?.result?.rest_id || legacy.user_id_str || "";
    const text = String(node?.note_tweet?.note_tweet_results?.result?.text || legacy.full_text || "").trim();

    let createTime = 0;
    if (legacy.created_at) {
        const parsedMs = Date.parse(legacy.created_at);
        if (Number.isFinite(parsedMs)) {
            createTime = normalizeCreateTime(parsedMs);
        }
    }

    const stats = {};
    if (Number.isFinite(Number(node?.views?.count))) stats.play_count = Number(node.views.count);
    if (Number.isFinite(Number(legacy.favorite_count))) stats.digg_count = Number(legacy.favorite_count);
    if (Number.isFinite(Number(legacy.reply_count))) stats.comment_count = Number(legacy.reply_count);
    if (Number.isFinite(Number(legacy.retweet_count))) stats.share_count = Number(legacy.retweet_count);
    if (Number.isFinite(Number(legacy.bookmark_count))) stats.collect_count = Number(legacy.bookmark_count);

    return {
        text,
        author: {
            name: String(userCore.name || userLegacy.name || userCore.screen_name || userLegacy.screen_name || ""),
            id: String(userRestId),
            avatar: toHttps(userLegacy.profile_image_url_https || node?.core?.user_results?.result?.avatar?.image_url) || "",
        },
        createTime,
        statistics: Object.keys(stats).length ? stats : null,
        videos: media.videos,
        photos: media.photos,
    };
}

async function buildResponseFromMedia(tweet, opts) {
    const {tweetId, requestedType, requestedIndex, source} = opts;
    const videos = Array.isArray(tweet.videos) ? tweet.videos : [];
    const photos = Array.isArray(tweet.photos) ? tweet.photos : [];

    if (!videos.length && !photos.length) {
        return {ok: false, reason: "该推文中未找到视频或图片"};
    }

    const extra = {
        platform: "x",
        source,
    };
    if (tweet.statistics) {
        extra.statistics = tweet.statistics;
    }

    const result = {
        type: "unknown",
        title: tweet.text,
        desc: tweet.text,
        author: tweet.author,
        cover: "",
        url: null,
        quality: "",
        duration: null,
        size: 0,
        size_label: "",
        create_time: tweet.createTime || 0,
        publish_time: formatPublishTime(tweet.createTime || 0),
        video_backup: [],
        images: [],
        live_photo: [],
        music: {title: "", author: "", url: "", cover: ""},
        extra,
        video_id: tweetId,
    };

    const preferPhotos = requestedType === "photo" && photos.length > 0;
    if (videos.length > 0 && !preferPhotos) {
        const idx =
            requestedType === "video" && requestedIndex !== null && requestedIndex < videos.length
                ? requestedIndex
                : 0;
        const picked = videos[idx];
        const sortedUrls = sortMp4Variants(picked.variants);
        if (!sortedUrls.length) {
            return {ok: false, reason: "未找到可用的 MP4 视频流"};
        }

        const mainUrl = sortedUrls[0];
        const backups = sortedUrls.slice(1, 4);

        result.type = "video";
        result.url = mainUrl;
        result.quality = "original";
        result.duration = picked.duration;
        result.cover = picked.cover || photos[0] || "";
        result.video_backup = backups;
        result.images = photos;
        result.size = await probeVideoSize(mainUrl);
        result.size_label = formatSizeLabel(result.size);

        if (videos.length > 1) {
            extra.all_videos = videos
                .map((v) => sortMp4Variants(v.variants)[0])
                .filter(Boolean);
        }
        return {ok: true, data: result};
    }

    result.type = "image";
    result.images = photos;
    result.cover = photos[0] || "";
    return {ok: true, data: result};
}

function sortMp4Variants(variants) {
    const list = [...variants].sort((a, b) => {
        if (b.bitrate !== a.bitrate) {
            return b.bitrate - a.bitrate;
        }
        return (b.pixels || 0) - (a.pixels || 0);
    });
    const out = [];
    for (const item of list) {
        if (item.url && !out.includes(item.url)) {
            out.push(item.url);
        }
    }
    return out;
}

function parseResolutionPixels(url) {
    const match = String(url || "").match(/\/(\d{2,5})x(\d{2,5})\//);
    if (!match) {
        return 0;
    }
    return Number(match[1]) * Number(match[2]);
}

function normalizeTwitterPhotoOrig(rawUrl) {
    const httpsUrl = toHttps(rawUrl);
    if (!httpsUrl) {
        return "";
    }
    try {
        const parsed = new URL(httpsUrl);
        if (parsed.hostname.endsWith("twimg.com") && parsed.pathname.includes("/media/")) {
            parsed.searchParams.set("name", "orig");
            return parsed.toString();
        }
        return httpsUrl;
    } catch {
        return httpsUrl;
    }
}

async function probeVideoSize(url) {
    if (!url) {
        return 0;
    }
    try {
        const res = await fetchWithTimeout(
            url,
            {
                method: "HEAD",
                headers: {"user-agent": BROWSER_UA},
            },
            5000
        );
        if (!res.ok) {
            return 0;
        }
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        if (!ct.includes("video") && !ct.includes("octet-stream")) {
            return 0;
        }
        const len = Number(res.headers.get("content-length"));
        return Number.isFinite(len) && len > 0 ? Math.floor(len) : 0;
    } catch {
        return 0;
    }
}

async function fetchWithTimeout(url, init, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {...init, signal: controller.signal});
    } finally {
        clearTimeout(timer);
    }
}

function formatSizeLabel(bytes) {
    const size = Number(bytes);
    if (!Number.isFinite(size) || size <= 0) {
        return "";
    }
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = size;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    if (unit === 0) {
        return `${Math.round(value)}B`;
    }
    return `${value.toFixed(2).replace(/\.?0+$/, "")}${units[unit]}`;
}

function normalizeCreateTime(value) {
    let ts = Number(value);
    if (!Number.isFinite(ts) || ts <= 0) {
        return 0;
    }
    if (ts >= 1000000000000) {
        ts = Math.floor(ts / 1000);
    } else {
        ts = Math.floor(ts);
    }
    if (ts < 1000000000 || ts > 4102444800) {
        return 0;
    }
    return ts;
}

function formatPublishTime(createTime) {
    if (!createTime) {
        return "";
    }
    try {
        const formatter = new Intl.DateTimeFormat("zh-CN", {
            timeZone: "Asia/Shanghai",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: false,
        });
        const parts = formatter.formatToParts(new Date(createTime * 1000));
        const get = (type) => (parts.find((p) => p.type === type) || {}).value || "";
        return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
    } catch {
        return "";
    }
}

function toHttps(url) {
    if (typeof url !== "string" || !url.trim()) {
        return "";
    }
    const trimmed = url.trim();
    if (trimmed.startsWith("http://")) {
        return `https://${trimmed.slice(7)}`;
    }
    return trimmed;
}

function output(code, msg, data = []) {
    return {code, msg, data};
}

function safeErrorMessage(error) {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    return String(error || "unknown");
}
