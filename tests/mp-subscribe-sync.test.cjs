const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {createHash} = require("node:crypto");
const source = fs.readFileSync(path.join(__dirname,"../extensions/org.symedia.mp-subscribe-sync/main.js"), "utf8");
const owner = "org.symedia.mp-subscribe-sync";
const copy = value => value === undefined ? value : JSON.parse(JSON.stringify(value));
const mp = id => ({type:"tv", name:"剧集"+id, tmdbid:id, season:1, state:"R", year:2026, total_episode:20, lack_episode:2});
const sm = (id, ext) => ({type:"tv", id:"sm-"+id, tmdb_id:id, season:1, title:"剧集"+id, total_episode_count:18, extension_id:ext});
const metric = (r,label) => r.metrics.find(m=>m.label===label)?.value;
function host() {
    const h = {mp:[], sm:[], kv:new Map(), updates:[], creates:[], posts:[], notifications:[],
        settings:{target_id:"target", skip_in_emby:false, continue_from_emby:false, max_create_per_run:0},
        now:0, limit:60000, createDelay:0};
    class Clock extends Date { static now(){return h.now;} }
    const sdk = {
        settings:{get:()=>copy(h.settings)},
        util:{sha256:s=>createHash("sha256").update(s).digest("hex")},
        log:{info(){},warn(){}},
        kv:{get:k=>copy(h.kv.get(k)),delete:k=>h.kv.delete(k),
            set({key,value}){assert.ok(Buffer.byteLength(JSON.stringify(value))<65536);h.kv.set(key,copy(value));}},
        runtime:{budget:()=>({calls_remaining:120,remaining_ms:h.limit-h.now}),
            checkpoint:cp=>({checkpoint:copy(cp)})},
        secrets:{list:()=>[{ref:"mp_api_token",configured:true}]},
        http:{request(req){
            assert.ok(req.timeout_ms <= h.limit-h.now-10000);
            if(req.method==="GET")return {status:200,body:copy(h.mp)};
            h.posts.push(req.json.tmdbid);
            return {status:200,body:{success:true}};
        }},
        subscriptions:{
            list:({page,count})=>copy(h.sm.slice((page-1)*count,page*count)),
            update(req){
                h.updates.push(copy(req));
                if(h.kill)throw Error("worker terminated");
                return {ok:true};
            },
            create(req){
                h.creates.push(copy(req));
                h.now+=h.createDelay;
                return {created:true,id:"sm-"+req.tmdb_id};
            }
        },
        emby:{exists(){h.now+=h.embyDelay||0;return {exists:false};}},
        notify:{send:m=>h.notifications.push(m)}
    };
    h.run=(checkpoint,preview=false)=>{
        h.now=0;
        const env={symedia:sdk,Date:Clock};
        vm.runInNewContext(source,env);
        return copy(env.main({task_id:"job",trigger:checkpoint?"continuation":"schedule",
            input:preview?{dry_run:true}:{},checkpoint}));
    };
    return h;
}

test("foreign, unknown, adopted and paused ownership are never updated, rest still runs",()=>{
    const h=host();
    h.mp=[1,2,3,4,5,6,7].map(mp);
    h.sm=[sm(1,"org.symedia.hot-auto-subscribe"),sm(2),{...sm(3,owner),adopted:true},
        {...sm(4,owner),governance_paused:true},{...sm(5,owner),can_update:false},sm(6,owner)];
    const result=h.run();
    assert.equal(metric(result,"纠偏待核对"),5);
    assert.deepEqual(h.updates,[{id:"sm-6",total_episode_count:20}]);
    assert.equal(h.creates[0].tmdb_id,7);
    assert.equal(metric(result,"失败"),0);
});

test("new receipt must match subscription ID, TMDB, season and target",()=>{
    const h=host();
    h.mp=[mp(1)]; h.run();
    h.sm=[sm(1)]; h.run();
    assert.equal(h.updates.length,1);
    h.settings.target_id="changed"; h.run();
    h.settings.target_id="target"; h.sm[0].id="replacement"; h.run();
    h.sm=[sm(1,"another.extension")]; h.run();
    assert.equal(h.updates.length,1);
});

test("hard stop during update blocks repeated writes on the next fresh sync",()=>{
    const h=host();
    h.mp=[mp(1)];h.sm=[sm(1,owner)];h.kill=true;
    assert.throws(()=>h.run(),/worker terminated/);
    h.mp.push(mp(2));
    assert.equal(metric(h.run(),"纠偏待核对"),1);
    assert.equal(h.updates.length,1);
    assert.equal(h.creates.length,1);
});

test("27s Symedia create yields before reverse POST, resumes without re-creating",()=>{
    const h=host();
    h.mp=[mp(1)];h.sm=[sm(2)];h.createDelay=27298;
    const cp=h.run().checkpoint;
    assert.equal(cp.continue,true);
    assert.deepEqual(h.posts,[]);
    const result=h.run(cp);
    assert.deepEqual(h.posts,[2]);
    assert.equal(h.creates.length,1);
    assert.equal(metric(result,"MP→SM 新增"),1);
    assert.equal(metric(result,"SM→MP 新增"),1);
    assert.equal(h.notifications.length,1);
});

test("preview cannot consume a live cursor or update subscriptions or history",()=>{
    const h=host();
    h.mp=[mp(1),mp(2)];h.sm=[sm(3)];h.createDelay=28000;
    const cp=h.run().checkpoint;
    const before=copy([...h.kv]);
    const view=h.run(undefined,true);
    assert.equal(metric(view,"预览命中"),3);
    assert.deepEqual([...h.kv],before);
    assert.equal(h.creates.length,1);
    assert.equal(h.posts.length,0);
    assert.equal(h.notifications.length,0);
    assert.throws(()=>h.run(cp,true),/旧断点/);
    h.settings.blocked_tmdb_ids=["1"];
    assert.throws(()=>h.run(cp),/旧断点/);
});

test("continuation checks new subscription owner before correcting episode counts",()=>{
    const h=host();
    h.mp=[mp(1),mp(2)];h.sm=[sm(1,owner)];h.createDelay=27000;
    const cp=h.run().checkpoint;
    h.sm[0].extension_id="other";
    assert.equal(metric(h.run(cp),"纠偏待核对"),1);
    assert.equal(h.updates.length,0);
});

test("preview retains read-only mode even when continuation input is empty",()=>{
    const h=host();
    h.settings.emby_server_id="test";
    h.settings.skip_in_emby=true;
    h.embyDelay=19000;
    h.mp=[1,2].map(id=>({...mp(id),type:"movie"}));
    const cp=h.run(undefined,true).checkpoint;
    assert.ok(cp.continue);
    assert.equal(metric(h.run(cp),"预览命中"),2);
    assert.equal(h.creates.length+h.posts.length+h.notifications.length,0);
    assert.equal(h.kv.size,0);
});

test("large checkpoint queue keeps the tail",()=>{
    const h=host();
    h.mp=Array.from({length:450},(_,i)=>({...mp(i+1),name:"测试片名".repeat(14)}));
    h.createDelay=27000;
    const cp=h.run().checkpoint;
    assert.ok([...h.kv.keys()].some(k=>k.endsWith(":0")));
    h.createDelay=0;
    const r=h.run(cp);
    assert.equal(metric(r,"MP→SM 新增"),450);
    assert.equal(new Set(h.creates.map(r=>r.tmdb_id)).size,450);
});

test("blocked ID and smaller MP totals are untouched",()=>{
    const h=host();
    h.settings.blocked_tmdb_ids=["1532610"];
    h.mp=[{...mp(1532610),type:"电影"},{...mp(2),total_episode:10}];
    h.sm=[sm(2,owner)];
    h.run();
    assert.equal(h.creates.length+h.updates.length+h.posts.length,0);
});

test("short budgets stop in a bounded way without calling create",()=>{
    const h=host();h.mp=[mp(1)];h.limit=35000;
    const cp=h.run().checkpoint;
    assert.throws(()=>h.run(cp),/预算不足/);
    assert.equal(h.creates.length,0);
});
