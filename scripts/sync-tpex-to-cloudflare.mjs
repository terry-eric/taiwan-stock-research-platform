import { pathToFileURL } from 'node:url';
import { appendFileSync } from 'node:fs';
import { automaticSlot } from './taiwan-market-calendar.mjs';
import { auditAfterClose } from './check-published-picks.mjs';
import { isSupportedSecurityCode } from '../src/security-codes.js';
const WORKER_BASE_URL = String(process.env.WORKER_BASE_URL || "https://claw.terry878.org").replace(/\/$/, "");
const TPEX_SYNC_TOKEN = String(process.env.TPEX_SYNC_TOKEN || "");

const SOURCES = {
  dailyPrice: "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes",
  emergingPrice: "https://www.tpex.org.tw/openapi/v1/tpex_esb_latest_statistics",
  valuation: "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis",
  institutional: "https://www.tpex.org.tw/openapi/v1/tpex_3insti_daily_trading",
};

function value(row, keys, fallback = null) {
  for (const key of keys) {
    if (Object.hasOwn(row, key) && row[key] !== "") return row[key];
  }
  return fallback;
}

function number(value) {
  if (value === null || value === undefined || value === "" || value === "--") return null;
  const parsed = Number(String(value).replaceAll(",", "").trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function rocDateToIso(input) {
  const digits = String(input || "").replace(/\D/g, "");
  if (digits.length === 8) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  if (digits.length === 7) return `${Number(digits.slice(0, 3)) + 1911}-${digits.slice(3, 5)}-${digits.slice(5, 7)}`;
  return null;
}

function commonStockCode(value) {
  return isSupportedSecurityCode(String(value || "").trim()) ? String(value).trim() : null;
}

export async function officialJson(url, {fetchImpl = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = console.log, tableReport = false} = {}) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      log(JSON.stringify({event:'tpex_source_start',source:url,attempt}));
      const response = await fetchImpl(url, {signal:controller.signal, headers:{
        accept:'application/json', 'accept-encoding':'identity',
        'accept-language':'zh-TW,zh;q=0.9,en;q=0.7', referer:'https://www.tpex.org.tw/openapi/',
        'user-agent':'Mozilla/5.0 (compatible; TaiwanStockResearchPlatform/1.0; official-data-sync)',
      }});
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error('HTTP ' + response.status), { permanent: response.status >= 400 && response.status < 500 && ![408,429].includes(response.status) });
      }
      // Retry covers the entire response body, including UND_ERR_SOCKET while
      // reading JSON, not just receipt of HTTP headers. Bound memory usage.
      const reader = response.body.getReader();
      const chunks = []; let size = 0;
      try {
        while (true) {
          const {done,value} = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 8 * 1024 * 1024) { await reader.cancel(); throw Object.assign(new Error('response exceeds 8 MiB'),{permanent:true}); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (tableReport ? typeof data?.stat !== 'string' : !Array.isArray(data) || !data.length) throw Object.assign(new Error('empty or invalid official data'),{permanent:true});
      log(JSON.stringify({event:'tpex_source_ready',source:url,attempt,rows:data.length}));
      return data;
    } catch(error) {
      const reason = error.cause?.code || error.code || error.name;
      log(JSON.stringify({event:'tpex_source_error',source:url,attempt,reason}));
      if (error.permanent || attempt === 3) throw new Error('Official source failed: ' + url + ' (' + reason + ')');
    } finally { clearTimeout(timer); }
    await sleep(attempt * 2000);
  }
}

async function post(path, payload) {
  const response = await fetch(`${WORKER_BASE_URL}${path}`, {
    signal: AbortSignal.timeout(60000),
    method: "POST",
    headers: { authorization: `Bearer ${TPEX_SYNC_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(`${path} failed with HTTP ${response.status}`);
    error.httpStatus = response.status;
    error.rayId = response.headers.get("cf-ray");
    throw error;
  }
  if (!body.data || typeof body.data !== 'object') throw new Error(`${path} returned an invalid import result`);
  return body.data;
}

function normalizeOtcPrice(row) {
  const stockCode = commonStockCode(value(row, ["SecuritiesCompanyCode", "股票代號"]));
  const close = number(value(row, ["Close", "收盤"]));
  const change = number(value(row, ["Change", "漲跌"]));
  if (!stockCode || !rocDateToIso(value(row, ["Date", "日期"]))) return null;
  const previousClose = close !== null && change !== null ? close - change : null;
  return {
    stock_code: stockCode, stock_name: value(row, ["CompanyName", "證券名稱"], stockCode), market_type: "上櫃",
    trade_date: rocDateToIso(value(row, ["Date", "日期"])), open_price: number(value(row, ["Open", "開盤"])),
    high_price: number(value(row, ["High", "最高"])), low_price: number(value(row, ["Low", "最低"])), close_price: close,
    change_price: change, change_percent: previousClose ? (change / previousClose) * 100 : null,
    volume: number(value(row, ["TradingShares", "成交股數"])), turnover_value: number(value(row, ["TransactionAmount", "成交金額"])),
    transaction_count: number(value(row, ["TransactionNumber", "成交筆數"])), source: "TPEx OpenAPI external sync", source_url: SOURCES.dailyPrice,
  };
}

function normalizeEmergingPrice(row) {
  const stockCode = commonStockCode(value(row, ["SecuritiesCompanyCode", "股票代號"]));
  if (!stockCode || !rocDateToIso(value(row, ["Date", "日期"]))) return null;
  return {
    stock_code: stockCode, stock_name: value(row, ["CompanyName", "證券名稱"], stockCode), market_type: "興櫃",
    trade_date: rocDateToIso(value(row, ["Date", "日期"])), open_price: null,
    high_price: number(value(row, ["Highest", "最高"])), low_price: number(value(row, ["Lowest", "最低"])),
    close_price: number(value(row, ["LatestPrice", "Average", "最新成交價", "均價"])), change_price: null, change_percent: null,
    volume: number(value(row, ["TradingVolume", "成交量"])), turnover_value: number(value(row, ["TransactionAmount", "成交金額"])),
    transaction_count: null, source: "TPEx OpenAPI external sync", source_url: SOURCES.emergingPrice,
  };
}

function normalizeValuation(row) {
  const stockCode = commonStockCode(value(row, ["SecuritiesCompanyCode", "股票代號"]));
  if (!stockCode || !rocDateToIso(value(row, ["Date", "日期"]))) return null;
  return {
    stock_code: stockCode, stock_name: value(row, ["CompanyName", "公司名稱"], stockCode), market_type: "上櫃",
    trade_date: rocDateToIso(value(row, ["Date", "日期"])), pe_ratio: number(value(row, ["PriceEarningRatio", "本益比"])),
    dividend_yield: number(value(row, ["YieldRatio", "殖利率(%)"])), pb_ratio: number(value(row, ["PriceBookRatio", "股價淨值比"])),
    fiscal_period: null, source: "TPEx OpenAPI external sync", source_url: SOURCES.valuation,
  };
}

function normalizeInstitutional(row) {
  const stockCode = commonStockCode(value(row, ["SecuritiesCompanyCode", "股票代號"]));
  const sharesToLots = (input) => { const amount = number(input); return amount === null ? null : amount / 1000; };
  if (!stockCode || !rocDateToIso(value(row, ["Date", "日期"]))) return null;
  const foreign = sharesToLots(value(row, ["ForeignInvestorsIncludeMainlandAreaInvestors-Difference", "ForeignInvestorsInclude MainlandAreaInvestors-Difference"]));
  const trust = sharesToLots(value(row, ["SecuritiesInvestmentTrustCompanies-Difference"]));
  const dealer = sharesToLots(value(row, ["Dealers-Difference"]));
  return {
    stock_code: stockCode, stock_name: value(row, ["CompanyName", "公司名稱"], stockCode), market_type: "上櫃",
    trade_date: rocDateToIso(value(row, ["Date", "日期"])), foreign_investor_net_buy: foreign,
    investment_trust_net_buy: trust, dealer_net_buy: dealer,
    total_institutional_net_buy: sharesToLots(value(row, ["TotalDifference"])) ?? [foreign, trust, dealer].reduce((sum, item) => sum + Number(item || 0), 0),
    source: "TPEx OpenAPI external sync", source_url: SOURCES.institutional,
  };
}

function latestDate(rows) {
  return rows.reduce((latest, row) => !latest || row.trade_date > latest ? row.trade_date : latest, null);
}

async function sourceCoverage(dataType) {
  // Dedicated protected live status prevents public cache-busting and stale
  // snapshot data from incorrectly declaring an import ready.
  const status = (await post('/api/tpex-sync/source-status', {data_type:dataType})).source_status;
  if (!Array.isArray(status)) throw new Error('Source coverage response is invalid');
  const marketCoverage = market => status.find(row =>
    row.data_type === dataType && row.market_scope === market
  );
  return {listed: marketCoverage('上市'), otc: marketCoverage('上櫃')};
}

async function institutionalDates() {
  const {listed, otc} = await sourceCoverage('institutional_flow');
  return {twse: listed?.latest_data_date, tpex: otc?.latest_data_date};
}

export async function fillMissingInstitutional({
  targetDate, readDates = institutionalDates, load = officialJson, send = post,
  closeChanged = false, retryCompletion = false,
} = {}) {
  const {twse, tpex} = await readDates();
  const day = targetDate || twse;
  const isDate = date => /^\d{4}-\d{2}-\d{2}$/.test(date);
  if (!isDate(day) || !isDate(twse) || (tpex != null && !isDate(tpex)) || day !== twse) {
    throw new Error('Cannot confirm the listed-market institutional date for this import');
  }
  if (tpex >= day) {
    // The previous step may have imported a missing close while flow was already ready.
    if (tpex === day && (closeChanged || retryCompletion)) await send('/api/tpex-sync/complete', {});
    return {status:'already_ready', day};
  }

  const sourceRows = await load(SOURCES.institutional);
  const dates = new Set(sourceRows.map(row => rocDateToIso(value(row, ['Date', '日期']))));
  if (dates.size !== 1 || dates.has(null)) throw new Error('TPEx institutional report has invalid or mixed dates');
  if (!dates.has(day)) return {status:'official_date_pending', day, official_day:[...dates][0]};

  const rows = sourceRows.map(normalizeInstitutional).filter(Boolean);
  if (!rows.length || rows.length > 2500 || new Set(rows.map(row => row.stock_code)).size !== rows.length ||
      rows.some(row => ![row.foreign_investor_net_buy, row.investment_trust_net_buy, row.dealer_net_buy,
        row.total_institutional_net_buy].every(Number.isFinite))) {
    throw new Error('Invalid TPEx institutional report rows for ' + day);
  }

  const result = await send('/api/tpex-sync/institutional-flow', {rows, latest_data_date:day});
  if (result.latest_data_date !== day || result.received !== rows.length || !(result.changed + result.unchanged > 0)) {
    throw new Error('TPEx institutional import not confirmed for ' + day);
  }
  const after = await readDates();
  if (after.twse !== day || after.tpex !== day) throw new Error('TPEx institutional date not confirmed after import');
  if (result.changed > 0 || closeChanged || retryCompletion) await send('/api/tpex-sync/complete', {});
  else if(send===post)await send('/api/tpex-sync/public-summary/complete',{});
  return {status:'imported', day, received:result.received, changed:result.changed, skipped:result.skipped};
}

export async function runSync({load = officialJson, send = post, log = console.log, retryCompletion = false, publishSummary = send===post?()=>post("/api/tpex-sync/public-summary/complete",{}):async()=>null} = {}) {
  const jobs = [
    ['dailyPrice','daily-price',normalizeOtcPrice], ['emergingPrice','daily-price',normalizeEmergingPrice],
    ['valuation','stock-valuation',normalizeValuation], ['institutional','institutional-flow',normalizeInstitutional],
  ];
  const results = {}, errors = [];
  let changed = false, uncertainWrite = false;
  let scoreInputChanged = false, uncertainScoreWrite = false;
  // Run sources independently. One unavailable report must not discard others.
  for (const [name, endpoint, normalize] of jobs) {
    // Formula v1 uses common-stock close/turnover and institutional flow,
    // not valuation or the separate emerging-stock instrument class.
    const affectsScores = name === 'dailyPrice' || name === 'institutional';
    let posting = false;
    try {
      const sourceRows = await load(SOURCES[name]);
      const rows = sourceRows.map(normalize).filter(Boolean);
      if (!rows.length) throw new Error('No supported rows: ' + name);
      posting = true;
      const result = await send('/api/tpex-sync/' + endpoint, {rows,latest_data_date:latestDate(rows)});
      results[name] = result;
      const sourceChanged = Number(result.changed || 0) > 0;
      changed ||= sourceChanged;
      scoreInputChanged ||= affectsScores && sourceChanged;
      log(JSON.stringify({event:'tpex_import',source:name,source_rows:sourceRows.length,accepted_rows:rows.length,result}));
    } catch(error) {
      // Never blindly repeat a POST: a disconnected response may have committed.
      // Only an uncertain write of a formula input requires recomputing scores.
      uncertainWrite ||= posting;
      uncertainScoreWrite ||= posting && affectsScores;
      errors.push(name);
      log(JSON.stringify({event:'tpex_job_failed',source:name,phase:posting?'import':'download',reason:error.name,http_status:error.httpStatus,cf_ray:error.rayId}));
    }
  }
  const recompute = scoreInputChanged || uncertainScoreWrite || (retryCompletion && !errors.length);
  if (recompute) results.scores = await send('/api/tpex-sync/complete', {});
  else if (!errors.length && Object.keys(results).length) await publishSummary();
  log(JSON.stringify({event:'tpex_external_sync',changed,uncertainWrite,scoreInputChanged,uncertainScoreWrite,score_recomputed:recompute,errors,results}));
  if (errors.length) throw new Error('Failed sources: ' + errors.join(', '));
  return {changed,results};
}

export async function datedOtcClose(day, load = officialJson) {
  const url = new URL('https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes');
  url.search = new URLSearchParams({date:day.replaceAll('-', '/'), type:'EW', response:'json'});
  const report = await load(url.href, {tableReport:true});
  if (report.stat === 'ok' && rocDateToIso(report.date) !== day) return [];
  if (report.stat !== 'ok') {
    if (/無資料|沒有符合條件|查無資料/.test(report.stat)) return [];
    throw new Error('TPEx dated report unavailable');
  }
  const table = report.tables?.find(t => t.title === '上櫃股票行情');
  if (!Array.isArray(table?.data) || !Array.isArray(table.fields)) throw new Error('Invalid OTC report format');
  if (!table.data.length || rocDateToIso(table.date) !== day) return [];
  const columns = ['代號','名稱','收盤','漲跌','開盤','最高','最低','成交股數','成交金額(元)','成交筆數'];
  const indexes = columns.map(name => table.fields.indexOf(name));
  if (indexes.includes(-1)) throw new Error('Missing OTC report columns');
  return table.data.map(values => {
    const record = Object.fromEntries(columns.map((name, i) => [name, values[indexes[i]]]));
    const row = normalizeOtcPrice({...record, 日期:day, 股票代號:record.代號, 證券名稱:record.名稱, 成交金額:record['成交金額(元)']});
    return row && {...row, source:'TPEx official daily report', source_url:url.href};
  }).filter(Boolean);
}

function completeClose(rows, day, expected) {
  return rows.length > 0 && rows.length <= 2500 && rows.every(r => r.trade_date === day) &&
    new Set(rows.map(r => r.stock_code)).size === rows.length &&
    rows.filter(r => /^[1-9]\d{3}$/.test(r.stock_code) && r.close_price > 0).length >= 0.8 * expected;
}

function closeReady(coverage, day) {
  return coverage?.status === 'success' && coverage.latest_data_date === day &&
    coverage.expected_stocks > 0 && coverage.covered_stocks >= 0.8 * coverage.expected_stocks;
}

export async function fillMissingClose({
  targetDate, now = new Date(), readCoverage = () => sourceCoverage('daily_price'),
  load = officialJson, loadDated = datedOtcClose, send = post, log = console.log,
} = {}) {
  const {listed, otc} = await readCoverage();
  const taipeiDay = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Taipei'}).format(now);
  const listedDay = listed?.latest_data_date;
  const listedReady = /^\d{4}-\d{2}-\d{2}$/.test(listedDay) && listedDay <= taipeiDay && closeReady(listed, listedDay);
  if (targetDate && (!listedReady || targetDate !== listedDay)) {
    throw new Error('Requested OTC close date must match the latest verified TWSE close date');
  }
  if (!otc || !(otc.expected_stocks > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(otc.latest_data_date)) {
    throw new Error('Invalid OTC close coverage');
  }
  const missingListedDay = listedReady && otc.latest_data_date <= listedDay && !closeReady(otc, listedDay);
  const day = targetDate || (missingListedDay ? listedDay : taipeiDay);
  if (otc.latest_data_date > day) throw new Error('OTC coverage is already newer than ' + day);
  if (closeReady(otc, day)) return {status:'already_ready', day};

  let rows;
  try {
    rows = (await load(SOURCES.dailyPrice)).map(normalizeOtcPrice).filter(Boolean);
  } catch {
    log('TPEx OpenAPI unavailable; checking dated report');
  }
  if (!rows || !completeClose(rows, day, otc.expected_stocks)) {
    const hadTargetRows = rows?.some(r => r.trade_date === day);
    rows = await loadDated(day);
    if (!rows.length && !hadTargetRows) return {status:'official_date_pending',day};
  }
  if (!completeClose(rows, day, otc.expected_stocks)) {
    throw new Error('Incomplete OTC close snapshot for ' + day);
  }
  const result = await send('/api/tpex-sync/daily-price', {rows, latest_data_date:day});
  if (result.latest_data_date !== day || result.received !== rows.length || !(result.changed + result.unchanged > 0)) {
    throw new Error('OTC close import was not acknowledged for ' + day);
  }
  const after = await readCoverage();
  if (!closeReady(after.otc, day)) throw new Error('OTC close import not confirmed');
  return {status:'imported', day, rows:rows.length, changed:result.changed, skipped:result.skipped};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const slot = process.env.TPEX_AUTOMATIC === 'true' ? automaticSlot(new Date(),process.env.TPEX_SCHEDULE) : null;
  if (slot && slot.state !== 'market_open') {
    console.log(JSON.stringify({event:'tpex_scheduled_skip',...slot}));
    process.exit(0); // No reads or writes on a closed/unknown nominal market session.
  }
  const delayedDay = slot?.delayed ? slot.day : undefined;
  if (!TPEX_SYNC_TOKEN) throw new Error('TPEX_SYNC_TOKEN is required');
  if (process.env.TPEX_INSTITUTIONAL_ONLY === 'true') {
    const result = await fillMissingInstitutional({
      targetDate:process.env.TPEX_INSTITUTIONAL_DATE || delayedDay,
      closeChanged:process.env.TPEX_CLOSE_CHANGED === 'true',
      retryCompletion:Number(process.env.GITHUB_RUN_ATTEMPT) > 1,
    });
    console.log(JSON.stringify(result));
    if (process.env.TPEX_INSTITUTIONAL_DATE && result.status === 'official_date_pending') process.exitCode = 1;
  } else if (process.env.TPEX_CLOSE_ONLY === 'true') {
    const targetDate = process.env.TPEX_CLOSE_DATE;
    const close = await fillMissingClose({targetDate:targetDate || delayedDay});
    console.log(JSON.stringify(close));
    const closeChanged = close.status === 'imported' && Number(close.changed || 0) > 0;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `close_changed=${closeChanged}\n`);
    if (targetDate) {
      if (close.status === 'official_date_pending') process.exitCode = 1;
      // The explicit close-date workflow has no independent institutional step.
      else if (closeChanged || Number(process.env.GITHUB_RUN_ATTEMPT) > 1) await post('/api/tpex-sync/complete', {});
      else if(close.status==='imported')await post('/api/tpex-sync/public-summary/complete',{});
    } else if (!delayedDay) await auditAfterClose(close);
  } else await runSync({retryCompletion: Number(process.env.GITHUB_RUN_ATTEMPT) > 1});
}
