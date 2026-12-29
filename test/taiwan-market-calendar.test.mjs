import test from 'node:test';
import assert from 'node:assert/strict';
import {automaticSlot,taiwanMarketState,firstTaiwanTradingDayOfWeek} from '../scripts/taiwan-market-calendar.mjs';
import worker from '../src/index.js';
const close='17 8,9,11,13,15 * * 1-5';
test('official annual calendar defaults closed on unknown dates',()=>{for(const day of ['2026-12-25','2027-01-01','2027-02-02','2027-01-09'])assert.equal(taiwanMarketState(day),'market_closed');assert.equal(taiwanMarketState('2027-02-11'),'market_open');assert.equal(taiwanMarketState('2028-01-03'),'calendar_unknown');assert.equal(firstTaiwanTradingDayOfWeek('2027-03-02'),true);});
test('delayed Friday can complete but a closed session does not read',()=>{assert.equal(automaticSlot(new Date('2027-01-01T11:00Z'),close).state,'market_closed');assert.deepEqual(automaticSlot(new Date('2027-01-09T00:30Z'),close),{state:'market_open',day:'2027-01-08',delayed:true});assert.equal(automaticSlot(new Date('2027-01-10T00:00Z'),close).state,'schedule_unknown');});
test('holiday worker schedule exits before accessing DB or waitUntil',async()=>{for(const iso of ['2027-01-01T02:00Z','2027-01-09T10:00Z','2028-01-03T10:00Z'])await worker.scheduled({cron:'0 0,2,10 * * *',scheduledTime:Date.parse(iso)},{get DB(){throw Error('D1 accessed')}},{waitUntil(){throw Error('job started')}});});
