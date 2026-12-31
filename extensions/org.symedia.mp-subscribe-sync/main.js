const ENDPOINT_ID = "moviepilot";
const EXTENSION_ID = "org.symedia.mp-subscribe-sync";
const CURSOR_KEY = "mp_sync_cursor_v5";
const OWNED_KEY = "mp_created_tv_v1";
const UPDATE_GUARD = "mp_update_guard_v1";
const SLICE_MS = 6000;
const FINISH_MS = 10000;
const PUSHED_MP_KEY = "mp_pushed_keys_v1";
const LAST_RESULT_KEY = "mp_last_result_v1";
const MAX_KV_BYTES = 54 * 1024;
const MAX_RECORDS = 160;
const PAUSE_SIGNAL = Symbol("pause");

let httpCalls = 0;
let cachedBudget = null;
let budgetDeadline = 0;
let localCallsSinceBudget = 0;

function asInt(val, fallback) {
    const n = parseInt(val, 10);
    return Number.isFinite(n) ? n : fallback;
}

function asStr(val) {
    return val === null || val === undefined ? "" : String(val).trim();
}

function normalizeMediaType(rawType) {
    const t = asStr(rawType).toLowerCase();
    if (t === "电影" || t === "movie") return "movie";
    if (t === "电视剧" || t === "tv" || t === "series") return "tv";
    return "";
}

function jsonByteLen(obj) {
    const s = JSON.stringify(obj);
    let bytes = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 38 || c === 60 || c === 62 || c === 0x2028 || c === 0x2029) bytes += 6;
        else if (c < 0x80) bytes += 1;
        else if (c < 0x800) bytes += 2;
        else if (c >= 0xd800 && c <= 0xdbff) {
            bytes += 4;
            i += 1;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

function checkBudget(minCalls, needHttp, force) {
    const need = minCalls || 14;
    if (needHttp && httpCalls >= 12) {
        throw PAUSE_SIGNAL;
    }
    const now = Date.now();
    if (cachedBudget && budgetDeadline - now < FINISH_MS + 4000) {
        throw PAUSE_SIGNAL;
    }
    localCallsSinceBudget += 1;
    const estRem = cachedBudget ? cachedBudget.calls_remaining - localCallsSinceBudget : 0;
    if (force || !cachedBudget || localCallsSinceBudget >= 8 || estRem <= need + 8 || budgetDeadline - now < 12000) {
        const b = symedia.runtime.budget();
        cachedBudget = b;
        budgetDeadline = Math.min(budgetDeadline || Infinity, now + b.remaining_ms);
        localCallsSinceBudget = 0;
        if (b.calls_remaining < need || budgetDeadline - Date.now() < FINISH_MS + 4000) {
            throw PAUSE_SIGNAL;
        }
        return b;
    }
    if (estRem < need) {
        throw PAUSE_SIGNAL;
    }
    return cachedBudget;
}

function beforeSymediaWrite() {
    checkBudget(16, false, true);
    // The host's create/update operation does not accept an HTTP timeout.
    if (budgetDeadline - Date.now() < 30000 + FINISH_MS) throw PAUSE_SIGNAL;
}

function buildMpResultView(metrics, records) {
    const list = Array.isArray(records) ? records : [];
    const completed = list.filter(r => r && r.direction === "MP→SM" && r.type_label === "剧集" &&
        (r.completed === true || (r.reason === "Emby 已完整入库，跳过" &&
        /共[1-9]\d*集/.test(r.ep_info) && /洗版$/.test(r.ep_info)))).map(r => ({
        ...r, ep_info: (asStr(r.ep_info).match(/共\d+集/) || ["集数完整"])[0] + " · 已齐集",
        reason: r.completed ? r.reason : "订阅完成，Emby 集数完整，跳过同步到 Symedia，等待 MP 洗版归档"
    }));
    const summary = Array.isArray(metrics) ? metrics.slice() : [];
    if (!summary.some(m => m.label === "齐集跳过 · 待 MP 归档")) {
        summary.push({label:"齐集跳过 · 待 MP 归档",value:completed.length});
    }
    const highlights = list.filter(r => {
        const rs = asStr(r && r.reason);
        return /已同步|已反向同步|已对齐|预览|失败|拒绝|待核对/.test(rs);
    }).slice(0, 30);
    return {
        metrics: summary,
        completed,
        highlights,
        records: list.slice(0, 50)
    };
}

function saveLastResultSafe(metrics, records) {
    try {
        const ts = new Date(Date.now() + 8 * 3600000).toISOString().slice(5, 16).replace("T", " ");
        const fullMetrics = [{ label: "上次完成", value: ts }, ...(metrics || [])];
        let recs = Array.isArray(records) ? records.slice(0, MAX_RECORDS) : [];
        let payload = { metrics: fullMetrics, records: recs };
        while (recs.length > 0 && jsonByteLen(payload) > MAX_KV_BYTES) {
            recs = recs.slice(0, Math.floor(recs.length * 0.75));
            payload = { metrics: fullMetrics, records: recs };
        }
        symedia.kv.set({ key: LAST_RESULT_KEY, value: payload });
    } catch (_e) {}
}

function ensureTokenConfigured() {
    const secrets = symedia.secrets.list() || [];
    const ok = secrets.some(s => s && s.ref === "mp_api_token" && s.configured);
    if (!ok) {
        throw new Error("请先在「MoviePilot API Token」配置并保存 API Token");
    }
}

function fetchMpSubscribes(settings) {
    ensureTokenConfigured();
    checkBudget(16, true);
    const timeoutMs = Math.min(20000, budgetDeadline - Date.now() - FINISH_MS);
    httpCalls += 1;
    const res = symedia.http.request({
        endpoint: ENDPOINT_ID,
        path: "/api/v1/subscribe/list",
        method: "GET",
        headers: { Accept: "application/json" },
        response_type: "json",
        proxy: settings.use_proxy ? "host" : "direct",
        credential_ref: "mp_api_token",
        timeout_ms: timeoutMs
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`MoviePilot 列表接口返回 HTTP ${res.status}`);
    }
    if (!Array.isArray(res.body)) {
        throw new Error("MoviePilot 返回数据格式异常（非订阅列表数组）");
    }
    return res.body;
}

function createMpSubscribe(settings, item) {
    ensureTokenConfigured();
    checkBudget(14, true, true);
    const timeoutMs = Math.min(15000, budgetDeadline - Date.now() - FINISH_MS);
    const type = item.t === "m" ? "movie" : "tv";
    const payload = {
        name: item.n,
        type: type === "movie" ? "电影" : "电视剧",
        tmdbid: item.id
    };
    if (item.y > 0) payload.year = String(item.y);
    if (type === "tv") {
        payload.season = Math.max(1, asInt(item.s, 1));
        if (item.te >= 1 && item.te <= 2000) payload.total_episode = item.te;
        if (item.se > 1) payload.start_episode = item.se;
    }
    httpCalls += 1;
    const res = symedia.http.request({
        endpoint: ENDPOINT_ID,
        path: "/api/v1/subscribe/",
        method: "POST",
        headers: { Accept: "application/json" },
        json: payload,
        response_type: "json",
        proxy: settings.use_proxy ? "host" : "direct",
        credential_ref: "mp_api_token",
        timeout_ms: timeoutMs
    });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`MP 新增订阅返回 HTTP ${res.status}`);
    }
    return res.body || { success: true };
}

function callSubListPage(page, pageSize, mode) {
    if (mode === "page_count") return symedia.subscriptions.list({ page, count: pageSize });
    if (mode === "limit_offset") return symedia.subscriptions.list({ limit: pageSize, offset: (page - 1) * pageSize });
    return symedia.subscriptions.list();
}

function listAllSymediaSubscribes() {
    const out = [];
    const seenIds = new Set();
    const pageSize = 50;
    let mode = "page_count";
    for (let page = 1; page <= 20; page++) {
        checkBudget(14, false);
        let res;
        if (page === 1) {
            const modes = ["page_count", "limit_offset", "bare"];
            let lastErr = null;
            for (let m = 0; m < modes.length; m++) {
                try {
                    res = callSubListPage(1, pageSize, modes[m]);
                    mode = modes[m];
                    lastErr = null;
                    break;
                } catch (err) {
                    lastErr = err;
                    if (!(err && err.name === "SymediaError" && err.code === "INVALID_ARGUMENT")) throw err;
                }
            }
            if (lastErr) throw lastErr;
        } else {
            res = callSubListPage(page, pageSize, mode);
        }
        const batch = Array.isArray(res) ? res : (res && Array.isArray(res.items) ? res.items : []);
        if (!batch.length) break;
        let added = 0;
        for (let i = 0; i < batch.length; i++) {
            const sub = batch[i] || {};
            const sid = asStr(sub.id || sub.subscription_id);
            if (sid && seenIds.has(sid)) continue;
            if (sid) seenIds.add(sid);
            out.push(sub);
            added += 1;
        }
        if (mode === "bare" || added === 0 || batch.length < pageSize) break;
        if (res && res.has_more === false) break;
    }
    return out;
}

function parseBlockedSets(settings) {
    const titles = new Set();
    for (const t of (settings.blocked_titles || [])) {
        const s = asStr(t).toLowerCase();
        if (s) titles.add(s);
    }
    const tmdbIds = new Set();
    for (const id of (settings.blocked_tmdb_ids || [])) {
        const n = asInt(id, 0);
        if (n > 0) tmdbIds.add(n);
    }
    return { titles, tmdbIds };
}

function pushRecord(records, rec) {
    if (records.length < MAX_RECORDS) {
        records.push(rec);
    }
}

function parsePositiveIntList(raw, maxEp) {
    let arr = [];
    if (Array.isArray(raw)) {
        arr = raw;
    } else if (typeof raw === "string" && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) arr = parsed;
        } catch (err) {
            arr = raw.split(",");
        }
    }
    const set = new Set();
    const upper = maxEp > 0 ? maxEp : 2000;
    for (let i = 0; i < arr.length; i++) {
        const n = asInt(arr[i], 0);
        if (n >= 1 && n <= upper) set.add(n);
    }
    return Array.from(set).sort((a, b) => a - b);
}

function compressRanges(sortedNums) {
    if (!sortedNums || !sortedNums.length) return [];
    const ranges = [];
    let start = sortedNums[0];
    let prev = sortedNums[0];
    for (let i = 1; i < sortedNums.length; i++) {
        const cur = sortedNums[i];
        if (cur === prev + 1) {
            prev = cur;
        } else {
            ranges.push(start === prev ? start : [start, prev]);
            start = cur;
            prev = cur;
        }
    }
    ranges.push(start === prev ? start : [start, prev]);
    return ranges;
}

function expandRanges(ranges) {
    const out = [];
    if (!Array.isArray(ranges)) return out;
    for (let i = 0; i < ranges.length; i++) {
        const item = ranges[i];
        if (Array.isArray(item) && item.length === 2) {
            const a = asInt(item[0], 0);
            const b = asInt(item[1], 0);
            if (a >= 1 && b >= a && b - a <= 2000) {
                for (let n = a; n <= b; n++) out.push(n);
            }
        } else {
            const n = asInt(item, 0);
            if (n >= 1 && n <= 2000) out.push(n);
        }
    }
    return out;
}

function normalizeSymediaItem(sub) {
    const type = normalizeMediaType(sub.type || sub.media_type);
    const tmdbId = asInt(sub.tmdb_id !== undefined ? sub.tmdb_id : sub.tmdbid, 0);
    const season = type === "tv" ? Math.max(1, asInt(sub.season, 1)) : 1;
    const totalEp = type === "tv"
        ? Math.max(0, asInt(sub.total_episode_count !== undefined ? sub.total_episode_count : sub.total_episode, 0))
        : 1;
    const startEp = type === "tv" ? Math.max(1, asInt(sub.start_episode, 1)) : 1;
    const transferred = type === "tv"
        ? parsePositiveIntList(sub.transfered_episodes, Math.max(totalEp, 2000))
        : [];
    return {
        id: asStr(sub.id || sub.subscription_id),
        type,
        tmdbId,
        season,
        title: asStr(sub.title || sub.name) || `TMDB#${tmdbId}`,
        year: asInt(sub.year, 0),
        totalEp,
        startEp,
        transferred,
        paused: Boolean(sub.paused),
        owner: asStr(sub.extension_id),
        ambiguous: type === "tv" && (!positiveNumber(sub.season, 2000) ||
            !positiveNumber(sub.tmdb_id ?? sub.tmdbid, Number.MAX_SAFE_INTEGER) || !!sub.episode_group),
        unmanaged: Boolean(sub.adopted || sub.governance_paused || sub.can_update === false)
    };
}

function savePushedMpSafe(pushedMap) {
    const keys = Object.keys(pushedMap);
    while (keys.length > 0 && jsonByteLen(pushedMap) > MAX_KV_BYTES) {
        const drop = keys.shift();
        delete pushedMap[drop];
    }
    symedia.kv.set({ key: PUSHED_MP_KEY, value: pushedMap });
}

function ownedKey(s, targetId) {
    return JSON.stringify([s.id, s.tmdbId, s.season, targetId]);
}

// Reading a subscription or matching its title/TMDB ID does not grant write access.
function mayCorrect(s, targetId, owned, blockedUpdates) {
    if (!s || !s.id || s.ambiguous || s.unmanaged || s.paused || blockedUpdates.includes(s.id)) return false;
    return s.owner ? s.owner === EXTENSION_ID : owned.includes(ownedKey(s, targetId));
}

function saveBoundedKeys(key, keys) {
    while (keys.length && jsonByteLen(keys) > MAX_KV_BYTES) keys.shift();
    symedia.kv.set({key, value: keys});
}

// Never interpret a title, quality score, season zero or a partial number as an episode.
function positiveNumber(value, limit) {
    if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value.trim()))) return 0;
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 && n <= limit ? n : 0;
}

function correctionTarget(item) {
    const declared = positiveNumber(item.total_episode, 2000);
    if (!declared || item.episode_group || !positiveNumber(item.season, 2000) ||
        !positiveNumber(item.tmdbid, Number.MAX_SAFE_INTEGER)) return null;
    let total = declared;
    // Only trust a contiguous run of recorded downloads beyond an automatic total.
    if (item.manual_total_episode === 0 || item.manual_total_episode === false) {
        let note = item.note;
        if (typeof note === "string") {
            try { note = JSON.parse(note); } catch (_) { note = null; }
        }
        if (Array.isArray(note)) {
            const episodes = new Set(note.map(v => positiveNumber(v, 2000)));
            while (episodes.has(total + 1)) total++;
        }
    }
    return {total, declared};
}

function buildWorkQueue(mpRaw, symRaw, settings, stats, records, pushedMp, owned = [], blockedUpdates = []) {
    const direction = asStr(settings.sync_direction || "both");
    const doMpToSym = direction === "both" || direction === "mp_to_symedia";
    const doSymToMp = direction === "both" || direction === "symedia_to_mp";

    const allowTypes = new Set(Array.isArray(settings.media_types) && settings.media_types.length
        ? settings.media_types
        : ["movie", "tv"]);
    const allowStates = new Set(Array.isArray(settings.mp_states) && settings.mp_states.length
        ? settings.mp_states.map(s => asStr(s).toUpperCase())
        : ["R", "N"]);
    const skipZeroLackTv = settings.skip_zero_lack_tv !== false;
    const onlyBestMovies = Boolean(settings.only_best_version_movies);
    const syncTotalEpisodes = settings.sync_total_episodes !== false;
    const syncEpisodeProgress = settings.sync_episode_progress !== false;
    const pushPausedSym = Boolean(settings.push_paused_symedia);
    const minYear = Math.max(0, asInt(settings.min_year, 0));
    const blocked = parseBlockedSets(settings);

    const symMap = new Map();
    const symNormList = [];
    for (let i = 0; i < symRaw.length; i++) {
        const s = normalizeSymediaItem(symRaw[i]);
        if (!s.type || s.tmdbId <= 0) continue;
        symNormList.push(s);
        const key = `${s.type}:${s.tmdbId}:${s.season}`;
        if (!symMap.has(key)) symMap.set(key, s);
        else symMap.get(key).ambiguous = true;
    }

    const mpAllKeys = new Set();
    const tasks = [];
    const seenMp = new Set();
    const missingKeys = new Set(mpRaw.filter(x => x && normalizeMediaType(x.type) === "tv" &&
        allowStates.has(asStr(x.state || "R").toUpperCase()) && asStr(x.lack_episode) !== "0")
        .map(x => `tv:${asInt(x.tmdbid,0)}:${Math.max(1,asInt(x.season,1))}`));
    const pairs = new Map();

    for (let i = 0; i < mpRaw.length; i++) {
        const item = mpRaw[i] || {};
        const type = normalizeMediaType(item.type);
        const tmdbId = asInt(item.tmdbid, 0);
        const season = type === "tv" ? Math.max(1, asInt(item.season, 1)) : 1;
        if (type && tmdbId > 0) {
            mpAllKeys.add(`${type}:${tmdbId}:${season}`);
        }
        if (!doMpToSym) continue;

        const title = asStr(item.name) || `#${item.id || i}`;
        const state = asStr(item.state || "R").toUpperCase();
        const yearNum = asInt(item.year, 0);
        const totalEp = type === "tv" ? Math.max(0, asInt(item.total_episode, 0)) : 1;
        const startEp = type === "tv" ? Math.max(1, asInt(item.start_episode, 1)) : 1;
        const lackEp = item.lack_episode === null || item.lack_episode === undefined
            ? -1
            : asInt(item.lack_episode, -1);
        const bestVersion = Boolean(item.best_version);

        const key = `${type}:${tmdbId}:${season}`;
        const existingSym = symMap.get(key);
        // Pending is an update-only exception. Never widen creation or reverse sync.
        const pendingUpdate = state === "P" && type === "tv" && existingSym &&
            syncTotalEpisodes && settings.sync_pending_totals !== false;
        if (!type || !allowTypes.has(type) || (!allowStates.has(state) && !pendingUpdate)) {
            stats.filtered += 1;
            continue;
        }
        if (minYear > 0 && yearNum > 0 && yearNum < minYear) {
            stats.filtered += 1;
            continue;
        }
        if (blocked.titles.has(title.toLowerCase()) || (tmdbId > 0 && blocked.tmdbIds.has(tmdbId))) {
            stats.filtered += 1;
            continue;
        }
        if (tmdbId <= 0) {
            stats.unrecognized += 1;
            pushRecord(records, {
                direction: "MP→SM",
                type_label: type === "movie" ? "电影" : "剧集",
                title,
                year: yearNum || "",
                season: type === "tv" ? `S${season}` : "-",
                ep_info: bestVersion ? "洗版" : "普通",
                tmdb_id: "",
                reason: "MP 缺少 TMDB ID，跳过"
            });
            continue;
        }

        if (existingSym) {
            if (type !== "tv" || !syncTotalEpisodes || existingSym.paused || state === "S") {
                stats.already_synced += 1;
                continue;
            }
            const target = correctionTarget(item);
            const prev = pairs.get(key);
            if (!prev || (target && target.total > prev.te)) {
                pairs.set(key, {existingSym, te: target?.total || 0, declared: target?.declared || 0,
                    title, yearNum, tmdbId, season, state});
            }
            continue;
        }
        if (type === "tv" && skipZeroLackTv && lackEp === 0) {
            stats.filtered += 1;
            if (bestVersion && totalEp >= startEp && !seenMp.has(key) && !missingKeys.has(key)) {
                seenMp.add(key);
                stats.completed = (stats.completed || 0) + 1;
                pushRecord(records, {direction:"MP→SM", type_label:"剧集", title, year:yearNum || "",
                    season:`S${season}`, tmdb_id:tmdbId, ep_info:`共${totalEp}集 · 洗版`, completed:true,
                    reason:"订阅完成，MP 缺集为 0，跳过同步到 Symedia，等待 MP 洗版归档"});
            }
            continue;
        }
        if (seenMp.has(key)) continue;
        seenMp.add(key);
        if (type === "movie" && onlyBestMovies && !bestVersion) {
            stats.filtered += 1;
            continue;
        }

        const mpEps = (type === "tv" && syncEpisodeProgress)
            ? parsePositiveIntList(item.note, totalEp >= 1 ? totalEp : 2000)
            : [];
        const createTask = {
            op: "ms",
            t: type === "movie" ? "m" : "t",
            id: tmdbId,
            s: season,
            n: title.slice(0, 64),
            y: yearNum,
            te: totalEp,
            se: startEp,
            le: lackEp,
            bv: bestVersion ? 1 : 0
        };
        if (mpEps.length > 0) {
            createTask.tr = compressRanges(mpEps);
        }
        tasks.push(createTask);
    }

    // Process corrections before slow Emby lookups or new subscriptions.
    for (const {existingSym: sub, te, declared, title, yearNum, tmdbId, season, state} of pairs.values()) {
        if (state === "P" && te) {
            stats.pending_checked = (stats.pending_checked || 0) + 1;
            if (mayCorrect(sub, asStr(settings.target_id), owned, blockedUpdates)) {
                stats.pending_owned = (stats.pending_owned || 0) + 1;
            }
        }
        if (te <= sub.totalEp) {
            stats.already_synced += 1;
            continue;
        }
        const via = (state === "P" ? "MP 待定" : "MP") +
            (te > declared ? `，标注 ${declared} 集，连续下载至 ${te} 集` : " 总集数");
        if (!mayCorrect(sub, asStr(settings.target_id), owned, blockedUpdates)) {
            stats.review = (stats.review || 0) + 1;
            pushRecord(records, {
                direction: "集数纠偏", type_label: "剧集", title, year: yearNum || "",
                season: `S${season}`, tmdb_id: tmdbId,
                ep_info: `总集数 ${sub.totalEp}→${te}（${via}）`,
                reason: blockedUpdates.includes(sub.id) ? "待核对：上次更新未确认，暂停重试" :
                    sub.ambiguous ? "待核对：季号或订阅不唯一" : "待核对：其他来源或未确认管理权限，未改动"
            });
            continue;
        }
        tasks.push({op: "u", sid: sub.id, t: "t", id: tmdbId, s: season,
            n: title.slice(0, 64), y: yearNum, te, ote: sub.totalEp, via});
    }
    tasks.reverse();

    if (doSymToMp) {
        const seenSym = new Set();
        for (let i = 0; i < symNormList.length; i++) {
            const s = symNormList[i];
            if (!allowTypes.has(s.type)) continue;
            if (s.paused && !pushPausedSym) {
                stats.filtered += 1;
                continue;
            }
            if (minYear > 0 && s.year > 0 && s.year < minYear) {
                stats.filtered += 1;
                continue;
            }
            if (blocked.titles.has(s.title.toLowerCase()) || blocked.tmdbIds.has(s.tmdbId)) {
                stats.filtered += 1;
                continue;
            }
            const key = `${s.type}:${s.tmdbId}:${s.season}`;
            if (seenSym.has(key)) continue;
            seenSym.add(key);

            if (mpAllKeys.has(key)) {
                stats.already_synced += 1;
                continue;
            }
            const shortKey = `${s.type === "movie" ? "m" : "t"}:${s.tmdbId}:${s.season}`;
            if (pushedMp && pushedMp[shortKey] !== undefined && s.totalEp <= asInt(pushedMp[shortKey], 0)) {
                stats.already_synced += 1;
                continue;
            }
            tasks.push({
                op: "sm",
                t: s.type === "movie" ? "m" : "t",
                id: s.tmdbId,
                s: s.season,
                n: s.title.slice(0, 64),
                y: s.year,
                te: s.totalEp,
                se: s.startEp,
                le: -1,
                bv: 0
            });
        }
    }

    return tasks;
}

function inspectEmby(serverId, type, tmdbId, season, totalEp, startEp) {
    const query = { server_id: serverId, type, tmdb_id: tmdbId };
    if (type === "movie") {
        checkBudget(12, false);
        const res = symedia.emby.exists(query);
        return { complete: Boolean(res && res.exists), firstMissing: 1, existingCount: res && res.exists ? 1 : 0 };
    }
    checkBudget(12, false);
    const seriesList = symedia.emby.find(query) || [];
    if (!seriesList.length) {
        return { complete: false, firstMissing: startEp, existingCount: 0 };
    }
    const existing = new Set();
    for (let i = 0; i < seriesList.length; i++) {
        checkBudget(10, false);
        const eps = symedia.emby.episodes({ server_id: serverId, item_id: seriesList[i].id, season }) || [];
        for (let j = 0; j < eps.length; j++) {
            const ep = eps[j];
            if (ep && ep.season === season && ep.episode > 0) {
                existing.add(ep.episode);
            }
        }
    }
    if (existing.size === 0) {
        return { complete: false, firstMissing: startEp, existingCount: 0 };
    }
    if (totalEp > 0 && totalEp >= startEp) {
        let firstMissing = 0;
        for (let e = startEp; e <= totalEp; e++) {
            if (!existing.has(e)) {
                firstMissing = e;
                break;
            }
        }
        if (firstMissing === 0) {
            return { complete: true, firstMissing: totalEp + 1, existingCount: existing.size };
        }
        return { complete: false, firstMissing, existingCount: existing.size };
    }
    let nextEp = startEp;
    while (existing.has(nextEp)) {
        nextEp += 1;
    }
    return { complete: false, firstMissing: nextEp, existingCount: existing.size };
}

function formatEpInfo(task, resolvedStartEp) {
    if (task.op === "u") {
        return `总集数 ${task.ote}→${task.te}（${task.via}）`;
    }
    const wash = task.op === "sm" ? "MP默认" : (task.bv ? "洗版" : "普通");
    if (task.t === "m") return wash;
    const parts = [];
    if (task.te > 0) parts.push(`共${task.te}集`);
    if (task.le >= 0) parts.push(`缺${task.le}`);
    if (resolvedStartEp > 1) parts.push(`从E${resolvedStartEp}`);
    parts.push(wash);
    return parts.join(" · ");
}

function saveCursorSafe(state, key) {
    const payload = {
        run: state.run,
        signature: state.signature,
        no_progress: state.no_progress,
        index: state.index,
        tasks: state.tasks.slice(state.index),
        stats: state.stats,
        created_sm: state.created_sm.slice(0, 60),
        created_mp: state.created_mp.slice(0, 60),
        updated_ep: state.updated_ep.slice(0, 40),
        records: state.records.slice(0, MAX_RECORDS),
        dry_run: state.dry_run,
        mp_total: state.mp_total,
        sym_total: state.sym_total
    };
    // Split oversized queues instead of discarding work at the tail.
    if (jsonByteLen(payload) > MAX_KV_BYTES) {
        let chunk = [], bytes = 2;
        payload.parts = 0;
        function flush() {
            symedia.kv.set({ key: key + ":" + payload.parts++, value: chunk, ttl_seconds: 3600 });
            chunk = [];
            bytes = 2;
        }
        for (const task of payload.tasks) {
            const len = jsonByteLen(task) + 1;
            if (bytes + len > MAX_KV_BYTES && chunk.length) flush();
            chunk.push(task);
            bytes += len;
        }
        if (chunk.length) flush();
        payload.tasks = [];
        while (payload.records.length && jsonByteLen(payload) > MAX_KV_BYTES) payload.records.pop();
    }
    symedia.kv.set({ key, value: payload, ttl_seconds: 3600 });
}

function sendSyncNotify(createdSm, createdMp, updatedEp) {
    const total = createdSm.length + createdMp.length + updatedEp.length;
    if (total === 0) return;
    try {
        const lines = [];
        for (let i = 0; i < Math.min(12, createdSm.length); i++) {
            const c = createdSm[i];
            const tag = c.type === "movie" ? "电影" : `剧集 S${c.season}`;
            const extra = c.start_ep > 1 ? ` (从E${c.start_ep}起)` : "";
            lines.push(`· [MP→SM·${tag}] ${c.title}${extra}`);
        }
        if (createdSm.length > 12) lines.push(`  …MP→SM 共新增 ${createdSm.length} 部`);
        for (let i = 0; i < Math.min(12, createdMp.length); i++) {
            const c = createdMp[i];
            const tag = c.type === "movie" ? "电影" : `剧集 S${c.season}`;
            lines.push(`· [SM→MP·${tag}] ${c.title}`);
        }
        if (createdMp.length > 12) lines.push(`  …SM→MP 共新增 ${createdMp.length} 部`);
        for (let i = 0; i < Math.min(8, updatedEp.length); i++) {
            const u = updatedEp[i];
            lines.push(`· [集数对齐] ${u.title} S${u.season}: ${u.desc || `${u.from}→${u.to}`}`);
        }
        const dedupeSrc = JSON.stringify({
            sm: createdSm.map(x => `${x.type}:${x.tmdb_id}:${x.season}`).sort(),
            mp: createdMp.map(x => `${x.type}:${x.tmdb_id}:${x.season}`).sort(),
            ep: updatedEp.map(x => `${x.tmdb_id}:${x.season}:${x.to}`).sort()
        });
        symedia.notify.send({
            title: `MP↔Symedia 同步完成（SM+${createdSm.length} / MP+${createdMp.length} / 集数更新${updatedEp.length}）`,
            text: lines.join("\n"),
            dedupe_key: symedia.util.sha256(dedupeSrc)
        });
    } catch (err) {
        if (err && err.name === "SymediaError") {
            symedia.log.warn(`同步已完成，通知发送失败（${err.code}）`);
            return;
        }
        throw err;
    }
}

function buildMetrics(state, scanned, extraNote) {
    const s = state.stats || {};
    const metrics = [
        { label: "MP / SM 现有", value: `${state.mp_total} / ${state.sym_total}` },
        { label: "本次待处理", value: `${scanned} / ${(state.tasks || []).length}` },
        { label: "MP→SM 新增", value: s.created_sm || 0 },
        { label: "SM→MP 新增", value: s.created_mp || 0 },
        { label: "总集数纠偏", value: s.updated_ep || 0 },
        { label: "待定已核对 / 可管理", value: [s.pending_checked || 0, s.pending_owned || 0].join(" / ") },
        { label: "纠偏待核对", value: s.review || 0 },
        { label: "预览命中", value: s.dry_run || 0 },
        { label: "两侧已同步", value: s.already_synced || 0 },
        { label: "Emby 已入库", value: s.emby_exists || 0 },
        { label: "齐集跳过 · 待 MP 归档", value: s.completed || 0 },
        { label: "已过滤 / 缺ID", value: `${s.filtered || 0} / ${s.unrecognized || 0}` },
        { label: "失败", value: s.failed || 0 }
    ];
    if (extraNote) {
        metrics.push({ label: "说明", value: extraNote });
    }
    return metrics;
}

function main(ctx) {
    httpCalls = 0;
    cachedBudget = null;
    budgetDeadline = 0;
    localCallsSinceBudget = 0;
    const started = Date.now();
    const sliceEnd = started + SLICE_MS;
    const input = (ctx && ctx.input) || {};
    const trigger = (ctx && ctx.trigger) || "manual";

    if (input.action === "view_history") {
        const saved = symedia.kv.get(LAST_RESULT_KEY);
        if (saved && typeof saved === "object") {
            return buildMpResultView(saved.metrics, saved.records);
        }
        return {
            metrics: [{ label: "状态", value: "暂无同步历史" }],
            highlights: [],
            records: []
        };
    }

    if (input.action === "clear_state") {
        symedia.kv.delete(CURSOR_KEY);
        symedia.kv.delete(CURSOR_KEY + ":preview");
        symedia.kv.delete(UPDATE_GUARD);
        symedia.kv.delete(PUSHED_MP_KEY);
        symedia.kv.delete(LAST_RESULT_KEY);
        symedia.log.info("已重置同步断点、纠偏未确认标记、反向推送去重记录和上次结果");
        return {
            metrics: [{ label: "状态", value: "已重置" }],
            highlights: [],
            records: []
        };
    }

    const settings = symedia.settings.get() || {};
    const checkpoint = ctx && ctx.checkpoint;
    const isContinuation = !checkpoint?.state?.retryLoad && (Boolean(checkpoint) || trigger === "continuation");

    const dryRun = input.dry_run === true || Boolean(settings.dry_run) || Boolean(checkpoint?.state?.preview);
    const run = checkpoint?.state?.task || ctx?.task_id || "mp-sync";
    const cursorKey = CURSOR_KEY + (dryRun ? ":preview" : "");
    const signature = symedia.util.sha256(JSON.stringify(settings));
    const targetId = asStr(settings.target_id);
    const embyServerId = asStr(settings.emby_server_id);
    const skipInEmby = settings.skip_in_emby !== false;
    const continueFromEmby = settings.continue_from_emby !== false;
    const maxCreate = Math.max(0, asInt(settings.max_create_per_run, 30));

    let state = null;
    let hadSavedCursor = false;
    if (isContinuation) {
        state = symedia.kv.get(cursorKey);
        if (!state || state.run !== run || state.signature !== signature || state.dry_run !== dryRun) {
            throw Error("同步配置或任务已改变，已停止使用旧断点");
        }
        for (let part = 0; part < (state.parts || 0); part++) {
            const chunk = symedia.kv.get(cursorKey + ":" + part);
            if (!Array.isArray(chunk)) throw Error("断点分片未找到，请重新同步");
            state.tasks.push(...chunk);
        }
        state.tasks = new Array(state.index).concat(state.tasks);
        hadSavedCursor = true;
    }

    const owned = symedia.kv.get(OWNED_KEY) || [];
    const blockedUpdates = symedia.kv.get(UPDATE_GUARD) || [];
    const pushedMpRaw = symedia.kv.get(PUSHED_MP_KEY);
    const pushedMp = pushedMpRaw && typeof pushedMpRaw === "object" && !Array.isArray(pushedMpRaw) ? pushedMpRaw : {};
    let pushedMpDirty = false;

    if (!state) {
        let mpRaw, symRaw;
        try {
            mpRaw = fetchMpSubscribes(settings);
            symRaw = listAllSymediaSubscribes();
        } catch (err) {
            if (err !== PAUSE_SIGNAL) throw err;
            if (checkpoint?.state?.retryLoad) throw Error("连续两段读取订阅超时，已保留上次结果，下轮重试");
            return symedia.runtime.checkpoint({cursor:"reload",state:{task:run,preview:dryRun,retryLoad:true},
                progress:{processed:0,total:0,succeeded:0,failed:0},continue:true});
        }
        const stats = {
            created_sm: 0,
            created_mp: 0,
            updated_ep: 0,
            dry_run: 0,
            already_synced: 0,
            emby_exists: 0,
            filtered: 0,
            unrecognized: 0,
            failed: 0
        };
        const records = [];
        const tasks = buildWorkQueue(mpRaw, symRaw, settings, stats, records, pushedMp, owned, blockedUpdates);
        state = {
            run, signature,
            index: 0,
            tasks,
            stats,
            created_sm: [],
            created_mp: [],
            updated_ep: [],
            records,
            dry_run: dryRun,
            mp_total: mpRaw.length,
            sym_total: symRaw.length
        };
    }

    const effectiveDryRun = state.dry_run;
    const tasks = state.tasks || [];
    const stats = state.stats || {};
    const createdSm = state.created_sm || [];
    const createdMp = state.created_mp || [];
    const updatedEp = state.updated_ep || [];
    const records = state.records || [];
    let index = asInt(state.index, 0);
    const firstIndex = index;
    let refreshed = null;
    let paused = null;
    let hitLimitNote = "";

    for (; index < tasks.length; index++) {
        const task = tasks[index];
        const type = task.t === "m" ? "movie" : "tv";
        const season = type === "tv" ? Math.max(1, asInt(task.s, 1)) : 1;
        const typeLabel = type === "movie" ? "电影" : "剧集";
        const dirLabel = task.op === "sm" ? "SM→MP" : (task.op === "u" ? "集数纠偏" : "MP→SM");

        try {
            if ((index > firstIndex || !isContinuation) && Date.now() >= sliceEnd) throw PAUSE_SIGNAL;
            if (task.op === "u") {
                if (isContinuation && !refreshed) {
                    const current = buildWorkQueue(fetchMpSubscribes(settings), listAllSymediaSubscribes(),
                        settings, {filtered: 0, unrecognized: 0, already_synced: 0}, [], pushedMp, owned, blockedUpdates);
                    refreshed = new Map(current.filter(x => x.op === "u").map(x => [x.sid, x]));
                }
                if (refreshed) {
                    const fresh = refreshed.get(task.sid);
                    if (!fresh || fresh.id !== task.id || fresh.s !== season || fresh.te !== task.te) {
                        stats.review = (stats.review || 0) + 1;
                        pushRecord(records, {direction: dirLabel, type_label: typeLabel, title: task.n,
                            tmdb_id: task.id, season: `S${season}`, reason: "待核对：续跑时订阅状态已变化，未改动"});
                        continue;
                    }
                    task.ote = fresh.ote;
                    task.via = fresh.via;
                }
                if (effectiveDryRun) {
                    stats.dry_run += 1;
                    pushRecord(records, {
                        direction: dirLabel,
                        type_label: typeLabel,
                        title: task.n,
                        year: task.y || "",
                        season: `S${season}`,
                        ep_info: formatEpInfo(task, 1),
                        tmdb_id: task.id,
                        reason: `预览：总集数 ${task.ote}→${task.te}（${task.via}）`
                    });
                    continue;
                }
                beforeSymediaWrite();
                // A denied write can terminate the worker without running catch/finally.
                blockedUpdates.push(task.sid);
                saveBoundedKeys(UPDATE_GUARD, blockedUpdates);
                symedia.subscriptions.update({
                    id: task.sid,
                    total_episode_count: task.te
                });
                blockedUpdates.pop();
                saveBoundedKeys(UPDATE_GUARD, blockedUpdates);
                stats.updated_ep += 1;
                const desc = `总集数 ${task.ote}→${task.te}（${task.via}）`;
                updatedEp.push({ tmdb_id: task.id, season, title: task.n, from: task.ote, to: task.te, desc });
                pushRecord(records, {
                    direction: dirLabel,
                    type_label: typeLabel,
                    title: task.n,
                    year: task.y || "",
                    season: `S${season}`,
                    ep_info: formatEpInfo(task, 1),
                    tmdb_id: task.id,
                    reason: `已对齐：${desc}`
                });
                continue;
            }

            if (task.op === "ms") {
                let resolvedStartEp = type === "tv" ? Math.max(1, asInt(task.se, 1)) : 1;
                let embyNote = "";

                if (embyServerId && (skipInEmby || (type === "tv" && continueFromEmby))) {
                    const embyInfo = inspectEmby(embyServerId, type, task.id, season, task.te, resolvedStartEp);
                    if (skipInEmby && embyInfo.complete) {
                        stats.emby_exists += 1;
                        const done = type === "tv" && task.bv && task.te >= resolvedStartEp;
                        if (done) stats.completed = (stats.completed || 0) + 1;
                        pushRecord(records, {
                            direction: dirLabel,
                            type_label: typeLabel,
                            title: task.n,
                            year: task.y || "",
                            season: type === "tv" ? `S${season}` : "-",
                            ep_info: formatEpInfo(task, resolvedStartEp),
                            tmdb_id: task.id,
                            completed: Boolean(done),
                            reason: done ? "订阅完成，Emby 集数完整，跳过同步到 Symedia，等待 MP 洗版归档" : "Emby 已完整入库，跳过"
                        });
                        continue;
                    }
                    if (type === "tv" && continueFromEmby && embyInfo.firstMissing > resolvedStartEp) {
                        resolvedStartEp = embyInfo.firstMissing;
                        embyNote = `（Emby 已有 ${embyInfo.existingCount} 集，从 E${resolvedStartEp} 续订）`;
                    }
                }

                if (effectiveDryRun || !targetId) {
                    stats.dry_run += 1;
                    pushRecord(records, {
                        direction: dirLabel,
                        type_label: typeLabel,
                        title: task.n,
                        year: task.y || "",
                        season: type === "tv" ? `S${season}` : "-",
                        ep_info: formatEpInfo(task, resolvedStartEp),
                        tmdb_id: task.id,
                        reason: (effectiveDryRun ? "预览命中，待创建到 Symedia" : "未选择订阅目标") + embyNote
                    });
                    continue;
                }

                if (maxCreate > 0 && stats.created_sm >= maxCreate) {
                    hitLimitNote = `MP→SM 已达单次上限 (${maxCreate})`;
                    continue;
                }

                beforeSymediaWrite();
                const createReq = {
                    type,
                    tmdb_id: task.id,
                    season,
                    target_id: targetId,
                    idempotency_key: `mp:${type}:${task.id}:s${season}`
                };
                const trEps = (type === "tv" && task.tr) ? expandRanges(task.tr) : [];
                if (type === "tv") {
                    if (resolvedStartEp > 1) createReq.start_episode = resolvedStartEp;
                    if (task.te >= 1 && task.te <= 2000) createReq.total_episode_count = task.te;
                    if (trEps.length > 0) createReq.transfered_episodes = trEps;
                }
                let receipt;
                try {
                    receipt = symedia.subscriptions.create(createReq);
                } catch (createErr) {
                    if (createErr && createErr.name === "SymediaError" && createErr.code === "INVALID_ARGUMENT" && createReq.transfered_episodes) {
                        delete createReq.transfered_episodes;
                        beforeSymediaWrite();
                        receipt = symedia.subscriptions.create(createReq);
                    } else {
                        throw createErr;
                    }
                }
                if (receipt && receipt.created) {
                    const sid = asStr(receipt.id || receipt.subscription_id);
                    if (type === "tv" && sid) {
                        const key = ownedKey({id: sid, tmdbId: task.id, season}, targetId);
                        if (!owned.includes(key)) {
                            owned.push(key);
                            saveBoundedKeys(OWNED_KEY, owned);
                        }
                    }
                    stats.created_sm += 1;
                    createdSm.push({ type, tmdb_id: task.id, season, title: task.n, start_ep: resolvedStartEp });
                    pushRecord(records, {
                        direction: dirLabel,
                        type_label: typeLabel,
                        title: task.n,
                        year: task.y || "",
                        season: type === "tv" ? `S${season}` : "-",
                        ep_info: formatEpInfo(task, resolvedStartEp),
                        tmdb_id: task.id,
                        reason: `已同步到 Symedia${embyNote}`
                    });
                } else {
                    stats.already_synced += 1;
                }
                continue;
            }

            if (task.op === "sm") {
                if (embyServerId && skipInEmby) {
                    const embyInfo = inspectEmby(embyServerId, type, task.id, season, task.te, Math.max(1, asInt(task.se, 1)));
                    if (embyInfo.complete) {
                        stats.emby_exists += 1;
                        pushRecord(records, {
                            direction: dirLabel,
                            type_label: typeLabel,
                            title: task.n,
                            year: task.y || "",
                            season: type === "tv" ? `S${season}` : "-",
                            ep_info: formatEpInfo(task, task.se),
                            tmdb_id: task.id,
                            reason: "Emby 已完整入库，跳过反向建单"
                        });
                        continue;
                    }
                }

                if (effectiveDryRun) {
                    stats.dry_run += 1;
                    pushRecord(records, {
                        direction: dirLabel,
                        type_label: typeLabel,
                        title: task.n,
                        year: task.y || "",
                        season: type === "tv" ? `S${season}` : "-",
                        ep_info: formatEpInfo(task, task.se),
                        tmdb_id: task.id,
                        reason: "预览命中，待反向同步到 MP"
                    });
                    continue;
                }

                if (maxCreate > 0 && stats.created_mp >= maxCreate) {
                    hitLimitNote = hitLimitNote ? `${hitLimitNote}；SM→MP 已达上限 (${maxCreate})` : `SM→MP 已达单次上限 (${maxCreate})`;
                    continue;
                }

                const mpRes = createMpSubscribe(settings, task);
                if (mpRes && mpRes.success === false) {
                    const msg = asStr(mpRes.message) || "未知错误";
                    if (type === "tv" && asInt(task.te, 0) === 0 && msg.indexOf("总集数") !== -1) {
                        const shortKey = `${task.t}:${task.id}:${season}`;
                        pushedMp[shortKey] = 0;
                        pushedMpDirty = true;
                        stats.filtered += 1;
                        pushRecord(records, {
                            direction: dirLabel,
                            type_label: typeLabel,
                            title: task.n,
                            year: task.y || "",
                            season: `S${season}`,
                            ep_info: formatEpInfo(task, task.se),
                            tmdb_id: task.id,
                            reason: "暂未获取到总集数，等待集数更新后再同步"
                        });
                    } else {
                        stats.failed += 1;
                        pushRecord(records, {
                            direction: dirLabel,
                            type_label: typeLabel,
                            title: task.n,
                            year: task.y || "",
                            season: type === "tv" ? `S${season}` : "-",
                            ep_info: formatEpInfo(task, task.se),
                            tmdb_id: task.id,
                            reason: `MP 拒绝: ${msg}`
                        });
                    }
                } else {
                    const shortKey = `${task.t}:${task.id}:${season}`;
                    pushedMp[shortKey] = Math.max(asInt(pushedMp[shortKey], 0), asInt(task.te, 0));
                    pushedMpDirty = true;
                    stats.created_mp += 1;
                    createdMp.push({ type, tmdb_id: task.id, season, title: task.n });
                    pushRecord(records, {
                        direction: dirLabel,
                        type_label: typeLabel,
                        title: task.n,
                        year: task.y || "",
                        season: type === "tv" ? `S${season}` : "-",
                        ep_info: formatEpInfo(task, task.se),
                        tmdb_id: task.id,
                        reason: "已反向同步到 MP（沿用 MP 默认洗版规则）"
                    });
                }
            }
        } catch (err) {
            if (err === PAUSE_SIGNAL) {
                paused = PAUSE_SIGNAL;
                break;
            }
            if (err && err.name === "SymediaError") {
                if (task.op === "u" && (err.code === "FORBIDDEN" || err.code === "PERMISSION_DENIED" || err.code === "NOT_FOUND" || err.code === "INVALID_ARGUMENT")) {
                    stats.review = (stats.review || 0) + 1;
                    pushRecord(records, {
                        direction: dirLabel,
                        type_label: typeLabel,
                        title: task.n,
                        year: task.y || "",
                        season: `S${season}`,
                        ep_info: formatEpInfo(task, 1),
                        tmdb_id: task.id,
                        reason: `待核对：宿主未完成集数更新（${err.code}）`
                    });
                    continue;
                }
                stats.failed += 1;
                pushRecord(records, {
                    direction: dirLabel,
                    type_label: typeLabel,
                    title: task.n,
                    year: task.y || "",
                    season: type === "tv" ? `S${season}` : "-",
                    ep_info: formatEpInfo(task, 1),
                    tmdb_id: task.id,
                    reason: `失败: ${err.code || err.message}`
                });
                continue;
            }
            throw err;
        }
    }

    const progress = {
        processed: index,
        total: tasks.length,
        succeeded: (stats.created_sm || 0) + (stats.created_mp || 0) + (stats.updated_ep || 0),
        failed: stats.failed || 0
    };

    if (pushedMpDirty) {
        savePushedMpSafe(pushedMp);
    }

    if (paused === PAUSE_SIGNAL && index < tasks.length) {
        if (isContinuation && index === firstIndex && state.no_progress) {
            throw Error("连续两段预算不足，已停止续跑，下轮将重新比对两侧订阅");
        }
        state.no_progress = index === firstIndex;
        state.index = index;
        state.stats = stats;
        state.created_sm = createdSm;
        state.created_mp = createdMp;
        state.updated_ep = updatedEp;
        state.records = records;
        saveCursorSafe(state, cursorKey);
        const cpRes = symedia.runtime.checkpoint({
            cursor: String(index),
            progress,
            state: { task: run, preview: effectiveDryRun },
            continue: true
        });
        return {
            ...cpRes,
            ...buildMpResultView(buildMetrics(state, index, "分片续跑中…"), records)
        };
    }

    if (hadSavedCursor) {
        symedia.kv.delete(cursorKey);
    }
    if (isContinuation) {
        symedia.runtime.checkpoint({
            cursor: "done",
            progress,
            continue: false
        });
    }
    if (!effectiveDryRun && settings.notify_on_create !== false) {
        sendSyncNotify(createdSm, createdMp, updatedEp);
    }

    const note = effectiveDryRun ? "预览模式（未写入）" : hitLimitNote;
    const finalMetrics = buildMetrics(state, index, note);
    if (!effectiveDryRun) {
        saveLastResultSafe(finalMetrics, records);
    }
    symedia.log.info(
        `MP↔Symedia ${effectiveDryRun ? "预览" : "同步"}完成：MP ${state.mp_total} / SM ${state.sym_total}，MP→SM +${stats.created_sm || 0}，SM→MP +${stats.created_mp || 0}，集数纠偏 ${stats.updated_ep || 0}，待核对 ${stats.review || 0}，失败 ${stats.failed || 0}`
    );

    return buildMpResultView(finalMetrics, records);
}
