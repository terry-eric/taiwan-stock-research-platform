import assert from 'node:assert/strict';
import test from 'node:test';
import { auditAfterClose, publishedPicks } from '../scripts/check-published-picks.mjs';

const day = '2026-12-01';
const codes = Array.from({length:10}, (_,i) => String(2000+i));
function page(stocks) {
  return '<section aria-labelledby="home-recommend-title">' + stocks.map((code,i) =>
    `<article><a data-stock-code="${code}"></a><summary><span><abbr title="AI 評分">AI 選股</abbr> <strong>${80-i}</strong> <small>${day}</small></span></summary></article>`
  ).join('') + '</section>';
}
test('verify only visible summary scores, allow ties, reject stale, missing, duplicate, or unsorted picks', () => {
  const good = page(codes).replace('>79<','>80<');
  assert.equal(publishedPicks(good,day).length,10);
  assert.throws(()=>publishedPicks(good,'2026-12-02'),/date/);
  assert.throws(()=>publishedPicks(page(codes.slice(1)),day),/found 9/);
  assert.throws(()=>publishedPicks(good.replace('2001','2000'),day),/Duplicate/);
  assert.throws(()=>publishedPicks(good.replace('>78<','>99<'),day),/order/);
  assert.throws(()=>publishedPicks(good.replace('>80<','>—<'),day),/score/);
  assert.throws(()=>publishedPicks(good.replace('title="AI 評分"','title="公式評分"'),day),/score/);
  assert.throws(()=>publishedPicks(good.replace(day,'2026-11-30'),day),/date/);
});

test('a late missing OTC snapshot fails the check on a confirmed TWSE trading day', async () => {
  const result = {day,status:'official_date_pending'};
  await assert.rejects(auditAfterClose(result,new Date(day+'T13:17:00Z'),async()=>true),/TWSE traded/);
  await auditAfterClose(result,new Date(day+'T09:17:00Z'),assert.fail);
  await auditAfterClose(result,new Date(day+'T16:17:00Z'),assert.fail);
});
