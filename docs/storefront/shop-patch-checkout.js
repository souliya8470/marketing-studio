// shop-patch-checkout.js (2026-12-22, Claude) -- turns the LIVE checkout.html v1.36 into v1.37. Pure function: patch(html) -> {html, report}.
// Every anchor must match exactly once, otherwise it throws and NOTHING is built/deployed.
// v1.37 (Tar 2026-12-22, order L00787: customer paid 1,211,000 but 4 stale cart lines (985,000) were removed AFTER she paid):
//  1. the saved cart is checked against the real shop data when the page opens and before any payment QR is shown (QR number can no longer include goods that are gone)
//  2. a cart line with qty > stock is reduced to the stock left (before: the whole line was dropped)
//  3. once a slip is attached (= customer paid) the cart cannot be edited any more
//  4. if something still disappears after payment, the customer is told clearly how much is refunded, and the order carries qr_amount_kip (what was in the QR) so staff see "overpaid"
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
    const re = /  APP_VERSION: 1\.36[^\n]*\n  APP_VERSION_PREV: 1\.35[^\n]*\n  APP_VERSION_PREV_OLDER: 1\.34[^\n]*\n  ປະຫວັດ:\n/;
    const m = re.exec(html);
    if (!m) throw new Error('ANCHOR_MISSING: version header');
    const neu = '  APP_VERSION: 1.37 (ກວດສິນຄ້າໃນກະຕ່າກ່ອນສະແດງ QR; ກັນໂອນເກີນ)\n' +
      '  APP_VERSION_PREV: 1.36 (ທີມບຸນທາດຫຼວງ)\n' +
      '  APP_VERSION_PREV_OLDER: 1.35\n' +
      '  ປະຫວັດ:\n' +
      '  - v1.37 (2026-12-22): order L00787: customer paid 1,211,000 but the order was only 226,000, because 4 stale lines of her saved cart (sold out / hidden) were removed only AFTER she paid.\n' +
      '    Fix: (1) the saved cart is checked against pos_products when the page opens and again before a payment QR is shown (40 s freshness), unavailable lines are removed BEFORE the QR exists;\n' +
      '    (2) a line with qty > stock is reduced to the stock left instead of being dropped; (3) after a slip is attached the cart is locked (qty/remove);\n' +
      '    (4) if goods still vanish after payment the customer sees the refund amount and the order is saved with qr_amount_kip (amount in the QR) so Marketing Studio v10.10 shows "overpaid".\n';
    html = html.slice(0, m.index) + neu + html.slice(m.index + m[0].length);
    report.push('version header');
  }

  // 1. new revalidateCartStock (clamps qty, records the time of the check)
  {
    const start = html.indexOf('async function revalidateCartStock(){');
    if (start < 0) throw new Error('ANCHOR_MISSING: revalidateCartStock');
    if (html.indexOf('async function revalidateCartStock(){', start + 1) >= 0) throw new Error('ANCHOR_NOT_UNIQUE: revalidateCartStock');
    const end = html.indexOf('\n}\n', start);
    if (end < 0) throw new Error('ANCHOR_MISSING: revalidateCartStock end');
    const neu = `async function revalidateCartStock(){
  // v1.37: ok=false also when a quantity had to be reduced; adjusted = [{name, was, now}]
  if(cart.length === 0){ lastStockCheckAt = Date.now(); return { ok: true, removed: [], adjusted: [] }; }
  const ids = [...new Set(cart.map(i => i.product_id))];
  const { data: rows, error } = await sb.from('pos_products')
    .select('id,is_active,show_online,stock_qty')
    .in('id', ids);
  if(error){
    console.error('revalidateCartStock error', error);
    return { ok: false, removed: [], adjusted: [], hardError: "ກວດສະຕັອກສິນຄ້າບໍ່ສຳເລັດ, ກະລຸນາລອງໃໝ່" };
  }
  const byId = {};
  (rows || []).forEach(r => { byId[r.id] = r; });
  const removedNames = [], adjusted = [], next = [];
  cart.forEach(item => {
    const p = byId[item.product_id];
    const stock = p ? Math.floor(Number(p.stock_qty) || 0) : 0;
    if(!p || !p.is_active || !p.show_online || stock < 1){ removedNames.push(item.name); return; }
    if(stock < item.qty){ adjusted.push({ name: item.name, was: item.qty, now: stock }); item.qty = stock; }
    next.push(item);
  });
  cart = next;
  lastStockCheckAt = Date.now();
  if(removedNames.length > 0 || adjusted.length > 0) saveCart(cart);
  return { ok: removedNames.length === 0 && adjusted.length === 0, removed: removedNames, adjusted };`;
    html = html.slice(0, start) + neu + html.slice(end);
    report.push('revalidateCartStock');
  }

  // 2. the three "removed from cart" messages -> one helper
  {
    const re = /`ສິນຄ້າ "\$\{stockCheck\.removed\.join\('", "'\)\}" ບໍ່ສາມາດສັ່ງຊື້ໄດ້ຕອນນີ້[^`]*`/g;
    const n = (html.match(re) || []).length;
    if (n !== 3) throw new Error('ANCHOR_COUNT: removed-message expected 3 got ' + n);
    html = html.replace(re, () => 'stockNoticeText(stockCheck)');
    report.push('3 messages');
  }

  // 3. QR is only drawn through the gate
  once('    renderPaymentQr(grandTotal);', '    qrGate(grandTotal);', 'updateTotals -> qrGate');

  // 4. helpers placed right before renderPaymentQr
  once('async function renderPaymentQr(amount){', `// ===== v1.37 helpers =====
let lastStockCheckAt = 0, qrGateSeq = 0, slipQrAmount = 0;
function grandTotalNow(){
  const sub = cartSubtotal();
  let d = 0;
  if(appliedDiscount && sub >= (appliedDiscount.min_order_kip || 0)){
    if(appliedDiscount.discount_type === 'percent'){
      d = sub * appliedDiscount.discount_value / 100;
      if(appliedDiscount.max_discount_kip) d = Math.min(d, appliedDiscount.max_discount_kip);
    } else { d = Math.min(appliedDiscount.discount_value, sub); }
  }
  return sub - Math.round(d);
}
function stockNoticeText(c){
  const parts = [];
  if(c.removed && c.removed.length) parts.push('ສິນຄ້າ "' + c.removed.join('", "') + '" ໝົດ ຫຼື ປິດຂາຍແລ້ວ ລະບົບລົບອອກຈາກກະຕ່າໃຫ້ແລ້ວ.');
  (c.adjusted || []).forEach(a => parts.push('ສິນຄ້າ "' + a.name + '" ເຫຼືອພຽງ ' + a.now + ' ອັນ ລະບົບປັບຈຳນວນໃຫ້ແລ້ວ.'));
  const now = grandTotalNow();
  if(cart.length > 0) parts.push('ຍອດໃໝ່: ' + formatKip(now) + '. ກະລຸນາກວດກະຕ່າອີກຄັ້ງ.');
  else parts.push('ກະຕ່າວ່າງແລ້ວ.');
  if(slipFile && slipQrAmount > 0){
    if(cart.length === 0) parts.push('ທ່ານໂອນເງິນແລ້ວ ' + formatKip(slipQrAmount) + ' ກະລຸນາຕິດຕໍ່ຮ້ານທັນທີ ພ້ອມສະລິບ ເພື່ອຂໍເງິນຄືນ.');
    else if(slipQrAmount > now) parts.push('ທ່ານໂອນເງິນແລ້ວ ' + formatKip(slipQrAmount) + ' ແຕ່ຍອດອໍເດີໃໝ່ແມ່ນ ' + formatKip(now) + ' ຮ້ານຈະຄືນເງິນສ່ວນຕ່າງ ' + formatKip(slipQrAmount - now) + ' ໃຫ້ທ່ານ. ຖ້າເຫັນດີ ໃຫ້ກົດ "ຢືນຢັນສັ່ງຊື້" ອີກຄັ້ງ. ຖ້າບໍ່ເຫັນດີ ກະລຸນາຕິດຕໍ່ຮ້ານທັນທີ.');
  }
  return parts.join(' ');
}
function showCartNotice(text){
  try{
    let box = document.getElementById('cartNotice');
    if(!box){
      box = document.createElement('div');
      box.id = 'cartNotice';
      box.style.cssText = 'margin:12px 0;padding:12px 14px;border-radius:10px;background:#FFF4D6;border:2px solid #E8A33D;color:#7a4a00;font-size:14px;line-height:1.5;';
      const ref = document.getElementById('orderForm');
      ref.parentNode.insertBefore(box, ref);
    }
    box.textContent = text;
    box.style.display = 'block';
  }catch(e){ console.error('showCartNotice', e); }
}
function cartLockedByPayment(){
  if(!slipFile) return false;
  showError('ທ່ານໄດ້ແນບສະລິບໂອນເງິນແລ້ວ ຈຶ່ງແກ້ກະຕ່າບໍ່ໄດ້. ຖ້າຍັງບໍ່ໄດ້ໂອນເງິນແທ້ ໃຫ້ລົບຮູບສະລິບອອກກ່ອນ ແລ້ວຈຶ່ງແກ້ກະຕ່າ. ຖ້າໂອນແລ້ວ ກະລຸນາຕິດຕໍ່ຮ້ານ.');
  return true;
}
// v1.37: never draw a payment QR for a cart that was not checked against the real stock in the last 40 s.
async function qrGate(amount){
  if(slipFile) return; // already paid: never change the QR / amount the customer paid
  if(Date.now() - lastStockCheckAt < 40000) return renderPaymentQr(amount);
  const seq = ++qrGateSeq;
  try{
    const canvas = document.getElementById('qrCanvas'), msg = document.getElementById('qrMissingMsg'), dl = document.getElementById('qrDownloadWrap');
    if(canvas) canvas.style.display = 'none';
    if(dl) dl.style.display = 'none';
    if(msg){ msg.textContent = 'ກຳລັງກວດສິນຄ້າໃນກະຕ່າ ກ່ອນສະແດງ QR...'; msg.style.display = 'block'; }
  }catch(e){}
  let chk = null;
  try{ chk = await revalidateCartStock(); }catch(e){ chk = null; }
  if(chk && chk.hardError){
    try{ await new Promise(r => setTimeout(r, 1200)); chk = await revalidateCartStock(); }catch(e){ chk = null; }
  }
  if(seq !== qrGateSeq) return; // a newer call handles it
  if(chk && !chk.hardError && !chk.ok){
    showCartNotice(stockNoticeText(chk));
    if(cart.length === 0){
      document.getElementById('orderForm').style.display = 'none';
      document.getElementById('emptyState').style.display = 'block';
      return;
    }
    renderCart(); // -> updateTotals -> qrGate (fresh now) -> renderPaymentQr(new amount)
    return;
  }
  renderPaymentQr(amount); // checked ok, or the check itself failed twice (fail open: the check at submit still exists)
}
async function renderPaymentQr(amount){`, 'helpers + qrGate');

  // 5. cart edit lock after payment
  once('function changeQty(idx, delta){\n', 'function changeQty(idx, delta){\n  if(cartLockedByPayment()) return;\n', 'changeQty lock');
  once('function removeItem(idx){\n', 'function removeItem(idx){\n  if(cartLockedByPayment()) return;\n', 'removeItem lock');

  // 6. remember the QR amount the customer paid when the slip is attached
  once('        slipFile = blob;\n', '        slipFile = blob;\n        slipQrAmount = currentQrAmount;\n', 'slip -> slipQrAmount');
  once('function clearSlip(){\n  slipFile = null;\n', 'function clearSlip(){\n  slipFile = null; slipQrAmount = 0;\n', 'clearSlip');

  // 7. check the saved cart when the page opens, before the form / QR are shown
  once("  document.getElementById('loadingScreen').style.display = 'none';\n  document.getElementById('appShell').style.display = 'block';\n",
    "  // v1.37: the cart saved in this phone may be days old - check it against the real shop data BEFORE anything is shown or any QR is made\n  try{ const first = await revalidateCartStock(); if(!first.ok && !first.hardError) showCartNotice(stockNoticeText(first)); }catch(e){ console.error('first stock check failed', e); }\n  document.getElementById('loadingScreen').style.display = 'none';\n  document.getElementById('appShell').style.display = 'block';\n",
    'init check');

  // 8. send the amount that was in the QR (hint for staff)
  once('        payment_slip_url: slipUrl,\n', '        payment_slip_url: slipUrl,\n        qr_amount_kip: Math.round(slipQrAmount || currentQrAmount || 0) || null,\n', 'place_online_order qr_amount_kip');

  return { html, report };
}
if (typeof module !== 'undefined' && module.exports) module.exports = patch;
