function asInt(val, fallback) {
    const n = parseInt(val, 10);
    return Number.isFinite(n) ? n : fallback;
}

function asStr(val) {
    return val === null || val === undefined ? "" : String(val).trim();
}

function listAllSubscriptions() {
    const out = [];
    const seen = new Set();
    for (let page = 1; page <= 20; page++) {
        const res = symedia.subscriptions.list({ page, count: 100 });
        const batch = Array.isArray(res) ? res : (res && Array.isArray(res.items) ? res.items : []);
        if (!batch.length) break;
        let added = 0;
        for (let i = 0; i < batch.length; i++) {
            const item = batch[i] || {};
            const sid = asStr(item.id || item.subscription_id);
            if (sid && seen.has(sid)) continue;
            if (sid) seen.add(sid);
            out.push(item);
            added += 1;
        }
        if (added === 0 || batch.length < 100) break;
        if (res && res.has_more === false) break;
    }
    return out;
}

function main(ctx) {
    const input = (ctx && ctx.input) || {};
    const trigger = (ctx && ctx.trigger) || "manual";
    const settings = symedia.settings.get() || {};

    const includePaused = Boolean(settings.include_paused);
    const onlyIncomplete = settings.only_incomplete !== false;
    const maxNotify = Math.max(1, Math.min(50, asInt(settings.max_notify_items, 15)));

    const subs = listAllSubscriptions();
    let activeCount = 0;
    let pausedCount = 0;
    let movieCount = 0;
    let tvCount = 0;
    let chasingCount = 0;
    let zeroProgressCount = 0;

    const rows = [];
    for (let i = 0; i < subs.length; i++) {
        const s = subs[i] || {};
        const rawType = asStr(s.type || s.media_type).toLowerCase();
        const isMovie = rawType === "movie" || rawType === "电影";
        const paused = Boolean(s.paused);
        const title = asStr(s.title || s.name) || asStr(s.id);
        const tmdbId = asInt(s.tmdb_id !== undefined ? s.tmdb_id : s.tmdbid, 0);
        const season = isMovie ? 1 : Math.max(1, asInt(s.season, 1));
        const totalEp = isMovie ? 1 : Math.max(0, asInt(s.total_episode_count !== undefined ? s.total_episode_count : s.total_episode, 0));
        const transferredArr = Array.isArray(s.transfered_episodes) ? s.transfered_episodes : [];
        const transferred = transferredArr.length;

        if (paused) pausedCount += 1;
        else activeCount += 1;
        if (isMovie) movieCount += 1;
        else tvCount += 1;

        const isComplete = totalEp > 0 && transferred >= totalEp;
        if (!paused && !isComplete) {
            chasingCount += 1;
            if (transferred === 0) zeroProgressCount += 1;
        }

        if (paused && !includePaused) continue;
        if (onlyIncomplete && isComplete) continue;

        const progress = isMovie
            ? (transferred > 0 ? "已转存" : "等待出源")
            : (totalEp > 0 ? `${transferred}/${totalEp} 集` : `已存 ${transferred} 集`);
        const status = paused ? "已暂停" : (isComplete ? "已齐集" : (transferred > 0 ? "追更中" : "待出源"));

        rows.push({
            type_label: isMovie ? "电影" : "剧集",
            title,
            season: isMovie ? "-" : `S${season}`,
            progress,
            status,
            tmdb_id: tmdbId || "",
            _transferred: transferred
        });
    }

    // Sort: active chasing with progress first, then waiting
    rows.sort((a, b) => {
        if (a.status !== b.status) {
            const rank = { "追更中": 0, "待出源": 1, "已暂停": 2, "已齐集": 3 };
            return (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
        }
        return b._transferred - a._transferred;
    });

    const cleanRows = rows.slice(0, 150).map(r => ({
        type_label: r.type_label,
        title: r.title,
        season: r.season,
        progress: r.progress,
        status: r.status,
        tmdb_id: r.tmdb_id
    }));

    const metrics = [
        { label: "订阅总数", value: subs.length },
        { label: "活跃 / 暂停", value: `${activeCount} / ${pausedCount}` },
        { label: "电影 / 剧集", value: `${movieCount} / ${tvCount}` },
        { label: "追更中", value: chasingCount },
        { label: "暂无片源", value: zeroProgressCount }
    ];

    const shouldNotify = Boolean(input.force_notify)
        || (trigger === "schedule" && settings.notify_on_schedule !== false)
        || (trigger === "manual" && Boolean(settings.notify_on_manual));

    if (shouldNotify) {
        try {
            const lines = [
                `总订阅 ${subs.length} 部（活跃 ${activeCount} / 暂停 ${pausedCount}），电影 ${movieCount} / 剧集 ${tvCount}`,
                `当前追更中 ${chasingCount} 部（其中 ${zeroProgressCount} 部待出源）：`
            ];
            const top = cleanRows.slice(0, maxNotify);
            for (let i = 0; i < top.length; i++) {
                const r = top[i];
                const tag = r.type_label === "电影" ? "电影" : r.season;
                lines.push(`· [${tag}] ${r.title} — ${r.progress}（${r.status}）`);
            }
            if (cleanRows.length > maxNotify) {
                lines.push(`…等共 ${cleanRows.length} 条`);
            }
            const today = new Date().toISOString().slice(0, 10);
            symedia.notify.send({
                title: `Symedia 订阅进度日报（活跃 ${activeCount} / 追更 ${chasingCount}）`,
                text: lines.join("\n"),
                dedupe_key: symedia.util.sha256(`digest:${today}:${subs.length}:${chasingCount}:${Boolean(input.force_notify)}`)
            });
        } catch (err) {
            if (err && err.name === "SymediaError") {
                symedia.log.warn(`订阅日报统计完成，但通知发送失败（${err.code}）`);
            } else {
                throw err;
            }
        }
    }

    symedia.log.info(`订阅进度日报统计完成：共 ${subs.length} 部（活跃 ${activeCount}，暂停 ${pausedCount}，追更 ${chasingCount}）`);
    return { metrics, rows: cleanRows };
}
