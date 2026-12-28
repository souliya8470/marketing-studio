// 2026-12-28 (Tar): HAL keeps a parcel 11 days at the destination branch, but this "arrived" page shows only a few days with its DEFAULT
// date range, so a bill dropped off our scan on its 4th day (and the pickup tagger took that for "picked up").
// Now: (1) read the default view as before, then (2) set the date range ourselves in chunks of HAL_CHUNK_DAYS days, HAL_RANGE_DAYS back,
// clicking the search button each time, and take the union. A chunk stays under one page (page size 50), so no pager clicking is needed.
// Failure rules (fail-safe): range cannot be set on the FIRST chunk (inputs missing etc.) -> default view only (old behaviour, note in halInfo);
// a later chunk fails or looks truncated -> error (hal not ok, nothing saved this run, taggers hold, next run retries).
const HAL_RANGE_DAYS = 20, HAL_CHUNK_DAYS = 5, HAL_PAGE_SIZE = 50;
function dmy(d) { return String(d.getUTCDate()).padStart(2, '0') + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + d.getUTCFullYear(); }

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
    if (billNo) bills.push({ courier: 'hal', billNo, dayCount });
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
// same typing order Tar confirmed for HAL's date filter (see hal-cod-export.js): clear END, set START, set END, then search
async function halSetRangeAndSearch(page, fromDmy, toDmy) {
  try {
    const startInput = await page.$('input[placeholder="ມື້ເລີ່ມຕົ້ນ"]');
    const endInput = await page.$('input[placeholder="ມື້ສິ້ນສຸດ"]');
    if (!startInput || !endInput) return { ok: false, why: 'DATE_INPUTS_NOT_FOUND' };
    const realClick = async (el) => { const r = await el.boundingBox(); if (!r) throw new Error('NO_BOUNDING_BOX'); await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2); };
    await realClick(endInput); await page.keyboard.press('Control+A'); await page.keyboard.press('Delete'); await page.waitForTimeout(400);
    await realClick(startInput); await page.keyboard.press('Control+A'); await page.keyboard.type(fromDmy); await page.keyboard.press('Enter'); await page.waitForTimeout(400);
    await realClick(endInput); await page.keyboard.press('Control+A'); await page.keyboard.type(toDmy); await page.keyboard.press('Enter'); await page.waitForTimeout(400);
    const vals = await page.evaluate(() => ({
      s: (document.querySelector('input[placeholder="ມື້ເລີ່ມຕົ້ນ"]') || {}).value || '',
      e: (document.querySelector('input[placeholder="ມື້ສິ້ນສຸດ"]') || {}).value || '' }));
    if (vals.s !== fromDmy || vals.e !== toDmy) return { ok: false, why: 'RANGE_NOT_APPLIED ' + vals.s + '|' + vals.e };
    const clicked = await page.evaluate(() => {
      const t = Array.from(document.querySelectorAll('button')).find(b => b.innerText && b.innerText.trim() === 'ຄົ້ນຫາ');
      if (!t) return false; t.click(); return true;
    });
    if (!clicked) return { ok: false, why: 'SEARCH_BUTTON_NOT_FOUND' };
    await halWaitLoaded(page);
    return { ok: true };
  } catch (e) { return { ok: false, why: 'EXC ' + String((e && e.message) || e).slice(0, 80) }; }
}

async function scanHal(context) {
  const page = dedupTabs(context, p => p.url().includes('halexpress.la'));
  if (!page) return { error: 'NO_HAL_PAGE', bills: [] };
  await page.goto('https://halexpress.la/parcel/outbound/arrived', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3500);
  // (1) default view, exactly as before
  const data = await halReadTable(page);
  const base = halParse(data);
  if (base.error) return base;
  if (data.rows.length === 0) return { error: 'HAL_EMPTY_TABLE_OR_NOT_LOGGED_IN', bills: [] };
  const union = new Map();
  for (const b of base.bills) union.set(b.billNo, b);
  const info = { rowCount: data.rows.length, defaultBills: base.bills.length, chunks: [], note: null };
  // (2) explicit date range in chunks
  const ln = laosNow();
  for (let off = 0; off < HAL_RANGE_DAYS; off += HAL_CHUNK_DAYS) {
    const to = new Date(ln.getTime() - off * 86400000);
    const from = new Date(ln.getTime() - (off + HAL_CHUNK_DAYS - 1) * 86400000);
    const r = await halSetRangeAndSearch(page, dmy(from), dmy(to));
    if (!r.ok) {
      if (off === 0) { info.note = 'RANGE_UNAVAILABLE ' + r.why + ' (default view only)'; return { bills: Array.from(union.values()), rowCount: data.rows.length, info }; }
      return { error: 'HAL_RANGE_FAILED chunk' + off + ' ' + r.why, bills: [], info };
    }
    const t = await halReadTable(page);
    const p = halParse(t);
    if (p.error) return { error: 'HAL_RANGE_FAILED chunk' + off + ' ' + p.error.slice(0, 80), bills: [], info };
    if (p.bills.length >= HAL_PAGE_SIZE) return { error: 'HAL_RANGE_TRUNCATED chunk' + off + ' rows=' + p.bills.length, bills: [], info };
    info.chunks.push(p.bills.length);
    for (const b of p.bills) union.set(b.billNo, b);
  }
  return { bills: Array.from(union.values()), rowCount: data.rows.length, info };
}

