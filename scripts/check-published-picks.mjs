import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// Match the published card summary. The detail panel also contains formula and
// financial scores, which must never satisfy the homepage AI score check.
export function publishedPicks(html, day) {
  const section = html.match(/<section\b[^>]*aria-labelledby="home-recommend-title"[^>]*>([\s\S]*?)<\/section>/i)?.[1];
  if (!section) throw new Error('Daily recommendations section missing');
  const cards = [...section.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)];
  if (cards.length !== 10) throw new Error(`Expected 10 daily picks, found ${cards.length}`);
  const picks = cards.map(([,card]) => {
    const code = card.match(/\bdata-stock-code="(\d{4})"/)?.[1];
    const summary = card.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i)?.[1] || '';
    const ai = summary.match(/<abbr\s+title="AI 評分">AI 選股<\/abbr>\s*<strong>(\d{1,3})<\/strong>\s*<small>(\d{4}-\d{2}-\d{2})<\/small>/);
    if (!code || !ai || Number(ai[1]) > 100 || ai[2] !== day) {
      throw new Error(`Invalid AI score or selection date for ${code || 'unknown stock'} (expected ${day})`);
    }
    return {code,score:Number(ai[1])};
  });
  if (new Set(picks.map(p=>p.code)).size !== picks.length) throw new Error('Duplicate daily pick');
  if (picks.some((p,i)=>i > 0 && p.score > picks[i-1].score)) throw new Error('AI scores out of order');
  return picks;
}

export async function checkPublished(day) {
  const response = await fetch('https://claw.terry878.org/', {signal:AbortSignal.timeout(30_000)});
  if (!response.ok) throw new Error(`Homepage HTTP ${response.status}`);
  return publishedPicks(await response.text(),day);
}

async function listedTraded(day) {
  const url = new URL('https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK');
  url.search = new URLSearchParams({date:day.replaceAll('-',''), response:'json'});
  const response = await fetch(url, {signal:AbortSignal.timeout(30_000)});
  if (!response.ok) throw new Error(`TWSE trading report HTTP ${response.status}`);
  const report = await response.json();
  if (report.stat === '很抱歉，沒有符合條件的資料!') return false;
  const dateColumn = report.fields?.indexOf('日期');
  if (report.stat !== 'OK' || !Array.isArray(report.data) || !(dateColumn >= 0)) throw new Error('TWSE trading date unverified');
  const rocDate = (Number(day.slice(0,4))-1911) + day.slice(4).replaceAll('-','/');
  return report.data.some(row => row[dateColumn] === rocDate);
}

export async function auditAfterClose(result, now = new Date(), traded = listedTraded) {
  const local = new Date(now.getTime() + 8*3600_000).toISOString();
  if (local.slice(0,10) !== result.day || local.slice(11,16) < '19:00') return;
  if (result.status === 'official_date_pending') {
    if (await traded(result.day)) throw new Error(`${result.day} TWSE traded but OTC close is still pending`);
    console.log(`::warning::${result.day} OTC close not confirmed; publication unverified`);
    return;
  }
  // Allow the five-minute production homepage cache to expire before marking
  // a mismatch. Both attempts are ordinary public GETs.
  try {
    console.log(JSON.stringify({day:result.day,picks:await checkPublished(result.day)}));
  } catch (error) {
    console.log(`Homepage check: ${error.message}; checking again after cache expiry`);
    await sleep(305_000);
    console.log(JSON.stringify({day:result.day,picks:await checkPublished(result.day)}));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const day = process.argv[2];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Provide the expected trading date (YYYY-MM-DD)');
  console.log(JSON.stringify({day,picks:await checkPublished(day)}));
}
