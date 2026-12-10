/* 中文備註：js/pages/pos-page.js，此檔已加入中文說明，方便後續維護。 */
/* 中文備註：js/pages/pos-page.js，此檔已加入中文說明，方便後續維護。 */

import { state, persistAll } from '../core/store.js';
import { escapeHtml, money, id } from '../core/utils.js';
import { getDiscountResult, getDiscountType, setDiscountType, handleDiscountInput } from '../modules/cart-service.js';
import { createOrUpdateOrder, markPendingOrderPaid } from '../modules/order-service.js';
import { buildCartPreviewOrder, getPrintSettings, printOrderLabels, printOrderReceipt, printKitchenCopies, printNumberTicket, openCashDrawer, getReceiptHtml } from '../modules/print-service.js';
import { hasOpenSession } from '../modules/report-session.js';
import { getDailyRemaining, isDailySoldOut, getDailySoldToday, parseDailyLimit } from '../core/daily-limit.js';
import { getCurrentBusinessDay } from '../core/biz-day.js';
import { getRealtimeAuthUser, signInPOSWithGoogle, waitForAuthReady, _getRef, _dbApi, syncMenuToFirebase } from '../modules/realtime-order-service.js';
// v20260525 新增：客顯同步（購物車更新時推送）
import { displayCart, displayIdle } from '../modules/customer-display-service.js';

// ── 預約功能（POS 端） ──
const POS_WEEKDAY_MAP = ['sun','mon','tue','wed','thu','fri','sat'];

function posGetBusinessHours(){
  const bh = (state.settings && state.settings.businessHours) || {};
  ['mon','tue','wed','thu','fri','sat','sun'].forEach(k => { if(!Array.isArray(bh[k])) bh[k] = []; });
  return bh;
}

function posPad2(n){ return String(n).padStart(2,'0'); }

function posCeilToQuarter(date){
  const d = new Date(date);
  d.setSeconds(0, 0);
  const m = d.getMinutes();
  const next = Math.ceil(m / 15) * 15;
  if(next === m){
    d.setMinutes(m + 15);
  } else if(next >= 60){
    d.setHours(d.getHours() + 1);
    d.setMinutes(0);
  } else {
    d.setMinutes(next);
  }
  return d;
}

function posBuildReservationSlots(){
  const bh = posGetBusinessHours();
  const now = new Date();
  const earliest = new Date(now.getTime() + 60 * 60 * 1000);
  const start = posCeilToQuarter(earliest);
  const slots = [];
  for(let dayOffset = 0; dayOffset < 2; dayOffset++){
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
    const wkKey = POS_WEEKDAY_MAP[day.getDay()];
    const segments = bh[wkKey] || [];
    if(!segments.length) continue;
    segments.forEach(seg => {
      const [sH, sM] = seg.start.split(':').map(Number);
      const [eH, eM] = seg.end.split(':').map(Number);
      const segStart = new Date(day);
      segStart.setHours(sH, sM, 0, 0);
      const segEnd = new Date(day);
      segEnd.setHours(eH, eM, 0, 0);
      if(segEnd <= segStart) segEnd.setDate(segEnd.getDate() + 1);
      let cursor = new Date(segStart);
      while(cursor < segEnd){
        if(cursor >= start) slots.push(new Date(cursor));
        cursor.setMinutes(cursor.getMinutes() + 15);
      }
    });
  }
  return slots;
}

function posFormatSlotLabel(date){
  const today = new Date();
  const isToday = date.getFullYear()===today.getFullYear() && date.getMonth()===today.getMonth() && date.getDate()===today.getDate();
  const tmr = new Date(today);
  tmr.setDate(tmr.getDate()+1);
  const isTmr = date.getFullYear()===tmr.getFullYear() && date.getMonth()===tmr.getMonth() && date.getDate()===tmr.getDate();
  const prefix = isToday ? '今天' : (isTmr ? '明天' : `${date.getMonth()+1}/${date.getDate()}`);
  return `${prefix} ${posPad2(date.getHours())}:${posPad2(date.getMinutes())}`;
}

function posRenderReservationSlots(){
  const sel = document.getElementById('posReservationSlot');
  if(!sel) return;
  const slots = posBuildReservationSlots();
  sel.innerHTML = '';
  if(!slots.length){
    sel.innerHTML = '<option value="">目前無可預約時段</option>';
    return;
  }
  sel.innerHTML = '<option value="">請選擇預約時段</option>' + slots.map(d => {
    const iso = `${d.getFullYear()}-${posPad2(d.getMonth()+1)}-${posPad2(d.getDate())}T${posPad2(d.getHours())}:${posPad2(d.getMinutes())}:00`;
    return `<option value="${iso}">${posFormatSlotLabel(d)}</option>`;
  }).join('');
}

function posTogglePosReservationBlock(){
  const type = document.getElementById('orderType').value;
  const sel = document.getElementById('posReservationSlot');
  if(!sel) return;
  if(type === '預約'){
    sel.style.display = 'inline-block';
    posRenderReservationSlots();
  } else {
    sel.style.display = 'none';
    sel.value = '';
  }
}

window.posTogglePosReservationBlock = posTogglePosReservationBlock;

function createConfigState(product){
  const selections = {};
  for(const att of product.modules || []){
    const mod = state.modules.find(m=>m.id===att.moduleId);
    if(mod) selections[mod.id] = mod.selection === 'multi' ? [] : null;
  }
  return selections;
}

function flattenSelections(product){
  const rows = [];
  for(const att of product.modules || []){
    const mod = state.modules.find(m=>m.id===att.moduleId);
    if(!mod) continue;
    const val = state.currentSelections[mod.id];
    if(Array.isArray(val)){
      val.forEach(idv=>{
        const opt = mod.options.find(o=>o.id===idv);
        if(opt) rows.push({moduleId:mod.id, moduleName:mod.name, optionId:opt.id, optionName:opt.name, price:opt.price});
      });
    } else if(val){
      const opt = mod.options.find(o=>o.id===val);
      if(opt) rows.push({moduleId:mod.id, moduleName:mod.name, optionId:opt.id, optionName:opt.name, price:opt.price});
    }
   }
  return rows;
}

function getEffectiveBasePrice(product){
  const sizes = Array.isArray(product.sizes) ? product.sizes : [];
  const i = state.currentSizeIndex;
  if(i >= 0 && sizes[i]) return Number(sizes[i].price || 0);
  return Number(product.price || 0);
}
function getSizeSuffix(product){
  const sizes = Array.isArray(product.sizes) ? product.sizes : [];
  const i = state.currentSizeIndex;
  if(i >= 0 && sizes[i] && sizes[i].name) return '(' + sizes[i].name + ')';
  return '';
}

// ── v1 每日限量：POS 端共用小工具 ──
function posCurrentBD(){
  return getCurrentBusinessDay(state.settings && state.settings.businessHours ? state.settings.businessHours : {});
}
function posCartQtyForProduct(productId, excludeRowId){
  return (state.cart || []).reduce((s, x) => s + ((x.productId === productId && x.rowId !== excludeRowId) ? Number(x.qty || 0) : 0), 0);
}
// 設定視窗裡「這次最多還能加幾份」：剩餘 − 購物車裡同品項已有的份數（編輯模式排除正在改的那一列）。
// 不限量回傳 null；已售完回傳 0。
function posMaxQtyForConfig(product){
  const remaining = getDailyRemaining(product, posCurrentBD());
  if(!Number.isFinite(remaining)) return null;
  const excludeRowId = state.configTarget && state.configTarget.mode === 'edit' ? state.configTarget.rowId : null;
  return Math.max(0, remaining - posCartQtyForProduct(product.id, excludeRowId));
}
function posDailyHintText(product){
  const limit = parseDailyLimit(product.dailyLimit);
  if(limit === null) return '';
  const bd = posCurrentBD();
  const sold = getDailySoldToday(product, bd);
  const remaining = getDailyRemaining(product, bd);
  if(remaining <= 0) return `今日已售完（今日已售 ${sold} / 限量 ${limit} 份）`;
  return `今日已售 ${sold} / 限量 ${limit} 份，今日剩 ${remaining} 份`;
}

function updateItemPricePreview(product){
  let add = 0;
  const selections = flattenSelections(product);
  selections.forEach(s=> add += Number(s.price || 0));
  const qtyEl = document.getElementById('itemQtyInput');
  let qty = Math.max(1, Number(qtyEl.value || 1));
  // v1 每日限量：數量框（包含 ＋/− 鈕，它們會觸發 input 事件）不得超過本次可加份數
  const max = posMaxQtyForConfig(product);
  if(max !== null){
    if(max <= 0){ qty = 1; }
    else if(qty > max){ qty = max; qtyEl.value = String(max); }
  }
  const subtotal = (getEffectiveBasePrice(product) + add) * qty;
  document.getElementById('itemPricePreview').textContent = '小計：' + money(subtotal);
}

function renderProductConfig(product){
  document.getElementById('productConfigTitle').textContent = product.name + ' - 設定';
  const hintEl = document.getElementById('dailyLimitHint');
  if(hintEl) hintEl.textContent = posDailyHintText(product);
  const wrap = document.getElementById('productConfigModules');
  wrap.innerHTML = '';
  const sizes = Array.isArray(product.sizes) ? product.sizes : [];
  if(sizes.length){
    const sizeBlock = document.createElement('div');
    sizeBlock.className = 'module-block';
    sizeBlock.innerHTML = '<div class="module-header"><div><strong>份量</strong><div class="muted">單選</div></div></div><div class="option-list"></div>';
    const sizeList = sizeBlock.querySelector('.option-list');
    sizes.forEach((sz, idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'option-chip' + (state.currentSizeIndex === idx ? ' active' : '');
      b.innerHTML = '<span>' + escapeHtml(sz.name) + '</span><strong>' + money(Number(sz.price||0)) + '</strong>';
      b.onclick = () => {
        state.currentSizeIndex = (state.currentSizeIndex === idx ? -1 : idx);
        renderProductConfig(product);
      };
      sizeList.appendChild(b);
    });
    wrap.appendChild(sizeBlock);
  }
  (product.modules || []).forEach(att=>{

    const mod = state.modules.find(m=>m.id===att.moduleId);
    if(!mod) return;
    const required = att.requiredOverride === null ? mod.required : att.requiredOverride;
    const isMulti = mod.selection === 'multi';
    const minSel = isMulti ? (Number(mod.minSelect) || 0) : 0;
    const maxSel = isMulti ? (mod.maxSelect == null ? null : Number(mod.maxSelect)) : null;

    // 規則提示文字
    let ruleHint = isMulti ? '多選' : '單選';
    if(isMulti){
      if(minSel > 0 && maxSel != null && minSel === maxSel) ruleHint = `多選（須選 ${minSel} 項）`;
      else if(minSel > 0 && maxSel != null) ruleHint = `多選（${minSel}〜${maxSel} 項）`;
      else if(maxSel != null) ruleHint = `多選（最多 ${maxSel} 項）`;
      else if(minSel > 0) ruleHint = `多選（至少 ${minSel} 項）`;
    }

    const block = document.createElement('div');
    block.className = 'module-block';
    block.innerHTML = `
      <div class="module-header">
        <div>
          <strong>${escapeHtml(mod.name)}</strong>
          <div class="muted">${required ? '必選' : '非必選'}・${ruleHint}</div>
        </div>
      </div>
      <div class="option-list"></div>
    `;
    const list = block.querySelector('.option-list');
    const curSelArr = Array.isArray(state.currentSelections[mod.id]) ? state.currentSelections[mod.id] : [];
    const atMax = isMulti && maxSel != null && curSelArr.length >= maxSel;

    mod.options.filter(o=>o.enabled!==false).forEach(opt=>{
      const active = Array.isArray(state.currentSelections[mod.id]) ?
        state.currentSelections[mod.id].includes(opt.id) :
        state.currentSelections[mod.id] === opt.id;
      const disabled = isMulti && atMax && !active;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'option-chip' + (active ? ' active' : '') + (disabled ? ' disabled' : '');
      if(disabled){
        btn.style.opacity = '0.4';
        btn.style.cursor = 'not-allowed';
      }
      btn.innerHTML = `<span>${escapeHtml(opt.name)}</span><strong>${opt.price ? '+' + money(opt.price) : money(0)}</strong>`;
      btn.onclick = ()=>{
        if(isMulti){
          const arr = state.currentSelections[mod.id] || [];
          if(arr.includes(opt.id)){
            state.currentSelections[mod.id] = arr.filter(x=>x!==opt.id);
          } else {
            if(maxSel != null && arr.length >= maxSel) return; // 達上限不再加入
            state.currentSelections[mod.id] = [...arr, opt.id];
          }
        } else {
          state.currentSelections[mod.id] = state.currentSelections[mod.id] === opt.id ? null : opt.id;
        }
        renderProductConfig(product);
      };
      list.appendChild(btn);
    });
    wrap.appendChild(block);
  });
  updateItemPricePreview(product);
}


function openProductConfigForNew(productId){
  const product = state.products.find(p=>p.id===productId);
  if(!product || product.enabled === false) return;
  // v1 每日限量：今日已售完的商品不開設定視窗
  if(isDailySoldOut(product, posCurrentBD())){ alert(`「${product.name}」今日已售完`); return; }
  state.configTarget = {mode:'new', productId};
  state.currentSelections = createConfigState(product);
  document.getElementById('itemNoteInput').value = '';
    document.getElementById('itemQtyInput').value = 1;
  state.currentSizeIndex = -1;
  renderProductConfig(product);

  document.getElementById('productConfigModal').classList.remove('hidden');
}

function openProductConfigForEdit(rowId){
    const item = state.cart.find(x=>x.rowId===rowId);
  if(!item) return;
  state.currentSizeIndex = (item.sizeIndex ?? -1);
  const product = state.products.find(p=>p.id===item.productId);

  if(!product) return;
  state.configTarget = {mode:'edit', rowId, productId:item.productId};
  state.currentSelections = createConfigState(product);
  (item.selections || []).forEach(sel=>{
    if(Array.isArray(state.currentSelections[sel.moduleId])) state.currentSelections[sel.moduleId].push(sel.optionId);
    else state.currentSelections[sel.moduleId] = sel.optionId;
  });
  document.getElementById('itemNoteInput').value = item.note || '';
  document.getElementById('itemQtyInput').value = item.qty || 1;
  renderProductConfig(product);
  document.getElementById('productConfigModal').classList.remove('hidden');
}

function closeProductConfig(){
  document.getElementById('productConfigModal').classList.add('hidden');
    state.configTarget = null;
  state.currentSelections = {};
  state.currentSizeIndex = -1;
}


function sameSelections(a=[], b=[]){
  if(a.length !== b.length) return false;
  const format = rows => rows.map(x=>`${x.moduleId}:${x.optionId}`).sort().join('|');
  return format(a) === format(b);
}

function mergeOrPushCartItem(payload){
  const existing = state.cart.find(item =>
    item.productId === payload.productId &&
    String(item.note || '') === String(payload.note || '') &&
    Number(item.basePrice || 0) === Number(payload.basePrice || 0) &&
    Number(item.extraPrice || 0) === Number(payload.extraPrice || 0) &&
    sameSelections(item.selections || [], payload.selections || [])
  );
  if(existing) existing.qty += payload.qty;
  else state.cart.push(payload);
}

export function renderTabs(){
  const wrap = document.getElementById('categoryTabs');
  wrap.innerHTML = '';
    [...state.categories.filter(c => c !== '全部'), '全部'].forEach(cat=>{
    const b = document.createElement('button');
    b.className = 'category-chip' + (state.settings.selectedCategory===cat ? ' active' : '');
    b.textContent = cat;
    b.onclick = ()=>{
      state.settings.selectedCategory = cat;
      persistAll();
      renderTabs();
      renderProducts();
    };
    wrap.appendChild(b);
  });
}

// v1 補貨：點餐頁「今日已售完」按鈕連點 3 下才跳出補貨提示，避免誤觸。
// 同一商品 2000ms 內的連點才累計；換商品或超過時間就從 1 重新算。
// 補貨只加每日限量（新限量 = 原限量 + 補的份數；原限量為不限量時以今日已售為基數），
// 不動今日已售 / 每日已售日期。線上點餐那邊沒有這個功能，顧客點不到。
let soldOutTapTracker = { productId: null, count: 0, firstTapAt: 0 };
const SOLD_OUT_TAP_WINDOW_MS = 2000;
const SOLD_OUT_TAP_TRIGGER = 3;

async function handleSoldOutTap(p){
  if(!p) return;
  const now = Date.now();
  if(soldOutTapTracker.productId !== p.id || now - soldOutTapTracker.firstTapAt > SOLD_OUT_TAP_WINDOW_MS){
    soldOutTapTracker = { productId: p.id, count: 1, firstTapAt: now };
  } else {
    soldOutTapTracker.count += 1;
  }
  if(soldOutTapTracker.count < SOLD_OUT_TAP_TRIGGER) return;
  soldOutTapTracker = { productId: null, count: 0, firstTapAt: 0 };

  const sold = getDailySoldToday(p, posCurrentBD());
  const limit = parseDailyLimit(p.dailyLimit);
  const limitText = limit === null ? '不限量' : `${limit} 份`;
  const answer = prompt(`「${p.name}」今日已售完（今日已售 ${sold} / 限量 ${limitText} 份），要補幾份？`, '5');
  if(answer === null) return;
  const n = Math.floor(Number(String(answer).trim()));
  if(!Number.isFinite(n) || n <= 0) return;

  const newLimit = (limit === null ? sold : limit) + n;
  p.dailyLimit = newLimit;
  persistAll();
  renderProducts();
  // 商品管理聯動：state.products 是共用的，refreshAllViews 會重繪商品管理列表
  // （文字版每日限量格子與編輯浮窗），切到商品管理時就會看到新限量。
  if(typeof window.refreshAllViews === 'function'){ try{ window.refreshAllViews(); }catch(e){ console.warn('refreshAllViews 失敗：', e); } }
  const remaining = newLimit - sold;
  try{
    await syncMenuToFirebase();
    alert(`已補貨 ${n} 份，今日限量改為 ${newLimit} 份，今日剩 ${remaining} 份`);
  }catch(err){
    alert(`已補貨 ${n} 份，今日限量改為 ${newLimit} 份，今日剩 ${remaining} 份。\n但線上菜單同步失敗（${(err && err.message) || err}），線上點餐要等下次同步菜單才會更新。`);
  }
}

export function renderProducts(){
  const keyword = document.getElementById('productSearch').value.trim();
  const grid = document.getElementById('productGrid');
  const list = [...state.products].sort((a,b)=>a.sortOrder-b.sortOrder).filter(p=>{
    const catOk = state.settings.selectedCategory==='全部' || p.category===state.settings.selectedCategory;
    const kwOk = !keyword || [p.name, p.category].join(' ').includes(keyword);
    return catOk && kwOk;
  });
  grid.innerHTML = '';
  if(!list.length){
    grid.innerHTML = '<div class="muted">沒有符合的商品</div>';
    return;
  }
  list.forEach(p=>{
    const moduleNames = (p.modules||[]).map(att=> state.modules.find(m=>m.id===att.moduleId)?.name).filter(Boolean);
    const card = document.createElement('div');
    const dailySoldOut = isDailySoldOut(p, posCurrentBD());
    const dailyLimit = parseDailyLimit(p.dailyLimit);
    card.className = 'product-card' + (p.enabled===false ? ' disabled' : '');
    card.innerHTML = `
      ${state.settings.showProductImages && p.image ? `<div class="product-card-image-wrap"><img class="product-card-image" src="${escapeHtml(p.image)}" alt="${escapeHtml(p.name)}"></div>` : ''}
      <h3>${escapeHtml(p.name)}</h3>
      <div class="price">${money(p.price)}</div>
      <div class="meta">${escapeHtml(p.category)}${moduleNames.length ? '・' + escapeHtml(moduleNames.join('/')) : ''}</div>
      ${dailyLimit !== null && !dailySoldOut ? `<div class="meta" style="color:#b45309">今日剩 ${getDailyRemaining(p, posCurrentBD())} 份</div>` : ''}
      ${p.enabled===false ? '<span class="badge off">已停售</span>' : ''}
      ${dailySoldOut ? '<span class="badge off">今日已售完</span>' : ''}
      <button class="primary-btn full">${p.enabled===false ? '不可點選' : (dailySoldOut ? '今日已售完' : '加入')}</button>
    `;
    const btn = card.querySelector('button');
    if(p.enabled===false){
      btn.disabled = true;
    } else if(dailySoldOut){
      // v1 補貨：售完按鈕不 disabled，連點 3 下才跳出補貨提示；平常點 1-2 下什麼都不做。
      btn.disabled = false;
      btn.title = '連點 3 下補貨';
      btn.onclick = ()=> handleSoldOutTap(p);
    } else {
      btn.onclick = ()=> openProductConfigForNew(p.id);
    }
    grid.appendChild(card);
  
  });
 
}


window.refreshPublicProducts = renderProducts;

export function renderCart(){
  const list = document.getElementById('cartList');
  const listModal = document.getElementById('cartListModal');
  list.innerHTML = '';

  // 右側面板：只顯示品項、數量、金額
  if(!state.cart.length){
    list.className = 'cart-list empty';
    list.textContent = '尚未加入商品';
  } else {
    list.className = 'cart-list';
    state.cart.forEach(item=>{
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:space-between;padding:4px 0;font-size:13px;border-bottom:1px solid #f1f5f9';
      row.innerHTML = `<span>${escapeHtml(item.name)} x${item.qty}</span><strong>${money((item.basePrice + item.extraPrice) * item.qty)}</strong>`;
      list.appendChild(row);
    });
  }

  // v20260525：購物車渲染後同步推送客顯（移到 if/else 外，兩種狀態都能正確觸發）
  if (state.cart && state.cart.length > 0) {
    displayCart();
  } else {
    displayIdle();
  }

  // 浮動視窗：完整功能
  if(listModal) listModal.innerHTML = '';
  if(listModal && !state.cart.length){
    listModal.className = 'cart-list empty';
    listModal.textContent = '尚未加入商品';
  } else if(listModal){
    listModal.className = 'cart-list';
    state.cart.forEach(item=>{
      const desc = (item.selections||[]).map(s=> `${s.moduleName}:${s.optionName}`).join(' / ');
      const row = document.createElement('div');
      row.className = 'cart-item';
      row.innerHTML = `
        <div class="row between wrap">
          <div>
            <div class="name">${escapeHtml(item.name)}</div>
            ${desc ? `<div class="sub">${escapeHtml(desc)}</div>` : ''}
            ${item.note ? `<div class="sub">備註：${escapeHtml(item.note)}</div>` : ''}
          </div>
          <strong>${money((item.basePrice + item.extraPrice) * item.qty)}</strong>
        </div>
        <div class="row gap wrap" style="margin-top:10px">
          <button class="secondary-btn small-btn">-</button>
          <span>${item.qty}</span>
          <button class="secondary-btn small-btn">+</button>
          ${item.productId !== '_discount_' ? '<button class="secondary-btn small-btn">編輯</button>' : ''}
          <button class="danger-btn small-btn">刪除</button>
        </div>
      `;
      const buttons = row.querySelectorAll('button');
      let btnIdx = 0;
      buttons[btnIdx++].onclick = ()=>{ item.qty = Math.max(1, item.qty-1); renderCart(); };
      // v1 每日限量：購物車 ＋ 不得超過今日剩餘（已含購物車裡同品項的份數）
      buttons[btnIdx++].onclick = ()=>{
        const prod = state.products.find(p=>p.id===item.productId);
        if(prod){
          const remaining = getDailyRemaining(prod, posCurrentBD());
          if(Number.isFinite(remaining) && posCartQtyForProduct(prod.id) >= remaining){
            alert(`「${prod.name}」今日剩 ${remaining} 份，無法再加`);
            return;
          }
        }
        item.qty += 1; renderCart();
      };
      if(item.productId !== '_discount_'){
        buttons[btnIdx++].onclick = ()=> openProductConfigForEdit(item.rowId);
      }
      buttons[btnIdx].onclick = ()=>{ state.cart = state.cart.filter(x=>x.rowId!==item.rowId); renderCart(); };
      listModal.appendChild(row);
    });
  }


  const subtotal = state.cart.reduce((s,x)=>s + (x.basePrice + x.extraPrice) * x.qty, 0);
  const total = Math.max(0, subtotal);

  document.getElementById('subtotalText').textContent = money(subtotal);
  document.getElementById('totalText').textContent = money(total);

  if(document.getElementById('subtotalTextModal'))
    document.getElementById('subtotalTextModal').textContent = money(subtotal);
  if(document.getElementById('totalTextModal'))
    document.getElementById('totalTextModal').textContent = money(total);

  const badge = document.getElementById('cartBadge');
  if(badge) badge.textContent = state.cart.reduce((s,x)=> s + x.qty, 0);
}
function resetOrderTypeFields(){
    // v20260616: 結帳後重置訂單類型/桌號/預約時段，回到乾淨新單狀態
    var _otReset = document.getElementById('orderType');
    if(_otReset) _otReset.value = '內用';
    var _tableReset = document.getElementById('tableNo');
    if(_tableReset) _tableReset.value = '';
    var _slotReset = document.getElementById('posReservationSlot');
    if(_slotReset){ _slotReset.value = ''; _slotReset.style.display = 'none'; }
}
// 線上單結帳／狀態回寫 Firebase：讓顧客端查詢顯示已完成、並讓本機清空後重建能排除已結帳單
// storeCode 一律用當店設定；失敗只 warn，絕不擋結帳流程（遵守多店防混淆與 Firebase 容錯規範）
async function syncOnlineOrderStatusToCloud(order, newStatus){
  try{
    if(!order) return;
    // 只處理線上單：id 以 online_ 開頭，還原成 Firebase 原始 id
    const oid = String(order.id || '');
    if(oid.indexOf('online_') !== 0) return;
    const remoteId = oid.slice('online_'.length);
    if(!remoteId) return;

    const cfg = (state.settings && state.settings.dashboard) || {};
    const storeCode = cfg.storeId;
    if(!storeCode) return;

    const ref = await _getRef(`onlineOrders/${storeCode}/${remoteId}`);
    const api = _dbApi();
    if(!ref || !api) return;

    const patch = { status: newStatus, updatedAt: new Date().toISOString() };
    if(newStatus === 'completed') patch.settledAt = new Date().toISOString();
    await api.update(ref, patch);

    // 同步顧客查詢節點 customerOrderLookup（顧客端「我的訂單」讀這份）
    const lookupKey = String(order.customerLookupKey || order.customerPhone || '').replace(/\D/g,'');
    const orderNo = order.orderNo || '';
    if(lookupKey && remoteId){
      const lookupRef = await _getRef(`customerOrderLookup/${storeCode}/${lookupKey}/${remoteId}`);
      if(lookupRef) await api.update(lookupRef, { status: newStatus, updatedAt: new Date().toISOString() });
    }
  }catch(e){
    console.warn('[online-sync] 回寫線上單狀態失敗（不影響結帳）：', e && e.message);
  }
}

function finalizeOrder(paymentMethod){
    var mode = document.getElementById('paymentTargetMode').value || 'new';
    var targetOrderId = document.getElementById('paymentTargetOrderId').value || '';
    var printConfig = getPrintSettings();

    var order = null;

        if(mode === 'pending'){
        order = markPendingOrderPaid(targetOrderId, paymentMethod);
        document.getElementById('paymentModal').classList.add('hidden');
        persistAll();
        window.refreshAllViews();

// 線上單結帳（非待付款）→ 回寫 Firebase，讓顧客端顯示已完成、並標記已結帳
          if(paymentMethod !== '待付款' && order){
          syncOnlineOrderStatusToCloud(order, 'completed');
        }


        // 開錢箱（依設定 openDrawer，且僅結帳時）
     if(order && paymentMethod === '現金'){
    openCashDrawer().catch(function(e){ console.error('開錢箱失敗:', e); });
}


// ── 現場訂單列印（待付款只印廚房單；直接結帳印廚房單+顧客單）──
if(order){
       
    // 顧客單：只有真正結帳（非待付款）才印
  if(paymentMethod !== '待付款' && printConfig.autoPrintCheckout){
        try { printOrderReceipt(order, 'customer'); }
        catch(e) { console.error('列印顧客單失敗:', e); }
    }
        // 號碼單：現場訂單依開關列印；線上訂單一律不印號碼單
  if(paymentMethod !== '待付款' && printConfig.autoPrintNumberTicket
       && !(String(order.id).startsWith('online_') || order.orderType === '線上點餐')){
        try { printNumberTicket(order); }
        catch(e) { console.error('列印號碼單失敗:', e); }
    }

}
           if(paymentMethod === '待付款'){
        showToast('已加入待付款', 500);
      } else if(paymentMethod === '現金' && _cashReceived !== ''){
        var _recv = Number(_cashReceived) || 0;
        var _change = Math.max(0, _recv - _cashDue);
        alert('已完成收款\n實收 $' + _recv + '　找零 $' + _change);
      } else {
        alert('已完成收款');
      }
      resetOrderTypeFields();
      return;


    }

    // v1 每日限量：建單時剩餘不足會 throw，這裡擋下並留在付款視窗，不建單、不清空購物車
    try{
      order = createOrUpdateOrder(paymentMethod);
    }catch(e){
      alert(e && e.message ? e.message : '今日限量不足，無法結帳');
      return;
    }
    document.getElementById('paymentModal').classList.add('hidden');
    persistAll();
    window.refreshAllViews();

    // 開錢箱（僅現金付款）
if(order && paymentMethod === '現金'){
    openCashDrawer().catch(function(e){ console.error('開錢箱失敗:', e); });
}
// ── 現場訂單列印（待付款只印廚房單；直接結帳印廚房單+顧客單）──
if(order){
    // 廚房單：待付款與結帳都印
    if(printConfig.autoPrintKitchen){
        try { printKitchenCopies(order); }
        catch(e) { console.error('列印廚房單失敗:', e); }
    }
    // 顧客單：只有真正結帳（非待付款）才印
    if(paymentMethod !== '待付款' && printConfig.autoPrintCheckout){
        try { printOrderReceipt(order, 'customer'); }
        catch(e) { console.error('列印顧客單失敗:', e); }
    }
       // 號碼單：現場訂單依開關列印（號碼=訂單號碼後三碼）
  if(paymentMethod !== '待付款' && printConfig.autoPrintNumberTicket){
        try { printNumberTicket(order); }
        catch(e) { console.error('列印號碼單失敗:', e); }
    }

}
  if(paymentMethod === '待付款'){
          showToast('已加入待付款', 500);
        } else if(paymentMethod === '現金' && _cashReceived !== ''){
          var _recv = Number(_cashReceived) || 0;
          var _change = Math.max(0, _recv - _cashDue);
          alert('結帳完成\n實收 $' + _recv + '　找零 $' + _change);
        } else {
                    alert('結帳完成');
        }

      resetOrderTypeFields();
}


// ============================================================
// v20260620 現金收款視窗（自製鍵盤，全程不調用系統鍵盤）
// ============================================================
let _cashReceived = '';   // 使用者輸入的實收金額字串（空 = 尚未輸入）
let _cashDue = 0;         // 本次應收金額
let _cashBound = false;   // 鍵盤事件是否已綁定（避免重複綁）

// 取得目前購物車應收金額（與 renderCart 的 total 算法一致）
function getCartDueAmount(){
  const subtotal = state.cart.reduce((s,x)=> s + (x.basePrice + x.extraPrice) * x.qty, 0);
  return Math.max(0, subtotal);
}

// 依應收金額算「快捷湊整」建議值：第一顆=進位整百，之後接更大的整鈔節點，封頂 5000
function buildCashQuickValues(due){
  if(due <= 0) return [];
  const first = Math.ceil(due / 100) * 100;            // 進位到整百
  const nodes = [500,1000,1500,2000,2500,3000,4000,5000];
  const out = [first];
  nodes.forEach(n=>{
    if(n > first && out.length < 4 && out.indexOf(n) < 0) out.push(n);
  });
  return out;
}

function renderCashQuickButtons(){
  const wrap = document.getElementById('cashQuickBtns');
  if(!wrap) return;
  const vals = buildCashQuickValues(_cashDue);
  wrap.innerHTML = '';
  vals.forEach(v=>{
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cash-quick';
    b.textContent = '$' + v;
    b.onclick = ()=>{ _cashReceived = String(v); updateCashDisplay(); };
    wrap.appendChild(b);
  });
}

function updateCashDisplay(){
  const dueEl = document.getElementById('cashDueText');
  const recvEl = document.getElementById('cashReceivedText');
  const changeEl = document.getElementById('cashChangeText');
  if(dueEl) dueEl.textContent = money(_cashDue);
  const hasInput = _cashReceived !== '';
  const recv = hasInput ? Number(_cashReceived) : 0;
  if(recvEl) recvEl.textContent = hasInput ? money(recv) : '—';
  // 沒輸入 = 收剛好，找零 0；有輸入則算差額（不足顯示 $0，不顯示負數）
  const change = hasInput ? Math.max(0, recv - _cashDue) : 0;
  if(changeEl) changeEl.textContent = money(change);
}

function openCashPayModal(){
  _cashReceived = '';
  // v20260604：待付款訂單結帳時購物車是空的，應收要讀那筆訂單的 total，不能讀購物車
  var _payMode = document.getElementById('paymentTargetMode').value || 'new';
  if(_payMode === 'pending'){
    var _payTargetId = document.getElementById('paymentTargetOrderId').value || '';
    var _payOrder = state.orders.find(function(x){ return x.id === _payTargetId; });
    _cashDue = _payOrder ? Math.max(0, Number(_payOrder.total || 0)) : 0;
  } else {
    _cashDue = getCartDueAmount();
  }
  renderCashQuickButtons();
  updateCashDisplay();
  const m = document.getElementById('cashPayModal');
  if(m) m.classList.remove('hidden');
}


function closeCashPayModal(){
  const m = document.getElementById('cashPayModal');
  if(m) m.classList.add('hidden');
}

function bindCashPayModal(){
  if(_cashBound) return;        // 只綁一次
  _cashBound = true;

  // 數字鍵盤
  const pad = document.getElementById('cashKeypad');
  if(pad){
    pad.querySelectorAll('.cash-key').forEach(k=>{
      k.onclick = ()=>{
        const key = k.dataset.key;
        if(key === 'del'){
          _cashReceived = _cashReceived.slice(0, -1);
        } else {
          // 限制長度，避免爆位；開頭多個 0 自動正規化
          if(_cashReceived.length < 7){
            _cashReceived = String(Number(_cashReceived + key));
          }
        }
        updateCashDisplay();
      };
    });
  }

  const clearBtn = document.getElementById('cashClearBtn');
  if(clearBtn) clearBtn.onclick = ()=>{ _cashReceived = ''; updateCashDisplay(); };

  const closeBtn = document.getElementById('cashPayCloseBtn');
  if(closeBtn) closeBtn.onclick = closeCashPayModal;
  const cancelBtn = document.getElementById('cashCancelBtn');
  if(cancelBtn) cancelBtn.onclick = closeCashPayModal;
  const backdrop = document.getElementById('cashPayBackdrop');
  if(backdrop) backdrop.onclick = closeCashPayModal;

  // 確認收款：沒輸入 = 收剛好；有輸入但不足應收則擋下
  const confirmBtn = document.getElementById('cashConfirmBtn');
  if(confirmBtn){
    confirmBtn.onclick = ()=>{
      const hasInput = _cashReceived !== '';
      if(hasInput && Number(_cashReceived) < _cashDue){
        alert('實收金額不足，請重新輸入或按快捷');
        return;
      }
            closeCashPayModal();
      finalizeOrder('現金');
    };
  }
}

// ============================================================
// v20260620 通用數字輸入視窗（取代 prompt，不調用系統鍵盤）
// 用法：openNumPad({ title, hint, onConfirm:(value:number)=>void })
// 按確認時把輸入的整數傳給 onConfirm；輸入為空視為 0
// ============================================================
let _numPadValue = '';
let _numPadOnConfirm = null;
let _numPadBound = false;

function updateNumPadDisplay(){
  const el = document.getElementById('numPadValue');
  if(el) el.textContent = _numPadValue === '' ? '0' : _numPadValue;
}

function closeNumPad(){
  const m = document.getElementById('numPadModal');
  if(m) m.classList.add('hidden');
  _numPadOnConfirm = null;
}

function openNumPad(opts){
  opts = opts || {};
  _numPadValue = '';
  _numPadOnConfirm = typeof opts.onConfirm === 'function' ? opts.onConfirm : null;
  const titleEl = document.getElementById('numPadTitle');
  const hintEl = document.getElementById('numPadHint');
  if(titleEl) titleEl.textContent = opts.title || '輸入數字';
  if(hintEl) hintEl.textContent = opts.hint || '';
  updateNumPadDisplay();
  bindNumPad();
  const m = document.getElementById('numPadModal');
  if(m) m.classList.remove('hidden');
}
// v20260603：點數查詢區跨檔呼叫用
window.openNumPad = openNumPad;

function bindNumPad(){
  if(_numPadBound) return;     // 只綁一次
  _numPadBound = true;

  document.querySelectorAll('#numPadModal .np-key').forEach(k=>{
    k.onclick = ()=>{
      const key = k.dataset.key;
      if(key === 'del'){
        _numPadValue = _numPadValue.slice(0, -1);
      } else if(_numPadValue.length < 7){
        _numPadValue = String(Number(_numPadValue + key));
      }
      updateNumPadDisplay();
    };
  });

  const closeBtn = document.getElementById('numPadCloseBtn');
  if(closeBtn) closeBtn.onclick = closeNumPad;
  const cancelBtn = document.getElementById('numPadCancelBtn');
  if(cancelBtn) cancelBtn.onclick = closeNumPad;
  const backdrop = document.getElementById('numPadBackdrop');
  if(backdrop) backdrop.onclick = closeNumPad;

  const confirmBtn = document.getElementById('numPadConfirmBtn');
  if(confirmBtn){
    confirmBtn.onclick = ()=>{
      const v = _numPadValue === '' ? 0 : Number(_numPadValue);
      const cb = _numPadOnConfirm;
      closeNumPad();
      if(cb) cb(v);
    };
  }
}


export function initPOSPage(){

    // 預約：訂單類型切換時切換時段選擇器
  const _otSel = document.getElementById('orderType');
  if(_otSel) _otSel.addEventListener('change', posTogglePosReservationBlock);
  posTogglePosReservationBlock();

  document.getElementById('productSearch').addEventListener('input', renderProducts);
  document.getElementById('itemQtyInput').addEventListener('input', ()=>{
    const p = state.products.find(x=>x.id===state.configTarget?.productId);
    if(p) updateItemPricePreview(p);
  });
    // v20260620 點數量框 → 開自製數字鍵盤輸入數量（不調用系統鍵盤）
  (function(){
    const qtyEl = document.getElementById('itemQtyInput');
    if(!qtyEl) return;
    qtyEl.addEventListener('click', (e)=>{
      e.preventDefault();
      const cur = Math.max(1, parseInt(qtyEl.value, 10) || 1);
      openNumPad({
        title: '數量',
        hint: '請輸入數量（最少 1）',
        onConfirm: (val)=>{
          let q = Math.max(1, Math.floor(Number(val) || 0));
          // v1 每日限量：數字鍵盤輸入的數量也不得超過本次可加份數
          const _p = state.products.find(x=>x.id===state.configTarget?.productId);
          const _max = _p ? posMaxQtyForConfig(_p) : null;
          if(_max !== null) q = Math.min(q, Math.max(1, _max));
          qtyEl.value = q;
          // 觸發既有的 input 監聽，更新小計預覽
          qtyEl.dispatchEvent(new Event('input', { bubbles:true }));
        }
      });
    });
  })();

  document.getElementById('saveProductConfigBtn').onclick = ()=>{
    const product = state.products.find(p=>p.id===state.configTarget?.productId);
    if(!product) return closeProductConfig();

       for(const att of product.modules || []){
      const mod = state.modules.find(m=>m.id===att.moduleId);
      if(!mod) continue;
      const required = att.requiredOverride === null ? mod.required : att.requiredOverride;
      const val = state.currentSelections[mod.id];
      const isMulti = mod.selection === 'multi';

      if(required){
        const missing = Array.isArray(val) ? val.length === 0 : !val;
        if(missing) return alert(`請先選擇「${mod.name}」`);
      }

      // 複選數量驗證
      if(isMulti){
        const cnt = Array.isArray(val) ? val.length : 0;
        const minSel = Number(mod.minSelect) || 0;
        const maxSel = mod.maxSelect == null ? null : Number(mod.maxSelect);
        if(required && cnt < Math.max(1, minSel)){
          return alert(`「${mod.name}」至少需選 ${Math.max(1, minSel)} 項`);
        }
        if(!required && minSel > 0 && cnt > 0 && cnt < minSel){
          return alert(`「${mod.name}」若要選擇，至少需選 ${minSel} 項`);
        }
        if(maxSel != null && cnt > maxSel){
          return alert(`「${mod.name}」最多只能選 ${maxSel} 項`);
        }
      }
    }
const selections = flattenSelections(product);
    const extra = selections.reduce((s,x)=>s + Number(x.price||0), 0);
    // v1 每日限量：這次加入的份數不得超過本次可加份數；已售完直接擋下
    const maxQty = posMaxQtyForConfig(product);
    if(maxQty !== null && maxQty <= 0){ alert(`「${product.name}」今日已售完`); return; }
    const reqQty = Math.max(1, Number(document.getElementById('itemQtyInput').value || 1));
    const payload = {
      rowId: state.configTarget.mode === 'edit' ? state.configTarget.rowId : id(),
            productId: product.id,
      name: product.name + getSizeSuffix(product),
      basePrice: getEffectiveBasePrice(product),
      sizeIndex: state.currentSizeIndex,

      qty: maxQty === null ? reqQty : Math.min(reqQty, maxQty),
      note: document.getElementById('itemNoteInput').value.trim(),
      selections,
      extraPrice: extra,
    };
    if(state.configTarget.mode === 'edit'){
      const idx = state.cart.findIndex(x=>x.rowId===state.configTarget.rowId);
      if(idx>=0) state.cart[idx] = payload;
    } else {
      mergeOrPushCartItem(payload);
    }
    closeProductConfig();
    renderCart();
  };

  document.getElementById('closeProductConfigModal').onclick = closeProductConfig;
  document.getElementById('cancelProductConfigBtn').onclick = closeProductConfig;
  document.querySelector('#productConfigModal .modal-backdrop').onclick = closeProductConfig;

      document.getElementById('checkoutBtn').onclick = ()=>{
    if(!hasOpenSession()) return alert('🔒 尚未開始值班，請先到報表頁開班');
    if(!state.cart.length) return alert('請先加入商品');
    // 預約：必須選時段
    const _ot = document.getElementById('orderType').value;
    if(_ot === '預約'){
      const _slot = document.getElementById('posReservationSlot').value;
      if(!_slot) return alert('請選擇預約取餐時段');
    }
    document.getElementById('paymentTargetMode').value = 'new';
    document.getElementById('paymentTargetOrderId').value = state.editingOrderId || '';
    document.getElementById('paymentModal').classList.remove('hidden');
  };


    document.getElementById('closePaymentModal').onclick = ()=> document.getElementById('paymentModal').classList.add('hidden');
  document.querySelector('#paymentModal .modal-backdrop').onclick = ()=> document.getElementById('paymentModal').classList.add('hidden');
  // v20260620 現金改走自製收款視窗（先輸入實收、算找零）；其它付款方式維持直接結帳
  document.querySelectorAll('.pay-btn').forEach(btn=> btn.onclick = ()=>{
    const pm = btn.dataset.payment;
    if(pm === '現金'){
      openCashPayModal();      // 先開收款鍵盤，確認後才 finalizeOrder('現金')
    } else {
      finalizeOrder(pm);
    }
  });
  bindCashPayModal();          // 綁定收款視窗的鍵盤/快捷/確認（只綁一次）
  if(document.getElementById('cartModalBtn')){
    document.getElementById('cartModalBtn').onclick = ()=>{
      document.getElementById('cartModal').style.display = 'flex';
    };
  }
  if(document.getElementById('closeCartModal')){
    document.getElementById('closeCartModal').onclick = ()=>{
      document.getElementById('cartModal').style.display = 'none';
    };
  }
  if(document.getElementById('cartModal')){
    document.getElementById('cartModal').onclick = (e)=>{
      if(e.target.id === 'cartModal') document.getElementById('cartModal').style.display = 'none';
    };
  }

  if(document.getElementById('checkoutBtnModal')){
    document.getElementById('checkoutBtnModal').onclick = ()=>{
      document.getElementById('cartModal').style.display = 'none';
      document.getElementById('checkoutBtn').click();
    };
  }
   if(document.getElementById('clearCartBtnModal')){
    document.getElementById('clearCartBtnModal').onclick = ()=>{
      state.cart = [];
      state.editingOrderId = null;
      resetOrderTypeFields();
      renderCart();
    };
  }
  if(document.getElementById('clearCartBtn')){
    document.getElementById('clearCartBtn').onclick = ()=>{
      if(!state.cart.length) return;
      if(!confirm('確定要清空購物車？')) return;
      state.cart = [];
      state.editingOrderId = null;
      resetOrderTypeFields();
      renderCart();
    };
  }

    document.getElementById('discountAmountBtn').onclick = ()=>{
    openNumPad({
      title: '折扣金額',
      hint: '請輸入折扣金額（正整數）',
      onConfirm: (val)=>{
        const amount = Math.abs(Number(val));
        if(!amount || amount <= 0) return alert('請輸入正確金額');
        mergeOrPushCartItem({
          rowId: id(),
          productId: '_discount_',
          name: '折扣 -$' + amount,
          basePrice: -amount,
          qty: 1,
          note: '',
          selections: [],
          extraPrice: 0
        });
        renderCart();
      }
    });
  };

    document.getElementById('discountPercentBtn').onclick = ()=>{
    openNumPad({
      title: '折扣百分比',
      hint: '請輸入 1～99（例如 10 表示打 9 折）',
      onConfirm: (val)=>{
        const percent = Math.abs(Number(val));
        if(!percent || percent <= 0 || percent >= 100) return alert('請輸入 1～99 之間的數字');
        const subtotal = state.cart.reduce((s,x)=> s + (x.basePrice + x.extraPrice) * x.qty, 0);
        const discountAmount = Math.round(subtotal * percent / 100);
        if(discountAmount <= 0) return alert('目前購物車金額為 0，無法計算折扣');
        mergeOrPushCartItem({
          rowId: id(),
          productId: '_discount_',
          name: '折扣 ' + percent + '% (-$' + discountAmount + ')',
          basePrice: -discountAmount,
          qty: 1,
          note: '',
          selections: [],
          extraPrice: 0
        });
        renderCart();
      }
    });
  };

  // ── 06.16/5：未開班鎖定 POS 頁 ──
  
  // 切換到 POS 頁時刷新鎖定狀態
  const posNavBtn = document.querySelector('[data-view="posView"]');
  if(posNavBtn){
    posNavBtn.addEventListener('click', refreshPosLockState);
  }
    // 首頁側邊「開啟錢箱」按鈕
  const _drawerBtn = document.getElementById('openCashDrawerBtn');
  if(_drawerBtn){
    _drawerBtn.addEventListener('click', async ()=>{
      try{
        const ok = await openCashDrawer();
        if(!ok) alert('開啟錢箱失敗：未偵測到可用印表機，請確認 Sunmi 服務是否運行');
      }catch(e){
        alert('開啟錢箱失敗：' + (e.message || e));
      }
    });
  }

  // 開/結班後可呼叫 window.refreshPosLockState 以即時更新
  window.refreshPosLockState = refreshPosLockState;

}
// ── 點餐頁鎖定：分三層判斷（沿用「即時接單設定」彈窗的同一份 getRealtimeAuthUser）──
//   1) 未 Google 登入 → 顯示「請先登入即時接單」遮罩 + 登入按鈕
//   2) 已登入但未開班 → 顯示「尚未開始值班」遮罩 + 前往報表頁按鈕
//   3) 已登入且已開班 → 隱藏遮罩
async function refreshPosLockState(){
  const lock = document.getElementById('posLockOverlay');
  if(!lock) return;

  // 等 Firebase Auth 從 IndexedDB 還原完成，避免剛刷新時拿到舊快取或 null
  try { await waitForAuthReady(); } catch(e){ /* 即時接單未啟用時略過 */ }

  // 跟「即時接單設定」彈窗(posGoogleAccountBox)用同一份判斷
  const authUser = getRealtimeAuthUser();


  if(!authUser){
    // 第 1 層：未登入 Google
    lock.innerHTML = `
      <div style="background:#fff;border-radius:14px;padding:30px;max-width:380px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.3)">
        <div style="font-size:48px;margin-bottom:8px">🔑</div>
        <h2 style="margin:0 0 10px;color:#0f172a">請先登入即時接單</h2>
        <p style="color:#64748b;font-size:14px;margin:0 0 16px">點餐前必須先完成 POS Google 登入。<br>登入後即可開始值班並接收線上訂單。</p>
        <button id="posLockGoogleSignInBtn" class="primary-btn" style="background:#4285f4;width:100%;padding:12px">🔐 使用 Google 登入</button>
      </div>
    `;
    lock.style.display = 'flex';
    const signBtn = document.getElementById('posLockGoogleSignInBtn');
    if(signBtn){
      signBtn.onclick = async ()=>{
        signBtn.disabled = true;
        signBtn.textContent = '登入中…';
        try{
          // 優先呼叫 app.js 已寫好的 posGoogleLogin（含驗權與啟動監聽）
          if(typeof window.posGoogleLogin === 'function'){
            await window.posGoogleLogin();
          } else {
            await signInPOSWithGoogle();
          }
          refreshPosLockState(); // 登入後重新檢查
        }catch(err){
          alert('Google 登入失敗：' + (err.message || err));
          signBtn.disabled = false;
          signBtn.textContent = '🔐 使用 Google 登入';
        }
      };
    }
    return;
  }

  // 第 2 層：已登入但未開班
  if(!hasOpenSession()){
    lock.innerHTML = `
      <div style="background:#fff;border-radius:14px;padding:30px;max-width:380px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.3)">
        <div style="font-size:48px;margin-bottom:8px">🔒</div>
        <h2 style="margin:0 0 10px;color:#0f172a">尚未開始值班</h2>
        <p style="color:#64748b;font-size:14px;margin:0 0 16px">已登入：${escapeHtml(authUser.email || authUser.displayName || '已登入')}<br>請到報表頁開始值班才能點餐與結帳。</p>
        <button id="goToReportsBtn" class="primary-btn" style="background:#10b981;width:100%;padding:12px">📊 前往報表頁開班</button>
      </div>
    `;
    lock.style.display = 'flex';
    const goBtn = document.getElementById('goToReportsBtn');
    if(goBtn){
      goBtn.onclick = ()=>{
        const reportsNav = document.querySelector('[data-view="reportsView"]');
        if(reportsNav) reportsNav.click();
      };
    }
    return;
  }

  // 第 3 層：已登入且已開班
  lock.style.display = 'none';
}
// 浮動提示：顯示 ms 毫秒後自動消失，不需手動按確定
function showToast(msg, ms){
  var t = document.createElement('div');
  t.textContent = msg;
  t.style.cssText = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);'
    + 'background:rgba(15,23,42,0.92);color:#fff;padding:14px 26px;border-radius:12px;'
    + 'font-size:16px;z-index:99999;box-shadow:0 10px 30px rgba(0,0,0,0.3);pointer-events:none';
  document.body.appendChild(t);
  setTimeout(function(){ if(t.parentNode) t.parentNode.removeChild(t); }, ms || 500);
}



