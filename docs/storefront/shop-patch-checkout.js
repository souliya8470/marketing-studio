// shop-patch-checkout.js (2026-12-22, Claude) -- turns the LIVE checkout.html v1.37 into v1.38. Pure function: patch(html) -> {html, report}.
// Every anchor must match exactly once, otherwise it throws and NOTHING is built/deployed.
// v1.38 (Tar 2026-12-22, "the customer keeps the cart for 1-2 hours and comes back to pay: can the page re-check and warn by itself?"):
//   while the customer is still choosing (no slip attached yet) the page re-checks the cart against the real stock every 60 s and every time
//   the page comes back to the front (tab switch, back from the bank app). If something changed: cart + QR are updated and a notice is shown/scrolled into view.
function patch(html) {
  const report = [];
  function once(find, repl, label) {
    const i = html.indexOf(find);
    if (i < 0) throw new Error('ANCHOR_MISSING: ' + label);
    if (html.indexOf(find, i + 1) >= 0) throw new Error('ANCHOR_NOT_UNIQUE: ' + label);
    html = html.slice(0, i) + repl + html.slice(i + find.length);
    report.push(label);
  }

  // 0. version header (comment only)
  {
    const re = /  APP_VERSION: 1\.37[^\n]*\n  APP_VERSION_PREV: 1\.36[^\n]*\n  APP_VERSION_PREV_OLDER: 1\.35[^\n]*\n  ປະຫວັດ:\n/;
    const m = re.exec(html);
    if (!m) throw new Error('ANCHOR_MISSING: version header');
    const neu = '  APP_VERSION: 1.38 (ກວດສະຕັອກຄືນເອງທຸກ 1 ນາທີ ແລະ ເມື່ອກັບມາເປີດໜ້າ)\n' +
      '  APP_VERSION_PREV: 1.37 (ກວດສິນຄ້າໃນກະຕ່າກ່ອນສະແດງ QR; ກັນໂອນເກີນ)\n' +
      '  APP_VERSION_PREV_OLDER: 1.36\n' +
      '  ປະຫວັດ:\n' +
      '  - v1.38 (2026-12-22): Tar: "cart kept 1-2 hours, then the customer comes to pay - can the page re-check and warn by itself?". Until the customer attaches a slip the page now re-checks the cart\n' +
      '    against pos_products every 60 s (only while the tab is visible) and every time the page comes back to the front (visibilitychange / pageshow / focus, at most every 15 s).\n' +
      '    If goods are gone or the qty is too high: cart + QR amount are updated, the yellow notice is shown and scrolled into view. No change once a slip is attached or the order is being sent.\n';
    html = html.slice(0, m.index) + neu + html.slice(m.index + m[0].length);
    report.push('version header');
  }

  // 1. the watcher (placed right before renderPaymentQr, after the v1.37 helpers)
  once('async function renderPaymentQr(amount){', `// ===== v1.38: keep watching the stock while the customer is still choosing =====
let stockWatchOn = false, stockWatchBusy = false;
async function stockWatchTick(why){
  if(!stockWatchOn || stockWatchBusy || slipFile || isSubmittingOrder || cart.length === 0) return;
  const done = document.getElementById('successScreen');
  if(done && done.style.display === 'block') return;
  if(document.visibilityState === 'hidden') return;
  if(why !== 'timer' && Date.now() - lastStockCheckAt < 15000) return;
  stockWatchBusy = true;
  try{
    const chk = await revalidateCartStock();
    if(chk.hardError || chk.ok) return;
    let text = stockNoticeText(chk);
    if(why !== 'timer') text += ' ຖ້າທ່ານໂອນເງິນໄປແລ້ວ ກ່ອນເຫັນຂໍ້ຄວາມນີ້ ໃຫ້ແນບສະລິບຕາມປົກກະຕິ ຮ້ານຈະກວດ ແລະ ຄືນເງິນສ່ວນຕ່າງໃຫ້.';
    showCartNotice(text);
    if(cart.length === 0){
      document.getElementById('orderForm').style.display = 'none';
      document.getElementById('emptyState').style.display = 'block';
    } else {
      renderCart(); // -> updateTotals -> qrGate (fresh) -> QR with the new amount
    }
    const box = document.getElementById('cartNotice');
    if(box && box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }catch(e){ console.error('stockWatchTick', e); }
  finally{ stockWatchBusy = false; }
}
setInterval(() => { stockWatchTick('timer'); }, 60000);
document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible') stockWatchTick('back'); });
window.addEventListener('pageshow', () => { stockWatchTick('back'); });
window.addEventListener('focus', () => { stockWatchTick('back'); });
async function renderPaymentQr(amount){`, 'stock watcher');

  // 2. switch the watcher on after the first (page-open) check
  once("showCartNotice(stockNoticeText(first)); }catch(e){ console.error('first stock check failed', e); }\n",
    "showCartNotice(stockNoticeText(first)); }catch(e){ console.error('first stock check failed', e); }\n  stockWatchOn = true;\n",
    'init -> watcher on');

  return { html, report };
}
if (typeof module !== 'undefined' && module.exports) module.exports = patch;
