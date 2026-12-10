/* 中文備註：單品每日限量（daily limit）純函式 v1
 * 規則：
 *   - dailyLimit：null = 不限量；>= 0 的整數 = 今日最多可賣份數。
 *   - 設定上：999 = 不限量（999 以上也視為不限量）；0 = 售完。
 *     舊資料裡空白 / null 仍視為不限量，不會壞掉。
 *   - dailySold / dailySoldDate：今日已售份數與其所屬營業日（YYYY-MM-DD）。
 *     只有 dailySoldDate 等於目前營業日時，dailySold 才算數；換日後視為 0。
 *   - 作廢／取消／退款在 v1 不回補庫存（見各呼叫端說明）。
 *   - 本檔不 import state、不碰 DOM、不碰 Firebase，方便單元測試。
 */

/** 設定值：999（以上）= 不限量。0 = 售完。 */
export const UNLIMITED_DAILY_LIMIT = 999;

export function parseDailyLimit(value){
  if(value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if(!Number.isFinite(n) || n < 0) return null;
  if(n >= UNLIMITED_DAILY_LIMIT) return null;
  return Math.floor(n);
}

function parseDailySold(value){
  const n = Number(value);
  if(!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function isValidDateStr(s){
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

/** 只有 dailySoldDate 等於目前營業日時，才算今日已售；否則為 0。 */
export function getDailySoldToday(p, bd){
  if(!p) return 0;
  if(!isValidDateStr(bd)) return parseDailySold(p.dailySold);
  if(p.dailySoldDate !== bd) return 0;
  return parseDailySold(p.dailySold);
}

/** 今日剩餘可賣份數；不限量回傳 Infinity。 */
export function getDailyRemaining(p, bd){
  const limit = parseDailyLimit(p ? p.dailyLimit : null);
  if(limit === null) return Infinity;
  return Math.max(0, limit - getDailySoldToday(p, bd));
}

export function isDailySoldOut(p, bd){
  const limit = parseDailyLimit(p ? p.dailyLimit : null);
  if(limit === null) return false;
  return getDailyRemaining(p, bd) <= 0;
}

/**
 * 若商品的 dailySoldDate 不是目前營業日，把今日已售重設為 0、日期設為目前營業日。
 * 原地修改並回傳同一商品物件；不限量商品也照樣重設日期（不影響剩餘）。
 */
export function resetDailyCountIfNeeded(p, bd){
  if(!p) return p;
  if(!isValidDateStr(bd)) return p;
  if(p.dailySoldDate !== bd){
    p.dailySold = 0;
    p.dailySoldDate = bd;
  }
  return p;
}

/** 全部商品換日重設（開班、載入時呼叫）。原地修改並回傳同一陣列。 */
export function resetAllDailyCounts(products, bd){
  if(!Array.isArray(products)) return products;
  products.forEach(p => resetDailyCountIfNeeded(p, bd));
  return products;
}

/**
 * 只檢查、不扣庫存。items 為 [{ productId, qty }]。
 * 找不到商品、不限量、qty <= 0 的品項直接跳過（不擋單）。
 * 剩餘不足時 throw Error，訊息含商品名與剩餘份數。
 */
export function validateDailyStock(products, items, bd){
  if(!Array.isArray(items) || !items.length) return;
  const byId = new Map();
  (products || []).forEach(p => { if(p && p.id) byId.set(p.id, p); });
  const totals = new Map();
  items.forEach(it => {
    const qty = Math.floor(Number(it && it.qty) || 0);
    if(!it || !it.productId || qty <= 0) return;
    totals.set(it.productId, (totals.get(it.productId) || 0) + qty);
  });
  totals.forEach((qty, productId) => {
    const p = byId.get(productId);
    if(!p) return;
    const remaining = getDailyRemaining(p, bd);
    if(Number.isFinite(remaining) && qty > remaining){
      throw new Error(`「${p.name || productId}」今日剩 ${remaining} 份，無法再賣 ${qty} 份`);
    }
  });
}

/**
 * 先檢查全部品項、再一次扣庫存（檢查不過時完全不扣，避免扣一半）。
 * 扣之前先對相關商品做換日重設。回傳實際扣掉的 [{ productId, qty }]，
 * 供呼叫端在後續步驟失敗時回補（rollback）用。
 */
export function consumeDailyStock(products, items, bd){
  validateDailyStock(products, items, bd);
  if(!Array.isArray(items) || !items.length) return [];
  const byId = new Map();
  (products || []).forEach(p => { if(p && p.id) byId.set(p.id, p); });
  const totals = new Map();
  items.forEach(it => {
    const qty = Math.floor(Number(it && it.qty) || 0);
    if(!it || !it.productId || qty <= 0) return;
    totals.set(it.productId, (totals.get(it.productId) || 0) + qty);
  });
  const consumed = [];
  totals.forEach((qty, productId) => {
    const p = byId.get(productId);
    if(!p) return;
    const limit = parseDailyLimit(p.dailyLimit);
    resetDailyCountIfNeeded(p, bd);
    if(limit === null) return;
    p.dailySold = parseDailySold(p.dailySold) + qty;
    if(isValidDateStr(bd)) p.dailySoldDate = bd;
    consumed.push({ productId, qty });
  });
  return consumed;
}
