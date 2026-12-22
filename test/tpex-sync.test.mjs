import test from 'node:test';
import assert from 'node:assert/strict';
import { datedOtcClose, fillMissingClose, fillMissingInstitutional, officialJson, runSync } from '../scripts/sync-tpex-to-cloudflare.mjs';
import { isSupportedSecurityCode, securityCodeFromInput } from '../src/security-codes.js';

test('security codes preserve ETF codes without truncating invalid tokens', () => {
  for (const code of ['2330','0050','00878','006208','00679B','00980A']) assert.ok(isSupportedSecurityCode(code));
  for (const code of ['123456','00878BAD','2330x','00679Bjunk',"2330'"]) assert.equal(securityCodeFromInput(code), '');
  assert.equal(securityCodeFromInput('00679b 債券 ETF'), '00679B');
  assert.equal(securityCodeFromInput('00878 國泰永續高股息'), '00878');
});

test('retry includes a terminated response body and is bounded', async () => {
  let calls = 0;
  const waits = [];
  const fetchImpl = async () => ++calls === 1 ? new Response(new ReadableStream({start(controller) {
    controller.error(Object.assign(new Error('terminated'), {cause:{code:'UND_ERR_SOCKET'}}));
  }})) : Response.json([{ok:true}]);
  assert.deepEqual(await officialJson('https://example.test', {fetchImpl,sleep:async ms=>waits.push(ms),log:()=>{}}), [{ok:true}]);
  assert.equal(calls, 2);
  assert.deepEqual(waits,[2000]);
  calls = 0;
  await assert.rejects(officialJson('https://example.test', {fetchImpl:async()=>{ calls++; throw new Error('offline'); },sleep:async()=>{},log:()=>{}}));
  assert.equal(calls,3);
  calls = 0;
  await assert.rejects(officialJson('https://example.test', {fetchImpl:async()=>{calls++;return new Response('',{status:403});},sleep:async()=>{},log:()=>{}}));
  assert.equal(calls,1);
});

const fixture = [{Date:'1150907', SecuritiesCompanyCode:'00679B',CompanyName:'ETF',Close:'30',LatestPrice:'30'}];
const stockFixture = [{...fixture[0],SecuritiesCompanyCode:'4174'}];

test('institutional catch-up imports the listed-market date and reads it back', async () => {
  const day = '2026-09-07';
  const before = {twse:day, tpex:'2026-09-04'};
  const after = {twse:day, tpex:day};
  const report = [{...stockFixture[0],
    'ForeignInvestorsInclude MainlandAreaInvestors-Difference':'1,200',
    'SecuritiesInvestmentTrustCompanies-Difference':'-200',
    'Dealers-Difference':'0',
    TotalDifference:'1,000',
  }];
  const calls = [];
  const load = async () => report;
  const send = async (path, payload) => {
    calls.push(path);
    if (path.endsWith('/complete')) return {};
    assert.equal(payload.latest_data_date,day);
    assert.equal(payload.rows[0].foreign_investor_net_buy,1.2);
    assert.equal(payload.rows[0].investment_trust_net_buy,-0.2);
    return {received:1, changed:1, unchanged:0, skipped:0, latest_data_date:day};
  };
  const dates = [before, after];
  assert.equal((await fillMissingInstitutional({readDates:async()=>dates.shift(),load,send})).status,'imported');
  assert.deepEqual(calls,['/api/tpex-sync/institutional-flow','/api/tpex-sync/complete']);
  const readDates = async () => before;
  const alreadyReady = await fillMissingInstitutional({readDates:async()=>after,load:assert.fail,send:assert.fail});
  assert.equal(alreadyReady.status,'already_ready');
  const stale = {...report[0], Date:'1150904'};
  const pending = await fillMissingInstitutional({readDates,load:async()=>[stale],send:assert.fail});
  assert.equal(pending.status,'official_date_pending');
  await assert.rejects(fillMissingInstitutional({readDates,load:async()=>[...report,stale],send:assert.fail}),/mixed dates/);
  await assert.rejects(fillMissingInstitutional({readDates,load:async()=>stockFixture,send:assert.fail}),/invalid.*rows/i);
  await assert.rejects(fillMissingInstitutional({readDates,load,send:async()=>{throw new Error('lost response');}}),/lost response/);
});

test('close catch-up checks settlement first and requires confirmed same-day data', async () => {
  const day = '2026-09-07';
  const close = date => ({status:'success', latest_data_date:date, expected_stocks:1, covered_stocks:1});
  const before = {listed:close(day), otc:close('2026-09-04')};
  const after = {listed:close(day), otc:close(day)};
  // The scheduled run started after midnight in Taipei.
  const now = new Date('2026-09-07T17:56:00Z');
  const calls = [];
  const send = async (path, payload) => {
    calls.push(path);
    assert.equal(payload.latest_data_date,day);
    return {latest_data_date:day, received:1, changed:1, unchanged:0, skipped:0};
  };
  const load = async () => stockFixture;
  const readCoverage = async () => calls.length ? after : before;
  assert.equal((await fillMissingClose({now, readCoverage, send, load, loadDated:assert.fail})).status,'imported');
  assert.deepEqual(calls,['/api/tpex-sync/daily-price']);
  const ready = await fillMissingClose({targetDate:day, now, readCoverage:async()=>after, send:assert.fail,load:assert.fail});
  assert.equal(ready.status,'already_ready');
  const stale = await fillMissingClose({now, readCoverage:async()=>before, send:assert.fail,
    load:async()=>[{...fixture[0],Date:'1150904'}],loadDated:async()=>[]});
  assert.equal(stale.status,'official_date_pending');
  await assert.rejects(fillMissingClose({now, readCoverage:async()=>before, send:assert.fail,
    load:async()=>[...fixture,...fixture],loadDated:async()=>[]}),/Incomplete/);
  await assert.rejects(fillMissingClose({now, readCoverage:async()=>before, send, load}),/not confirmed/);
  await assert.rejects(fillMissingClose({targetDate:'2026-09-06', now, readCoverage:async()=>before, send:assert.fail}),
    /latest verified TWSE/);
  const early = await fillMissingClose({now:new Date('2026-09-08T08:17:00Z'), readCoverage:async()=>after,
    send:assert.fail,load,loadDated:async date=>{assert.equal(date,'2026-09-08');return [];}});
  assert.deepEqual(early,{status:'official_date_pending',day:'2026-09-08'});
});

test('dated backup verifies both dates, maps official columns and rejects incompatible reports', async () => {
  const day = '2026-09-07';
  const table = {title:'上櫃股票行情',date:'115/09/07',
    fields:['名稱','代號','收盤','開盤','漲跌','最高','最低','成交股數','成交金額(元)','成交筆數'],
    data:[['公司','4174','30','28','+2','31','27','1,000','30,000','5']]};
  const load = async (t, date='20260907') => datedOtcClose(day, async url => {
    assert.equal(new URL(url).searchParams.get('date'), '2026/09/07');
    return {stat:'ok',date,tables:[t]};
  });
  const [row] = await load(table);
  assert.equal(row.turnover_value,30000);
  assert.equal(row.stock_code,'4174');
  assert.match(row.source_url,/dailyQuotes/);
  assert.deepEqual(await load(table,'20260904'),[]);
  assert.deepEqual(await load({...table,date:'115/09/04'}),[]);
  await assert.rejects(load({...table, fields:['代號']}),/columns/);
});

test('use the archive only before posting; never repeat an ambiguous import', async () => {
  const now = new Date('2026-09-07T11:17:00Z');
  const readCoverage = async () => ({otc:{latest_data_date:'2026-09-04', expected_stocks:1}});
  let writes = 0, archives = 0;
  const loadDated = async day => {
    archives++;
    return [{stock_code:'4174',trade_date:day,close_price:30}];
  };
  const send = async () => {
    writes++;
    throw new Error('lost response');
  };
  await assert.rejects(fillMissingClose({now,readCoverage,send,load:async()=>{throw new Error('offline')},loadDated,log:()=>{}}),/lost response/);
  assert.equal(writes,1);
  assert.equal(archives,1);
  await assert.rejects(fillMissingClose({now,readCoverage,send,load:async()=>fixture,loadDated:async()=>[]}),/Incomplete/);
  assert.equal(writes,1);
});
test('one failed source does not prevent other imports; completion runs once', async () => {
  const sent=[];
  await assert.rejects(runSync({
    load:async url=>{if(url.includes('daily_close_quotes')) throw new Error('offline');return fixture;},
    send:async(path,body)=>{sent.push({path,body});return {changed:1};}, log:()=>{},
  }), /dailyPrice/);
  assert.equal(sent.length,4);
  assert.equal(sent.filter(x=>x.path.endsWith('/complete')).length,1);
  assert.equal(sent[0].body.rows[0].stock_code,'00679B');
});
test('unchanged imports skip recomputation; uncertain writes recompute without POST retries', async () => {
  let sent=[];
  await runSync({load:async()=>fixture,send:async path=>{sent.push(path);return {changed:0};},log:()=>{}});
  assert.equal(sent.length,4);
  assert.ok(sent.every(path=>!path.endsWith('/complete')));
  sent=[];
  await assert.rejects(runSync({load:async()=>fixture,send:async path=>{sent.push(path);if(sent.length===1)throw new Error('lost response');return {changed:0};},log:()=>{}}));
  assert.equal(sent.length,5);
  assert.ok(sent.at(-1).endsWith('/complete'));
});

test('a retried workflow completes unchanged imports exactly once', async () => {
  const calls = [];
  await runSync({
    retryCompletion: true,
    load: async () => fixture,
    send: async path => { calls.push(path); return {changed: 0}; },
    log: () => {},
  });
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1), '/api/tpex-sync/complete');
});
