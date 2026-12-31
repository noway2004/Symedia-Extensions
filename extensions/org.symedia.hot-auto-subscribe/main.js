const charts = {
    douban_movie_hot: {group: "douban", title: "豆瓣·热门电影", col: "movie_hot_gaia"},
    douban_tv_hot: {group: "douban", title: "豆瓣·热门电视剧", col: "tv_hot"},
    douban_variety: {group: "douban", title: "豆瓣·热门综艺", col: "tv_variety_show"},
    douban_us: {group: "douban", title: "豆瓣·热门美剧", col: "tv_american"},
    douban_kr: {group: "douban", title: "豆瓣·热门韩剧", col: "tv_korean"},
    tencent_tv: {group: "tencent", title: "腾讯视频·热播电视剧", net: 2007},
    tencent_anime: {group: "tencent", title: "腾讯视频·热播动漫", net: 2007},
    youku_tv: {group: "youku", title: "优酷·热播电视剧", net: 1419},
    youku_anime: {group: "youku", title: "优酷·热播动漫", net: 1419},
    iqiyi_tv: {group: "iqiyi", title: "爱奇艺·热播电视剧", net: 1330, cid: 2},
    iqiyi_anime: {group: "iqiyi", title: "爱奇艺·热播动漫", net: 1330, cid: 4},
    mango_tv: {group: "mango", title: "芒果TV·热播电视剧", net: 1631},
    mango_anime: {group: "mango", title: "芒果TV·热播动漫", net: 1631},
    jp_anime_hot: {group: "anime", title: "日番热门"},
    bangumi_calendar: {group: "anime", title: "BangumiTV·当季新番"},
    bangumi_hot: {group: "anime", title: "BangumiTV·近期热度"}
};
const variant = /[（(]\s*(?:分季版|合集版|剧集组|总集篇)\s*[）)]/;
const webHeaders = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    Accept: "application/json"
};
const doubanHeaders = {
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.42",
    Referer: "https://servicewechat.com/wx2f9b06c1de1ccfca/91/page-frame.html",
    Accept: "application/json"
};
const bgmHeaders = {"User-Agent": "Symedia-HotAutoSubscribe/1.0.0", Accept: "application/json"};

function seasonOf(title) {
    if (!title) return 0;
    const match = /第\s*(\d+|十[一二三四五六七八九]?|[一二三四五六七八九])\s*[季期]|\bSeason\s*([1-9]\d?)\b|\bS0?([1-9]\d?)\b/i.exec(title);
    if (!match) return 0;
    const raw = match[1] || match[2] || match[3];
    if (/^\d+$/.test(raw)) return Number(raw);
    const digits = "一二三四五六七八九十";
    return raw.length === 2 ? 11 + digits.indexOf(raw[1]) : 1 + digits.indexOf(raw);
}

function yearOf(value) {
    return Number(/19\d{2}|20\d{2}/.exec(value)?.[0] || 0);
}

function vote(value) {
    return Math.round(Number(value || 0) * 10) / 10;
}

function since(days) {
    return new Date(Date.now() + 8 * 3600000 - days * 86400000).toISOString().slice(0, 10);
}

function rulesFor(settings, group) {
    const row = settings.group_overrides?.find(r => r.group === group) || {};
    const keywords = [settings.exclude_keywords ?? "先导片,幕后,花絮,演唱会,晚会", row.exclude_keywords];
    return {
        limit: Math.min(50, Math.max(1, row.limit || settings.limit_per_source || 15)),
        min_year: row.min_year ?? settings.min_year ?? 2025,
        max_year: row.max_year ?? settings.max_year ?? 0,
        min_vote: row.min_vote ?? settings.min_vote ?? 0,
        allow_unrated: row.allow_unrated == null || row.allow_unrated === "inherit" ? settings.allow_unrated !== false : Boolean(row.allow_unrated),
        exclude: keywords.join(",").toLowerCase().split(/[,，\n]/).map(s => s.trim()).filter(Boolean),
        days: settings.recent_days || 120
    };
}

// 宿主的 budget 只报告 HTTP 字节数，32 次请求上限需在当前 Worker 内单独计数。
// 同时在本地缓存 budget 状态并按需校准，避免每次循环都写一次 runtime.budget 审计记录导致 SQLite 锁竞争。
const HTTP_PER_WORKER = 16;
const SLICE_MS = 18000;
const SAVE_EVERY = 4;
const FINISH_MS = 10000;
let httpCalls = 0;
let cachedBudget = null;
let budgetDeadline = 0;
let localCallsSinceBudget = 0;
const pause = Symbol("pause");
function noteSdkCall(count = 1) {
    localCallsSinceBudget += count;
}
function budget(minCalls = 16, force = false) {
    const now = Date.now();
    if (httpCalls >= HTTP_PER_WORKER) throw pause;
    if (cachedBudget && budgetDeadline - now < FINISH_MS + 3000) throw pause;
    const estRemaining = cachedBudget ? cachedBudget.calls_remaining - localCallsSinceBudget : 0;
    const needRefresh = force || !cachedBudget || localCallsSinceBudget >= 18 || estRemaining <= minCalls + 10 || budgetDeadline - now < 12000;
    if (needRefresh) {
        const b = symedia.runtime.budget();
        cachedBudget = b;
        budgetDeadline = Math.min(budgetDeadline || Infinity, now + b.remaining_ms);
        localCallsSinceBudget = 0;
        if (b.calls_remaining < minCalls || budgetDeadline - Date.now() < FINISH_MS + 3000 || b.http_bytes_limit - b.http_bytes_used < 768 * 1024) throw pause;
        return b;
    }
    if (estRemaining < minCalls || cachedBudget.http_bytes_limit - cachedBudget.http_bytes_used < 768 * 1024) throw pause;
    return cachedBudget;
}

function makeClient(settings) {
    const proxy = settings.use_proxy ? "host" : "direct";
    const credentials = new Set(symedia.secrets.list().filter(s => s.configured).map(s => s.ref));
    noteSdkCall(1);
    budget(16, true);
    function request(url, query, headers, ref, json) {
        if (httpCalls >= HTTP_PER_WORKER) throw pause;
        const timeout_ms = Math.min(ref ? 14000 : 12000, budgetDeadline - Date.now() - FINISH_MS);
        if (timeout_ms < 3000) throw pause;
        const options = {url, query, headers, response_type: "json", proxy: ref ? proxy : "direct",
            method: json ? "POST" : "GET", json, timeout_ms};
        if (credentials.has(ref)) options.credential_ref = ref;
        else if (ref === "tmdb_api_key") query.api_key = "db55323b8d3e4154498498a75642b381";
        httpCalls++;
        noteSdkCall(1);
        const {status, body} = symedia.http.request(options);
        if (status < 200 || status >= 300) throw Error(`HTTP ${status}`);
        return body;
    }
    return {
        tmdb: (path, query) => request(`https://api.themoviedb.org/3/${path}`, {language: "zh-CN", ...query}, webHeaders, "tmdb_api_key"),
        douban: (col, count) => request(`https://m.douban.com/rexxar/api/v2/subject_collection/${col}/items`, {start: 0, count}, doubanHeaders),
        iqiyi: (category_id, page_size) => request("https://mesh.if.iqiyi.com/portal/pcw/rankList/comSecRankList", {category_id, page_size, rank_type: 1}, webHeaders),
        bgm: (path, query, json) => request(`https://api.bgm.tv/${path}`, query, bgmHeaders, "bgm_access_token", json)
    };
}

function douban(client, col, limit) {
    const type = col === "movie_hot_gaia" ? "movie" : "tv";
    const rows = client.douban(col, limit)?.subject_collection_items || [];
    return rows.slice(0, limit).filter(it => it.title?.trim()).map(it => ({
        type, title: it.title.trim(), douban_id: String(it.id || ""), year: yearOf(it.year || it.card_subtitle || it.release_date),
        vote: vote(it.rating?.value), poster: it.pic?.normal || it.pic?.large
    }));
}

function iqiyi(client, cid, limit) {
    const items = new Map();
    for (const block of client.iqiyi(cid, limit)?.data?.items || []) {
        for (const it of block.contents || []) {
            const title = it.title?.trim();
            if (!title || variant.test(title) || items.has(title)) continue;
            items.set(title, {title, type: "tv", year: yearOf(it.publishTime || it.year || it.desc),
                vote: vote(it.score), poster: it.img || it.imageUrl});
            if (items.size === limit) return [...items.values()];
        }
    }
    return [...items.values()];
}

function discoverTV(client, params, limit, discover) {
    const items = new Map();
    for (let page = 1; page <= 2 && items.size < limit; page++) {
        budget(discover ? 2 : 16);
        const results = client.tmdb("discover/tv", {sort_by: "popularity.desc", ...params, page})?.results || [];
        if (!results.length) break;
        for (const it of results) {
            const title = it.name?.trim();
            if (!it.id || items.has(it.id) || !/[\u4e00-\u9fff]/.test(title) || /[\u3040-\u30ff\uac00-\ud7af]/.test(title) || variant.test(title)) continue;
            items.set(it.id, {title, type: "tv", tmdb_id: it.id, year: yearOf(it.first_air_date),
                vote: vote(it.vote_average), poster: it.poster_path});
            if (items.size === limit) break;
        }
    }
    return [...items.values()];
}

function supplement(items, extra, limit, field) {
    const seen = new Set(items.map(item => item[field]));
    for (const item of extra) {
        if (seen.has(item[field])) continue;
        seen.add(item[field]);
        items.push(item);
        if (items.length === limit) break;
    }
    return items;
}

function networkChart(client, key, {limit, min_year, days}, discover) {
    const {net, cid} = charts[key];
    const anime = key.endsWith("_anime");
    const params = {with_networks: net, without_genres: anime ? "10762" : "16,10762,10763,10764,10766,10767,99"};
    if (anime) params.with_genres = "16";
    let official = [];
    if (cid) {
        try {
            official = iqiyi(client, cid, limit);
            if (official.length === limit) return official;
        } catch (err) {
            if (err === pause) throw err;
            symedia.log.warn(`爱奇艺榜单请求失败，使用 TMDB 补充（${err.message}）`);
        }
    }
    const items = discoverTV(client, {...params, "air_date.gte": since(days)}, limit, discover);
    if (items.length < limit) {
        if (min_year) params["first_air_date.gte"] = `${min_year}-01-01`;
        supplement(items, discoverTV(client, params, limit, discover), limit, "tmdb_id");
    }
    return cid ? supplement(official, items, limit, "title") : items;
}

function japaneseChart(client, {limit, days}, discover) {
    const items = discoverTV(client, {with_origin_country: "JP", with_genres: "16", without_genres: "10762",
        "air_date.gte": since(Math.min(days, 120))}, limit, discover);
    if (items.length === limit) return items;
    budget(discover ? 2 : 16);
    try {
        return supplement(items, douban(client, "tv_animation", limit), limit, "title");
    } catch (err) {
        if (err === pause) throw err;
        symedia.log.warn(`豆瓣动画补充失败（${err.message}）`);
        return items;
    }
}

function bangumi(client, hot, {limit, min_year}, discover) {
    let rows;
    if (hot && discover) {
        const cached = symedia.kv.get("bangumi_hot");
        if (cached) return cached.slice(0, limit);
    }
    if (hot && !discover) {
        const year = min_year || yearOf(since(0)) - 1;
        const payload = {sort: "heat", filter: {type: [2], air_date: [`>=${year}-01-01`]}};
        rows = client.bgm("v0/search/subjects", {limit: Math.min(limit * 2, 50), offset: 0}, payload)?.data || [];
    } else {
        const cal = client.bgm("calendar");
        rows = (Array.isArray(cal) ? cal : []).flatMap(day => day.items || []);
        rows.sort((a, b) => (b.collection?.doing || 0) - (a.collection?.doing || 0));
    }
    const items = new Map();
    for (const it of rows) {
        const alt = it.name?.trim();
        const title = it.name_cn?.trim() || alt;
        if (!it.id || items.has(it.id) || !title || variant.test(title)) continue;
        const type = hot && it.platform === "剧场版" ? "movie" : "tv";
        items.set(it.id, {type, title, alt: alt !== title ? alt : undefined, year: yearOf(it.date || it.air_date),
            vote: vote(it.rating?.score || it.score), eps: Number(it.eps || it.eps_count || it.total_episodes || 0),
            poster: it.images?.large || it.images?.common || it.images?.medium || it.image});
        if (items.size === limit) break;
    }
    const result = [...items.values()];
    if (hot && !discover) symedia.kv.set({key: "bangumi_hot", value: bounded(result), ttl_seconds: 86400 * 2});
    return result;
}

function readChart(client, key, rules, discover) {
    const chart = charts[key];
    if (chart.col) return douban(client, chart.col, rules.limit);
    if (chart.net) return networkChart(client, key, rules, discover);
    if (key === "jp_anime_hot") return japaneseChart(client, rules, discover);
    return bangumi(client, key === "bangumi_hot", rules, discover);
}

function cleanTitle(title) {
    return title.replace(/\s*第\s*[一二三四五六七八九十\d]+\s*[季期部]\s*/g, " ")
        .replace(/(?:\s*Season\s*\d+|\s*年番|\s+S\d{1,2})\s*$/i, "").replace(/\s+/g, " ").trim() || title;
}

function resolve(item) {
    if (item.tmdb_id) return item.tmdb_id;
    const {type, title, year, alt, douban_id} = item;
    const queries = [[title, year, true]];
    const clean = cleanTitle(title);
    if (year || clean !== title) queries.push([clean, 0, true]);
    if (alt) queries.push([cleanTitle(alt), year, false]);
    for (const [query, qYear, strictTitle] of queries) {
        noteSdkCall(1);
        const raw = symedia.tmdb.search({query, type, year: qYear});
        const matches = raw.filter(m => (!qYear || m.year === qYear) && (!strictTitle || m.title.trim().toLowerCase() === query.trim().toLowerCase()));
        if (matches.length === 1) return matches[0].tmdb_id;
    }
    if (douban_id) {
        try {
            noteSdkCall(1);
            return symedia.media.resolve({source: "douban", id: douban_id, type}).tmdb_id;
        } catch (err) {
            if (err.code !== "NOT_FOUND") throw err;
        }
    }
    return 0;
}

function discover(client, settings, {filters, page, count, media_type}) {
    const key = filters?.source && Object.hasOwn(charts, filters.source) ? filters.source : (media_type === "movie" ? "douban_movie_hot" : "douban_tv_hot");
    let rows = [];
    try {
        rows = readChart(client, key, rulesFor(settings, charts[key].group), true).filter(row => row.type === media_type);
    } catch (err) {
        if (err !== pause) throw err;
    }
    const end = page * count;
    const visible = rows.slice(end - count, end);
    for (const row of visible) {
        if (row.tmdb_id || row.douban_id) continue;
        const b = symedia.runtime.budget();
        if (b.calls_remaining < 4 || b.remaining_ms < 5000) break;
        row.tmdb_id = resolve(row);
    }
    const items = visible.map(row => ({type: row.type, title: row.title, year: row.year, vote_average: row.vote,
        tmdb_id: row.tmdb_id || 0, douban_id: row.douban_id || "", poster_path: row.poster?.replace(/^\/\//, "https://") || ""}));
    return {items, page, has_more: end < rows.length};
}

// Prefer the host's TMDB cache. Never guess season one from a partial response.
let hostHasSeasons = true;
const tvCache = new Map();
function tvInfo(client, item, id) {
    if (tvCache.has(id)) return tvCache.get(id);
    const explicit = item.season || seasonOf(item.title) || seasonOf(item.alt);
    let native;
    if (hostHasSeasons || explicit) {
        try {
            noteSdkCall();
            native = symedia.tmdb.detail({id, type:"tv"});
        } catch (err) {
            if (err.name !== "SymediaError") throw err;
        }
        const rich = native && (native.name || native.title) &&
            (Array.isArray(native.seasons) && native.seasons.some(s=>Number.isInteger(s.season_number) && s.season_number>0) ||
             (Number.isInteger(native.number_of_seasons) && native.number_of_seasons>0));
        if (rich) {
            const result = {info:native, fallback:true};
            tvCache.set(id,result);
            return result;
        }
        hostHasSeasons = false;
        if (explicit && native && (native.title || native.name)) return {info:native, fallback:true};
    }
    try {
        const info = client.tmdb(`tv/${id}`);
        if (info) {
            const result = {info,fallback:false};
            tvCache.set(id,result);
            return result;
        }
    } catch (err) {
        if (err === pause) throw err;
        symedia.log.warn(`TMDB 剧集 ${id} 详情请求失败，使用宿主详情（${err.message}）`);
    }
    if (!native) {
        noteSdkCall();
        native = symedia.tmdb.detail({id,type:"tv"});
    }
    if (!native || (!explicit && !native?.number_of_seasons && !native?.seasons?.length)) {
        throw Object.assign(new Error("无法确定季号"), {name:"SymediaError", code:"TV_SEASON_UNKNOWN"});
    }
    return {info:native,fallback:true};
}

function details(client, item, tmdb_id, minYear) {
    const {type} = item;
    if (type !== "tv") noteSdkCall();
    const {info,fallback} = type === "tv" ? tvInfo(client,item,tmdb_id) :
        {info:symedia.tmdb.detail({id:tmdb_id,type}),fallback:true};
    const first = yearOf(info.first_air_date || info.year);
    let year = item.year || first;
    let season = 1;
    let total_eps = 0;
    if (type === "tv") {
        const seasons = Array.isArray(info.seasons) ? info.seasons : [];
        season = item.season || seasonOf(item.title) || seasonOf(item.alt) || Math.max(1, Number(info.number_of_seasons) || 0, ...seasons.map(s => Number(s.season_number) || 0));
        let target = seasons.find(s => s.season_number === season);
        if (fallback && !target?.episode_count) {
            try {
                noteSdkCall();
                target = symedia.tmdb.season({id: tmdb_id, season});
            } catch (err) {
                if (err.name !== "SymediaError") throw err;
            }
        }
        const count = Number(target?.episode_count || target?.episodes?.length || 0);
        const tmdb_eps = Number.isInteger(count) && count > 0 && count <= 2000 ? count : 0;
        const cand_eps = item.eps >= 1 && item.eps <= 2000 ? item.eps : 0;
        total_eps = Math.max(tmdb_eps, cand_eps);
        const last = !minYear || !first || first >= minYear - 6 ? yearOf(info.last_air_date) : 0;
        year = Math.max(yearOf(target?.air_date), item.year || 0, last) || first;
        return {tmdb_id, title: info.name || info.title || item.title, year, season, total_eps, tmdb_eps, cand_eps,
            vote: item.vote || vote(info.vote_average), poster: info.poster_path || item.poster};
    }
    return {tmdb_id, title: info.name || info.title || item.title, year, season, total_eps, tmdb_eps: 0, cand_eps: 0,
        vote: item.vote || vote(info.vote_average), poster: info.poster_path || item.poster};
}

let doubanEnabled = true;
function normTitleKey(text) {
    return (text || "").replace(/[\s·•:：\-—_，,。.！!？?()（）【】\[\]《》'"“”]+/g, "").toLowerCase();
}

function lookupDoubanEpisodes(title, season, effYear, doubanId) {
    if (!doubanEnabled) return 0;
    try {
        let did = String(doubanId || "").trim();
        if (!did && title) {
            const queries = season > 1 ? [`${title} 第${season}季`, title] : [title];
            const baseNorm = normTitleKey(cleanTitle(title));
            for (const query of queries) {
                noteSdkCall();
                const results = symedia.douban.search({query, type: "tv", count: 10});
                for (const it of results) {
                    const tNorm = normTitleKey(cleanTitle(it.title));
                    if (!tNorm || (!tNorm.includes(baseNorm) && !baseNorm.includes(tNorm))) continue;
                    if (effYear && it.year && Math.abs(it.year - effYear) > 1) continue;
                    if (season > 1) {
                        const tSeason = seasonOf(it.title);
                        if (tSeason && tSeason !== season) continue;
                    }
                    if (it.douban_id) {
                        did = String(it.douban_id).trim();
                        break;
                    }
                }
                if (did) break;
            }
        }
        if (did) {
            noteSdkCall();
            const det = symedia.douban.detail({id: did, type: "tv"});
            const eps = Number(det?.episodes_count || 0);
            if (Number.isInteger(eps) && eps >= 1 && eps <= 2000) return eps;
        }
    } catch (err) {
        if (err.name !== "SymediaError") throw err;
        if (err.code === "SERVICE_UNAVAILABLE") doubanEnabled = false;
    }
    return 0;
}

function inLibrary(server_id, {type, tmdb_id, season, total_eps}) {
    const query = {server_id, type, tmdb_id};
    if (type === "movie") {
        noteSdkCall(1);
        return symedia.emby.exists(query).exists;
    }
    const episodes = new Set();
    noteSdkCall(1);
    for (const series of symedia.emby.find(query)) {
        budget();
        noteSdkCall(1);
        for (const ep of symedia.emby.episodes({server_id, item_id: series.id, season})) {
            if (ep.season === season && ep.episode > 0) episodes.add(ep.episode);
        }
    }
    if (!Number.isInteger(total_eps) || total_eps < 1 || total_eps > 2000 || episodes.size < total_eps) return false;
    for (let n = 1; n <= total_eps; n++) {
        if (!episodes.has(n)) return false;
    }
    return true;
}

function matchesBlock(a, b) {
    return (a.tmdb_id && a.tmdb_id === b.tmdb_id) || (a.title && a.title.trim().toLowerCase() === b.title.trim().toLowerCase());
}

function blocked(settings, list, item) {
    return (item.tmdb_id > 0 && settings.blocked_tmdb_ids?.some(id => String(id).trim() === String(item.tmdb_id))) ||
        settings.blocked_titles?.some(title => matchesBlock({title}, item)) || list.some(entry => matchesBlock(entry, item));
}

// Go 的 JSON 编码还会转义 HTML 特殊字符和两个 Unicode 行分隔符。
function jsonBytes(value) {
    const json = JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, "\\u0000");
    return encodeURIComponent(json).replace(/%../g, "-").length;
}

function bounded(rows) {
    let bytes = 2;
    for (let i = 0; i < rows.length; i++) {
        bytes += (i ? 1 : 0) + jsonBytes(rows[i]);
        if (bytes >= 56 * 1024) return rows.slice(0, i);
    }
    return rows;
}

function updateBlocks(list, input) {
    const item = {title: input.title?.trim() || "", tmdb_id: Number(input.tmdb_id || 0)};
    if (!item.title && !item.tmdb_id) throw Error("请输入片名或 TMDB ID");
    if (input.action === "block_remove") list = list.filter(entry => !matchesBlock(entry, item));
    else if (!list.some(entry => matchesBlock(entry, item))) list.unshift(item);
    const blocklist = bounded(list.slice(0, 500));
    symedia.kv.set({key: "blocklist", value: blocklist});
    return {blocklist};
}

function filterReason({year, vote}, rules) {
    if (year && year < rules.min_year) return `年份 ${year} 早于 ${rules.min_year}`;
    if (rules.max_year && year > rules.max_year) return `年份 ${year} 晚于 ${rules.max_year}`;
    if (rules.min_vote && !vote && !rules.allow_unrated) return "暂无评分";
    if (vote && vote < rules.min_vote) return `评分 ${vote} 低于 ${rules.min_vote}`;
    return "";
}

const quota = Symbol("quota");
function subscribe(client, settings, list, rules, item, record, seen, remaining) {
    const excluded = rules?.exclude.find(term => item.title.toLowerCase().includes(term));
    if (excluded) return ["filtered", `命中排除词 ${excluded}`];
    if (blocked(settings, list, item)) return ["filtered", "已屏蔽"];
    const tmdb_id = resolve(item);
    if (!tmdb_id) return ["unrecognized", "未匹配 TMDB"];
    const explicitSeason = item.season || seasonOf(item.title) || seasonOf(item.alt);
    if (item.type === "tv" && explicitSeason && seen.has(`tv:${tmdb_id}:${explicitSeason}`)) {
        Object.assign(record, {tmdb_id, season:explicitSeason, uid:`tv:${tmdb_id}:${explicitSeason}`});
        return ["duplicate", "本轮已处理"];
    }
    const {tmdb_eps, cand_eps, ...detail} = details(client, item, tmdb_id, rules?.min_year);
    Object.assign(record, detail);
    const {type, season} = record;
    record.uid = `${type}:${tmdb_id}:${season}`;
    if (blocked(settings, list, record)) return ["filtered", "已屏蔽"];
    if (seen.has(record.uid)) return ["duplicate", "本轮已处理"];
    const reason = rules && filterReason(record, rules);
    if (reason) return ["filtered", reason];
    // Resolve low or missing counts before deciding that Emby has the entire season.
    let doubanEps = 0;
    if (type === "tv" && (tmdb_eps <= 6 || item.douban_id)) {
        budget();
        doubanEps = lookupDoubanEpisodes(record.title || item.title, season, record.year, item.douban_id);
    }
    const best = Math.max(tmdb_eps, doubanEps, cand_eps);
    if (type === "tv") record.total_eps = best;
    if (settings.emby_server_id && settings.skip_in_emby !== false && inLibrary(settings.emby_server_id, record)) {
        return ["emby_exists", "Emby 已入库"];
    }
    const key = {type, tmdb_id, season};
    noteSdkCall(1);
    if (symedia.subscriptions.exists(key).exists) return ["sub_exists", "已订阅"];
    if (settings.dry_run || !settings.target_id) return ["dry_run", settings.dry_run ? "预览命中" : "待选择订阅目标"];
    if (!remaining) throw quota;
    const idempotency_key = `hot:${type}:${tmdb_id}:s${season}`;
    const createReq = {...key, target_id: settings.target_id, idempotency_key};
    let epNote = "";
    if (type === "tv") {
        if (best >= 1 && best <= 2000) {
            createReq.total_episode_count = best;
            record.total_eps = best;
            if (best > tmdb_eps) {
                const epSource = doubanEps >= cand_eps && doubanEps === best ? "豆瓣" : "Bangumi";
                epNote = `（${epSource}补全 ${best} 集）`;
            }
        }
    }
    noteSdkCall(1);
    const receipt = symedia.subscriptions.create(createReq);
    if (cachedBudget && receipt.created && cachedBudget.subscription_creates_remaining > 0) {
        cachedBudget.subscription_creates_remaining--;
    }
    return receipt.created ? ["subscribed", `已新增订阅 #${receipt.id}${epNote}`] : ["sub_exists", "已订阅"];
}

const labels = {subscribed: "新增订阅", dry_run: "待订阅", emby_exists: "已入库", sub_exists: "已订阅",
    filtered: "已过滤", unrecognized: "未识别", failed: "失败", duplicate: "重复"};

// Append immutable segments before switching the index. A failed commit leaves the prior version readable.
const HISTORY_MAX = 500, SEGMENT_SIZE = 50, HISTORY_PREFIX = "hot_rows_";
function compactRecord(r) {
    const row = {};
    for (const key of ["time","source_key","source","type","title","year","season","tmdb_id","vote","status","reason"]) {
        const v = r[key];
        if (typeof v === "number" && Number.isFinite(v)) row[key] = v;
        if (typeof v === "string") {
            const len = key === "title" || key === "reason" ? 100 : 36;
            row[key] = Array.from(v.replace(/[\x00-\x1f]/g," ")).slice(0,len).join("");
        }
    }
    if (jsonBytes(row) > 1050) {
        for (const key of ["title","reason","source","source_key"]) {
            if (row[key]) row[key] = Array.from(row[key]).slice(0,32).join("");
        }
    }
    return row;
}
function readPart(part) {
    noteSdkCall();
    const rows = symedia.kv.get(HISTORY_PREFIX + part.slot);
    if (!Array.isArray(rows) || rows.length < part.n) throw Error("历史分段不完整，请重试");
    return rows.slice(0, part.n);
}
function loadHistory() {
    const index = symedia.kv.get("hot_history_v2") || symedia.kv.get("hot_history");
    if (Array.isArray(index)) return index.slice(0,HISTORY_MAX).map(compactRecord);
    return (index?.parts || []).flatMap(readPart);
}
function saveHistory(records) {
    if (!records.length) return;
    const fresh = records.slice(-HISTORY_MAX).reverse().map(compactRecord);
    noteSdkCall(2);
    const index = symedia.kv.get("hot_history_v2") || symedia.kv.get("hot_history");
    const batch = symedia.util.sha256(JSON.stringify(fresh));
    if (batch === index?.batch) return;
    const old = index?.parts?.slice() || [];
    const occupied = new Set(old.map(p=>p.slot));
    let tail = Array.isArray(index) ? index.map(compactRecord) : [];
    if (old.length) tail = readPart(old.shift());
    // A crash after writing history but before saving the cursor can replay pending rows.
    const ids = new Set(fresh.map(r=>JSON.stringify(r)));
    const head = fresh.concat(tail.filter(r=>!ids.has(JSON.stringify(r)))).slice(0,HISTORY_MAX);
    const parts = [];
    let slot = 0;
    for (let start=0; start<head.length;) {
        while (occupied.has(slot)) slot++;
        const n = (head.length - start) % SEGMENT_SIZE || SEGMENT_SIZE;
        const value = head.slice(start,start+n);
        start += n;
        noteSdkCall();
        symedia.kv.set({key:HISTORY_PREFIX+slot, value});
        parts.push({slot:slot++,n:value.length});
    }
    let length = head.length;
    for (const part of old) {
        if (length === HISTORY_MAX) break;
        const n = Math.min(part.n, HISTORY_MAX-length);
        parts.push({slot:part.slot,n});
        length += n;
    }
    symedia.kv.set({key:"hot_history_v2", value:{parts, length, batch}});
}
function clearHistory() {
    symedia.kv.delete("hot_history");
    symedia.kv.delete("hot_history_v2");
    symedia.kv.delete("hot_last_metrics");
    for(let slot=0;slot<22;slot++) symedia.kv.delete(HISTORY_PREFIX+slot);
}

function formatCST(iso) {
    if (!iso) return "";
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return "";
    return new Date(ts + 8 * 3600000).toISOString().slice(5, 16).replace("T", " ");
}

function buildResultView(metrics, rawRecords, input = {}, startedAt, finishedAt) {
    const list = Array.isArray(rawRecords) ? rawRecords : [];
    const highlights = list.filter(r => r && (!startedAt || r.time >= startedAt) &&
        (!finishedAt || r.time <= finishedAt) && ["subscribed","dry_run","failed"].includes(r.status))
        .sort((a,b)=>Number(b.status==="subscribed")-Number(a.status==="subscribed"));
    const size = input.page_size === 5 ? 5 : 20;
    const page = (rows, p) => Math.max(1,Math.min(Math.ceil(rows.length / size), Math.floor(Number(p)) || 1));
    const hp = page(highlights, input.highlight_page), rp = page(list, input.history_page);
    const slice = (rows,p) => rows.slice((p-1)*size,p*size).map(compactRecord);
    return {metrics, highlights:slice(highlights,hp), records:slice(list,rp),
        history:{size,records:list.length,highlights:highlights.length,history_page:rp,highlight_page:hp}};
}

function viewHistory(input = {}) {
    const history = loadHistory();
    const last = symedia.kv.get("hot_last_metrics");
    if (last && Array.isArray(last.metrics) && last.metrics.length) {
        const metrics = last.finished_at
            ? [{label: "上次完成", value: formatCST(last.finished_at)}, ...last.metrics]
            : last.metrics;
        return buildResultView(metrics,history,input,last.started_at,last.finished_at);
    }
    const counts = {};
    for (const r of history) counts[r.status] = (counts[r.status] || 0) + 1;
    const metrics = [{label:"累计历史", value:history.length}];
    for (const [status,label] of Object.entries(labels)) metrics.push({label,value:counts[status] || 0});
    return buildResultView(metrics,history,input);
}

function notify(created) {
    try {
        if (!Object.values(symedia.notify.channels()).some(Boolean)) return;
        const lines = created.slice(0, 20).map(entry => `· ${entry.title}`);
        if (created.length > 20) lines.push(`…等共 ${created.length} 部`);
        symedia.notify.send({title: `热播自动订阅新增 ${created.length} 部`, text: lines.join("\n"),
            dedupe_key: symedia.util.sha256(JSON.stringify(created.map(entry => entry.uid).sort()))});
    } catch (err) {
        if (err.name !== "SymediaError") throw err;
        symedia.log.warn(`订阅已创建，通知发送失败（${err.code}）`);
    }
}

function manualItem(input) {
    const title = input.title?.trim() || "";
    const tmdb_id = Number(input.tmdb_id || 0);
    const type = input.type || "tv";
    if (!title && !tmdb_id) throw Error("请输入片名或 TMDB ID");
    if (!["movie", "tv"].includes(type)) throw Error("媒体类型无效");
    return {title, tmdb_id, type, season: Number(input.season || 0), year: yearOf(input.year)};
}

function chartDigest(rows) {
    return symedia.util.sha256(JSON.stringify(rows.map(r => [r.type, r.tmdb_id, r.douban_id, r.title])));
}

// A hard stop prevents catch/finally from running. Keep the next unprocessed
// position in KV independently of the shorter-lived host continuation.
function saveCursor(key, ttl, value) {
    if (jsonBytes(value) >= 56 * 1024) {
        if (value.rows) {
            value.digest = chartDigest(value.rows);
            delete value.rows;
        }
        if (value.pending && jsonBytes(value) >= 56 * 1024) value.pending = value.pending.map(compactRecord);
        if (jsonBytes(value) >= 56 * 1024) delete value.pending;
        if (jsonBytes(value) >= 56 * 1024) delete value.created;
    }
    noteSdkCall();
    symedia.kv.set({key, value, ttl_seconds: ttl});
}

const recoveryTimes = new Set(["08:45", "09:30", "09:45", "10:30", "10:45"]);

function sync(ctx, settings) {
    const {input, checkpoint} = ctx;
    const manual = input.action === "subscribe_item";
    const selected = input.source_key ? [input.source_key] : settings.sources ?? Object.keys(charts);
    if (selected.some(key => !Object.hasOwn(charts, key))) throw Error("未知榜单");
    const keys = manual ? ["manual"] : selected.filter(key => !input.group || charts[key].group === input.group);
    if (input.group && !Object.values(charts).some(chart => chart.group === input.group)) throw Error("未知平台");
    const scope = input.source_key || input.group;
    const cursorKey = settings.dry_run || manual ? `preview:${checkpoint?.state.task || ctx.task_id}` : scope ? `sync_cursor:${scope}` : "sync_cursor";
    const signature = symedia.util.sha256(JSON.stringify([settings, keys]));
    const saved = symedia.kv.get(cursorKey);
    const resume = saved?.signature === signature && keys.includes(saved.source_key) ? saved : null;
    if (checkpoint && !resume) throw Error("同步配置或断点已改变，请重新执行");
    const live = !manual && !settings.dry_run;
    // Reserve these slots for an unfinished full run. Do not touch remote
    // services, create subscriptions or overwrite metrics on an idle tick.
    if (!checkpoint && ctx.trigger === "schedule" && !scope && !manual && !resume) {
        const clock = formatCST(new Date().toISOString()).slice(6);
        if (recoveryTimes.has(clock)) {
            return {metrics: [{label: "自动补跑", value: "无待续扫断点"}], records: [], highlights: []};
        }
    }
    const seen = new Set(resume?.seen);
    const stats = resume?.stats || checkpoint?.state.stats || {};
    const created = resume?.created || checkpoint?.state.created || [];
    const progress = resume?.progress || checkpoint?.progress || {processed: 0, succeeded: 0, failed: 0};
    if (live && resume?.pending?.length) saveHistory(resume.pending);
    const records = [];
    const time = new Date().toISOString();
    const startedAt = resume?.startedAt || time;
    let index = resume ? keys.indexOf(resume.source_key) : 0;
    let rows = resume?.rows;
    let itemIndex = resume?.item_index || 0;
    let paused;
    const sliceEnd = Date.now() + SLICE_MS;
    function persist(next, pending) {
        const value = {signature, startedAt, source_key: keys[index], item_index: next, rows, seen: [...seen]};
        if (live && paused !== quota) Object.assign(value, {stats, progress, created, pending});
        saveCursor(cursorKey, settings.dry_run ? 3600 : 604800, value);
    }
    if (live && !resume && keys.length) persist(0);
    const list = symedia.kv.get("blocklist") || [];
    const client = makeClient(settings);
    for (; index < keys.length; index++) {
        const source_key = keys[index];
        const {group, title: source} = manual ? {group: "manual", title: "手动订阅"} : charts[source_key];
        const rules = manual ? null : rulesFor(settings, group);
        try {
            if (records.length && Date.now() >= sliceEnd) throw pause;
            budget();
            if (!rows) rows = manual ? [manualItem(input)] : readChart(client, source_key, rules, false);
            if (itemIndex && resume?.digest && chartDigest(rows) !== resume.digest) itemIndex = 0;
        } catch (err) {
            if (err === pause) {
                paused = pause;
                break;
            }
            if (manual) throw err;
            symedia.log.warn(`${source} 获取失败（${err.message}）`);
            progress.failed++;
            itemIndex = 0;
            continue;
        }
        for (; itemIndex < rows.length; itemIndex++) {
            const item = rows[itemIndex];
            const record = {time, source_key, group, source, type: item.type, title: item.title, year: item.year,
                vote: item.vote, poster: item.poster, tmdb_id: item.tmdb_id, uid: `${source_key}:${item.title}`};
            try {
                if (records.length && Date.now() >= sliceEnd) throw pause;
                const remaining = budget().subscription_creates_remaining;
                [record.status, record.reason] = subscribe(client, settings, list, rules, item, record, seen, remaining);
            } catch (err) {
                if (err === pause || err === quota) {
                    paused = err;
                    break;
                }
                if (err.name !== "SymediaError") throw err;
                record.status = "failed";
                record.reason = err.code;
            }
            if (record.status === "subscribed") {
                const entry = {uid: record.uid};
                if (created.length < 20) {
                    const suffix = record.type === "tv" ? ` · S${String(record.season).padStart(2, "0")}` : "";
                    entry.title = `[${source}] ${record.title.slice(0, 100)}${suffix}`;
                }
                created.push(entry);
                progress.succeeded++;
            }
            if (record.status === "failed") progress.failed++;
            if (record.season && record.status !== "failed") seen.add(record.uid);
            progress.processed++;
            stats[record.status] = (stats[record.status] || 0) + 1;
            records.push(record);
            if (live && (records.length % SAVE_EVERY === 0 || record.status === "subscribed")) {
                persist(itemIndex + 1, records);
            }
        }
        if (paused) break;
        itemIndex = 0;
        rows = undefined;
    }
    if (!settings.dry_run) saveHistory(records);
    if (paused) {
        const cursor = keys[index];
        if (!manual || paused === pause) persist(itemIndex);
        if (paused === pause) {
            const state = {task: checkpoint?.state.task || ctx.task_id, stats, created};
            return {...symedia.runtime.checkpoint({cursor, progress, state, continue: true}), records};
        }
    } else if (saved || (live && keys.length)) symedia.kv.delete(cursorKey);
    if (checkpoint) symedia.runtime.checkpoint({cursor: paused ? keys[index] : "done", progress, continue: false});
    if (created.length && settings.notify_on_create !== false) notify(created);
    const metrics = [{label: "扫描条目", value: progress.processed}];
    for (const [status, label] of Object.entries(labels)) {
        metrics.push({label, value: status === "failed" ? progress.failed : stats[status] || 0});
    }
    if (paused === quota) metrics.push({label: "订阅配额已用完", value: manual ? "请稍后重试" : "待下次同步"});
    if (!settings.dry_run && !manual) {
        symedia.kv.set({key: "hot_last_metrics", value: {started_at: startedAt, finished_at: new Date().toISOString(), metrics}});
    }
    symedia.log.info(`热播自动订阅扫描 ${progress.processed} 条，新增 ${progress.succeeded} 部，失败 ${progress.failed} 条`);
    return buildResultView(metrics, live ? loadHistory() : records, {}, startedAt);
}

function main(ctx) {
    const input = ctx.input || {};
    if (input.action === "view_history") return viewHistory(input);
    if (input.action === "clear_history") {
        clearHistory();
        return {highlights: [], records: []};
    }
    if (input.action === "block_add" || input.action === "block_remove") {
        return updateBlocks(symedia.kv.get("blocklist") || [], input);
    }
    if (input.action && input.action !== "subscribe_item") throw Error("未知操作");
    const settings = symedia.settings.get();
    if (ctx.trigger === "discover") return discover(makeClient(settings), settings, input);
    settings.dry_run = input.dry_run ?? settings.dry_run;
    return sync(ctx, settings);
}
