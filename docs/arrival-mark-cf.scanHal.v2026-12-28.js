// 2026-12-28 (Tar): HAL keeps a parcel 11 days at the destination branch, but this "arrived" page asks its API only for the last 4 days
// (GET /api/v1/auth/users/me/shipments/orders?start_date=..&end_date=..&status=arrived_status&limit=50, seen in the live log), so a bill dropped
// off our scan on its 4th day (and the pickup tagger took that for "picked up").
// v4: no clicking in the date pickers (they did not work reliably: readOnly inputs). We let the PAGE ITSELF load, but rewrite its own API request
// (page.route): start_date = HAL_RANGE_DAYS back, end_date = today, limit = HAL_LIMIT. The table then shows the whole range and we read it as before.
// Fail-safe: if the rewrite did not happen / the table looks capped, fall back to the default view; but if the wide mode worked in the last 24 h
// (flag file per lane) a failure is reported as an error (hal not ok, nothing saved this run) so the pickup tagger holds instead of seeing old
// bills "disappear" in a fallback run.
const fs = require('fs');
const HAL_RANGE_DAYS = 20, HAL_LIMIT = 200;
const HAL_FLAG = 'C:\\n8n-data\\hal-range-ok-' + (process.argv[2] || 'x') + '.flag';
function halFlagRecent() { try { return Date.now() - fs.statSync(HAL_FLAG).mtimeMs < 24 * 3600 * 1000; } catch (e) { return false; } }
function halFlagSet() { try { fs.writeFileSync(HAL_FLAG, new Date().toISOString()); } catch (e) {} }
function isoD(d) { return d.toISOString().slice(0, 10); }

async function halReadTable(page) {
  return await page.evaluate(() => {
    const heads = Array.from(document.querySelectorAll('table thead th')).map(h => (h.innerText || '').trim());
    const rows = Array.from(document.querySelectorAll('table tbody tr')).map(tr => Array.from(tr.querySelectorAll('td')).map(td => (td.innerText || '').trim()));
    return { heads, rows };
  });
}
function halParse(data) {
  const idx = (needle) => data.heads.findIndex(h => h.includes(needle));
  const iBill = idx('ເລກພັດສະດຸ'), iArr = idx('ຮອດປາຍທາງ');
  if (iBill < 0 || iArr < 0) return { error: 'HAL_HEADERS_NOT_FOUND ' + JSON.stringify(data.heads), bills: [] };
  const bills = [];
  for (const r of data.rows) {
    const arr = r[iArr] || '';
    let dayCount = null;
    if (/\(\s*ມື້ນີ້\s*\)/.test(arr)) dayCount = 0;
    else { const d = /\((\d+)\s*ມື້\)/.exec(arr); if (d) dayCount = parseInt(d[1], 10); }
    const billNo = (r[iBill] || '').trim();
    if (/^[A-Za-z0-9]{8,}$/.test(billNo)) bills.push({ courier: 'hal', billNo, dayCount });
  }
  return { bills };
}
async function halWaitLoaded(page) {
  await page.waitForTimeout(1200);
  for (let i = 0; i < 25; i++) {
    const loading = await page.evaluate(() => !!document.querySelector('.ant-spin-spinning, .ant-spin-blur'));
    if (!loading) break;
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(500);
}
function halRedact(s) { return String(s || '').replace(/((?:token|key|auth|secret|password|sign)[^=&":]*[=":]+)[^&",}]+/gi, '$1***'); }

async function scanHal(context) {
  const page = dedupTabs(context, p => p.url().includes('halexpress.la'));
  if (!page) return { error: 'NO_HAL_PAGE', bills: [] };
  const ln = laosNow();
  const startISO = isoD(new Date(ln.getTime() - (HAL_RANGE_DAYS - 1) * 86400000)), endISO = isoD(ln);
  const info = { mode: 'route', rewrote: 0, rows: 0, days: {}, net: [], note: null };
  const URL_RE = /\/api\/v1\/auth\/users\/me\/shipments\/orders(\?|$)/;
  // (1) wide mode: page's own API request rewritten
  const handler = async (route) => {
    try {
      const u = new URL(route.request().url());
      if (u.searchParams.get('status') === 'arrived_status') {
        u.searchParams.set('start_date', startISO); u.searchParams.set('end_date', endISO);
        if (u.searchParams.get('limit')) u.searchParams.set('limit', String(HAL_LIMIT));
        info.rewrote++;
        if (info.net.length < 3) info.net.push(halRedact(u.pathname + u.search).slice(0, 190));
        return await route.continue({ url: u.toString() });
      }
    } catch (e) {}
    try { await route.continue(); } catch (e) {}
  };
  let wide = null;
  await page.route(URL_RE, handler);
  try {
    await page.goto('https://halexpress.la/parcel/outbound/arrived', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3500);
    await halWaitLoaded(page);
    const data = await halReadTable(page);
    const p = halParse(data);
    if (info.rewrote > 0 && !p.error && p.bills.length > 0 && p.bills.length !== 50 && p.bills.length < HAL_LIMIT) {
      wide = p.bills;
      for (const b of p.bills) { const k = b.dayCount == null ? 'n' : String(b.dayCount); info.days[k] = (info.days[k] || 0) + 1; }
    } else {
      info.note = 'WIDE_FAILED rewrote=' + info.rewrote + ' bills=' + (p.bills ? p.bills.length : 'x') + (p.error ? ' ' + p.error.slice(0, 60) : '');
    }
  } catch (e) { info.note = 'WIDE_EXC ' + String((e && e.message) || e).slice(0, 100); }
  finally { try { await page.unroute(URL_RE, handler); } catch (e) {} }
  if (wide) { halFlagSet(); info.rows = wide.length; return { bills: wide, rowCount: wide.length, info }; }
  // (2) wide mode failed
  if (halFlagRecent()) return { error: 'HAL_RANGE_FAILED_AFTER_OK ' + String(info.note || '').slice(0, 120), bills: [], info };
  info.mode = 'default';
  await page.goto('https://halexpress.la/parcel/outbound/arrived', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3500);
  const data2 = await halReadTable(page);
  const base = halParse(data2);
  if (base.error) return base;
  if (data2.rows.length === 0) return { error: 'HAL_EMPTY_TABLE_OR_NOT_LOGGED_IN', bills: [] };
  info.rows = base.bills.length;
  return { bills: base.bills, rowCount: data2.rows.length, info };
}

