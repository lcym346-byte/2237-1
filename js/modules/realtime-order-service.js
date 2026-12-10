/* 中文備註：Firebase 即時接單服務（v2.2.0 多店分流版）。
 * 變更（相對 v2.1.25）：
 *   1. 新增 getStoreCode()：從 state.settings.dashboard.storeId 取得，未設定則拋錯
 *   2. pushOnlineOrder(order, storeCode) → 寫入 onlineOrders/{storeCode}/<orderId>
 *   3. startPOSRealtimeListener() → 監聽 onlineOrders/{storeCode}（只收自己店）
 *   4. confirmOnlineOrder / rejectOnlineOrder / watchCustomerOrder → 路徑帶 storeCode
 *   5. 菜單 (menu/...) 維持用 projectId，所有店共用
 */
import { state, persistAll } from '../core/store.js';
import { getCurrentSession } from './report-session.js';
import { fmtLocalDateTime } from '../core/utils.js';
import { consumeDailyStock, parseDailyLimit, getDailySoldToday } from '../core/daily-limit.js';
import { getCurrentBusinessDay } from '../core/biz-day.js';


const FIREBASE_BASE = 'https://www.gstatic.com/firebasejs/10.12.2';
const DEFAULT_FIREBASE_CONFIG = {
  enabled: true,
  apiKey: 'AIzaSyBOmGn6HQI0O6RU6Iu2hh44TbFoneblbyk',
  authDomain: 'webpos-1f626.firebaseapp.com',
  databaseURL: 'https://webpos-1f626-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'webpos-1f626',
  storageBucket: 'webpos-1f626.firebasestorage.app',
  messagingSenderId: '203764995518',
  appId: '1:203764995518:web:8ebdf39837c5c59c4995ef',
  measurementId: 'G-34XEG1QCHW'
};

let appInstance = null;
let dbInstance = null;
let dbApi = null;
let authApi = null;
let authInstance = null;
let googleProvider = null;
let initialized = false;
let posListenerRef = null;
let posListenerCallback = null;

// ============================================================
// 設定
// ============================================================
function ensureRealtimeConfig(){
  if(!state.settings) state.settings = {};
  const current = state.settings.realtimeOrder || {};
  state.settings.realtimeOrder = {
    enabled: typeof current.enabled === 'boolean' ? current.enabled : DEFAULT_FIREBASE_CONFIG.enabled,
    apiKey: String(current.apiKey || '').trim() || DEFAULT_FIREBASE_CONFIG.apiKey,
    authDomain: String(current.authDomain || '').trim() || DEFAULT_FIREBASE_CONFIG.authDomain,
    databaseURL: String(current.databaseURL || '').trim() || DEFAULT_FIREBASE_CONFIG.databaseURL,
    projectId: String(current.projectId || '').trim() || DEFAULT_FIREBASE_CONFIG.projectId,
    storageBucket: String(current.storageBucket || '').trim() || DEFAULT_FIREBASE_CONFIG.storageBucket,
    messagingSenderId: String(current.messagingSenderId || '').trim() || DEFAULT_FIREBASE_CONFIG.messagingSenderId,
    appId: String(current.appId || '').trim() || DEFAULT_FIREBASE_CONFIG.appId,
    measurementId: String(current.measurementId || '').trim() || DEFAULT_FIREBASE_CONFIG.measurementId,
    onlineStoreTitle: current.onlineStoreTitle || '',
    onlineStoreSubtitle: current.onlineStoreSubtitle || '',
    autoPrintKitchenOnConfirm: current.autoPrintKitchenOnConfirm !== false,
    autoPrintReceiptOnConfirm: current.autoPrintReceiptOnConfirm !== false,
    incomingSoundEnabled: current.incomingSoundEnabled !== false,
    lastSyncStatus: current.lastSyncStatus || '尚未啟用',
    lastOrderAt: current.lastOrderAt || '',
    lastConfirmedAt: current.lastConfirmedAt || '',
    deviceRole: current.deviceRole || 'master'
  };
  return state.settings.realtimeOrder;
}

function updateSyncStatus(message){
  const cfg = ensureRealtimeConfig();
  cfg.lastSyncStatus = message;
  persistAll();
  if(typeof window.refreshRealtimeOrderPanel === 'function') window.refreshRealtimeOrderPanel();
}

export function getRealtimeConfig(){
  return ensureRealtimeConfig();
}

// ============================================================
// 店鋪代碼（多店分流核心）
// ============================================================
/**
 * 從 state.settings.dashboard.storeId 讀取店鋪代碼（例如 TW001、TW002）
 * 未設定則拋錯，避免誤寫到根節點
 */
export function getStoreCode(){
  const code = String(state.settings?.dashboard?.storeId || '').trim();
  if(!code){
    throw new Error('尚未設定店鋪代碼（storeId），請連點頁首 5 下開啟設定，輸入 TW001 等代碼');
  }
  // 防呆：Firebase key 不能含 . # $ / [ ]
  if(/[.#$\/\[\]]/.test(code)){
    throw new Error(`店鋪代碼「${code}」含有非法字元（. # $ / [ ]），請改用英數短代碼如 TW001`);
  }
  return code;
}

/**
 * 給顧客端用：可手動傳入 storeCode（從 URL 來）
 */
function validateStoreCode(code){
  const c = String(code || '').trim();
  if(!c) throw new Error('缺少店鋪代碼');
  if(/[.#$\/\[\]]/.test(c)) throw new Error(`店鋪代碼「${c}」含有非法字元`);
  return c;
}

// ============================================================
// Firebase 初始化
// ============================================================
async function loadFirebaseModules(){
  if(initialized) return;
  const appMod = await import(`${FIREBASE_BASE}/firebase-app.js`);
  dbApi = await import(`${FIREBASE_BASE}/firebase-database.js`);
  authApi = await import(`${FIREBASE_BASE}/firebase-auth.js`);

  const cfg = ensureRealtimeConfig();
  if(!cfg.apiKey || !cfg.databaseURL || !cfg.projectId || !cfg.appId){
    throw new Error('請先完整設定 Firebase');
  }

  appInstance = appMod.initializeApp({
    apiKey: cfg.apiKey,
    authDomain: cfg.authDomain || undefined,
    databaseURL: cfg.databaseURL,
    projectId: cfg.projectId,
    storageBucket: cfg.storageBucket || undefined,
    messagingSenderId: cfg.messagingSenderId || undefined,
    appId: cfg.appId,
    measurementId: cfg.measurementId || undefined
  });

  dbInstance = dbApi.getDatabase(appInstance);
  authInstance = authApi.getAuth(appInstance);
  googleProvider = new authApi.GoogleAuthProvider();
  initialized = true;
}

async function getRef(path){
  await loadFirebaseModules();
  return dbApi.ref(dbInstance, path);
}

// ── 公開給 customer-service.js / report-session.js 使用 ──
export async function _getRef(path){
  return await getRef(path);
}
export function _dbApi(){
  return dbApi;
}

// ============================================================
// 進單提示音 & 自動接單
// ============================================================
var activeAlarmInterval = null;
var activeAlarmTimeout = null;
var activeAlarmOrderId = null;
let beepAudio = null;

function ensureBeepAudio(){
  var customSound = localStorage.getItem('customAlertSound') || localStorage.getItem('pos_custom_sound');
  if(customSound){
    if(!beepAudio || beepAudio._custom !== customSound){
      beepAudio = new Audio(customSound);
      beepAudio._custom = customSound;
    }
    return beepAudio;
  }
  if(!beepAudio){
    beepAudio = new Audio('A123.mp3');
  }
  return beepAudio;
}

function playOnce(){
  var cfg = ensureRealtimeConfig();
  if(!cfg.incomingSoundEnabled) return;
  try{
    var audio = ensureBeepAudio();
    if(!audio) return;
    audio.currentTime = 0;
    var p = audio.play();
    if(p && p.catch) p.catch(function(){});
  }catch(err){
    console.error('playOnce 失敗：', err);
  }
}

function showOnlineOrderOverlay(orderId){
  const overlay = document.getElementById('onlineOrderOverlay');
  if(!overlay) return;

  const order = (state.onlineIncomingOrders || []).find(o => o.id === orderId);
  const isReservation = !!(order && order.reservationAt);
  const reservationText = isReservation ? fmtLocalDateTime(order.reservationAt) : '';

  document.getElementById('overlayOrderNo').textContent = order ? (order.orderNo || order.id) : orderId;
  document.getElementById('overlayTotal').textContent = order
    ? `$${order.total || order.subtotal || order.totalAmount || 0}`
    : '';
  const baseMeta = order
    ? `${order.createdAt ? fmtLocalDateTime(order.createdAt) : ''} · ${order.orderType || '線上點餐'}`
    : '';
  document.getElementById('overlayMeta').textContent = isReservation
    ? `${baseMeta} · 📅 預約取餐：${reservationText}`
    : baseMeta;
  document.getElementById('overlayCustomer').textContent = order
    ? `${order.customerName || '匿名'} / ${order.customerPhone || ''}`
    : '';

  const itemsEl = document.getElementById('overlayItems');
  if(order && order.items){
    itemsEl.innerHTML = order.items.map(it =>
      `<div style="padding:3px 0;">${it.name} x ${it.qty}</div>`
    ).join('');
  } else {
    itemsEl.innerHTML = '';
  }

    const prepEl = document.getElementById('overlayPrepTime');
prepEl.textContent = isReservation ? 30 : 20; prepEl.setAttribute('data-value', isReservation ? 30 : 20);  document.getElementById('overlayMessage').value = '';

  // v20260912：準備時間改用自製數字鍵盤，不叫系統鍵盤
  prepEl.setAttribute('readonly', 'readonly');
  prepEl.setAttribute('inputmode', 'none');
  prepEl.style.cursor = 'pointer';
  if(prepEl.dataset.numpadBound !== '1'){
    prepEl.dataset.numpadBound = '1';
    prepEl.addEventListener('click', ()=>{
      if(typeof window.openNumPad !== 'function') return;
      window.openNumPad({
        title: '準備時間（分鐘）',
        hint: '請輸入分鐘數',
        onConfirm: (val)=>{
          const m = Math.max(0, Math.floor(Number(val) || 0));
prepEl.textContent = m; prepEl.setAttribute('data-value', m);        }
      });
    });
  }


  overlay.style.display = 'flex';

  const acceptBtn = document.getElementById('overlayAcceptBtn');
  acceptBtn.disabled = false;
  acceptBtn.textContent = isReservation ? '✓ 確認預約' : '確認接單';
  acceptBtn.onclick = async ()=>{
    const prepTime = parseInt(document.getElementById('overlayPrepTime').getAttribute('data-value')) || 20;    const defaultMsg = isReservation
      ? `已收到您的預約（${reservationText}），將於時段前備餐`
      : `預計 ${prepTime} 分鐘後可取餐`;
    const msg = document.getElementById('overlayMessage').value || defaultMsg;
    acceptBtn.disabled = true;
    acceptBtn.textContent = '處理中...';
    try{
      const result = await confirmOnlineOrder(orderId, prepTime, msg);
      stopAlarm();
      if(result){
                const posOrder = buildRealtimeOrderForPOS(result);
        try {
          const cust = await import('./customer-service.js');
          // 接單預扣折抵點數（以真實餘額為上限），並把應付調整為 小計 − 實際折抵
          const used = await cust.deductPointsOnConfirm(posOrder);
          if(used > 0) posOrder.total = Math.max(0, Number(posOrder.subtotal || 0) - used);
        } catch (e) { console.warn('接單預扣點數失敗：', e); }
        if(!Array.isArray(state.orders)) state.orders = [];
        if(!state.orders.some(x => x.id === posOrder.id)){state.orders.unshift(posOrder);}

        persistAll();

        try {
          const cust = await import('./customer-service.js');
          cust.upsertCustomerFromOrder(posOrder);
          cust.syncCustomerToFirebase(posOrder);
        } catch (e) { console.warn('顧客主檔更新失敗：', e); }

        if(!isReservation){
          try{
          // 預約單自動接單時不印（要等 30 分鐘前提醒才印），一般單才印
          if(!posOrder.reservationAt){
            const { printKitchenCopies } = await import('./print-service.js');
            const cfg2 = ensureRealtimeConfig();
            // 線上訂單=待付款：接單時只印廚房單（顧客單於之後 POS 結帳時才印）
            if(cfg2.autoPrintKitchenOnConfirm) printKitchenCopies(posOrder);
          }
        }catch(pe){ console.error('自動接單列印失敗：', pe); } 
        }
      }
      if(typeof window.refreshAllViews === 'function') window.refreshAllViews();
      if(typeof window.refreshRealtimeOrderPanel === 'function') window.refreshRealtimeOrderPanel();
    }catch(err){
      alert('接單失敗：' + err.message);
      acceptBtn.disabled = false;
      acceptBtn.textContent = isReservation ? '✓ 確認預約' : '確認接單';
    }
  };

  const rejectBtn = document.getElementById('overlayRejectBtn');
  if(rejectBtn){
    if(isReservation){
      rejectBtn.style.display = 'none';
    } else {
      rejectBtn.style.display = '';
      rejectBtn.disabled = false;
      rejectBtn.textContent = '拒絕訂單';
      rejectBtn.onclick = async ()=>{
        if(!confirm('確定拒絕此訂單？')) return;
        rejectBtn.disabled = true;
        rejectBtn.textContent = '處理中...';
        try{
          await rejectOnlineOrder(orderId, '店家拒絕接單');
          stopAlarm();
          if(typeof window.refreshAllViews === 'function') window.refreshAllViews();
          if(typeof window.refreshRealtimeOrderPanel === 'function') window.refreshRealtimeOrderPanel();
        }catch(err){
          alert('拒絕失敗：' + err.message);
          rejectBtn.disabled = false;
          rejectBtn.textContent = '拒絕訂單';
        }
      };
    }
  }
}


function startAlarm(orderId){
  if(activeAlarmInterval){
    activeAlarmOrderId = orderId;
    return;
  }
  activeAlarmOrderId = orderId;

  showOnlineOrderOverlay(orderId);

  setTimeout(()=>{
    if(!activeAlarmOrderId) return;
    playOnce();
    activeAlarmInterval = setInterval(()=>{
      const overlay = document.getElementById('onlineOrderOverlay');
      if(!overlay || overlay.style.display === 'none'){
        return;
      }
      playOnce();
    }, 3000);
  }, 1000);

  activeAlarmTimeout = setTimeout(async ()=>{
    const autoOrderId = activeAlarmOrderId;
    stopAlarm();
    if(!autoOrderId) return;
    try{
      const result = await confirmOnlineOrder(autoOrderId, 30, '系統自動接單，預計準備時間 30 分鐘');
      if(result){
                const posOrder = buildRealtimeOrderForPOS(result);
        try {
          const cust = await import('./customer-service.js');
          const used = await cust.deductPointsOnConfirm(posOrder);
          if(used > 0) posOrder.total = Math.max(0, Number(posOrder.subtotal || 0) - used);
        } catch (e) { console.warn('接單預扣點數失敗：', e); }
        if(!Array.isArray(state.orders)) state.orders = [];
        if(!state.orders.some(x => x.id === posOrder.id)){state.orders.unshift(posOrder);}

        persistAll();

        try {
          const cust = await import('./customer-service.js');
          cust.upsertCustomerFromOrder(posOrder);
          cust.syncCustomerToFirebase(posOrder);
        } catch (e) { console.warn('顧客主檔更新失敗：', e); }


        try{
          const { printKitchenCopies } = await import('./print-service.js');
          const cfg2 = ensureRealtimeConfig();
          // 線上訂單=待付款：接單時只印廚房單（顧客單於之後 POS 結帳時才印）
          if(cfg2.autoPrintKitchenOnConfirm) printKitchenCopies(posOrder);
        }catch(pe){ console.error('自動接單列印失敗：', pe); }
      }
      if(typeof window.refreshAllViews === 'function') window.refreshAllViews();
      if(typeof window.refreshRealtimeOrderPanel === 'function') window.refreshRealtimeOrderPanel();
    }catch(err){ console.error('自動接單失敗：', err); }
  }, 60000);
}

function stopAlarm(){
  if(activeAlarmInterval){ clearInterval(activeAlarmInterval); activeAlarmInterval = null; }
  if(activeAlarmTimeout){ clearTimeout(activeAlarmTimeout); activeAlarmTimeout = null; }
  activeAlarmOrderId = null;
  const overlay = document.getElementById('onlineOrderOverlay');
  if(overlay) overlay.style.display = 'none';
}

function beep(){
  const cfg = ensureRealtimeConfig();
  if(!cfg.incomingSoundEnabled) return;
  playOnce();
}

// ============================================================
// 認證
// ============================================================
export async function signInPOSWithGoogle(){
  await loadFirebaseModules();
  const result = await authApi.signInWithPopup(authInstance, googleProvider);
  return result.user;
}
// ▼▼▼ 新增：email + 密碼登入（取代 Google，WebView 相容）▼▼▼
export async function signInPOSWithEmail(email, password){
  await loadFirebaseModules();
  const mail = String(email || '').trim();
  const pass = String(password || '');
  if(!mail || !pass) throw new Error('請輸入 email 與密碼');
  const result = await authApi.signInWithEmailAndPassword(authInstance, mail, pass);
  return result.user;
}
// ▲▲▲ 新增結束 ▲▲▲
export async function signOutPOSGoogle(){
  await loadFirebaseModules();
  await authApi.signOut(authInstance);
  state.onlineIncomingOrders = [];
  updateSyncStatus('POS Google 已登出');
}

export async function signInCustomerAnonymously(){
  await loadFirebaseModules();
  if(authInstance.currentUser) return authInstance.currentUser;
  const result = await authApi.signInAnonymously(authInstance);
  return result.user;
}

export function getRealtimeAuthUser(){
  return (authInstance && authInstance.currentUser) || null;
}

export async function waitForAuthReady(){
  await loadFirebaseModules();
  return await new Promise(resolve => {
    const unsub = authApi.onAuthStateChanged(authInstance, user => {
      unsub();
      resolve(user || null);
    });
  });
}

export async function verifyPOSAccess(){
  await loadFirebaseModules();
  const user = authInstance.currentUser || await waitForAuthReady();
  if(!user) throw new Error('請先使用 POS Google 登入');

  const staffRef = await getRef(`staff/${user.uid}`);
  const snapshot = await dbApi.get(staffRef);
  const staffRow = snapshot.val() || null;
  const role = String(staffRow?.role || '').trim();
  if(role !== 'staff' && role !== 'admin'){
    throw new Error(`Google 已登入，但 Firebase 沒有 POS 權限。請到 Realtime Database 手動建立：staff/${user.uid}/role = "admin"（或 staff），並加入 email 欄位。`);
  }
  return {
    uid: user.uid,
    email: user.email || staffRow?.email || '',
    role
  };
}

// ============================================================
// 訂單操作（多店分流：路徑為 onlineOrders/{storeCode}/{orderId}）
// ============================================================

/**
 * 顧客送單。storeCode 必填（由顧客端從 URL 取得）。
 */
export async function pushOnlineOrder(order, storeCode){
  const cfg = ensureRealtimeConfig();
  if(!cfg.enabled) throw new Error('即時接單尚未啟用');
  const code = validateStoreCode(storeCode);

  const user = await signInCustomerAnonymously();
  const rootRef = await getRef(`onlineOrders/${code}`);
  const newRef = dbApi.push(rootRef);

  let customerLookupKey = '';
  try {
    const cust = await import('./customer-service.js');
    customerLookupKey = await cust.buildLookupKeyForOrder(order);
  } catch (e) {
    console.warn('buildLookupKeyForOrder failed:', e);
  }

    const nowIso = new Date().toISOString();
  await dbApi.set(newRef, Object.assign({}, order, {
    storeCode: code,
    customerUid: user.uid,
    customerLookupKey,
    status: 'pending_confirm',
    createdAt: nowIso,
    updatedAt: nowIso,
    prepTimeMinutes: null,
    estimatedReadyAt: null,
    replyMessage: ''
  }));

  // 加寫顧客反查表 customerOrderLookup/{code}/{lookupKey}/{orderId}
  // 顧客查單只讀自己 lookupKey 底下這批，不必讀整店 onlineOrders（符合 rules）
  if(customerLookupKey){
    try{
      const lookupRef = await getRef(`customerOrderLookup/${code}/${customerLookupKey}/${newRef.key}`);
      await dbApi.set(lookupRef, {
        id: newRef.key,
        orderNo: order.orderNo || ('ON' + Date.now()),
        createdAt: nowIso,
        updatedAt: nowIso,
        status: 'pending_confirm',
        total: Number(order.total || 0),
        customerUid: user.uid,
        items: Array.isArray(order.items) ? order.items : []
      });
    }catch(e){
      console.warn('寫 customerOrderLookup 失敗（不影響下單）：', e && e.message);
    }
  }

  cfg.lastOrderAt = new Date().toISOString();

  cfg.lastSyncStatus = `顧客訂單已送出（${code}）`;
  persistAll();
  return newRef.key;
}

/**
 * 顧客監聽自己訂單狀態。storeCode 必填。
 */
export async function watchCustomerOrder(orderId, onChange, storeCode){
  await loadFirebaseModules();
  const code = validateStoreCode(storeCode);
  const ref = await getRef(`onlineOrders/${code}/${orderId}`);
  const callback = snapshot => {
    const val = snapshot.val();
    if(val) onChange(val);
  };
  dbApi.onValue(ref, callback);
  return ()=> dbApi.off(ref, 'value', callback);
}

/**
 * POS 啟動監聽自己店的進單。storeCode 由本機 state.settings.dashboard.storeId 取得。
 */
export async function startPOSRealtimeListener(onRefresh){
  const cfg = ensureRealtimeConfig();
  if(!cfg.enabled) return;
  await loadFirebaseModules();

  const user = authInstance.currentUser || await waitForAuthReady();
  if(!user){
    updateSyncStatus('POS 尚未登入 Google');
    return;
  }

  await verifyPOSAccess();

  let code;
  try{
    code = getStoreCode();
  }catch(err){
    updateSyncStatus(err.message);
    return;
  }

  const ref = await getRef(`onlineOrders/${code}`);
  if(posListenerRef && posListenerCallback){
    dbApi.off(posListenerRef, 'value', posListenerCallback);
  }

  let seen = new Set(JSON.parse(sessionStorage.getItem('pos_seen_online_orders') || '[]'));

  posListenerRef = ref;
  posListenerCallback = snapshot => {
    const value = snapshot.val() || {};
    const incoming = Object.entries(value)
      .map(([id, row]) => ({ id, ...row }))
      .sort((a,b)=> new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    state.onlineIncomingOrders = incoming;

        // ===== 本機清空後：自動抓回「本班、已接單、未結帳」的線上單 =====
    if(!Array.isArray(state.orders)) state.orders = [];
    const _sess = getCurrentSession();
    const _sessStart = _sess ? new Date(_sess.startedAt || 0).getTime() : 0;
    incoming.forEach(row => {
      if(!_sess) return;                              // 沒開班就不抓
      if(row.status !== 'confirmed') return;          // 只抓已接單未結帳
      if(row.posVoided === true) return;              // 已作廢的不抓回
      const acceptedAt = new Date(row.updatedAt || row.createdAt || 0).getTime();
      if(acceptedAt < _sessStart) return;             // 開班之前接的舊單不抓
      const localId = 'online_' + row.id;
      if(state.orders.some(o => o && o.id === localId)) return;
      const rebuilt = buildRealtimeOrderForPOS(row);
      rebuilt.sessionId = _sess.id;                   // 明確歸到本班
      state.orders.unshift(rebuilt);
    });
    // ===== 抓回結束 =====




    let hasNewOrder = false;
    incoming.forEach(order => {
      if(order.status === 'pending_confirm' && !seen.has(order.id)){
        seen.add(order.id);
        cfg.lastOrderAt = new Date().toISOString();
        cfg.lastSyncStatus = `收到新訂單：${order.customerName || order.orderNo || order.id}`;
        sessionStorage.setItem('pos_seen_online_orders', JSON.stringify([...seen]));
        hasNewOrder = true;
      }
    });

    if(hasNewOrder && !activeAlarmInterval){
      const latestPending = incoming.find(o => o.status === 'pending_confirm');
      if(latestPending) startAlarm(latestPending.id);
    }

    if(!incoming.some(order => order.status === 'pending_confirm')){
      cfg.lastSyncStatus = `即時接單監聽中（${code}）`;
      stopAlarm();
    }

    persistAll();
    if(typeof onRefresh === 'function') onRefresh();
    if(typeof window.refreshRealtimeOrderPanel === 'function') window.refreshRealtimeOrderPanel();
  };

  dbApi.onValue(ref, posListenerCallback, (error)=>{
    state.onlineIncomingOrders = [];
    cfg.lastSyncStatus = error?.code === 'PERMISSION_DENIED'
      ? '沒有 Firebase staff 權限，請建立 staff/你的uid/role'
      : `即時接單監聽失敗：${error?.message || '未知錯誤'}`;
    persistAll();
    if(typeof onRefresh === 'function') onRefresh();
    if(typeof window.refreshRealtimeOrderPanel === 'function') window.refreshRealtimeOrderPanel();
  });

  cfg.lastSyncStatus = `即時接單監聽中（${code}）`;
  persistAll();
  if(typeof onRefresh === 'function') onRefresh();
  if(typeof window.refreshRealtimeOrderPanel === 'function') window.refreshRealtimeOrderPanel();
}

/**
 * POS 確認訂單。storeCode 由本機 state 取得。
 */
export async function confirmOnlineOrder(orderId, prepTimeMinutes = 0, replyMessage = ''){
  const code = getStoreCode();
  const ref = await getRef(`onlineOrders/${code}/${orderId}`);
  const snapshot = await dbApi.get(ref);
  const order = snapshot.val();
  if(!order) throw new Error('找不到訂單');

  const safePrepMinutes = Math.max(0, Number(prepTimeMinutes || 0));
  const estimatedReadyAt = safePrepMinutes > 0
    ? new Date(Date.now() + safePrepMinutes * 60 * 1000).toISOString()
    : null;
  const safeReplyMessage = String(replyMessage || '').trim().slice(0, 120);

  // v1 每日限量：確認接單才扣庫存（顧客送單、POS 還沒確認時不扣；拒絕不扣）。
  // 先檢查＋先扣，剩餘不足就 throw、訂單維持待確認；Firebase 更新失敗時把扣掉的份數回補。
  // 注意：預約單目前按「確認當日」扣，不按預約取餐日扣（v1 限制）。
  const _bd = getCurrentBusinessDay(state.settings && state.settings.businessHours ? state.settings.businessHours : {});
  const _items = (order.items || [])
    .filter(it => it && it.productId && Number(it.qty) > 0)
    .map(it => ({ productId: it.productId, qty: Number(it.qty) }));
  let _consumed = [];
  try{
    _consumed = consumeDailyStock(state.products, _items, _bd);
  }catch(e){
    throw new Error(e && e.message ? e.message : '今日限量不足，無法確認接單');
  }
  try{
    await dbApi.update(ref, {
      status: 'confirmed',
      prepTimeMinutes: safePrepMinutes || null,
      estimatedReadyAt: estimatedReadyAt || null,
      replyMessage: safeReplyMessage || null,
      updatedAt: new Date().toISOString()
    });
  }catch(e){
    // 回補：Firebase 沒更新成功，本地剛扣的份數要還回去
    _consumed.forEach(c => {
      const p = (state.products || []).find(x => x && x.id === c.productId);
      if(p) p.dailySold = Math.max(0, Math.floor(Number(p.dailySold || 0)) - Number(c.qty || 0));
    });
    persistAll();
    throw e;
  }

  const cfg = ensureRealtimeConfig();
  cfg.lastConfirmedAt = new Date().toISOString();
  cfg.lastSyncStatus = `已確認訂單：${order.customerName || order.orderNo || orderId}`;
  persistAll();
  return {
    id: orderId,
    ...order,
    status: 'confirmed',
    prepTimeMinutes: safePrepMinutes,
    estimatedReadyAt,
    replyMessage: safeReplyMessage
  };
}

/**
 * POS 拒絕訂單。
 */
export async function rejectOnlineOrder(orderId, replyMessage = ''){
  const code = getStoreCode();
  const ref = await getRef(`onlineOrders/${code}/${orderId}`);
  const safeReplyMessage = String(replyMessage || '').trim().slice(0, 120);
  await dbApi.update(ref, {
    status: 'rejected',
    replyMessage: safeReplyMessage || '店家目前無法接單，請稍後再試。',
    updatedAt: new Date().toISOString()
  });
  const cfg = ensureRealtimeConfig();
  cfg.lastSyncStatus = `已拒絕訂單：${orderId}`;
  persistAll();
}

export function buildRealtimeOrderForPOS(remote){
  const items = Array.isArray(remote.items) ? remote.items : [];
  const subtotal = items.reduce((s, x) => s + ((Number(x.basePrice || 0) + Number(x.extraPrice || 0)) * Number(x.qty || 0)), 0);
    // ===== 套用線上訂單帶來的優惠碼／折扣 =====
  // 顧客送單時 payload 已寫入 discount / couponCode / couponMessage
  // 折扣不可超過小計、不可為負
        // v20260603-v2：手動優惠碼直接折現金（total 要扣 discount）；
    // 折抵點數於接單 deductPointsOnConfirm 時再從 total 減。
  const remoteDiscount = Math.max(0, Number(remote.discount || 0));
  const remoteCouponCode = String(remote.couponCode || '').toUpperCase();
  const payCashDiscount = Math.max(0, Number(remote.payCashDiscount || 0));
  const remoteCouponMessage = String(remote.couponMessage || '');
  const grandTotal = Math.max(0, subtotal - remoteDiscount - payCashDiscount);




  return {
    id: 'online_' + remote.id,
    orderNo: remote.orderNo || ('ON' + Date.now()),
    createdAt: remote.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'pending',
    paymentMethod: '待付款',
    orderType: remote.orderType || '線上點餐',
    tableNo: `${remote.customerName || ''}${remote.customerPhone ? ' / ' + remote.customerPhone : ''}`,
    customerName: remote.customerName || '',
    customerPhone: remote.customerPhone || '',
    customerNote: remote.customerNote || '',
    customerLookupKey: remote.customerLookupKey || '',
    storeCode: remote.storeCode || '',
    prepTimeMinutes: Number(remote.prepTimeMinutes || 0),
    estimatedReadyAt: remote.estimatedReadyAt || '',
    reservationAt: remote.reservationAt || '',
    reservationReminded: remote.reservationReminded === true,
    merchantReplyMessage: remote.replyMessage || '',
    // 折扣欄位：用顧客端套用的優惠碼結果，而不是寫死 0
    discountType: 'amount',
    discountValue: remoteDiscount,
    discountAmount: remoteDiscount + payCashDiscount,
    couponCode: remoteCouponCode,
    couponMessage: remoteCouponMessage,
    pointsRequested: Math.max(0, Math.round(Number(remote.pointsRequested || 0))),
    payMethod: (remote.payMethod === '現金' || remote.payMethod === '電子支付') ? remote.payMethod : '',
    pointsEarnReward: 0,
    pointsUsed: 0,
    pointsEarned: 0,
    pointsSettled: false,

    sessionId: getCurrentSession()?.id || null,

    subtotal,
    total: grandTotal,
    items
  };
}
// ============================================================
// 各店獨立營業時間（路徑 storeHours/{storeCode}，與共用菜單分開）
// ============================================================
/**
 * 上傳「本店」營業時間到 storeHours/{storeCode}。
 * 不受「只有主機能傳菜單」限制，每台 POS 都能傳自己店的營業時間。
 */
export async function syncStoreHoursToFirebase(){
  await loadFirebaseModules();
  const user = authInstance.currentUser || await waitForAuthReady();
  if(!user) throw new Error('請先使用 POS Google 登入');
  await verifyPOSAccess();

  const code = getStoreCode();
  const hours = (state.settings && state.settings.businessHours) || {};
  const ref = await getRef('storeHours/' + code);
  await dbApi.set(ref, {
    businessHours: hours,
    updatedAt: new Date().toISOString()
  });

  const cfg = ensureRealtimeConfig();
  cfg.lastSyncStatus = `營業時間已上傳（${code}）`;
  persistAll();
}

/**
 * 讀取指定店的營業時間。
 * 顧客端傳入 URL 的 storeCode；POS 端不傳則用本機 getStoreCode()。
 */
export async function fetchStoreHoursFromFirebase(storeCode){
  await loadFirebaseModules();
  const code = storeCode ? validateStoreCode(storeCode) : getStoreCode();
  const ref = await getRef('storeHours/' + code);
  const snapshot = await dbApi.get(ref);
  const data = snapshot.val();
  if(data && data.businessHours && typeof data.businessHours === 'object'){
    if(!state.settings) state.settings = {};
    state.settings.businessHours = data.businessHours;
    persistAll();
  }
  return data;
}



// ── v1 每日限量：菜單合併／上傳共用 ──
// 合併時本機今日已售不被雲端／範本覆蓋：取兩邊「今日」已售較大者，
// 避免另一台 POS 已賣掉的份數被舊數字蓋回去；限量以本機設定為準，本機沒有才用雲端。
function mergeDailyFields(localProd, cloudProd, bd){
  const lp = localProd || null;
  const cp = cloudProd || {};
  const limit = lp ? parseDailyLimit(lp.dailyLimit) : parseDailyLimit(cp.dailyLimit);
  const sold = Math.max(lp ? getDailySoldToday(lp, bd) : 0, getDailySoldToday(cp, bd));
  return { dailyLimit: limit, dailySold: sold, dailySoldDate: sold > 0 ? bd : '' };
}
function dailyFieldsForUpload(p){
  return {
    dailyLimit: parseDailyLimit(p ? p.dailyLimit : null),
    dailySold: Math.max(0, Math.floor(Number(p && p.dailySold) || 0)),
    dailySoldDate: p && typeof p.dailySoldDate === 'string' ? p.dailySoldDate : ''
  };
}

// ============================================================
// 菜單同步（維持用 projectId，所有店共用）
// ============================================================
export async function syncMenuToFirebase(){
  await loadFirebaseModules();
  const cfg = ensureRealtimeConfig();

  if(cfg.deviceRole !== 'master'){
    throw new Error('此裝置設定為「從機」，無上傳菜單權限。請改為主機角色或改按「讀取雲端菜單」。');
  }

  const user = authInstance.currentUser || await waitForAuthReady();
  if(!user) throw new Error('請先使用 POS Google 登入');
  await verifyPOSAccess();

  const menuKey = getStoreCode();
  const menuData = {
    categories: state.categories || [],
    products: (state.products || []).filter(function(p){ return p.onlineVisible !== false; }).map(function(p){
  return {
    id: p.id,
    sku: p.sku || '',
    name: p.name,
    price: p.price,
    category: p.category,
    image: p.image || '',
    description: p.description || '',
    modules: p.modules || [], 
    sortOrder: p.sortOrder || 0,
    sizes: Array.isArray(p.sizes) ? p.sizes.map(s => ({ name: String(s.name||'').trim(), price: Number(s.price||0) })) : [],
    enabled: p.enabled !== false, 
    soldOut: p.soldOut === true,
    ...dailyFieldsForUpload(p)

  };
}),
    modules: state.modules || [],
    updatedAt: new Date().toISOString()
  };

  const menuRef = await getRef('menu/' + menuKey);

  await dbApi.set(menuRef, menuData);
  cfg.lastSyncStatus = '菜單同步成功';
  cfg.lastSyncTime = new Date().toISOString();
  persistAll();
}


export async function fetchMenuFromFirebase(storeCode){
  await loadFirebaseModules();
  const cfg = ensureRealtimeConfig();
  const code = storeCode ? validateStoreCode(storeCode) : getStoreCode();
  const menuRef = await getRef('menu/' + code);
  const snapshot = await dbApi.get(menuRef);
  const data = snapshot.val();
  if(!data) throw new Error('雲端尚無菜單資料，請先在 POS 同步菜單到雲端');
  if(data.products && Array.isArray(data.products)){
    state.products = data.products;
  }
  if(data.modules && Array.isArray(data.modules)){
    state.modules = data.modules;
  }
  if(data.categories && Array.isArray(data.categories)){
    state.categories = data.categories;
  }
  return data;
}
// ============================================================
// 即時接單：讀「總部範本菜單」menu/store001（寫死，例外路徑）
// 只更新品項名稱/價格/模組等基本資訊；上下架 enabled、售完 soldOut 一律保留本機，不被範本覆蓋。
// 註：跨店路徑原則上用 storeId，但「總部統一範本」是刻意的例外，請勿改回 getStoreCode()。
// ============================================================
const HQ_TEMPLATE_STORE = 'store001';
export async function fetchTemplateMenuFromHQ(){
  await loadFirebaseModules();
  const menuRef = await getRef('menu/' + HQ_TEMPLATE_STORE);
  const snapshot = await dbApi.get(menuRef);
  const data = snapshot.val();
  if(!data) throw new Error('雲端尚無總部範本菜單（menu/' + HQ_TEMPLATE_STORE + '）');

  let cloudCount = 0;
  let localKeptCount = 0;

  // 分類：以範本為主，本地獨有的補在後面
  if(Array.isArray(data.categories)){
    const localCats = state.categories || [];
    const merged = [...data.categories];
    localCats.forEach(c => { if(!merged.includes(c)) merged.push(c); });
    if(!merged.includes('未分類')) merged.unshift('未分類');
    state.categories = merged;
  }

  // 模組：以範本為主，本地獨有的保留
  if(Array.isArray(data.modules)){
    const localMods = state.modules || [];
    const merged = [];
    const usedIds = new Set();
    data.modules.forEach(m => { if(m && m.id){ merged.push(m); usedIds.add(m.id); }});
    localMods.forEach(m => { if(m && m.id && !usedIds.has(m.id)){ merged.push(m); localKeptCount++; }});
    state.modules = merged;
  }

  // 商品：更新品項基本資訊，但 enabled / soldOut 一律保留本機
  if(Array.isArray(data.products)){
    const localProds = state.products || [];
    const localMap = {};
    localProds.forEach(p => { if(p && p.id) localMap[p.id] = p; });
    const merged = [];
    const usedIds = new Set();
    const _bd = getCurrentBusinessDay(state.settings && state.settings.businessHours ? state.settings.businessHours : {});
    data.products.forEach(cp => {
      if(!cp || !cp.id) return;
      const lp = localMap[cp.id];
      // 關鍵：上下架 / 售完 一律用本機值（本機沒有這筆才用範本預設）
      const enabled = lp ? (lp.enabled !== false) : (cp.enabled !== false);
      const soldOut = lp ? (lp.soldOut === true) : (cp.soldOut === true);
      // v1 每日限量：今日已售不被範本覆蓋（見 mergeDailyFields）
      const _daily = mergeDailyFields(lp, cp, _bd);
      merged.push({
        id: cp.id,
        sku: cp.sku || '',
        name: cp.name || '',
        price: Number(cp.price || 0),
        category: cp.category || '未分類',
        image: cp.image || '',
        description: cp.description || '',
        modules: Array.isArray(cp.modules) ? cp.modules : [],
        sortOrder: Number(cp.sortOrder || 0),
        sizes: Array.isArray(cp.sizes) ? cp.sizes : (lp && Array.isArray(lp.sizes) ? lp.sizes : []),
        enabled,
        soldOut,
        ..._daily
      });
      usedIds.add(cp.id);
      cloudCount++;
    });
    // 本機獨有、範本沒有的商品：整筆保留
    localProds.forEach(p => { if(p && p.id && !usedIds.has(p.id)){ merged.push(p); localKeptCount++; }});
    state.products = merged;
  }

  const cfg = ensureRealtimeConfig();
  cfg.lastSyncStatus = `已讀取總部範本菜單：雲端 ${cloudCount} / 本地保留 ${localKeptCount}（上下架維持本機）`;
  cfg.lastSyncTime = new Date().toISOString();
  persistAll();
  return { cloudCount, localKeptCount };
}


export async function fetchAndMergeMenuFromFirebase(storeCode){

  await loadFirebaseModules();
  const cfg = ensureRealtimeConfig();
  const menuKey = storeCode ? validateStoreCode(storeCode) : getStoreCode();
  const menuRef = await getRef('menu/' + menuKey);
  const snapshot = await dbApi.get(menuRef);
  const data = snapshot.val();
  if(!data) throw new Error('雲端尚無菜單資料，請先在主機按「上傳菜單」');

  let cloudCount = 0;
  let localKeptCount = 0;

  if(Array.isArray(data.categories)){
    const localCats = state.categories || [];
    const merged = [...data.categories];
    localCats.forEach(c => { if(!merged.includes(c)) merged.push(c); });
    if(!merged.includes('未分類')) merged.unshift('未分類');
    state.categories = merged;
  }

  if(Array.isArray(data.modules)){
    const localMods = state.modules || [];
    const merged = [];
    const usedIds = new Set();
    data.modules.forEach(m => { if(m && m.id){ merged.push(m); usedIds.add(m.id); }});
    localMods.forEach(m => { if(m && m.id && !usedIds.has(m.id)){ merged.push(m); localKeptCount++; }});
    state.modules = merged;
  }

  if(Array.isArray(data.products)){
    const localProds = state.products || [];
    const localMap = {};
    localProds.forEach(p => { if(p && p.id) localMap[p.id] = p; });
    const merged = [];
    const usedIds = new Set();
        const _bd = getCurrentBusinessDay(state.settings && state.settings.businessHours ? state.settings.businessHours : {});
        data.products.forEach(cp => {
      if(!cp || !cp.id) return;
      const lp = localMap[cp.id];
      // 菜單管理讀取：上下架 / 售完 一律以雲端（自己 storeId 上次上傳）為準
      const enabled = (cp.enabled !== false);
      const soldOut = (cp.soldOut === true);
      // v1 每日限量：今日已售不被雲端舊數字蓋回去（見 mergeDailyFields）
      const _daily = mergeDailyFields(lp, cp, _bd);
      merged.push({
        id: cp.id,
        sku: cp.sku || '', 
        name: cp.name || '',
        price: Number(cp.price || 0),
        category: cp.category || '未分類',
        image: cp.image || '',
        description: cp.description || '',
        modules: Array.isArray(cp.modules) ? cp.modules : [],
        sortOrder: Number(cp.sortOrder || 0),
        enabled,
        sizes: Array.isArray(cp.sizes) ? cp.sizes : (lp && Array.isArray(lp.sizes) ? lp.sizes : []),
        soldOut,
        ..._daily
      });
      usedIds.add(cp.id);
      cloudCount++;

    });
    localProds.forEach(p => { if(p && p.id && !usedIds.has(p.id)){ merged.push(p); localKeptCount++; }});
    state.products = merged;
  }

  cfg.lastSyncStatus = `讀取成功：雲端 ${cloudCount} / 本地獨有保留 ${localKeptCount}`;
  cfg.lastSyncTime = new Date().toISOString();
  persistAll();
  return { cloudCount, localKeptCount };
}

let menuWatchUnsub = null;
let menuPollTimer = null;
export async function startMenuAutoWatch(callback, storeCode){
  await loadFirebaseModules();
  const cfg = ensureRealtimeConfig();
  const menuKey = storeCode ? validateStoreCode(storeCode) : getStoreCode();
  const menuRef = await getRef('menu/' + menuKey);

  if(menuWatchUnsub){ try{ menuWatchUnsub(); }catch(e){} menuWatchUnsub = null; }
  if(menuPollTimer){ clearInterval(menuPollTimer); menuPollTimer = null; }

  const handler = (snapshot) => {
    const data = snapshot.val();
    if(!data) return;
    try {
      applyCloudMenu(data);
if(typeof callback === 'function') callback();
    } catch(e){ console.warn('menu watch handler failed:', e); }
  };
  dbApi.onValue(menuRef, handler);
  menuWatchUnsub = ()=> dbApi.off(menuRef, 'value', handler);

  menuPollTimer = setInterval(async ()=>{
    try{
      const snap = await dbApi.get(menuRef);
      const data = snap.val();
      if(data){ applyCloudMenu(data); if(typeof callback === 'function') callback();
 }
    }catch(e){ /* 靜默 */ }
  }, 30000);
}

function applyCloudMenu(data){
  if(Array.isArray(data.categories)){
    const localCats = state.categories || [];
    const merged = [...data.categories];
    localCats.forEach(c => { if(!merged.includes(c)) merged.push(c); });
    if(!merged.includes('未分類')) merged.unshift('未分類');
    state.categories = merged;
  }
  if(Array.isArray(data.modules)){
    const localMods = state.modules || [];
    const merged = [];
    const usedIds = new Set();
    data.modules.forEach(m => { if(m && m.id){ merged.push(m); usedIds.add(m.id); }});
    localMods.forEach(m => { if(m && m.id && !usedIds.has(m.id)) merged.push(m); });
    state.modules = merged;
  }
  if(Array.isArray(data.products)){
    const localProds = state.products || [];
    const localMap = {};
    localProds.forEach(p => { if(p && p.id) localMap[p.id] = p; });
    const merged = [];
    const usedIds = new Set();
    data.products.forEach(cp => {
      if(!cp || !cp.id) return;
      const lp = localMap[cp.id];
      const enabled = lp ? (lp.enabled !== false) : (cp.enabled !== false);
      const soldOut = lp ? (lp.soldOut === true) : (cp.soldOut === true);
      // v1 每日限量：今日已售不被雲端舊數字蓋回去（見 mergeDailyFields）
      const _bd = getCurrentBusinessDay(state.settings && state.settings.businessHours ? state.settings.businessHours : {});
      const _daily = mergeDailyFields(lp, cp, _bd);
      merged.push({
        id: cp.id, sku: cp.sku || '', name: cp.name || '', price: Number(cp.price || 0),
        category: cp.category || '未分類', image: cp.image || '',
        description: cp.description || '',
        modules: Array.isArray(cp.modules) ? cp.modules : [],
        sizes: Array.isArray(cp.sizes) ? cp.sizes : (lp && Array.isArray(lp.sizes) ? lp.sizes : []),
        sortOrder: Number(cp.sortOrder || 0), enabled, soldOut, ..._daily

      });
      usedIds.add(cp.id);
    });
    localProds.forEach(p => { if(p && p.id && !usedIds.has(p.id)) merged.push(p); });
    state.products = merged;
  }
  persistAll();
}

export function stopMenuAutoWatch(){
  if(menuWatchUnsub){ try{ menuWatchUnsub(); }catch(e){} menuWatchUnsub = null; }
  if(menuPollTimer){ clearInterval(menuPollTimer); menuPollTimer = null; }
}

export async function watchMenuFromFirebase(callback){
  await loadFirebaseModules();
  const cfg = ensureRealtimeConfig();
  const menuKey = getStoreCode();
  const menuRef = await getRef('menu/' + menuKey);
  dbApi.onValue(menuRef, (snapshot) => {
    const data = snapshot.val();
    if(!data) return;
    applyCloudMenu(data);
    if(callback) callback(data);

  });
}


// ============================================================
// 預約 30 分鐘前提醒
// ============================================================
let reservationReminderInterval = null;

function showReservationReminderOverlay(order){
  const overlay = document.getElementById('reservationReminderOverlay');
  if(!overlay) return;

  document.getElementById('reminderOrderNo').textContent = order.orderNo || order.id;
  document.getElementById('reminderTotal').textContent = `$${order.total || order.subtotal || 0}`;
  const resvText = order.reservationAt ? fmtLocalDateTime(order.reservationAt) : '';
  document.getElementById('reminderMeta').textContent =
    `📅 預約取餐：${resvText} · ${order.orderType || ''}`;
  document.getElementById('reminderCustomer').textContent =
    `${order.customerName || ''} / ${order.customerPhone || ''}`;
  const itemsEl = document.getElementById('reminderItems');
  if(Array.isArray(order.items)){
    itemsEl.innerHTML = order.items.map(it =>
      `<div style="padding:3px 0;">${it.name} x ${it.qty}</div>`
    ).join('');
  } else {
    itemsEl.innerHTML = '';
  }

  overlay.style.display = 'flex';
  try{ playOnce(); }catch(e){}

  const startBtn = document.getElementById('reminderStartBtn');
  const laterBtn = document.getElementById('reminderLaterBtn');

  startBtn.onclick = async ()=>{
    startBtn.disabled = true;
    startBtn.textContent = '處理中...';
    try{
      const { printOrderReceipt, printKitchenCopies } = await import('./print-service.js');
      try{ printKitchenCopies(order); }catch(e){ console.error('列印廚房單失敗：', e); }
      try{ printOrderReceipt(order, 'customer'); }catch(e){ console.error('列印顧客單失敗：', e); }
      order.reservationReminded = true;
      persistAll();
      overlay.style.display = 'none';
      if(typeof window.refreshAllViews === 'function') window.refreshAllViews();
    }catch(err){
      alert('列印失敗：' + err.message);
    }finally{
      startBtn.disabled = false;
      startBtn.textContent = '🔔 開始備餐並列印廚房單';
    }
  };

  laterBtn.onclick = ()=>{
    order.reservationReminded = true;
    persistAll();
    overlay.style.display = 'none';
  };
}

function checkReservationReminders(){
  if(!Array.isArray(state.orders)) return;
  const now = Date.now();
  const overlay = document.getElementById('reservationReminderOverlay');
  if(overlay && overlay.style.display === 'flex') return;

  for(const o of state.orders){
    if(!o || !o.reservationAt) continue;
    if(o.reservationReminded === true) continue;
    if(o.status === 'completed' || o.status === 'rejected' || o.status === 'cancelled') continue;
    const resvMs = new Date(o.reservationAt).getTime();
    if(isNaN(resvMs)) continue;
    const diff = resvMs - now;
    if(diff > 0 && diff <= 30 * 60 * 1000){
      showReservationReminderOverlay(o);
      break;
    }
  }
}

export function startReservationReminderLoop(){
  if(reservationReminderInterval) return;
  try{ checkReservationReminders(); }catch(e){ console.error(e); }
  reservationReminderInterval = setInterval(()=>{
    try{ checkReservationReminders(); }catch(e){ console.error('reservation reminder check failed:', e); }
  }, 60000);
}

export function stopReservationReminderLoop(){
  if(reservationReminderInterval){
    clearInterval(reservationReminderInterval);
    reservationReminderInterval = null;
  }
}
// ============================================================
// 菜單發布（純以店鋪代碼 storeCode 做區隔）
// ============================================================
export async function publishMenuToFirebase(){
  // 1. 取得 POS 設定中填寫的店鋪代碼（例如：STORE001）
  const storeCode = getStoreCode();

  // 2. 指定寫入 Firebase 的完整路徑為 menu/STORE001
  const menuRef = await getRef(`menu/${storeCode}`);

  // 3. 整理商品資料（確保 sizes 規格/份量完整匯出）
  const cleanProducts = (state.products || []).map(p => ({
    id: p.id,
    sku: p.sku || '',
    name: p.name || '',
    price: Number(p.price || 0),
    category: p.category || '未分類',
    image: p.image || '',
    enabled: p.enabled !== false,
    soldOut: p.soldOut === true,
    ...dailyFieldsForUpload(p),
    sortOrder: Number(p.sortOrder || 0),
    sizes: Array.isArray(p.sizes) ? p.sizes.map(s => ({
      name: String(s.name || '').trim(),
      price: Number(s.price || 0)
    })) : [],
    modules: p.modules || []
  }));

  // 4. 將資料寫入該店鋪代碼目錄下
  await dbApi.set(menuRef, {
    storeCode: storeCode,
    categories: state.categories || [],
    modules: state.modules || [],
    products: cleanProducts,
    storeInfo: state.settings?.store || {},
    updatedAt: new Date().toISOString()
  });

  updateSyncStatus(`線上菜單已成功同步至店鋪：${storeCode}`);
}
