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
                h.now+=h.updateDelay||0;
                if(h.kill)throw Error("worker terminated");
                return {ok:true};
            },
            create(req){
                h.creates.push(copy(req));
                h.now+=h.createDelay;
                return {created:true,id:"sm-"+req.tmdb_id};
            }
        },
        emby:{exists(){h.now+=h.embyDelay||0;return {exists:false};},
            find:()=>[{id:1}],episodes:()=>Array.from({length:h.eps||0},(_,i)=>({season:1,episode:i+1}))},
        notify:{send:m=>h.notifications.push(m)}
    };
    h.run=(checkpoint,preview=false,history=false)=>{
        h.now=0;
        const env={symedia:sdk,Date:Clock};
        vm.runInNewContext(source,env);
        return copy(env.main({task_id:"job",trigger:checkpoint?"continuation":"schedule",
            input:history?{action:"view_history"}:preview?{dry_run:true}:{},checkpoint}));
    };
    return h;
}

test("complete MP and Emby wash rows persist, a gap still creates",()=>{
    const h=host();
    Object.assign(h.settings,{emby_server_id:"test",skip_in_emby:true,continue_from_emby:true});
    h.eps=20;
    h.mp=[{...mp(1),lack_episode:0,best_version:true},{...mp(2),best_version:true},
        {...mp(3),best_version:true,total_episode:21},mp(4)];
    const result=h.run();
    assert.equal(metric(result,"齐集跳过 · 待 MP 归档"),2);
    assert.deepEqual(result.completed.map(x=>x.tmdb_id).sort(),[1,2]);
    assert.deepEqual(h.creates.map(x=>x.tmdb_id),[3]);
    assert.deepEqual(h.run(null,false,true).completed,result.completed);
});
test("duplicate complete row does not hide an incomplete row",()=>{
    const h=host(); h.mp=[{...mp(5),best_version:true,lack_episode:0},mp(5)];
    assert.equal(h.run().completed.length,0);assert.equal(h.creates.length,1);
});
test("history upgrades old rows without counting reverse or ordinary",()=>{
    const h=host(),r={direction:"MP→SM",type_label:"剧集",ep_info:"共24集 · 缺4 · 洗版",reason:"Emby 已完整入库，跳过"};
    h.kv.set("mp_last_result_v1",{records:[r,{...r,direction:"SM→MP"},{...r,ep_info:"普通"}]});
    assert.equal(h.run(null,false,true).completed.length,1);
});
test("short budget in list read yields and preview remains isolated",()=>{
    const h=host();h.limit=12000;h.mp=[mp(1)];
    const cp=h.run(undefined,true).checkpoint;
    assert.ok(cp.state.retryLoad);h.limit=60000;
    assert.equal(metric(h.run(cp),"预览命中"),1);assert.equal(h.creates.length,0);
});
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
    h.mp=[mp(1),mp(2)];h.sm=[sm(1,owner),sm(2,owner)];h.updateDelay=27000;
    const cp=h.run().checkpoint;
    assert.ok(cp.continue);
    h.sm[0].extension_id="other";
    assert.equal(metric(h.run(cp),"纠偏待核对"),1);
    assert.deepEqual(h.updates,[{id:"sm-2",total_episode_count:20}]);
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

test("pending TV can raise an existing 9 to 23 without opting in to pending creations",()=>{
    const h=host();
    h.mp=[{...mp(1),state:"P",total_episode:23,lack_episode:0},
        {...mp(2),state:"P"},{...mp(3),state:"P",type:"movie"}];
    h.sm=[{...sm(1,owner),total_episode_count:9}];
    const before=h.run(undefined,true);
    assert.equal(metric(before,"待定已核对 / 可管理"),"1 / 1");
    assert.match(before.records[0].reason,/9→23.*待定/);
    assert.equal(h.updates.length+h.creates.length+h.kv.size,0);
    h.run();
    assert.deepEqual(h.updates,[{id:"sm-1",total_episode_count:23}]);
    h.sm[0].total_episode_count=23;
    h.run();
    assert.equal(h.updates.length,1);
    assert.equal(h.creates.length+h.posts.length,0);
});

test("pending exception obeys filters, direction and both total switches",()=>{
    for(const cfg of [{sync_pending_totals:false},{sync_total_episodes:false},
        {media_types:["movie"]},{sync_direction:"symedia_to_mp"},
        {blocked_titles:["剧集1"]},{blocked_tmdb_ids:["1"]},{min_year:2027}]){
        const h=host();Object.assign(h.settings,cfg);
        h.mp=[{...mp(1),state:"P"}];h.sm=[sm(1,owner)];h.run();
        assert.equal(h.updates.length+h.creates.length+h.posts.length,0,JSON.stringify(cfg));
    }
    const h=host();h.settings.mp_states=["P"];
    h.mp=[{...mp(1),state:"P"}];h.run();
    assert.equal(h.creates.length,1);
});

test("duplicate MP rows use highest valid total, independent of order, before creation",()=>{
    for(const reverse of [true,false]){
        const h=host();h.sm=[sm(1,owner)];
        h.mp=[mp(1),{...mp(1),state:"P",total_episode:23},{...mp(1),total_episode:"42x"},
              {...mp(1),total_episode:2001},mp(2)];
        if(reverse)h.mp.reverse();
        h.updateDelay=19000;
        const cp=h.run().checkpoint;
        assert.ok(cp.continue);assert.equal(h.creates.length,0);
        assert.deepEqual(h.updates,[{id:"sm-1",total_episode_count:23}]);
        h.run(cp);assert.equal(h.creates.length,1);
    }
});

test("only a contiguous recorded run can extend an explicit automatic total",()=>{
    for(const [over,expected] of [
        [{note:"[19,20,21,23]"},21],[{note:[21,19,20,20]},21],
        [{note:["19x",20,2026]},18],[{note:[20]},18],
        [{note:[19],manual_total_episode:1},18],[{note:[19],manual_total_episode:undefined},18],
        [{note:"[19,"},18],[{note:[19],episode_group:"custom"},18],
        [{note:[19],total_episode:0},18]]){
        const h=host();h.sm=[sm(1,owner)];
        h.mp=[{...mp(1),total_episode:18,manual_total_episode:0,...over}];
        h.run();
        assert.equal(h.updates[0]?.total_episode_count??18,expected);
    }
});

test("ambiguous ownership, duplicate targets, specials, groups and pauses are protected",()=>{
    const h=host();h.settings.mp_states=["R","N","S"];
    h.mp=[{...mp(1),state:"P"},mp(2),{...mp(3),season:0},{...mp(4),state:"S"},
        {...mp(5),episode_group:"custom"},mp(6),mp(7),{...mp(8),state:"P"}];
    h.sm=[sm(1,"other"),sm(2,owner),{...sm(2,owner),id:"dup"},sm(3,owner),sm(4,owner),
        sm(5,owner),{...sm(6,owner),season:0},{...sm(7,owner),paused:true},sm(8)];
    const r=h.run();
    assert.equal(h.updates.length+h.creates.length+h.posts.length,0);
    assert.equal(metric(r,"纠偏待核对"),4);
});

test("continuation drops a stale total when MP changes, disappears or pauses",()=>{
    for(const change of [{total_episode:19},{state:"S"},null]){
        const h=host();h.mp=[mp(1),mp(2)];h.sm=[sm(1,owner),sm(2,owner)];h.updateDelay=19000;
        const cp=h.run().checkpoint;
        if(change)Object.assign(h.mp[0],change);else h.mp.shift();
        assert.equal(metric(h.run(cp),"纠偏待核对"),1);
        assert.deepEqual(h.updates,[{id:"sm-2",total_episode_count:20}]);
    }
});
