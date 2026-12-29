// Verified TWSE/TPEx stock trading calendar; 2026 year-end and 2027.
// Unknown dates fail closed for automatic Taiwan jobs, not manual reads.
// Update this dataset with the next official annual calendars before 2028.
const TW_CLOSED_DAYS = new Set([
  "2026-12-25",
  "2027-01-01", "2027-02-02", "2027-02-03", "2027-02-04", "2027-02-05",
  "2027-02-08", "2027-02-09", "2027-02-10", "2027-03-01",
  "2027-04-05", "2027-04-06", "2027-04-30", "2027-06-09",
  "2027-09-15", "2027-09-28", "2027-10-11", "2027-10-25",
  "2027-12-24", "2027-12-31"
]);
function taiwanCalendarDay(now) {
  return new Date(now.getTime() + 28800000).toISOString().slice(0,10);
}
function taiwanMarketState(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < "2026-12-24" || day > "2027-12-31") return "calendar_unknown";
  const weekday = new Date(day + "T00:00:00Z").getUTCDay();
  return weekday === 0 || weekday === 6 || TW_CLOSED_DAYS.has(day) ? "market_closed" : "market_open";
}
function firstTaiwanTradingDayOfWeek(day) {
  const date = new Date(day + "T00:00:00Z");
  for (let i=1; i<(date.getUTCDay() || 7); i++) {
    const earlier = new Date(date.getTime() - i*86400000).toISOString().slice(0,10);
    if (taiwanMarketState(earlier) === "market_open") return false;
  }
  return taiwanMarketState(day) === "market_open";
}

function automaticSlot(now, cron) {
  const slots = cron === "20 10 * * 1,2,3,4,5" ? [[10,20]] :
    cron === "17 8,9,11,13,15 * * 1-5" ? [8,9,11,13,15].map(h=>[h,17]) : null;
  if (!slots) return {state:"schedule_unknown"};
  let latest;
  for (let offset=0; offset<=1; offset++) {
    const date = new Date(now.getTime()-offset*86400000);
    const weekday=date.getUTCDay();
    if (weekday===0 || weekday===6) continue;
    for (const [hour,minute] of slots) {
      const slot=Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate(),hour,minute);
      if (slot<=now.getTime() && (!latest || slot>latest)) latest=slot;
    }
  }
  if (!latest || now.getTime()-latest > 86400000) return {state:"schedule_unknown"};
  const day=taiwanCalendarDay(new Date(latest));
  return {state:taiwanMarketState(day), day, delayed:day!==taiwanCalendarDay(now)};
}
export {taiwanMarketState, taiwanCalendarDay, firstTaiwanTradingDayOfWeek, automaticSlot};
