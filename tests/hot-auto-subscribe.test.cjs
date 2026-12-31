// Run with node --test tests/hot-auto-subscribe.test.cjs (no network).
const {test} = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const src = fs.readFileSync(path.join(__dirname, "../extensions/org.symedia.hot-auto-subscribe/main.js"), "utf8");
const copy = x => x === undefined ? x : JSON.parse(JSON.stringify(x));
const rows = n => Array.from({length: n}, (_, i) => ({
    title: "测试" + (i + 1), tmdb_id: i + 1, type: "tv", year: 2026
}));

function host(n = 24) {
    const kv = new Map(), created = new Set(), attempts = [], http = [], notices = [];
    const h = {kv, created, attempts, http, notices, items: rows(n), delay: 0, now: Date.parse("2026-12-30T00:30:00Z"),
        settings: {sources: ["youku_tv"], target_id: "test", dry_run: false}};
    class Clock extends Date {
        constructor(...args) { super(...(args.length ? args : [h.now])); }
        static now() { return h.now; }
    }
    const sdk = {
        settings: {get: () => copy(h.settings)},
        secrets: {list: () => [{ref: "tmdb_api_key", configured: true}]},
        util: {sha256: x => "mock-" + x.length + "-" + x.slice(0, 96)},
        kv: {
            get: k => copy(kv.get(k)),
            set({key, value}) {
                assert.ok(Buffer.byteLength(JSON.stringify(value)) < 65536);
                kv.set(key, copy(value));
            },
            delete: k => kv.delete(k)
        },
        runtime: {
            budget: () => ({calls_remaining: 120, remaining_ms: h.ms ?? 60000, http_bytes_limit: 8388608,
                http_bytes_used: 0, subscription_creates_remaining: h.quota ?? 100}),
            checkpoint: cp => ({checkpoint: copy(cp)})
        },
        log: {info() {}, warn() {}},
        http: {request(req) {
            http.push(req.timeout_ms);
            h.now += h.delay;
            if (h.killAt === http.length) {
                // Simulate loss of the whole worker during an HTTP audit, including fallback.
                h.terminated = true;
                throw Error("audit deadline");
            }
            return {status: 200, body: {seasons: [{season_number: 1, episode_count: 12}]}};
        }},
        tmdb: {detail({id}) {
            if (h.terminated) throw Error("worker killed");
            return h.native?.(id);
        },season({season}) {h.season=season;return {episode_count:24};}},
        subscriptions: {
            exists({tmdb_id}) { return {exists: h.existing || created.has(tmdb_id)}; },
            create(req) {
                attempts.push(req.idempotency_key);
                assert.ok(!created.has(req.tmdb_id));
                created.add(req.tmdb_id);
                if (h.killOnCreate === req.tmdb_id) throw Error("lost receipt");
                return {created: true, id: req.tmdb_id};
            }
        },
        notify: {channels: () => ({test: true}), send: msg => notices.push(msg)}
    };
    h.run = (checkpoint, input = {}, trigger = "schedule") => {
        h.terminated = false;
        const ctx = {Date: Clock, symedia: sdk};
        vm.runInNewContext(src, ctx);
        ctx.readChart = (_, key) => copy(h.charts?.[key] ?? h.items);
        return copy(ctx.main({input, trigger: checkpoint ? "continuation" : trigger, task_id: "mock", checkpoint}));
    };
    h.finish = (input = {}, trigger) => {
        let cp;
        for (let i = 0; i < 64; i++) {
            const result = h.run(cp, input, trigger);
            if (!result.checkpoint?.continue) return result;
            cp = result.checkpoint;
        }
        assert.fail("no progress");
    };
    h.later = () => { h.now = Date.parse("2026-12-30T01:30:00Z"); };
    return h;
}
const metric = (r, label) => r.metrics.find(m => m.label === label)?.value;

test("hard HTTP audit stop, then catch up from last durable position", () => {
    const h = host();
    h.existing = true;
    h.killAt = 11;
    assert.throws(() => h.run(), /worker killed/);
    assert.equal(h.kv.get("sync_cursor").item_index, 8);
    h.later();
    const result = h.finish();
    assert.equal(metric(result, "扫描条目"), 24);
    assert.equal(metric(result, "已订阅"), 24);
    assert.equal(h.kv.get("hot_history_v2").length, 24);
    assert.equal(h.kv.has("sync_cursor"), false);
    assert.equal(h.http.length, 27);
});

test("persist a new subscription immediately, merge counts and send one summary", () => {
    const h = host(9);
    h.killAt = 4;
    assert.throws(() => h.run(), /worker killed/);
    assert.equal(h.kv.get("sync_cursor").item_index, 3);
    h.later();
    assert.equal(metric(h.finish(), "新增订阅"), 9);
    assert.equal(new Set(h.attempts).size, 9);
    assert.equal(h.notices.length, 1);
    assert.match(h.notices[0].title, /9/);
});

test("lost create receipt cannot cause a second create", () => {
    const h = host(4);
    h.killOnCreate = 2;
    assert.throws(() => h.run(), /lost receipt/);
    h.later();
    h.finish();
    assert.equal(h.attempts.length, 4);
    assert.equal(h.created.size, 4);
});

test("no duplicate after morning success, manual and custom schedule are independent", () => {
    const h = host(4);
    h.finish();
    h.later();
    assert.equal(metric(h.finish(), "自动补跑"), "无待续扫断点");
    assert.equal(h.http.length, 4);
    assert.equal(metric(h.finish({}, "manual"), "已订阅"), 4);
    const custom = host(2);
    custom.now = Date.parse("2026-12-30T03:00:00Z");
    assert.equal(metric(custom.finish(), "新增订阅"), 2);
});

const slots = ["00:45", "01:30", "01:45", "02:30", "02:45"];
test("all five Shanghai retry slots require matching live state, even after a restart", () => {
    for (const slot of slots) {
        const h = host();
        h.now = Date.parse("2026-12-30T" + slot + ":00Z");
        const old = {signature: "stale", source_key: "youku_tv", item_index: 4};
        h.kv.set("sync_cursor", old);
        assert.equal(metric(h.finish(), "自动补跑"), "无待续扫断点");
        assert.equal(h.http.length, 0);
        assert.equal(h.kv.get("sync_cursor"), old);
        assert.equal(h.kv.size, 1);
        assert.equal(h.notices.length, 0);
    }
});

test("successive hard stops resume across scheduled invocations until the final retry", () => {
    const h = host(26);
    for (const slot of slots) {
        h.killAt = h.http.length + 6;
        assert.throws(() => h.run(), /worker killed/);
        h.now = Date.parse("2026-12-30T" + slot + ":00Z");
    }
    assert.equal(metric(h.finish(), "新增订阅"), 26);
    assert.equal(h.attempts.length, 26);
    assert.equal(h.kv.has("sync_cursor"), false);
    assert.equal(h.notices.length, 1);
});

test("worker limits, checkpoints, and whole-run totals across all 16 sources", () => {
    const h = host();
    h.existing = true;
    const ctx = {};
    h.settings.sources = vm.runInNewContext(src + "\nObject.keys(charts)", ctx);
    h.charts = Object.fromEntries(h.settings.sources.map((key, i) => [key,
        rows(15).map(r => ({...r, tmdb_id: i * 15 + r.tmdb_id}))]));
    let cp, out;
    for (let count = 0; count < 32; count++) {
        const before = h.http.length;
        out = h.run(cp);
        assert.ok(h.http.length - before <= 16);
        cp = out.checkpoint;
        if (!cp?.continue) break;
    }
    assert.equal(metric(out, "扫描条目"), 240);
    assert.equal(h.http.length, 240);
    assert.equal(h.kv.has("sync_cursor"), false);
});

test("soft time limit yields between items and reserves ten seconds for finalization", () => {
    const h = host(8);
    h.delay = 6100;
    h.ms = 16500;
    const first = h.run();
    assert.equal(first.checkpoint.continue, true);
    assert.deepEqual(h.http, [6500]);
    h.ms = 60000;
    const second = h.run(first.checkpoint);
    assert.equal(second.checkpoint.progress.processed, 4);
    const third = h.run(second.checkpoint);
    assert.equal(third.checkpoint.progress.processed, 7);
    assert.equal(metric(h.run(third.checkpoint), "扫描条目"), 8);
});

test("preview keeps live history and recovery cursor intact", () => {
    const h = host(20);
    h.killAt = 3;
    assert.throws(() => h.run(), /worker killed/);
    const snapshot = copy([...h.kv]);
    const result = h.finish({dry_run: true}, "manual");
    assert.equal(metric(result, "待订阅"), 18);
    assert.deepEqual([...h.kv], snapshot);
    assert.equal(h.attempts.length, 2);
    assert.equal(h.notices.length, 0);
});

test("resume legacy cursor and reject obsolete checkpoints after reconfiguration", () => {
    const h = host(20);
    const cp = h.run().checkpoint;
    const cursor = h.kv.get("sync_cursor");
    for (const k of ["stats", "progress", "created", "pending"]) delete cursor[k];
    assert.equal(metric(h.run(cp), "扫描条目"), 20);
    const other = host(20);
    const old = other.run().checkpoint;
    other.settings.target_id = "changed";
    assert.throws(() => other.run(old), /断点已改变/);
});

test("quota exhaustion leaves current item pending", () => {
    const h = host(3);
    h.quota = 0;
    h.finish();
    assert.equal(h.kv.get("sync_cursor").item_index, 0);
    h.quota = 10;
    h.later();
    assert.equal(metric(h.finish(), "新增订阅"), 3);
});

test("oversized chart is refetched, changed ordering does not skip a new first item", () => {
    const h = host(20);
    for (const item of h.items) item.poster = "x".repeat(3500);
    const cp = h.run().checkpoint;
    assert.equal(h.kv.get("sync_cursor").rows, undefined);
    assert.ok(h.kv.get("sync_cursor").digest);
    h.items.unshift({title: "新条目", type: "tv", tmdb_id: 200, year: 2026});
    h.run(cp);
    assert.ok(h.created.has(200));
    h.finish();
    assert.equal(h.created.size, 21);
    assert.equal(h.attempts.length, 21);
});

test("typed TV metadata and season reads avoid per-title HTTP, including repeated explicit seasons",()=>{
    const h=host(2);
    h.items.push({...h.items[0],season:3});
    const detail=[];
    h.native=id=>{detail.push(id);return {name:"剧"+id,number_of_seasons:3};};
    const r=h.finish();
    assert.deepEqual(detail,[1,2]);
    assert.equal(h.http.length,0);
    assert.equal(h.season,3);
    assert.equal(metric(r,"重复"),1);
    assert.equal(h.attempts.length,2);
    assert.equal(h.attempts[0],"hot:tv:1:s3");
});

test("incomplete native detail does not silently select season one",()=>{
    const h=host(3);
    let n=0;
    h.native=()=>{n++;return {title:"No season fields"};};
    h.finish();
    assert.equal(n,1);
    assert.equal(h.http.length,3);
});

function historyHost(){
    const kv=new Map();
    const ctx={symedia:{kv:{get:k=>copy(kv.get(k)),delete:k=>kv.delete(k),set({key,value}){
        assert.ok(Buffer.byteLength(JSON.stringify(value))<56*1024);
        if(ctx.fail && key==="hot_history_v2")throw Error("interrupted");
        kv.set(key,copy(value));
    }},util:{sha256:s=>require("node:crypto").createHash("sha256").update(s).digest("hex")}}};
    vm.runInNewContext(src,ctx);return {kv,ctx};
}

test("history includes early subscriptions and retains 500 rows across small batches with five-row pages",()=>{
    const {kv,ctx}=historyHost();
    const rows=Array.from({length:527},(_,i)=>({title:"剧名"+i,tmdb_id:i,time:new Date(i*1000).toISOString(),
        reason:"订阅".repeat(90),status:i>=27&&i<32?"subscribed":"filtered",poster:"x".repeat(2500)}));
    kv.set("hot_history",rows.slice(0,172).reverse());
    assert.equal(ctx.viewHistory({page_size:5}).history.records,172);
    assert.equal(kv.size,1);
    for(let i=172;i<527;i+=7)ctx.saveHistory(rows.slice(i,i+7));
    assert.equal(ctx.loadHistory().length,500);
    assert.ok(kv.get("hot_history_v2").parts.length<=11);
    assert.equal(ctx.viewHistory({page_size:5}).highlights.length,5);
    const ids=[];
    for(let page=1;page<=100;page++){
        const result=ctx.main({input:{action:"view_history",page_size:5,history_page:page}});
        assert.equal(result.records.length,5);
        ids.push(...result.records.map(r=>r.tmdb_id));
    }
    assert.deepEqual(ids,rows.slice(-500).reverse().map(r=>r.tmdb_id));
    assert.equal(ctx.viewHistory({page_size:5,history_page:200}).history.history_page,100);
    ctx.clearHistory();
    assert.equal(kv.size,0);
});

test("failed index switch and replay preserve the last committed history",()=>{
    const {ctx}=historyHost();
    ctx.saveHistory(rows(63));
    ctx.fail=true;
    assert.throws(()=>ctx.saveHistory([{title:"new"}]),/interrupted/);
    assert.equal(ctx.loadHistory().length,63);
    ctx.fail=false;
    ctx.saveHistory([{title:"new"}]);ctx.saveHistory([{title:"new"}]);
    assert.equal(ctx.loadHistory().length,64);
});

test("highlights use only the most recent completed scan and survive later segments",()=>{
    const {kv,ctx}=historyHost();
    const metrics=[{label:"新增订阅",value:5}];
    kv.set("hot_last_metrics",{metrics,started_at:"2026-12-31T00:30:00Z",finished_at:"2026-12-31T00:45:00Z"});
    ctx.saveHistory([{time:"2026-12-30T01:00:00Z",status:"subscribed"}]);
    ctx.saveHistory(rows(5).map(r=>({...r,time:"2026-12-31T00:31:00Z",status:"subscribed"})));
    ctx.saveHistory(rows(227).map(r=>({...r,time:"2026-12-31T00:44:00Z",status:"filtered"})));
    const view=ctx.viewHistory({page_size:5});
    assert.equal(view.highlights.length,5);
    assert.equal(view.history.highlights,5);
    assert.equal(view.records.length,5);
});
