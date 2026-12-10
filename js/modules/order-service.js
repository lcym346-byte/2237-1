/* 中文備註：訂單服務。建立訂單後會回傳訂單資料，供列印功能使用。 */
import { state, persistAll } from '../core/store.js';
import { deepCopy, id } from '../core/utils.js';
//import { getDiscountResult, getDiscountType } from './cart-service.js';
import { getCurrentSession } from './report-session.js';
import { consumeDailyStock } from '../core/daily-limit.js';
import { getCurrentBusinessDay } from '../core/biz-day.js';
// v20260525 新增：付款完成後同步到客顯
import { displayPaid } from './customer-display-service.js';


export function createOrUpdateOrder(paymentMethod){
  // v1 每日限量：建單前先檢查剩餘、不足就擋下（throw，購物車不清空、不建單）、
  // 成功才扣 dailySold。待付款單也要扣（已開始做餐）；之後 markPendingOrderPaid
  // 收款時不要重複扣。折扣品項（_discount_）不佔庫存。
  // 注意：預約單目前按「結帳當日」扣，不按預約取餐日扣（v1 限制）。
  const _bd = getCurrentBusinessDay(state.settings && state.settings.businessHours ? state.settings.businessHours : {});
  consumeDailyStock(state.products, state.cart
    .filter(x => x && x.productId && x.productId !== '_discount_' && Number(x.qty) > 0)
    .map(x => ({ productId: x.productId, qty: Number(x.qty) })), _bd);
  const subtotal = state.cart.reduce((s,x)=>s + (x.basePrice + x.extraPrice) * x.qty, 0);
  const discountAmount = 0;
  const total = subtotal;
  // ─── v20260613：移除就地修改邏輯，每次結帳都是新訂單（避免營業額漏洞） ───
  // 「修改」流程改為「加到購物車 → 作廢原單 → 重新結帳」，留下完整審計軌跡
  const order = {
    id: id(),
    orderNo: 'OD' + Date.now(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: paymentMethod === '待付款' ? 'pending' : 'completed',
    paymentMethod,
    orderType: document.getElementById('orderType').value,
    reservationAt: (document.getElementById('orderType').value === '預約' && document.getElementById('posReservationSlot')) ? document.getElementById('posReservationSlot').value : '',
    reservationReminded: false,
    sessionId: getCurrentSession()?.id || null,

    tableNo: document.getElementById('tableNo').value.trim(),
    discountType: 'amount',
    discountValue: 0,
    discountAmount: 0,

    subtotal,
    total,
    items: deepCopy(state.cart),
  };
  state.orders.unshift(order);
  state.cart = [];

  // v20260525 新增：付款完成（非待付款）推送客顯
  if (paymentMethod !== '待付款') {
    displayPaid(order).catch(() => {});
  }

  return order;
}


export function markPendingOrderPaid(orderId, paymentMethod){
  const order = state.orders.find(o=>o.id===orderId);
  if(!order) return;
  order.status = paymentMethod === '待付款' ? 'pending' : 'completed';
  order.paymentMethod = paymentMethod;
  order.updatedAt = new Date().toISOString();
    // 收款完成時歸到「真正收錢」的當前班次（原本卡在建單那一班，會導致營業額錯班）
  if(paymentMethod !== '待付款'){
    const cur = getCurrentSession();
    if(cur) order.sessionId = cur.id;
  }


    // v20260525 新增：待付款改為完成時也推送客顯
  if (paymentMethod !== '待付款') {
    displayPaid(order).catch(() => {});
    // v20260603-v2：線上單結帳完成 → 依「客人線上選的付款別 order.payMethod」+ 本機促銷設定
    //   重算付款回饋點數，再轉成會員點數（防重複 settle、不信任顧客端送上來的點數值）。
    //   回饋只看 order.payMethod（現金 / 電子支付），與店員按哪顆付款鈕無關。
    //   只有線上單(有 customerPhone + payMethod)且回饋 > 0 才賺點；直接折現金的優惠碼不再賺點。
    if (order.status === 'completed' && !order.pointsSettled
        && String(order.customerPhone || '').replace(/\D/g, '')
        && (order.payMethod === '現金' || order.payMethod === '電子支付')) {
      Promise.all([
        import('./promotion-service.js'),
        import('./customer-service.js')
      ]).then(([promo, cust]) => {
        let reward = 0;
        try {
          const r = promo.getPaymentRewardPoints(order.items || [], order.payMethod);
          reward = Math.max(0, Math.round(Number(r && r.points || 0) * 10) / 10);
        } catch (e) { console.warn('重算付款回饋點數失敗：', e); }
        order.pointsEarnReward = reward;
        if (reward > 0) {
          cust.earnPointsOnComplete(order).then(() => { persistAll(); }).catch(() => {});
        } else {
          // 沒有回饋仍標記已結算，避免之後誤判重複賺點
          order.pointsSettled = true;
          order.pointsEarned = 0;
          persistAll();
        }
      }).catch(() => {});
    }
  }

  return order;
}



