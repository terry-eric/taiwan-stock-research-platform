import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import * as source from '../src/index.js';
const fixture=new URL('../migrations/',import.meta.url);
class DB{
 constructor(isWorker=false){this.s=new DatabaseSync(':memory:');this.calls=[];this.failReads=false;
 for(const x of readdirSync(fixture).filter(x=>x.endsWith('.sql')).sort())this.s.exec(readFileSync(new URL(x,fixture),'utf8'));
 }
 prepare(q){return this.statement(q,[])}
 statement(q,v){const self=this;function op(kind){
   self.calls.push({q,kind});
   if(self.failReads&&kind!=='run')throw new Error('D1_ERROR: exceeded daily row read limit [code:7500]');
   if(kind==='all'){try{return {success:true,results:self.s.prepare(q).all(...v)}}catch(e){console.error('fixture SQL failed',e.message,q.slice(0,100));throw e;}}
   if(kind==='first'){try{return self.s.prepare(q).get(...v)||null}catch(e){console.error('fixture SQL failed',e.message,q.slice(0,100));throw e;}}
   const r=self.s.prepare(q).run(...v);
   return {success:true,meta:{changes:Number(r.changes),last_row_id:Number(r.lastInsertRowid)}};
 }
 return {bind(...params){return self.statement(q,params)},async all(){return op('all')},async first(){return op('first')},async run(){return op('run')}}
 }
 async batch(stmts){this.s.exec('BEGIN');try{const r=[];for(const st of stmts)r.push(await st.run());this.s.exec('COMMIT');return r;}catch(e){this.s.exec('ROLLBACK');throw e;}}
}
const ctx={waitUntil(){}},url='https://example.test';
const make=(path,init)=>new Request(url+path,init);
const env=db=>({DB:db,ADMIN_SYNC_TOKEN:'fixture-admin',TPEX_SYNC_TOKEN:'fixture-tpex'});
const req=(path,body,token='fixture-admin')=>make(path,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
function responseCache(){const m=new Map(); return {m,async match(r){return m.get(r.url)?.clone()},async put(r,response){m.set(r.url,response.clone())},async delete(r){return m.delete(r.url)}}}
const expensive=calls=>calls.filter(c=>/from\s+(?:daily_prices|stocks|institutional_flows|monthly_revenue|stock_themes)\b/i.test(c.q)).length;
const synthetic=()=>({version:'public-summary-r1',dashboard:{trade_date:'2026-12-29',flow_date:'2026-12-29',hot_stocks:[{stock_code:'2330'}]},quality:{stocks:{common_stocks:1},latest_dates:{latest_price_date:'2026-12-29'},datasets:[],source_status:[]},homeOverview:{}});
const fixtureClock=(base=Date.now())=>{let n=0;return()=>new Date(base+n++).toISOString()};
for(const [name,mod,base,isWorker] of [['github',source,source.default,false]]){
 test(name+' actual old queries and activated payload identical; 50 cold-PoP reads no aggregates',async()=>{
 const db=new DB(isWorker),e=env(db);
 const a=await base.fetch(make('/api/market/dashboard'),e,ctx);assert.equal(a.status,200);const original=(await a.json()).data;
 const b=await base.fetch(make('/api/classifications/quality'),e,ctx);assert.equal(b.status,200);const oq=(await b.json()).data;
 const before=db.calls.length;const baselineQueryCount=expensive(db.calls.slice(0,before));assert.ok(baselineQueryCount>0);
 const s=await mod.publishPublicSummary(db,{seed:true});assert.equal(s.status,'published');
 assert.ok(s.bytes<1000000);
 const act=await mod.activatePublicSummary(db);assert.equal(act.status,'enabled');
 const after=db.calls.length;
 for(let i=0;i<25;i++){
 const r=await mod.default.fetch(make('/api/market/dashboard?random='+i),e,ctx);assert.equal(r.status,200);const j=await r.json();assert.deepEqual(j.data,original);assert.equal(j.meta.summary_snapshot,true);assert.equal(j.meta.updated_at,s.published_at);
 const q=await mod.default.fetch(make('/api/classifications/quality?sync_check='+i),e,ctx);assert.equal(q.status,200);assert.deepEqual((await q.json()).data,oq);
 }
 const readCalls=db.calls.slice(after);assert.equal(expensive(readCalls),0);assert.ok(readCalls.length<=75);
 console.log(JSON.stringify({port:name,bytes:s.bytes,baseline_expensive_queries:baselineQueryCount,public_gets:50,one_row_reads:readCalls.filter(c=>c.q.includes('public_summary_config')).length,aggregate_reads:expensive(readCalls)}));
 });
 test(name+' disabled, no seed, invalid and missing after activation, explicit rollback',async()=>{
 const db=new DB(isWorker),e=env(db);
 assert.equal((await mod.activatePublicSummary(db)).status,'not_seeded');
 assert.equal(await mod.readPublishedPublicSummary(db),null);
 await mod.publishPublicSummary(db,{seed:true,build:async()=>synthetic()});
 assert.equal(await mod.readPublishedPublicSummary(db),null);
 assert.equal((await mod.activatePublicSummary(db)).status,'enabled');
 db.s.exec("update public_summary_snapshot set payload='{}'");
 let r=await mod.default.fetch(make('/api/market/dashboard'),e,ctx);assert.equal(r.status,503);
 db.s.exec('delete from public_summary_snapshot');
 const n=db.calls.length;r=await mod.default.fetch(make('/api/classifications/quality'),e,ctx);assert.equal(r.status,503);assert.equal(expensive(db.calls.slice(n)),0);
 await mod.deactivatePublicSummary(db);assert.equal(await mod.readPublishedPublicSummary(db),null);
 });
 test(name+' pending mutation, stale seed, concurrent builders and source changes preserve previous snapshot',async()=>{
 const db=new DB(isWorker);const sourceVersion=async()=> 'stable';
 const seed=await mod.publishPublicSummary(db,{seed:true,build:async()=>synthetic(),sourceVersion,now:fixtureClock(Date.now()-1000)});assert.equal(seed.status,'published');
 assert.equal((await mod.activatePublicSummary(db)).status,'enabled');
 const token=await mod.beginPublicSummaryMutation(db);let builds=0;
 const pending=await mod.publishPublicSummary(db,{build:async()=>{builds++;return synthetic()},sourceVersion});assert.equal(pending.status,'mutation_pending');assert.equal(builds,0);
 assert.equal(Boolean((await mod.readPublishedPublicSummary(db)).dirty_since),true);
 await mod.endPublicSummaryMutation(db,token);
 let finish;
 const gate=new Promise(resolve=>{finish=resolve});
 let entered;const buildEntered=new Promise(resolve=>entered=resolve);
 const build=async()=>{builds++;entered();await gate;return synthetic()};
 const p1=mod.publishPublicSummary(db,{build,sourceVersion,now:fixtureClock(Date.now()+50)});
 await buildEntered;
 const p2=mod.publishPublicSummary(db,{build,sourceVersion,now:fixtureClock(Date.now()+50)});
 finish();const [r1,r2]=await Promise.all([p1,p2]);assert.equal(r1.status,'published');assert.deepEqual(r1,r2);assert.equal(builds,1);
 let version=0;const bad=await mod.publishPublicSummary(db,{build:async()=>synthetic(),sourceVersion:async()=>String(version++),now:fixtureClock(Date.now()+200)});
 assert.equal(bad.status,'source_changed_during_build');assert.equal((await mod.readPublishedPublicSummary(db)).published_at,r1.published_at);
 await mod.markPublicSummaryDirty(db);assert.equal((await mod.activatePublicSummary(db)).status,'stale_seed');
 await mod.deactivatePublicSummary(db);assert.equal(await mod.readPublishedPublicSummary(db),null);
 });
 test(name+' canonical cache keys, private source status fresh without aggregate, reject invalid token',async()=>{
 const db=new DB(isWorker),e=env(db);
 const r0=await mod.default.fetch(req('/api/tpex-sync/source-status',{data_type:'daily_price'},'bad'),e,ctx);assert.equal(r0.status,401);
 const r1=await mod.default.fetch(req('/api/tpex-sync/source-status',{data_type:'invalid'},'fixture-tpex'),e,ctx);assert.equal(r1.status,400);
 const n=db.calls.length;
 const r2=await mod.default.fetch(req('/api/tpex-sync/source-status',{data_type:'daily_price'},'fixture-tpex'),e,ctx);assert.equal(r2.status,200);assert.equal(r2.headers.get('cache-control'),'no-store');assert.ok(Array.isArray((await r2.json()).data.source_status));
 assert.equal(expensive(db.calls.slice(n)),0);
 const before=make('/api/classifications/quality?sync_check=1');assert.equal((await mod.summaryPublicRequest(before,new URL(before.url),db,ctx)).url,before.url);
 await mod.publishPublicSummary(db,{seed:true,build:async()=>synthetic()});await mod.activatePublicSummary(db);
 const after=await mod.summaryPublicRequest(before,new URL(before.url),db,ctx);assert.notEqual(after.url,before.url);
 const r3=make('/api/classifications/quality?sync_check=2&random=1');
 assert.equal((await mod.summaryPublicRequest(r3,new URL(r3.url),db,ctx)).url,after.url);
 });
 test(name+' D1 exhausted warm PoP stale and cold PoP 503, no repeat aggregate',async()=>{
 const db=new DB(isWorker),e=env(db);const cache=responseCache();globalThis.caches={default:cache};
 try{
 await mod.publishPublicSummary(db,{seed:true,build:async()=>synthetic()});await mod.activatePublicSummary(db);
 const before=await mod.readPublishedPublicSummary(db,url);assert.equal(before.stale,undefined);
 db.failReads=true;const n=db.calls.length;
 const warmed=await mod.readPublishedPublicSummary(db,url);assert.equal(warmed.stale,true);assert.equal(warmed.published_at,before.published_at);
 const r=await mod.default.fetch(make('/api/market/dashboard'),e,ctx);assert.equal(r.status,200);assert.equal(r.headers.get('x-summary-stale'),'1');assert.equal((await r.json()).meta.snapshot_stale,true);assert.equal(expensive(db.calls.slice(n)),0);
 cache.m.clear();const cold=await mod.default.fetch(make('/api/classifications/quality'),e,ctx);assert.equal(cold.status,503);assert.equal((await cold.json()).error,'d1_daily_read_limit');
 }finally{delete globalThis.caches;}
 });
 test(name+' control HTTP 409/503, durable mutation completed during build, invalid snapshot table',async()=>{
 const db=new DB(isWorker),e=env(db);
 let r=await mod.default.fetch(req('/api/admin/public-summary',{action:'activate'}),e,ctx);assert.equal(r.status,409);
 r=await mod.default.fetch(req('/api/admin/public-summary',{action:'activate'},'bad'),e,ctx);assert.equal(r.status,401);
 const initial=await mod.publishPublicSummary(db,{seed:true,build:async()=>synthetic(),sourceVersion:async()=>'stable'});
 assert.equal(initial.status,'published');
 const rejected=await mod.publishPublicSummary(db,{build:async()=>{const token=await mod.beginPublicSummaryMutation(db);await mod.endPublicSummaryMutation(db,token);return synthetic()},sourceVersion:async()=>'stable'});
 assert.equal(rejected.status,'source_changed_during_build');
 r=await mod.default.fetch(req('/api/admin/public-summary',{action:'activate'}),e,ctx);assert.equal(r.status,409);
 db.s.exec("update public_summary_snapshot set payload='{}'");
 r=await mod.default.fetch(req('/api/admin/public-summary',{action:'activate'}),e,ctx);assert.equal(r.status,503);
 db.s.exec('drop table public_summary_snapshot; update public_summary_config set enabled=1');
 const n=db.calls.length;r=await mod.default.fetch(make('/api/market/dashboard'),e,ctx);assert.equal(r.status,503);assert.equal(expensive(db.calls.slice(n)),0);
 });
  test(name+' four SSR routes use shared snapshot, pending banner is visible',async()=>{
 const db=new DB(isWorker),e=env(db);
 const seed=await mod.publishPublicSummary(db,{seed:true});assert.equal(seed.status,'published');
 await mod.activatePublicSummary(db);await mod.markPublicSummaryDirty(db);
 for(const path of ['/','/market','/research','/data']){
   const n=db.calls.length;
   const r=await mod.default.fetch(make(path),e,ctx);assert.equal(r.status,200,path);
   assert.equal(r.headers.get('x-summary-pending'),'1',path);
   assert.match(await r.text(),/role="status".*快照時間/,path);
   assert.ok(!db.calls.slice(n).some(c=>/group by market_type|group by industry|monthly_revenue.*group by|order by abs\(ifl.total_institutional/i.test(c.q)),path);
 }
 });
  test(name+' restricted summary-only handoff refreshes dirty version once, no formula recompute',async()=>{
 const db=new DB(isWorker),e=env(db);
 let r=await mod.default.fetch(req('/api/tpex-sync/public-summary/complete',{},'fixture-tpex'),e,ctx);
 assert.equal(r.status,200);assert.equal((await r.json()).data.status,'not_seeded');
 await mod.publishPublicSummary(db,{seed:true});await mod.activatePublicSummary(db);
 await mod.markPublicSummaryDirty(db);
 // ensure new build start differs from prior start even for a very fast fixture
 await new Promise(resolve=>setTimeout(resolve,2));
 const n=db.calls.length;
 r=await mod.default.fetch(req('/api/tpex-sync/public-summary/complete',{},'fixture-tpex'),e,ctx);
 assert.equal(r.status,200);assert.equal((await r.json()).data.status,'published');
 assert.equal((await mod.readPublishedPublicSummary(db)).dirty_since,null);
 assert.ok(!db.calls.slice(n).some(c=>/insert into (current_stock_scores|stock_scores|theme_scores)/i.test(c.q)));
 const m=db.calls.length;
 r=await mod.default.fetch(req('/api/tpex-sync/public-summary/complete',{},'fixture-tpex'),e,ctx);
 assert.equal(r.status,200);assert.equal((await r.json()).data.status,'unchanged');assert.equal(expensive(db.calls.slice(m)),0);
 const cache=responseCache();globalThis.caches={default:cache};
 try {await mod.readPublishedPublicSummary(db,url);db.failReads=true;
   r=await mod.default.fetch(make('/market'),e,ctx);assert.equal(r.status,503);
 }finally{delete globalThis.caches;}
 });
  test(name+' warm A, failed B and quota, cold 503, then atomic B generation without clearing response cache',async()=>{
 const db=new DB(isWorker),e=env(db),cache=responseCache();globalThis.caches={default:cache};
 try{
   const first=await mod.publishPublicSummary(db,{seed:true,build:async()=>synthetic()});await mod.activatePublicSummary(db);
   const a1=await mod.default.fetch(make('/api/market/dashboard'),e,ctx);const aj=await a1.json();assert.equal(a1.headers.get('cache-control'),'no-store');
   assert.equal(aj.meta.updated_at,first.published_at);
   await mod.markPublicSummaryDirty(db);
   await assert.rejects(mod.publishPublicSummary(db,{build:async()=>{throw Error('incomplete B')}}));
   db.failReads=true;
   await assert.rejects(mod.publishPublicSummary(db,{build:async()=>synthetic()}),/exceeded daily row read limit/);
   const n=db.calls.length;const warm=await mod.default.fetch(make('/api/classifications/quality?sync_check=999'),e,ctx);assert.equal(warm.status,200);
   const w=await warm.json();assert.equal(w.meta.snapshot_stale,true);assert.equal(w.meta.updated_at,first.published_at);assert.equal(expensive(db.calls.slice(n)),0);
   const hotCache=globalThis.caches;globalThis.caches={default:responseCache()};
   const cold=await mod.default.fetch(make('/api/market/dashboard?new=1'),e,ctx);assert.equal(cold.status,503);assert.equal(cold.headers.get('cache-control'),'no-store');
   globalThis.caches=hotCache;db.failReads=false;await new Promise(r=>setTimeout(r,3));
   const revised=synthetic();revised.dashboard.trade_date='2026-12-30';revised.quality.latest_dates.latest_price_date='2026-12-30';
   const b=await mod.publishPublicSummary(db,{build:async()=>revised});assert.equal(b.status,'published');
   const nb=db.calls.length;
   const dash=await mod.default.fetch(make('/api/market/dashboard'),e,ctx);const quality=await mod.default.fetch(make('/api/classifications/quality'),e,ctx);
   const dj=await dash.json(),qj=await quality.json();assert.equal(dj.meta.snapshot_revision,qj.meta.snapshot_revision);assert.equal(dj.meta.updated_at,b.published_at);
   assert.deepEqual(dj.data,revised.dashboard);assert.deepEqual(qj.data,revised.quality);assert.equal(expensive(db.calls.slice(nb)),0);
 }finally{delete globalThis.caches;}
 });
  test(name+' owner-only marker: no public or restricted seed, claim once, guarded console activation',async()=>{
 const db=new DB(isWorker),e=env(db);let builds=0;
 const build=async()=>{builds++;return synthetic()};
 assert.equal((await mod.claimAndPublishOwnerSeed(db,{build})).status,'no_owner_seed');
 assert.equal(builds,0);
 db.s.exec("update public_summary_config set seed_requested_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),seed_state='requested'");
 const requestsBefore=db.calls.length;
 let r=await mod.default.fetch(make('/api/market/dashboard?seed=true&sync_check=owner'),e,ctx);assert.equal(r.status,200);
 r=await mod.default.fetch(req('/api/tpex-sync/public-summary/complete',{},'fixture-tpex'),e,ctx);assert.equal(r.status,200);
 assert.equal((await r.json()).data.status,'not_seeded');
 assert.equal(db.s.prepare('select seed_state from public_summary_config').get().seed_state,'requested');
 r=await mod.default.fetch(req('/api/admin/crawler/run',{wait:true,tasks:['fixture-no-source'],trigger:'cloudflare-cron'}),e,ctx);assert.equal(r.status,200);
 assert.equal(db.s.prepare('select seed_state from public_summary_config').get().seed_state,'requested');
 assert.ok(!db.calls.slice(requestsBefore).some(c=>/seed_state='claimed'/i.test(c.q)));
 const token=await mod.beginPublicSummaryMutation(db);
 assert.equal((await mod.claimAndPublishOwnerSeed(db,{build})).status,'no_owner_seed');
 await mod.endPublicSummaryMutation(db,token);
 let release,entered;
 const gate=new Promise(r=>release=r),ready=new Promise(r=>entered=r);
 const p1=mod.claimAndPublishOwnerSeed(db,{build:async()=>{builds++;entered();await gate;return synthetic()}});
 await ready;
 const p2=await mod.claimAndPublishOwnerSeed(db,{build});assert.equal(p2.status,'no_owner_seed');
 release();const published=await p1;assert.equal(published.status,'published');assert.equal(builds,1);
 assert.equal((await mod.claimAndPublishOwnerSeed(db,{build})).status,'no_owner_seed');
 assert.equal(db.s.prepare('select seed_state from public_summary_config').get().seed_state,'published');
 assert.equal(await mod.readPublishedPublicSummary(db),null);
 const row=db.s.prepare('select * from public_summary_snapshot').get();
 const activate=readFileSync(new URL('../docs/public-summary-owner-seed.sql.example',import.meta.url),'utf8').split('-- Step 2')[1].split('-- Verify affected')[0].replace(/^[\s\S]*?(?=UPDATE public_summary_config)/,'').replace('REPLACE_VERIFIED_REVISION',row.revision).replace('REPLACE_VERIFIED_PUBLISHED_AT',row.published_at).replace('REPLACE_VERIFIED_TRADE_DATE','2026-12-29').replace('REPLACE_VERIFIED_FLOW_DATE','2026-12-29').replace('REPLACE_VERIFIED_PRICE_DATE','2026-12-29');
 // Different generation, dirty, active, stale, wrong date and valid all covered.
 db.s.exec('update public_summary_config set mutation_generation=mutation_generation+1');db.s.exec(activate);assert.equal(await mod.readPublishedPublicSummary(db),null);
 db.s.exec('update public_summary_config set mutation_generation=mutation_generation-1');
 db.s.exec("update public_summary_snapshot set dirty_since='x'");db.s.exec(activate);assert.equal(await mod.readPublishedPublicSummary(db),null);
 db.s.exec('update public_summary_snapshot set dirty_since=null');
 db.s.exec("insert into public_summary_mutations values('active','x')");db.s.exec(activate);assert.equal(await mod.readPublishedPublicSummary(db),null);
 db.s.exec("delete from public_summary_mutations where token='active'");
 db.s.exec(activate.replace("2026-12-29","2026-12-28"));assert.equal(await mod.readPublishedPublicSummary(db),null);
 const oldPublished='2000-01-01T00:00:00.000Z';db.s.prepare('update public_summary_snapshot set published_at=?').run(oldPublished);db.s.exec(activate.replace(row.published_at,oldPublished));assert.equal(await mod.readPublishedPublicSummary(db),null);db.s.prepare('update public_summary_snapshot set published_at=?').run(row.published_at);
 db.s.exec(activate);assert.equal((await mod.readPublishedPublicSummary(db)).published_at,row.published_at);
 });
 test(name+' owner claim failure or interrupted producer never retries without explicit owner request',async()=>{
 const db=new DB(isWorker);let builds=0;
 db.s.exec("update public_summary_config set seed_state='requested',seed_requested_at='2026-12-30T00:00:00.000Z'");
 const fail=await mod.claimAndPublishOwnerSeed(db,{build:async()=>{builds++;throw Error('incomplete')}});
 assert.equal(fail.status,'owner_seed_failed');
 assert.equal(db.s.prepare('select seed_state from public_summary_config').get().seed_state,'failed');
 assert.equal((await mod.claimAndPublishOwnerSeed(db,{build:async()=>{builds++;return synthetic()}})).status,'no_owner_seed');
 assert.equal(builds,1);
 db.s.exec("update public_summary_config set seed_state='claimed'");
 assert.equal((await mod.claimAndPublishOwnerSeed(db,{build:async()=>{builds++;return synthetic()}})).status,'no_owner_seed');assert.equal(builds,1);
 });
  test(name+' SQLite plan single-row snapshot PK lookup, no scan',()=>{
 const db=new DB(isWorker);const plan=db.s.prepare('EXPLAIN QUERY PLAN select c.enabled,s.payload from public_summary_config c left join public_summary_snapshot s on s.id=c.id where c.id=1').all();
 assert.ok(plan.every(x=>!/SCAN/.test(x.detail)));assert.ok(plan.some(x=>/PRIMARY KEY/.test(x.detail)));
 console.log(name+' plan: '+plan.map(x=>x.detail).join('; '));
 });
}
