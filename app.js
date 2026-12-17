/* コーヒー抽出記録アプリ  (仕様書 v0.2 準拠)
 * - データ: IndexedDB (beans / recipes / brews / meta)
 * - バックアップ: JSON書き出し・読み込み
 * - 依存ライブラリなし
 */
'use strict';

const APP_VERSION = '1.6.0';
/** EXT/TDS 欄の値（末尾の % は無視。「%」だけは誤り） */
function pctField(v) { v = String(v ?? '').trim(); return /^[%％]$/.test(v) ? NaN : numOrNull(v.replace(/[%％]$/, '').trim()); }
/** 試作版（…/trial/ に置いたもの）は本番とデータを分ける */
const IS_TRIAL = /\/trial\//.test(location.pathname);
const EXPORT_FORMAT = 'coffee-brew-log';
const SCHEMA_VERSION = 6; // v1.6.0: 記録に bypassAmount（加水）。書き出しに totalAmount（総コーヒー量）。 v1.5.0: レシピに grinder（グラインダー）。 v1.3.0: 豆に producer / farm、品種は varieties[]（複数）、記録に extractionYieldPct / tdsPct。 v1.2.0: 器具の写真 devices[] を追加。 v1.1.0: 豆に processor / altitudeM / process / variety / colorHex を追加。器具は自由入力
const DEVICES = ['V60', 'V60 Neo Switch', 'AeroPress'];
const DEVICE_LABEL = { 'V60': 'V60', 'V60 Neo Switch': 'V60 Neo スイッチ', 'AeroPress': 'エアロプレス' };
const ROAST_LEVELS = ['浅煎り', '中浅煎り', '中煎り', '中深煎り', '深煎り'];
const PROCESS_DEFAULTS = ['Washed', 'Natural', 'Honey', 'Anaerobic'];
/** 器具の表示名（既定の3器具は日本語名、それ以外は入力したまま） */
function deviceLabel(d) { return DEVICE_LABEL[d] || d || ''; }
/** 入力された器具名を保存用の値に（既定の3器具の表示名・英語名は既定の値にそろえる） */
function normalizeDevice(text) {
  const t = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (!t) return '';
  const low = t.toLowerCase();
  for (const d of DEVICES) if (d.toLowerCase() === low || DEVICE_LABEL[d].toLowerCase() === low) return d;
  return t;
}
/** 既定の器具 + 使ったことのある器具（既定3種が先、残りは名前順） */
function deviceList(...lists) {
  const extra = new Set();
  for (const list of lists) for (const x of list) { const d = x && (x.device ?? (x.recipe && x.recipe.device)); if (d && !DEVICES.includes(d)) extra.add(d); }
  return [...DEVICES, ...[...extra].sort((a, b) => a.localeCompare(b, 'ja'))];
}
/** 色コードを #RRGGBB に正規化。正しくなければ '' */
function normalizeHex(v) {
  let t = String(v ?? '').trim();
  if (!t) return '';
  if (!t.startsWith('#')) t = '#' + t;
  if (/^#[0-9a-f]{3}$/i.test(t)) t = '#' + t.slice(1).split('').map(c => c + c).join('');
  return /^#[0-9a-f]{6}$/i.test(t) ? t.toUpperCase() : '';
}

/* ---------------- IndexedDB ---------------- */
const DB_NAME = IS_TRIAL ? 'coffee-brew-log-trial' : 'coffee-brew-log';
const DB_VERSION = 2; // v2: devices（器具の写真）
const STORES = ['beans', 'recipes', 'brews'];
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of [...STORES, 'devices']) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const d = req.result;
      // 新しい版が別の画面でデータベースを更新しようとしたら、こちらは閉じて読み直す
      d.onversionchange = () => { d.close(); location.reload(); };
      resolve(d);
    };
    req.onerror = () => reject(req.error);
    // 古い版の画面が開いたままだと更新を待たされる（その旨を表示。古い画面が閉じれば自動で続行）
    req.onblocked = () => {
      const v = document.getElementById('view');
      if (v) v.innerHTML = '<div class="card">アプリを更新しています。別のタブやウィンドウでこのアプリを開いている場合は、それを閉じてください。</div>';
    };
  });
  return dbPromise;
}
function reqP(req) {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}
function txDone(tx) {
  return new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('aborted')); });
}
const db = {
  async all(store) { const d = await openDB(); return reqP(d.transaction(store).objectStore(store).getAll()); },
  async get(store, id) { const d = await openDB(); return reqP(d.transaction(store).objectStore(store).get(id)); },
  async put(store, obj) { const d = await openDB(); const tx = d.transaction(store, 'readwrite'); tx.objectStore(store).put(obj); await txDone(tx); return obj; },
  async del(store, id) { const d = await openDB(); const tx = d.transaction(store, 'readwrite'); tx.objectStore(store).delete(id); await txDone(tx); },
  async getMeta(key) { const r = await this.get('meta', key); return r ? r.value : undefined; },
  async setMeta(key, value) { return this.put('meta', { key, value }); },
  /** 全データを置き換え（1トランザクション。失敗時は何も変わらない） */
  async replaceAll(data) {
    const d = await openDB();
    const names = data.devices ? [...STORES, 'devices'] : STORES; // 器具の写真が無いファイル(v1/v2)なら今の写真は残す
    const tx = d.transaction(names, 'readwrite');
    for (const s of names) {
      const os = tx.objectStore(s);
      os.clear();
      for (const rec of data[s]) os.put(rec);
    }
    await txDone(tx);
  },
};

/* ---------------- ユーティリティ ---------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
const pad = n => String(n).padStart(2, '0');
/** ローカル時刻＋タイムゾーン付きISO文字列 (例 2026-12-13T08:30:00+09:00) */
function toLocalISO(date) {
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
function nowISO() { return toLocalISO(new Date()); }
/** datetime-local の値 (YYYY-MM-DDTHH:mm) */
function toInputDT(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (isNaN(d)) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromInputDT(v) { const d = new Date(v); return isNaN(d) ? null : toLocalISO(d); }
function fmtDateTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const w = '日月火水木金土'[d.getDay()];
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}(${w}) ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtDate(ymd) { return ymd ? ymd.replace(/-/g, '/') : ''; }
/** "2:30" / "150" / "2分30秒" → 秒 */
function parseDuration(s) {
  s = String(s ?? '').trim();
  if (!s) return null;
  s = s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[：．。]/g, ':').replace(/\./g, ':');
  let m = s.match(/^(\d+):([0-5]?\d)$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = s.match(/^(?:(\d+)\s*分)?\s*(?:(\d+)\s*秒)?$/);
  if (m && (m[1] || m[2])) return Number(m[1] || 0) * 60 + Number(m[2] || 0);
  // 数字だけ: 3桁以上は「分＋秒2桁」(330 → 3:30)、2桁以下は秒 (45 → 0:45)
  m = s.match(/^(\d+)$/);
  if (m) {
    if (s.length <= 2) return Number(s);
    const sec = Number(s.slice(-2));
    if (sec >= 60) return NaN;
    return Number(s.slice(0, -2)) * 60 + sec;
  }
  return NaN;
}
function fmtDuration(sec) {
  if (sec == null || isNaN(sec)) return '';
  return `${Math.floor(sec / 60)}:${pad(sec % 60)}`;
}
function numOrNull(v) {
  if (v === '' || v == null) return null;
  const n = Number(String(v).replace(/[０-９．]/g, c => c === '．' ? '.' : String.fromCharCode(c.charCodeAt(0) - 0xFEE0)));
  return isFinite(n) ? n : NaN;
}
function stepsFromText(t) { return String(t ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean); }
function daysBetween(ymd, iso) {
  if (!ymd || !iso) return null;
  const a = new Date(ymd + 'T00:00:00');
  const b = new Date(iso);
  if (isNaN(a) || isNaN(b)) return null;
  const bd = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((bd - a) / 86400000);
}
function ratio(r) {
  if (!r || !r.doseG || !r.waterMl) return '';
  return `1:${(r.waterMl / r.doseG).toFixed(1).replace(/\.0$/, '')}`;
}
function recipeSummary(r) {
  if (!r) return '';
  const parts = [];
  if (r.doseG != null) parts.push(`${r.doseG}g`);
  if (r.waterMl != null) parts.push(`${r.waterMl}ml`);
  if (r.waterTempC != null) parts.push(`${r.waterTempC}℃`);
  if (r.grindSize) parts.push(`挽き目 ${r.grindSize}${r.grinder ? `（${r.grinder}）` : ''}`);
  else if (r.grinder) parts.push(`グラインダー ${r.grinder}`);
  const rt = ratio(r);
  if (rt) parts.push(rt);
  return parts.join(' / ');
}
function toast(msg, ms = 2200, action = null) {
  const el = $('#toast');
  el.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'toast-action'; b.textContent = action.label;
    b.setAttribute('data-testid', 'toast-action');
    b.onclick = () => { el.hidden = true; clearTimeout(toast._t); action.run(); };
    el.appendChild(b);
  }
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}
/** 自由入力＋候補から選べる入力欄 */
function comboHTML({ id, name, value, options, testid, placeholder = '', required = false, display = x => x }) {
  return `<div class="combo">
    <input id="${id}" name="${name}" data-testid="${testid}" type="text" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" ${required ? 'required' : ''}>
    <select class="combo-pick" data-for="${id}" data-testid="${testid}-pick" aria-label="候補から選ぶ" ${options.length ? '' : 'disabled'}>
      <option value="">候補</option>
      ${options.map(o => `<option value="${esc(display(o))}">${esc(display(o))}</option>`).join('')}
    </select>
  </div>`;
}
function bindCombos(root) {
  $$('.combo-pick', root).forEach(sel => sel.addEventListener('change', () => {
    if (!sel.value) return;
    const input = document.getElementById(sel.dataset.for);
    input.value = sel.value;
    sel.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }));
}
/** 過去に入力した値（新しい順・重複なし） */
function historyValues(items, key, defaults = []) {
  const sorted = items.slice().sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const out = [];
  for (const v of [...sorted.map(x => (x[key] || '').trim()), ...defaults]) if (v && !out.includes(v)) out.push(v);
  return out;
}
/** 豆の品種（配列）。v1.2 以前の単一の variety にも対応 */
function beanVarieties(b) {
  if (!b) return [];
  if (Array.isArray(b.varieties)) return b.varieties.map(v => String(v ?? '').trim()).filter(Boolean);
  return b.variety ? [String(b.variety).trim()].filter(Boolean) : [];
}
/** 総コーヒー量 = 抽出量 + 加水（加水が無ければ抽出量。抽出量が無ければ不明） */
function totalAmount(yieldAmount, bypassAmount) {
  if (yieldAmount == null || isNaN(yieldAmount)) return null;
  const t = yieldAmount + (bypassAmount != null && !isNaN(bypassAmount) ? bypassAmount : 0);
  return Math.round(t * 100) / 100;
}
function pctText(v) { return v != null && !isNaN(v) ? `${v}%` : ''; }
function colorChip(hex, testid = 'bean-color-chip') {
  const h = normalizeHex(hex);
  return h ? `<span class="color-dot" data-testid="${testid}" style="background:${h}" title="${h}"></span>` : '';
}
/* ---- 器具のアイコン（写真が無いとき） ---- */
const DEVICE_ICONS = {
  'V60': '<path d="M4 6h16l-6 9h-4z" /><rect x="7" y="16" width="10" height="2" rx="1"/><path d="M8 19h8l-1 3H9z"/>',
  'V60 Neo Switch': '<path d="M4 4h16l-6 8h-4z"/><rect x="9" y="12" width="6" height="2"/><path d="M6 15h12v3H6z"/><rect x="15" y="16" width="5" height="1.6" rx=".8"/><path d="M8 19h8l-1 3H9z"/>',
  'AeroPress': '<rect x="7" y="2" width="10" height="3" rx="1"/><rect x="8" y="6" width="8" height="10" rx="1"/><path d="M5 17h14v2H5z"/><path d="M8 20h8l-1 2H9z"/>',
  '_': '<path d="M4 8h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M17 9h2a3 3 0 0 1 0 6h-2v-2h2a1 1 0 0 0 0-2h-2z"/><rect x="3" y="20" width="16" height="2" rx="1"/>',
};
function deviceIconSVG(device) {
  return `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${DEVICE_ICONS[device] || DEVICE_ICONS._}</svg>`;
}
/** レシピのサムネイル（器具の写真。無ければアイコン） */
function deviceThumb(device, photos) {
  const ph = photos && photos.get(device);
  return ph ? `<span class="thumb" data-testid="recipe-thumb" data-photo="1"><img src="${ph}" alt=""></span>`
            : `<span class="thumb icon" data-testid="recipe-thumb">${deviceIconSVG(device)}</span>`;
}
async function devicePhotoMap() {
  const list = await db.all('devices');
  return new Map(list.filter(d => d.photo).map(d => [d.id, d.photo]));
}
/** 画像ファイルを中央で正方形に切り抜き、小さなJPEG(data URL)にする */
function imageToThumb(file, size = 192) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas'); c.width = size; c.height = size;
      const s0 = Math.min(img.width, img.height);
      c.getContext('2d').drawImage(img, (img.width - s0) / 2, (img.height - s0) / 2, s0, s0, 0, 0, size, size);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => reject(new Error('画像を読み込めませんでした'));
    img.src = URL.createObjectURL(file);
  });
}

/* ---- リストのスワイプ削除 ---- */
const TRASH_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9 3h6l1 2h4v2H4V5h4z"/><path d="M6 8h12l-1 13H7z"/></svg>';
function swipeItem(kind, id, href, inner) {
  return `<li data-testid="list-item" class="swipe" data-kind="${kind}" data-id="${esc(id)}">
    <button type="button" class="swipe-del" data-testid="swipe-delete-button" aria-label="削除" tabindex="-1">${TRASH_SVG}<span>削除</span></button>
    <a class="swipe-content" href="${href}">${inner}</a></li>`;
}
let openSwipe = null;
function closeSwipe() { if (openSwipe) { openSwipe.style.transform = ''; openSwipe.closest('li').classList.remove('open'); openSwipe = null; } }
/** 右から左になぞると削除ボタンが出る。onDelete(kind, id) */
function enableSwipe(root, onDelete) {
  const OPEN = 88;
  $$('li.swipe', root).forEach(li => {
    const content = $('.swipe-content', li);
    let sx = 0, sy = 0, dx = 0, dragging = false, decided = false, horizontal = false, moved = false, base = 0;
    content.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      sx = e.clientX; sy = e.clientY; dx = 0; dragging = true; decided = false; horizontal = false; moved = false;
      base = openSwipe === content ? -OPEN : 0;
      if (openSwipe && openSwipe !== content) closeSwipe();
    });
    content.addEventListener('pointermove', e => {
      if (!dragging) return;
      const mx = e.clientX - sx, my = e.clientY - sy;
      if (!decided && (Math.abs(mx) > 8 || Math.abs(my) > 8)) { decided = true; horizontal = Math.abs(mx) > Math.abs(my); if (horizontal) { content.setPointerCapture(e.pointerId); content.style.transition = 'none'; } }
      if (!horizontal) return;
      moved = true;
      dx = Math.max(-OPEN, Math.min(0, base + mx)); // 削除ボタンの幅で止める
      content.style.transform = `translateX(${dx}px)`;
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      content.style.transition = '';
      if (!horizontal) return;
      if (dx < -OPEN / 2) { content.style.transform = `translateX(${-OPEN}px)`; li.classList.add('open'); openSwipe = content; }
      else { content.style.transform = ''; li.classList.remove('open'); if (openSwipe === content) openSwipe = null; }
    };
    content.addEventListener('pointerup', end);
    content.addEventListener('pointercancel', end);
    content.addEventListener('click', e => {
      if (moved || openSwipe === content) { e.preventDefault(); if (!moved) closeSwipe(); }
      moved = false;
    });
    $('.swipe-del', li).addEventListener('click', () => { closeSwipe(); onDelete(li.dataset.kind, li.dataset.id, li); });
  });
}
document.addEventListener('pointerdown', e => { if (openSwipe && !e.target.closest('li.swipe.open')) closeSwipe(); });

/** スワイプ削除の共通処理: すぐ削除し、数秒間は「元に戻す」 */
async function deleteWithUndo(store, id, label, rerender) {
  const rec = await db.get(store, id);
  if (!rec) return;
  if (store !== 'brews') {
    const key = store === 'beans' ? 'beanId' : 'recipeId';
    const used = (await db.all('brews')).filter(b => b[key] === id).length;
    if (used) { toast(`この${label}は${used}件の記録で使われているため削除できません`, 3000); return; }
  }
  await db.del(store, id);
  await rerender();
  toast(`${label}を削除しました`, 5000, { label: '元に戻す', run: async () => { await db.put(store, rec); await rerender(); toast('元に戻しました'); } });
}

function byNameJa(a, b) { return (a.name || '').localeCompare(b.name || '', 'ja'); }

/* レシピの中身（比較・スナップショット用） */
const RECIPE_FIELDS = ['device', 'doseG', 'waterMl', 'waterTempC', 'grinder', 'grindSize', 'steps'];
function recipeContent(r) {
  return { device: r.device || '', doseG: r.doseG ?? null, waterMl: r.waterMl ?? null, waterTempC: r.waterTempC ?? null, grinder: r.grinder || '', grindSize: r.grindSize || '', steps: Array.isArray(r.steps) ? r.steps.slice() : [] };
}
/** これまでに使ったグラインダー（レシピと記録から、新しい順・重複なし） */
let grinderOptions = [];
function updateGrinderOptions(recipes, brews = []) {
  const items = [...recipes, ...brews.map(b => ({ grinder: b.recipe && b.recipe.grinder, updatedAt: b.updatedAt }))];
  grinderOptions = historyValues(items, 'grinder');
}
function sameRecipeContent(a, b) {
  const x = recipeContent(a), y = recipeContent(b);
  return RECIPE_FIELDS.every(k => k === 'steps' ? x.steps.join('\n') === y.steps.join('\n') : x[k] === y[k]);
}

/* ---------------- ルーティング ---------------- */
const view = () => $('#view');
let currentCleanup = null;
let dirty = false; // 入力中フォームの未保存変更

function setHeader(title, back) {
  $('#title').textContent = title;
  document.title = title + ' | コーヒー抽出記録';
  const b = $('#backBtn');
  if (back) { b.hidden = false; b.onclick = () => { location.hash = back; }; } else { b.hidden = true; b.onclick = null; }
}
function setTab(tab) { $$('.tabbar a').forEach(a => a.classList.toggle('active', a.dataset.tab === tab)); }

const routes = [
  [/^#\/brews$/, () => viewBrewList()],
  [/^#\/brews\/new$/, (m, q) => viewBrewForm(null, q.get('from'), q.get('draft') === '1')],
  [/^#\/brews\/([^/]+)\/edit$/, (m, q) => viewBrewForm(m[1], null, q.get('draft') === '1')],
  [/^#\/brews\/([^/]+)$/, m => viewBrewDetail(m[1])],
  [/^#\/beans$/, () => viewBeanList()],
  [/^#\/beans\/new$/, (m, q) => viewBeanForm(null, q.get('return'))],
  [/^#\/beans\/([^/]+)\/edit$/, m => viewBeanForm(m[1])],
  [/^#\/recipes$/, () => viewRecipeList()],
  [/^#\/recipes\/new$/, (m, q) => viewRecipeForm(null, q.get('return'))],
  [/^#\/recipes\/([^/]+)\/edit$/, m => viewRecipeForm(m[1])],
  [/^#\/recipes\/([^/]+)$/, m => viewRecipeDetail(m[1])],
  [/^#\/data$/, () => viewData()],
];

let lastHash = location.hash;
async function router() {
  const full = location.hash || '#/brews';
  if (dirty && full !== lastHash) {
    if (!confirm('入力中の内容は保存されていません。移動しますか？')) {
      history.replaceState(null, '', lastHash);
      return;
    }
  }
  dirty = false;
  lastHash = full;
  if (currentCleanup) { currentCleanup(); currentCleanup = null; }
  const [path, qs] = full.split('?');
  const q = new URLSearchParams(qs || '');
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) {
      try { await fn(m, q); } catch (e) { console.error(e); view().innerHTML = `<div class="card error">エラーが発生しました: ${esc(e.message)}</div>`; }
      $('#scroller').scrollTop = 0; window.scrollTo(0, 0);
      return;
    }
  }
  location.replace('#/brews');
}
window.addEventListener('hashchange', router);
window.addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

function trackDirty(form) {
  form.addEventListener('input', () => { dirty = true; });
  form.addEventListener('change', () => { dirty = true; });
}
function go(hash, { replace = false } = {}) {
  dirty = false;
  if (replace) location.replace(hash); else location.hash = hash;
}

/* ---------------- 抽出記録 ---------------- */
let brewFilter = 'all';
const openMonths = new Set(), closedMonths = new Set(); // 月ごとの開閉状態（アプリ起動中は保持）

async function viewBrewList() {
  setHeader('抽出記録'); setTab('brews');
  const [brews, beans, recipes] = await Promise.all([db.all('brews'), db.all('beans'), db.all('recipes')]);
  const beanMap = new Map(beans.map(b => [b.id, b]));
  brews.sort((a, b) => new Date(b.brewedAt) - new Date(a.brewedAt) || (b.createdAt || "").localeCompare(a.createdAt || ""));
  const devs = deviceList(brews);
  if (brewFilter !== 'all' && !devs.includes(brewFilter)) brewFilter = 'all';
  const filtered = brewFilter === 'all' ? brews : brews.filter(b => (b.recipe && b.recipe.device) === brewFilter);

  const chips = ['all', ...devs].map(d => `<button class="chip ${brewFilter === d ? 'on' : ''}" data-testid="filter-chip" data-f="${esc(d)}">${d === 'all' ? 'すべて' : esc(deviceLabel(d))}</button>`).join('');
  let body;
  if (!brews.length) {
    const needs = [];
    if (!beans.length) needs.push('<a href="#/beans/new?return=brew">豆</a>');
    if (!recipes.length) needs.push('<a href="#/recipes/new?return=brew">レシピ</a>');
    body = `<div class="empty">まだ記録がありません。<br>${needs.length ? `まず${needs.join('と')}を登録してから、` : ''}右下の「＋」で記録しましょう。</div>`;
  } else if (!filtered.length) {
    body = `<div class="empty">この器具の記録はありません。</div>`;
  } else {
    // 月ごとにまとめる（新しい月が上。最新の月だけ最初から開く）
    const groups = [];
    for (const b of filtered) {
      const d = new Date(b.brewedAt);
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
      let g = groups[groups.length - 1];
      if (!g || g.key !== key) { g = { key, label: `${d.getFullYear()}年${d.getMonth() + 1}月`, items: [] }; groups.push(g); }
      g.items.push(b);
    }
    const itemHTML = b => {
      const bean = beanMap.get(b.beanId);
      const beanName = bean ? bean.name : (b.beanName || '(削除された豆)');
      const dev = b.recipe ? deviceLabel(b.recipe.device) : '';
      return swipeItem('brews', b.id, `#/brews/${esc(b.id)}`, `<div class="item">
        <div class="row1"><span>${esc(fmtDateTime(b.brewedAt))}</span>${dev ? `<span class="badge">${esc(dev)}</span>` : ''}</div>
        <div class="main">${bean ? colorChip(bean.colorHex) : ''}${esc(beanName)}</div>
        <div class="sub">${esc(b.recipeName || '')}${b.recipeModified ? '（変更あり）' : ''}${b.brewTimeSec != null ? ` ・ ${esc(fmtDuration(b.brewTimeSec))}` : ''}${b.yieldAmount != null ? ` ・ ${esc(b.yieldAmount)}${esc(b.yieldUnit || 'ml')}${b.bypassAmount != null ? `＋加水${esc(b.bypassAmount)}${esc(b.yieldUnit || 'ml')}` : ''}` : b.bypassAmount != null ? ` ・ 加水${esc(b.bypassAmount)}${esc(b.yieldUnit || 'ml')}` : ''}${b.extractionYieldPct != null ? ` ・ EXT ${esc(pctText(b.extractionYieldPct))}` : ''}${b.tdsPct != null ? ` ・ TDS ${esc(pctText(b.tdsPct))}` : ''}</div>
        ${b.tasteComment ? `<div class="comment">${esc(b.tasteComment)}</div>` : ''}
      </div>`);
    };
    body = groups.map((g, i) => {
      const open = openMonths.has(g.key) || (i === 0 && !closedMonths.has(g.key));
      return `<details class="month" data-testid="month-group" data-month="${g.key}" ${open ? 'open' : ''}>
        <summary data-testid="month-header"><span>${esc(g.label)}</span><span class="muted small">${g.items.length}件</span></summary>
        <ul class="list">${g.items.map(itemHTML).join('')}</ul>
      </details>`;
    }).join('');
  }
  const due = await backupDue();
  const banner = due ? `<div class="backup-banner" data-testid="backup-banner">
      <div>${due.preview ? '<span class="badge" style="margin-bottom:4px">お試し表示</span><br>' : ''}<strong>${due.schedule === 'weekly' ? '今週' : '月末'}のバックアップの時期です</strong><div class="small">記録をJSONに書き出して iCloud Drive などに保存しましょう。</div></div>
      <div class="btn-row" style="margin-top:8px"><button type="button" class="btn primary" id="backupNow" data-testid="backup-now">今すぐ保存</button><button type="button" class="btn" id="backupLater" data-testid="backup-later">あとで</button></div>
    </div>` : '';
  view().innerHTML = `${banner}${brews.length ? `<div class="chips">${chips}</div>` : ''}${body}
    ${brews.length ? `<p class="muted small" style="text-align:center">${filtered.length}件</p>` : ''}
    <a class="fab" data-testid="add-button" href="#/brews/new" aria-label="新しい記録">＋</a>`;
  $$('.chip', view()).forEach(c => c.addEventListener('click', () => { brewFilter = c.dataset.f; viewBrewList(); }));
  enableSwipe(view(), (kind, id) => deleteWithUndo('brews', id, '記録', viewBrewList));
  if (due) {
    $('#backupNow').onclick = async () => { if (await exportBackup()) viewBrewList(); };
    $('#backupLater').onclick = async () => {
      if (!due.preview) await db.setMeta('backupSnoozeUntil', new Date(Date.now() + 24 * 3600 * 1000).toISOString()); // 明日また表示（お試し表示では止めない）
      viewBrewList();
    };
  }
  $$('details.month', view()).forEach(d => d.addEventListener('toggle', () => {
    if (d.open) { openMonths.add(d.dataset.month); closedMonths.delete(d.dataset.month); }
    else { closedMonths.add(d.dataset.month); openMonths.delete(d.dataset.month); }
  }));
}

async function viewBrewDetail(id) {
  const b = await db.get('brews', id);
  setTab('brews');
  if (!b) { setHeader('記録', '#/brews'); view().innerHTML = '<div class="empty">記録が見つかりません。</div>'; return; }
  setHeader('記録の詳細', '#/brews');
  const bean = b.beanId ? await db.get('beans', b.beanId) : null;
  const r = b.recipe || {};
  const days = bean ? daysBetween(bean.roastDate, b.brewedAt) : null;
  view().innerHTML = `
    <div class="card">
      <dl class="kv">
        <dt>日時</dt><dd>${esc(fmtDateTime(b.brewedAt))}</dd>
        <dt>豆</dt><dd>${bean ? colorChip(bean.colorHex) : ''}${esc(bean ? bean.name : (b.beanName || '(削除された豆)'))}${bean ? `<div class="small muted">${esc([bean.origin, bean.process, bean.roastLevel, bean.roastDate ? '焙煎 ' + fmtDate(bean.roastDate) : '', days != null && days >= 0 ? `焙煎から${days}日` : ''].filter(Boolean).join(' / '))}</div>` : ''}</dd>
        <dt>抽出時間</dt><dd>${b.brewTimeSec != null ? esc(fmtDuration(b.brewTimeSec)) : '<span class="muted">—</span>'}</dd>
        <dt>抽出量</dt><dd>${b.yieldAmount != null ? esc(b.yieldAmount + ' ' + (b.yieldUnit || 'ml')) : '<span class="muted">—</span>'}</dd>
        <dt>加水</dt><dd data-testid="brew-detail-bypass">${b.bypassAmount != null ? esc(b.bypassAmount + ' ' + (b.yieldUnit || 'ml')) : '<span class="muted">—</span>'}</dd>
        <dt>総コーヒー量</dt><dd data-testid="brew-detail-total">${totalAmount(b.yieldAmount, b.bypassAmount) != null ? esc(totalAmount(b.yieldAmount, b.bypassAmount) + ' ' + (b.yieldUnit || 'ml')) : '<span class="muted">—</span>'}</dd>
        <dt>EXT</dt><dd data-testid="brew-detail-ext">${b.extractionYieldPct != null ? esc(pctText(b.extractionYieldPct)) : '<span class="muted">—</span>'}</dd>
        <dt>TDS</dt><dd data-testid="brew-detail-tds">${b.tdsPct != null ? esc(pctText(b.tdsPct)) : '<span class="muted">—</span>'}</dd>
      </dl>
    </div>
    ${b.extractionYieldPct != null && b.tdsPct != null ? `<div class="card goldcup" data-testid="goldcup">${goldCupHTML(b.extractionYieldPct, b.tdsPct)}</div>` : ''}
    <h2>味のコメント</h2>
    <div class="card pre">${b.tasteComment ? esc(b.tasteComment) : '<span class="muted">（なし）</span>'}</div>
    <h2>使ったレシピ</h2>
    <div class="card">
      <div class="main"><strong>${esc(b.recipeName || '')}</strong> ${r.device ? `<span class="badge">${esc(deviceLabel(r.device))}</span>` : ''}</div>
      ${b.recipeModified ? '<div class="small muted">この記録ではレシピの一部を変更して抽出</div>' : ''}
      <div class="sub muted small" style="margin-top:4px">${esc(recipeSummary(r))}</div>
      ${r.steps && r.steps.length ? `<ol class="steps">${r.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
    </div>
    <div class="btn-row">
      <a class="btn primary" data-testid="edit-button" href="#/brews/${esc(b.id)}/edit">編集</a>
      <a class="btn" data-testid="copy-brew-button" href="#/brews/new?from=${esc(b.id)}">同じ条件で記録</a>
    </div>
    <div class="btn-row"><button class="btn danger" data-testid="delete-button" id="delBtn">この記録を削除</button></div>
  `;
  $('#delBtn').addEventListener('click', async () => {
    if (!confirm('この記録を削除しますか？（元に戻せません）')) return;
    await db.del('brews', b.id);
    toast('削除しました');
    go('#/brews', { replace: true });
  });
}

function recipeFieldsHTML(r, prefix = '', devices = DEVICES, withPhoto = false) {
  const p = prefix;
  return `
    <div class="field"><label for="${p}device">器具<span class="req">必須</span></label>
      ${comboHTML({ id: `${p}device`, name: 'device', value: deviceLabel(r.device), options: devices, display: deviceLabel, testid: 'recipe-equipment', placeholder: '例: V60 / オリガミ', required: true })}
      <div class="hint">「候補」から選ぶか、新しい器具名を入力できます。</div></div>
    ${withPhoto ? '<div class="field" id="devicePhotoRow"></div><input type="file" id="devicePhotoFile" accept="image/*" hidden>' : ''}
    <div class="inline">
      <div class="field"><label for="${p}doseG">豆の量 (g)</label><input id="${p}doseG" data-testid="recipe-coffee-g" name="doseG" type="number" inputmode="decimal" step="0.1" min="0" value="${esc(r.doseG ?? '')}"></div>
      <div class="field"><label for="${p}waterMl">湯量 (ml)</label><input id="${p}waterMl" data-testid="recipe-water-ml" name="waterMl" type="number" inputmode="decimal" step="1" min="0" value="${esc(r.waterMl ?? '')}"></div>
    </div>
    <div class="inline">
      <div class="field"><label for="${p}waterTempC">湯温 (℃)</label><input id="${p}waterTempC" data-testid="recipe-water-temp" name="waterTempC" type="number" inputmode="decimal" step="1" min="0" max="100" value="${esc(r.waterTempC ?? '')}"></div>
      <div class="field"><label for="${p}grindSize">挽き目</label><input id="${p}grindSize" data-testid="recipe-grind" name="grindSize" type="text" placeholder="例: 中細挽き / 22クリック" value="${esc(r.grindSize || '')}"></div>
    </div>
    <div class="field"><label for="${p}grinder">グラインダー</label>${comboHTML({ id: `${p}grinder`, name: 'grinder', value: r.grinder || '', options: grinderOptions, testid: 'recipe-grinder', placeholder: '例: Comandante C40' })}</div>
    <div class="field"><label for="${p}steps">注湯・抽出ステップ（1行に1ステップ）</label>
      <textarea id="${p}steps" data-testid="recipe-step-input" name="steps" rows="5" placeholder="0:00 蒸らし 30g&#10;0:30 2投目 60g（1:00まで）&#10;1:30 スイッチを開く">${esc((r.steps || []).join('\n'))}</textarea>
      <div class="hint">スイッチの開閉や、エアロプレスの「浸漬○分→プレス」もステップとして書けます。</div></div>
  `;
}
/** フォームからレシピ内容を読む。errors にエラーを積む */
function readRecipeFields(form, errors) {
  const get = n => form.elements[n].value;
  const out = { device: normalizeDevice(get('device')), grinder: get('grinder').trim(), grindSize: get('grindSize').trim(), steps: stepsFromText(get('steps')) };
  for (const [k, label, max] of [['doseG', '豆の量', 1000], ['waterMl', '湯量', 5000], ['waterTempC', '湯温', 100]]) {
    const v = numOrNull(get(k));
    if (v !== null && (isNaN(v) || v <= 0 || v > max)) { errors.push([k, `${label}は0より大きく${max}以下の数値で入力してください（未入力も可）`]); out[k] = null; } else out[k] = v;
  }
  if (!out.device) errors.push(['device', '器具を入力するか、候補から選んでください']);
  else if (out.device.length > 40) errors.push(['device', '器具名は40文字以内にしてください']);
  return out;
}
function showErrors(form, errors) {
  $$('.error', form).forEach(e => e.remove());
  $$('.invalid', form).forEach(e => e.classList.remove('invalid'));
  for (const [name, msg] of errors) {
    const el = form.elements[name];
    const wrap = el ? el.closest('.field') : null;
    if (el) el.classList.add('invalid');
    const d = document.createElement('div'); d.className = 'error'; d.textContent = msg;
    (wrap || form).appendChild(d);
  }
  if (errors.length) {
    const first = form.elements[errors[0][0]];
    if (first && first.focus) first.focus();
    toast(errors[0][1]);
  }
}

/* 記録入力中に豆・レシピの登録へ移るときの一時保存（BUG-4） */
const DRAFT_KEY = IS_TRIAL ? 'brewFormDraft-trial' : 'brewFormDraft';
function readDraft() { try { return JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null'); } catch (_) { return null; } }
/** 豆・レシピ登録画面から記録画面へ戻る先（一時保存があれば、その入力を復元する） */
function brewReturnHash() {
  const d = readDraft();
  if (!d || !d.returnHash) return '#/brews/new';
  return d.returnHash + (d.returnHash.includes('?') ? '&' : '?') + 'draft=1';
}

async function viewBrewForm(id, fromId, useDraft = false) {
  setTab('brews');
  const draft = useDraft ? readDraft() : null;
  sessionStorage.removeItem(DRAFT_KEY);
  const preRecipeId = await db.getMeta('preselectRecipeId');
  const preBeanId = await db.getMeta('preselectBeanId');
  const [beans, recipes] = await Promise.all([db.all('beans'), db.all('recipes')]);
  beans.sort((a, b) => (b.roastDate || '').localeCompare(a.roastDate || '') || byNameJa(a, b));
  const devs = deviceList(recipes);
  updateGrinderOptions(recipes, await db.all('brews'));
  recipes.sort((a, b) => devs.indexOf(a.device) - devs.indexOf(b.device) || byNameJa(a, b));
  let brew = null;
  if (id) {
    brew = await db.get('brews', id);
    if (!brew) { setHeader('記録', '#/brews'); view().innerHTML = '<div class="empty">記録が見つかりません。</div>'; return; }
    setHeader('記録を編集', `#/brews/${id}`);
  } else {
    setHeader('新しい記録', '#/brews');
    if (!beans.length || !recipes.length) {
      view().innerHTML = `<div class="card">
        <p>記録するには、先に${!beans.length ? '<strong>豆</strong>' : ''}${!beans.length && !recipes.length ? 'と' : ''}${!recipes.length ? '<strong>レシピ</strong>' : ''}を登録してください。</p>
        ${!beans.length ? '<a class="btn primary block" href="#/beans/new?return=brew">豆を登録する</a>' : ''}
        ${!recipes.length ? '<div style="height:8px"></div><a class="btn primary block" href="#/recipes/new?return=brew">レシピを登録する</a>' : ''}
      </div>`;
      return;
    }
    let base = null;
    if (fromId) base = await db.get('brews', fromId);
    else {
      // 直近の記録の豆・レシピを初期値にする
      const all = await db.all('brews');
      all.sort((a, b) => new Date(b.brewedAt) - new Date(a.brewedAt));
      base = all[0] || null;
      if (base) base = { beanId: base.beanId, recipeId: base.recipeId };
    }
    // レシピ詳細の「このレシピで記録」/ 記録画面からの豆・レシピ登録で指定されたもの
    const pre = preRecipeId, preBean = preBeanId;
    if (!fromId && pre && recipes.some(x => x.id === pre)) base = { beanId: base && base.beanId, recipeId: pre };
    if (!fromId && preBean && beans.some(x => x.id === preBean)) base = { beanId: preBean, recipeId: base && base.recipeId };
    brew = {
      brewedAt: nowISO(),
      beanId: base && beans.some(x => x.id === base.beanId) ? base.beanId : (beans[0] && beans[0].id) || '',
      recipeId: base && recipes.some(x => x.id === base.recipeId) ? base.recipeId : (recipes[0] && recipes[0].id) || '',
      recipe: base && base.recipe ? base.recipe : null,
      recipeName: base ? base.recipeName : '',
      brewTimeSec: fromId && base ? base.brewTimeSec : null,
      yieldAmount: fromId && base ? base.yieldAmount : null,
      bypassAmount: fromId && base ? (base.bypassAmount ?? null) : null,
      yieldUnit: (base && base.yieldUnit) || 'ml',
      extractionYieldPct: null,
      tdsPct: null,
      tasteComment: '',
    };
  }


  const recipeById = new Map(recipes.map(r => [r.id, r]));
  // 表示するレシピ内容: 既存記録ならスナップショット、新規ならレシピ本体（コピー元のスナップショットがあればそれ）
  let initialContent;
  if (brew.recipe) initialContent = recipeContent(brew.recipe);
  else if (brew.recipeId && recipeById.get(brew.recipeId)) initialContent = recipeContent(recipeById.get(brew.recipeId));
  else initialContent = recipeContent({});

  const recipeOptions = devs.map(dev => {
    const rs = recipes.filter(r => r.device === dev);
    if (!rs.length) return '';
    return `<optgroup label="${esc(deviceLabel(dev))}">${rs.map(r => `<option value="${esc(r.id)}" ${r.id === brew.recipeId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</optgroup>`;
  }).join('');
  const orphanRecipe = brew.recipeId && !recipeById.has(brew.recipeId);

  view().innerHTML = `<form id="brewForm" novalidate>
    <div class="field"><label for="brewedAt">日時<span class="req">必須</span></label>
      <input id="brewedAt" data-testid="brew-datetime" name="brewedAt" type="datetime-local" value="${esc(toInputDT(brew.brewedAt))}" required></div>
    <div class="field"><label for="beanId">豆<span class="req">必須</span></label>
      <select id="beanId" data-testid="brew-bean" name="beanId" required>
        <option value="">選択してください</option>
        ${beans.map(b => `<option value="${esc(b.id)}" ${b.id === brew.beanId ? 'selected' : ''}>${esc(b.name)}${b.roastDate ? `（焙煎 ${esc(fmtDate(b.roastDate))}）` : ''}</option>`).join('')}
        ${brew.beanId && !beans.some(b => b.id === brew.beanId) ? `<option value="${esc(brew.beanId)}" selected>${esc(brew.beanName || '(削除された豆)')}</option>` : ''}
      </select>
      <div class="hint"><a class="add-link" data-draft-link data-testid="add-bean-link" href="#/beans/new?return=brew">＋ 新しい豆を登録</a></div></div>
    <div class="field"><label for="recipeId">レシピ<span class="req">必須</span></label>
      <select id="recipeId" data-testid="brew-recipe" name="recipeId" required>
        <option value="">選択してください</option>
        ${recipeOptions}
        ${orphanRecipe ? `<option value="${esc(brew.recipeId)}" selected>${esc(brew.recipeName || '(削除されたレシピ)')}</option>` : ''}
      </select>
      <div class="hint"><a class="add-link" data-draft-link data-testid="add-recipe-link" href="#/recipes/new?return=brew">＋ 新しいレシピを登録</a></div></div>

    <div id="recipeBox" class="recipe-box">
      <div class="label" style="margin-bottom:8px">今回のレシピ内容 <span class="muted small" style="font-weight:400">（今回だけ変えたい所はここで修正）</span></div>
      <div id="recipeFields">${recipeFieldsHTML(initialContent, 'r_', devs)}</div>
      <div id="modifiedBox" hidden>
        <div class="notice">登録済みレシピから変更しています。</div>
        <label class="checkline"><input type="checkbox" data-testid="save-as-new-checkbox" id="saveAsNew" name="saveAsNew"> 別レシピとして保存する</label>
        <div class="field" id="newNameField" hidden style="margin-top:8px"><label for="newRecipeName">新しいレシピ名</label>
          <input id="newRecipeName" data-testid="new-recipe-name" name="newRecipeName" type="text"></div>
        <div class="hint">チェックしない場合、変更内容はこの記録にだけ残り、元のレシピはそのままです。</div>
        <button type="button" class="btn" data-testid="reset-recipe-button" id="resetRecipe" style="margin-top:8px">登録済みレシピの内容に戻す</button>
      </div>
    </div>

    <div class="inline">
      <div class="field"><label for="brewTime">抽出時間</label>
        <input id="brewTime" data-testid="brew-time" name="brewTime" type="text" inputmode="decimal" placeholder="例 330 → 3:30" value="${esc(fmtDuration(brew.brewTimeSec))}">
        <div class="hint" id="brewTimePreview" data-testid="brew-time-preview">数字だけでOK（330 → 3分30秒）</div></div>
      <div class="field"><label for="yieldAmount">抽出量</label>
        <div class="inline"><input id="yieldAmount" data-testid="brew-yield" name="yieldAmount" type="number" inputmode="decimal" min="0" step="1" value="${esc(brew.yieldAmount ?? '')}">
        <select name="yieldUnit" data-testid="brew-yield-unit" class="narrow" aria-label="抽出量の単位"><option value="ml" ${brew.yieldUnit !== 'g' ? 'selected' : ''}>ml</option><option value="g" ${brew.yieldUnit === 'g' ? 'selected' : ''}>g</option></select></div></div>
    </div>
    <div class="inline">
      <div class="field"><label for="bypassAmount">加水 (<span class="unit-label">${brew.yieldUnit === 'g' ? 'g' : 'ml'}</span>)</label>
        <input id="bypassAmount" data-testid="brew-bypass" name="bypassAmount" type="number" inputmode="decimal" min="0" step="1" placeholder="バイパスの量" value="${esc(brew.bypassAmount ?? '')}"></div>
      <div class="field"><label for="totalAmountView">総コーヒー量 (<span class="unit-label">${brew.yieldUnit === 'g' ? 'g' : 'ml'}</span>)</label>
        <input id="totalAmountView" data-testid="brew-total" type="text" readonly tabindex="-1" class="readonly" value="${esc(totalAmount(brew.yieldAmount, brew.bypassAmount) ?? '')}" placeholder="自動計算">
        <div class="hint">抽出量＋加水</div></div>
    </div>
    <div class="inline">
      <div class="field"><label for="extractionYieldPct">EXT (%)</label>
        <input id="extractionYieldPct" data-testid="brew-ext" name="extractionYieldPct" type="text" inputmode="decimal" placeholder="例 20.5" value="${esc(brew.extractionYieldPct ?? '')}">
        <div class="hint">Extraction（収率）</div></div>
      <div class="field"><label for="tdsPct">TDS (%)</label>
        <input id="tdsPct" data-testid="brew-tds" name="tdsPct" type="text" inputmode="decimal" placeholder="例 1.35" value="${esc(brew.tdsPct ?? '')}">
        <div class="hint">Total Dissolved Solids</div></div>
    </div>
    <div class="goldcup" id="goldCup" data-testid="goldcup">${goldCupHTML(brew.extractionYieldPct, brew.tdsPct)}</div>
    <div class="field"><label for="tasteComment">味のコメント</label>
      <textarea id="tasteComment" data-testid="brew-taste" name="tasteComment" rows="5" placeholder="酸味・甘さ・苦味・濃さ、次に試したいことなど">${esc(brew.tasteComment || '')}</textarea></div>

    <button class="btn primary block" data-testid="save-button" type="submit">保存</button>
  </form>`;

  const form = $('#brewForm');
  trackDirty(form);
  bindCombos(form);
  const box = $('#recipeBox'), modBox = $('#modifiedBox'), saveAsNew = $('#saveAsNew'), nameField = $('#newNameField');
  // 総コーヒー量（抽出量＋加水）を自動計算
  const refreshTotal = () => {
    const ya = numOrNull(form.elements.yieldAmount.value), bp = numOrNull(form.elements.bypassAmount.value);
    const t = totalAmount(ya, bp != null && bp > 0 ? bp : null);
    $('#totalAmountView').value = t != null && !isNaN(t) ? t : '';
    const u = form.elements.yieldUnit.value === 'g' ? 'g' : 'ml';
    for (const e of form.querySelectorAll('.unit-label')) e.textContent = u;
  };
  for (const n of ['yieldAmount', 'bypassAmount']) form.elements[n].addEventListener('input', refreshTotal);
  form.elements.yieldUnit.addEventListener('change', refreshTotal);
  // ゴールドカップのマップを入力に合わせて動かす
  const refreshGoldCup = () => {
    const e = pctField(form.elements.extractionYieldPct.value), t = pctField(form.elements.tdsPct.value);
    $('#goldCup').innerHTML = goldCupHTML(e, t);
  };
  form.elements.extractionYieldPct.addEventListener('input', refreshGoldCup);
  form.elements.tdsPct.addEventListener('input', refreshGoldCup);

  function baseRecipe() { return recipeById.get(form.elements.recipeId.value) || null; }
  function currentContent() { return readRecipeFields(form, []); }
  /** 「レシピから変更して抽出したか」の判定。
   * 既存記録の編集で、レシピ欄が保存時の内容のままなら、保存時の判定(recipeModified)を引き継ぐ。
   * （あとでレシピを上書きしても、過去の記録が「変更あり」にならないように） */
  function computeModified(content) {
    if (brew.id && brew.recipe && form.elements.recipeId.value === brew.recipeId && sameRecipeContent(content, brew.recipe)) return !!brew.recipeModified;
    const base = baseRecipe();
    return base ? !sameRecipeContent(content, base) : !!brew.recipeModified;
  }
  function refreshModified() {
    const base = baseRecipe();
    const modified = !!base && computeModified(currentContent());
    box.classList.toggle('modified', modified);
    modBox.hidden = !modified;
    if (modified && !form.elements.newRecipeName.value) form.elements.newRecipeName.value = base.name + '（改）';
    nameField.hidden = !saveAsNew.checked;
  }
  function fillRecipe(r) {
    $('#recipeFields').innerHTML = recipeFieldsHTML(recipeContent(r || {}), 'r_', devs);
    bindCombos($('#recipeFields'));
    form.elements.newRecipeName.value = '';
    saveAsNew.checked = false;
    refreshModified();
  }
  form.elements.recipeId.addEventListener('change', () => fillRecipe(baseRecipe()));
  // 日本語の変換中は画面を変えない（変換が確定してから判定）
  $('#recipeFields').addEventListener('input', e => { if (!e.isComposing) refreshModified(); });
  $('#recipeFields').addEventListener('compositionend', refreshModified);
  $('#recipeFields').addEventListener('change', refreshModified);
  saveAsNew.addEventListener('change', refreshModified);
  $('#resetRecipe').addEventListener('click', () => fillRecipe(baseRecipe()));

  // 抽出時間: 入力の解釈をその場で表示
  const btInput = form.elements.brewTime, btPrev = $('#brewTimePreview');
  const updateBtPreview = () => {
    const v = parseDuration(btInput.value);
    if (v === null) { btPrev.textContent = '数字だけでOK（330 → 3分30秒）'; btPrev.classList.remove('error-text'); }
    else if (isNaN(v) || v <= 0) { btPrev.textContent = '読み取れません（例: 330 / 3:30）'; btPrev.classList.add('error-text'); }
    else { btPrev.textContent = `→ ${Math.floor(v / 60)}分${pad(v % 60)}秒`; btPrev.classList.remove('error-text'); }
  };
  btInput.addEventListener('input', updateBtPreview);
  btInput.addEventListener('blur', () => { const v = parseDuration(btInput.value); if (v && !isNaN(v)) { btInput.value = fmtDuration(v); updateBtPreview(); } });

  // 入力途中で豆・レシピ登録へ移る: 入力内容を一時保存
  $$('a[data-draft-link]', form).forEach(a => a.addEventListener('click', e => {
    e.preventDefault();
    const fields = {};
    for (const el of form.elements) {
      if (!el.name || el.type === 'submit' || el.type === 'button') continue;
      fields[el.name] = el.type === 'checkbox' ? el.checked : el.value;
    }
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ returnHash: lastHash.replace(/[?&]draft=1/, ''), fields }));
    go(a.getAttribute('href'));
  }));

  // 一時保存した入力の復元 → 登録したばかりの豆・レシピを選択
  if (draft && draft.fields) {
    const f = draft.fields;
    const setVal = (name, v) => {
      const el = form.elements[name];
      if (!el || v === undefined) return;
      if (el.type === 'checkbox') el.checked = !!v;
      else if (el.tagName === 'SELECT') { if ([...el.options].some(o => o.value === v)) el.value = v; }
      else el.value = v;
    };
    setVal('recipeId', f.recipeId);
    if (form.elements.recipeId.value === f.recipeId) {
      for (const k of ['device', 'doseG', 'waterMl', 'waterTempC', 'grinder', 'grindSize', 'steps']) setVal(k, f[k]);
    } else fillRecipe(baseRecipe());
    for (const k of ['brewedAt', 'beanId', 'brewTime', 'yieldAmount', 'yieldUnit', 'bypassAmount', 'extractionYieldPct', 'tdsPct', 'tasteComment', 'saveAsNew', 'newRecipeName']) setVal(k, f[k]);
    refreshGoldCup();
    refreshTotal();
    if (preRecipeId && recipeById.has(preRecipeId)) { form.elements.recipeId.value = preRecipeId; fillRecipe(recipeById.get(preRecipeId)); }
    if (preBeanId && beans.some(b => b.id === preBeanId)) form.elements.beanId.value = preBeanId;
    dirty = true;
  }
  if (preRecipeId) await db.setMeta('preselectRecipeId', null);
  if (preBeanId) await db.setMeta('preselectBeanId', null);
  refreshModified();

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const errors = [];
    const brewedAt = fromInputDT(form.elements.brewedAt.value);
    if (!brewedAt) errors.push(['brewedAt', '日時を入力してください']);
    const beanId = form.elements.beanId.value;
    if (!beanId) errors.push(['beanId', '豆を選択してください']);
    const recipeId = form.elements.recipeId.value;
    if (!recipeId) errors.push(['recipeId', 'レシピを選択してください']);
    const content = readRecipeFields(form, errors);
    const bt = parseDuration(form.elements.brewTime.value);
    if (bt !== null && (isNaN(bt) || bt <= 0 || bt > 24 * 3600)) errors.push(['brewTime', '抽出時間は「330」や「3:30」のように入力してください']);
    const ya = numOrNull(form.elements.yieldAmount.value);
    if (ya !== null && (isNaN(ya) || ya <= 0 || ya > 5000)) errors.push(['yieldAmount', '抽出量は0より大きく5000以下の数値で入力してください（未入力も可）']);
    const bp = numOrNull(form.elements.bypassAmount.value);
    if (bp !== null && (isNaN(bp) || bp <= 0 || bp > 5000)) errors.push(['bypassAmount', '加水は0より大きく5000以下の数値で入力してください（未入力も可）']);
      const ext = pctField(form.elements.extractionYieldPct.value);
    if (ext !== null && (isNaN(ext) || ext <= 0 || ext > 100)) errors.push(['extractionYieldPct', 'EXTは0より大きく100以下の数値（%）で入力してください（未入力も可）']);
    const tds = pctField(form.elements.tdsPct.value);
    if (tds !== null && (isNaN(tds) || tds <= 0 || tds > 30)) errors.push(['tdsPct', 'TDSは0より大きく30以下の数値（%）で入力してください（未入力も可）']);
    const wantNew = saveAsNew.checked && !modBox.hidden;
    const newName = form.elements.newRecipeName.value.trim();
    if (wantNew && !newName) errors.push(['newRecipeName', '新しいレシピ名を入力してください']);
    if (wantNew && newName && recipes.some(r => r.name === newName)) errors.push(['newRecipeName', '同じ名前のレシピがあります。別の名前にしてください']);
    showErrors(form, errors);
    if (errors.length) return;

    const base = baseRecipe();
    let useRecipeId = recipeId, useRecipeName = base ? base.name : (brew.recipeName || ''), modified = computeModified(content);
    if (wantNew) {
      const now = nowISO();
      const nr = { id: uid(), name: newName, ...content, basedOnRecipeId: base ? base.id : null, createdAt: now, updatedAt: now };
      await db.put('recipes', nr);
      useRecipeId = nr.id; useRecipeName = nr.name; modified = false;
    }
    const bean = beans.find(b => b.id === beanId);
    const now = nowISO();
    const rec = {
      id: brew.id || uid(),
      brewedAt,
      beanId,
      beanName: bean ? bean.name : (brew.beanName || ''),
      recipeId: useRecipeId,
      recipeName: useRecipeName,
      recipe: content,
      recipeModified: modified,
      brewTimeSec: bt,
      yieldAmount: ya,
      yieldUnit: form.elements.yieldUnit.value === 'g' ? 'g' : 'ml',
      bypassAmount: bp,
      extractionYieldPct: ext,
      tdsPct: tds,
      tasteComment: form.elements.tasteComment.value.trim(),
      createdAt: brew.createdAt || now,
      updatedAt: now,
    };
    await db.put('brews', rec);
    toast(wantNew ? `保存しました（レシピ「${newName}」も追加）` : '保存しました');
    go(`#/brews/${rec.id}`, { replace: true });
  });
}

/* ---------------- 豆 ---------------- */
async function viewBeanList() {
  setHeader('豆'); setTab('beans');
  const [beans, brews] = await Promise.all([db.all('beans'), db.all('brews')]);
  const count = new Map();
  for (const b of brews) count.set(b.beanId, (count.get(b.beanId) || 0) + 1);
  beans.sort((a, b) => (b.roastDate || '').localeCompare(a.roastDate || '') || byNameJa(a, b));
  const today = nowISO();
  view().innerHTML = (beans.length ? '<ul class="list">' + beans.map(b => {
    const d = daysBetween(b.roastDate, today);
    const hex = normalizeHex(b.colorHex);
    return swipeItem('beans', b.id, `#/beans/${esc(b.id)}/edit`, `<div class="item bean-item">
      <span class="color-label ${hex ? '' : 'none'}" data-testid="bean-color-label" ${hex ? `style="background:${hex}" data-color="${hex}"` : ''}></span>
      <div class="bean-body">
        <div class="row1"><span>${esc([b.origin, b.process, b.roastLevel].filter(Boolean).join(' / '))}</span><span>${count.get(b.id) || 0}回</span></div>
        <div class="main">${esc(b.name)}</div>
        <div class="sub">${esc([b.roastDate ? `焙煎 ${fmtDate(b.roastDate)}${d != null && d >= 0 ? `（${d}日経過）` : ''}` : '', b.shop].filter(Boolean).join(' ・ '))}</div>
      </div>
    </div>`);
  }).join('') + '</ul>' : '<div class="empty">まだ豆が登録されていません。<br>右下の「＋」から登録しましょう。</div>')
    + '<a class="fab" data-testid="add-button" href="#/beans/new" aria-label="豆を登録">＋</a>';
  enableSwipe(view(), (kind, id) => deleteWithUndo('beans', id, '豆', viewBeanList));
}

const BEAN_TEXT_FIELDS = ['origin', 'producer', 'farm', 'processor', 'altitudeM', 'process', 'roastLevel', 'roastDate', 'shop']; // 品種は varieties[] で別扱い

async function viewBeanForm(id, ret) {
  setTab('beans');
  let bean = { name: '', origin: '', producer: '', farm: '', processor: '', altitudeM: '', process: '', varieties: [], roastLevel: '', roastDate: '', shop: '', colorHex: '' };
  let usedCount = 0;
  const allBeans = await db.all('beans');
  if (id) {
    const b = await db.get('beans', id);
    if (!b) { setHeader('豆', '#/beans'); view().innerHTML = '<div class="empty">豆が見つかりません。</div>'; return; }
    bean = { ...bean, ...b };
    usedCount = (await db.all('brews')).filter(x => x.beanId === id).length;
    setHeader('豆を編集', '#/beans');
  } else setHeader('豆を登録', ret === 'brew' ? brewReturnHash() : '#/beans');
  const hist = (key, defaults) => historyValues(allBeans, key, defaults);
  const hex = normalizeHex(bean.colorHex);
  // 品種の候補は全行共通（各豆の品種をまとめた入力履歴）
  const varietyOptions = [];
  for (const b of allBeans.slice().sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')))
    for (const v of beanVarieties(b)) if (!varietyOptions.includes(v)) varietyOptions.push(v);
  const varieties = beanVarieties(bean);
  if (!varieties.length) varieties.push('');
  let varietySeq = 0;
  const varietyRow = v => {
    const n = varietySeq++;
    return `<div class="variety-row" data-testid="bean-variety-row">${comboHTML({ id: n ? `variety_${n}` : 'variety', name: 'variety', value: v, options: varietyOptions, testid: n ? `bean-variety-${n + 1}` : 'bean-variety', placeholder: n ? '例: ブルボン' : '例: ゲイシャ / 74110' })}</div>`;
  };

  view().innerHTML = `<form id="beanForm" novalidate>
    <button type="button" class="btn block card-import-btn" id="cardBtn" data-testid="card-import-button">📇 豆のカードから入力</button>
    <div class="field"><label for="brand">銘柄<span class="req">必須</span></label><input id="brand" data-testid="bean-name" name="brand" type="text" value="${esc(bean.name)}" required placeholder="例: エチオピア イルガチェフェ"></div>
    <div class="field"><label for="origin">生産地</label>${comboHTML({ id: 'origin', name: 'origin', value: bean.origin, options: hist('origin'), testid: 'bean-origin', placeholder: '例: エチオピア' })}</div>
    <div class="field"><label for="producer">生産者</label><input id="producer" data-testid="bean-producer" name="producer" type="text" value="${esc(bean.producer)}" placeholder="例: アベル・ドゥバ"></div>
    <div class="field"><label for="farm">農園</label><input id="farm" data-testid="bean-farm" name="farm" type="text" value="${esc(bean.farm)}" placeholder="例: ハマショ農園"></div>
    <div class="field"><label for="processor">精製所</label><input id="processor" data-testid="bean-processor" name="processor" type="text" value="${esc(bean.processor)}" placeholder="例: コンガ ウォッシングステーション"></div>
    <div class="field"><label for="altitudeM">標高 (m)</label><input id="altitudeM" data-testid="bean-altitude" name="altitudeM" type="text" value="${esc(bean.altitudeM)}" placeholder="例: 1950 / 1700 - 1800"></div>
    <div class="field"><label for="process">精製方法</label>${comboHTML({ id: 'process', name: 'process', value: bean.process, options: hist('process', PROCESS_DEFAULTS), testid: 'bean-process', placeholder: '例: Washed' })}</div>
    <div class="field"><label for="variety">品種</label>
      <div id="varietyList">${varieties.map(varietyRow).join('')}</div>
      <button type="button" class="btn add-row" id="addVariety" data-testid="add-variety-button" aria-label="品種を追加">＋</button></div>
    <div class="field"><label for="roastLevel">焙煎度</label>
      <select id="roastLevel" data-testid="bean-roast-level" name="roastLevel"><option value="">—</option>
      ${ROAST_LEVELS.map(l => `<option ${bean.roastLevel === l ? 'selected' : ''}>${esc(l)}</option>`).join('')}
      ${bean.roastLevel && !ROAST_LEVELS.includes(bean.roastLevel) ? `<option selected>${esc(bean.roastLevel)}</option>` : ''}
      </select></div>
    <div class="field"><label for="roastDate">焙煎日</label><input id="roastDate" data-testid="bean-roast-date" name="roastDate" type="date" value="${esc(bean.roastDate)}"></div>
    <div class="field"><label for="shop">購入店</label>${comboHTML({ id: 'shop', name: 'shop', value: bean.shop, options: hist('shop'), testid: 'bean-shop', placeholder: '一度入力すると次から「候補」に出ます' })}</div>

    <div class="field"><label for="colorHex">パッケージの色</label>
      <div class="color-row">
        <input type="color" id="colorPicker" data-testid="bean-color-picker" aria-label="色を選ぶ" value="${hex || '#FFFFFF'}" class="color-picker ${hex ? '' : 'unset'}">
        <input id="colorHex" data-testid="bean-color-input" name="colorHex" type="text" value="${esc(hex)}" placeholder="#00FFFF" maxlength="7" autocapitalize="characters" autocomplete="off" spellcheck="false">
      </div>
      <div class="btn-row">
        <button type="button" class="btn" id="cameraBtn" data-testid="bean-color-camera">📷 カメラで色を取る</button>
        <button type="button" class="btn" id="clearColor" data-testid="bean-color-clear">色なし</button>
      </div>
      <input type="file" id="photoPick" accept="image/*" hidden>
      <div class="hint">ラベルの色をカメラで読み取るか、色見本をタップして選ぶか、色コード（例 #00FFFF）を入力できます。照明によって実際の色と少しずれます。</div>
    </div>

    <button class="btn primary block" data-testid="save-button" type="submit">保存</button>
    ${id ? `<div class="btn-row"><button type="button" class="btn danger" data-testid="delete-button" id="delBtn">この豆を削除</button></div>
      <p class="hint">${usedCount ? `この豆は${usedCount}件の記録で使われているため削除できません。` : ''}</p>` : ''}
  </form>`;
  const form = $('#beanForm');
  trackDirty(form);
  bindCombos(form);
  $('#cardBtn').addEventListener('click', () => openCardImport(form));
  $('#addVariety').addEventListener('click', () => {
    const list = $('#varietyList');
    list.insertAdjacentHTML('beforeend', varietyRow(''));
    const row = list.lastElementChild;
    bindCombos(row);
    $('input', row).focus();
  });

  // 色: カラーピッカー・色コード入力・カメラを連動
  const picker = $('#colorPicker'), hexInput = $('#colorHex');
  const setColor = h => {
    h = normalizeHex(h);
    hexInput.value = h;
    picker.value = h || '#FFFFFF';
    picker.classList.toggle('unset', !h);
    hexInput.classList.remove('invalid');
    dirty = true;
  };
  picker.addEventListener('input', () => setColor(picker.value));
  hexInput.addEventListener('input', () => {
    const h = normalizeHex(hexInput.value);
    if (h) { picker.value = h; picker.classList.remove('unset'); }
  });
  hexInput.addEventListener('blur', () => { const h = normalizeHex(hexInput.value); if (h) hexInput.value = h; });
  $('#clearColor').addEventListener('click', () => setColor(''));
  $('#cameraBtn').addEventListener('click', () => openColorCamera(setColor, $('#photoPick')));

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const errors = [];
    const name = form.elements.brand.value.trim();
    if (!name) errors.push(['brand', '銘柄を入力してください']);
    const rawHex = hexInput.value.trim();
    const colorHex = normalizeHex(rawHex);
    if (rawHex && !colorHex) errors.push(['colorHex', '色コードは #00FFFF のように # と16進数6桁で入力してください']);
    showErrors(form, errors);
    if (errors.length) return;
    const now = nowISO();
    const rec = { id: bean.id || uid(), name, colorHex, createdAt: bean.createdAt || now, updatedAt: now };
    for (const k of BEAN_TEXT_FIELDS) rec[k] = form.elements[k].value.trim();
    rec.varieties = [];
    for (const el of $$('input[name="variety"]', form)) { const v = el.value.trim(); if (v && !rec.varieties.includes(v)) rec.varieties.push(v); }
    await db.put('beans', rec);
    if (id) { // 記録側の豆名も更新
      const brews = (await db.all('brews')).filter(x => x.beanId === id && x.beanName !== name);
      for (const br of brews) await db.put('brews', { ...br, beanName: name });
    }
    toast('保存しました');
    if (ret === 'brew') await db.setMeta('preselectBeanId', rec.id);
    go(ret === 'brew' ? brewReturnHash() : '#/beans', { replace: true });
  });
  const del = $('#delBtn');
  if (del) {
    if (usedCount) del.disabled = true;
    del.addEventListener('click', async () => {
      if (!confirm(`「${bean.name}」を削除しますか？`)) return;
      await db.del('beans', id);
      toast('削除しました');
      go('#/beans', { replace: true });
    });
  }
}

/* ---------------- ゴールドカップ・スタンダードのマップ ---------------- */
/* 横軸 EXT（左が低い＝酸味、右が高い＝苦味）、縦軸 TDS（上が濃い、下が薄い）。
 * 3×3 の格子の中央がゴールドカップの範囲（EXT 18〜22%、TDS 1.15〜1.35%）。 */
const GOLD_CUP = { extMin: 18, extMax: 22, tdsMin: 1.15, tdsMax: 1.35 };
// 中央のマスが全体の 1/3 になるよう、範囲の幅の分だけ両側に広げる
const GC_EXT = [GOLD_CUP.extMin - (GOLD_CUP.extMax - GOLD_CUP.extMin), GOLD_CUP.extMax + (GOLD_CUP.extMax - GOLD_CUP.extMin)]; // 14〜26
const GC_TDS = [GOLD_CUP.tdsMin - (GOLD_CUP.tdsMax - GOLD_CUP.tdsMin), GOLD_CUP.tdsMax + (GOLD_CUP.tdsMax - GOLD_CUP.tdsMin)]; // 0.95〜1.55
/** 入力値の位置を言葉で */
function goldCupVerdict(ext, tds) {
  const v = [];
  if (tds > GOLD_CUP.tdsMax) v.push('濃い'); else if (tds < GOLD_CUP.tdsMin) v.push('薄い');
  if (ext < GOLD_CUP.extMin) v.push('酸味寄り（抽出不足）'); else if (ext > GOLD_CUP.extMax) v.push('苦味寄り（過抽出）');
  return v.length ? v.join('・') : 'ゴールドカップの範囲内';
}
function goldCupSVG(ext, tds) {
  const L = 48, T = 26, W = 210, H = 210; // 格子の位置と大きさ（正方形）
  const x = e => L + (e - GC_EXT[0]) / (GC_EXT[1] - GC_EXT[0]) * W;
  const y = t => T + (GC_TDS[1] - t) / (GC_TDS[1] - GC_TDS[0]) * H;
  const has = ext != null && tds != null && !isNaN(ext) && !isNaN(tds);
  let dot = '';
  if (has) {
    const px = x(ext), py = y(tds);
    const cx = Math.min(L + W - 6, Math.max(L + 6, px)), cy = Math.min(T + H - 6, Math.max(T + 6, py));
    const out = ext < GC_EXT[0] || ext > GC_EXT[1] || tds < GC_TDS[0] || tds > GC_TDS[1]; // 図の外の値は端に寄せて白抜きで示す
    dot = `<circle data-testid="goldcup-dot" data-out="${out ? 1 : 0}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="7" fill="${out ? '#fff' : 'var(--brown)'}" stroke="var(--brown)" stroke-width="2.5"/>`;
  }
  const gx = [x(GOLD_CUP.extMin), x(GOLD_CUP.extMax)], gy = [y(GOLD_CUP.tdsMax), y(GOLD_CUP.tdsMin)];
  return `<svg class="goldcup-svg" viewBox="0 0 310 280" role="img" aria-label="ゴールドカップ・スタンダードのマップ">
    <rect x="${gx[0]}" y="${gy[0]}" width="${gx[1] - gx[0]}" height="${gy[1] - gy[0]}" fill="#f3dfb5"/>
    <rect x="${L}" y="${T}" width="${W}" height="${H}" fill="none" stroke="#5a361f" stroke-width="2"/>
    ${gx.map(v => `<line x1="${v}" y1="${T}" x2="${v}" y2="${T + H}" stroke="#5a361f" stroke-width="1.5"/>`).join('')}
    ${gy.map(v => `<line x1="${L}" y1="${v}" x2="${L + W}" y2="${v}" stroke="#5a361f" stroke-width="1.5"/>`).join('')}
    <text x="${L + W / 2}" y="${T - 9}" text-anchor="middle" class="gc-label">濃い</text>
    <text x="${L + W / 2}" y="${T + H + 34}" text-anchor="middle" class="gc-label">薄い</text>
    <text x="${L - 8}" y="${T + H / 2 + 5}" text-anchor="end" class="gc-label">酸味</text>
    <text x="${L + W + 8}" y="${T + H / 2 + 5}" class="gc-label">苦味</text>
    ${gx.map((v, i) => `<text x="${v}" y="${T + H + 15}" text-anchor="middle" class="gc-tick">${[GOLD_CUP.extMin, GOLD_CUP.extMax][i]}%</text>`).join('')}
    ${gy.map((v, i) => `<text x="${L + W + 4}" y="${v + 4}" class="gc-tick">${[GOLD_CUP.tdsMax, GOLD_CUP.tdsMin][i]}</text>`).join('')}
    ${dot}
  </svg>`;
}
/** マップと説明（入力値が揃っていなければ案内） */
function goldCupHTML(ext, tds) {
  const has = ext != null && tds != null && !isNaN(ext) && !isNaN(tds);
  return `${goldCupSVG(ext, tds)}
    <div class="goldcup-note small" data-testid="goldcup-verdict">${has ? `EXT ${esc(ext)}% ・ TDS ${esc(tds)}% ― <strong>${esc(goldCupVerdict(ext, tds))}</strong>` : '<span class="muted">EXT と TDS の両方を入れると、位置が表示されます</span>'}</div>
    <div class="muted small">中央の四角：ゴールドカップ・スタンダード（EXT 18〜22%、TDS 1.15〜1.35%）</div>`;
}

/* ---------------- 豆のカードから入力（試作） ---------------- */
/* iPhone の「テキストをスキャン」や写真の文字コピーで得た文字を、豆の項目に振り分ける。
 * 見出し（ラベル）が日本語・英語のどちらでも拾う。見出しが無い行は使わない（銘柄だけ1行目を候補にする）。 */
const CARD_LABELS = [
  ['name', ['銘柄', '商品名', 'コーヒー名', '豆の名前', 'name', 'coffee name', 'product']],
  ['origin', ['生産国', '生産地', '原産国', '原産地', '産地', '国名', '国', 'country', 'origin']],
  ['location', ['location', '所在地']],
  ['region', ['地域', '地区', 'エリア', '州', '県', 'region', 'area', 'state', 'province', 'zone', 'district']],
  ['producer', ['生産者', '農園主', 'producer', 'producers', 'farmer', 'grower', 'owner']],
  ['farm', ['農園名', '農園', '農場', 'farm', 'estate', 'finca', 'hacienda', 'fazenda']],
  ['processor', ['精製所', 'ウォッシングステーション', 'ウォッシング ステーション', 'washing station', 'wet mill', 'mill', 'processor', 'station']],
  ['altitude', ['標高', '高度', 'altitude', 'elevation']],
  ['process', ['精製方法', '精製', '生産処理', '処理方法', '加工方法', 'プロセス', 'process', 'processing', 'method']],
  ['variety', ['品種', 'variety', 'varietal', 'varieties', 'varietals', 'cultivar', 'cultivars']],
  ['roastLevel', ['焙煎度合い', '焙煎度', 'ロースト', 'roast level', 'roast']],
  ['roastDate', ['焙煎日', 'roast date', 'roasted on', 'roasted']],
  ['roaster', ['焙煎所', '焙煎者', '焙煎', 'roaster', 'roastery', 'roasted by']],
  ['ignore', ['規格', 'グレード', 'grade', 'acidity', '酸味', 'tasting notes', 'flavor', 'sweetness', 'body']],
];
const CARD_FIELD_NAMES = { shop: '購入店（焙煎所）', name: '銘柄', origin: '生産地', producer: '生産者', farm: '農園', processor: '精製所', altitude: '標高 (m)', process: '精製方法', variety: '品種', roastLevel: '焙煎度', roastDate: '焙煎日' };
const CARD_LABEL_LIST = CARD_LABELS.flatMap(([key, ls]) => ls.map(l => ({ key, label: l })))
  .sort((a, b) => b.label.length - a.label.length);
const STRICT_LABELS = new Set(['finca', 'hacienda', 'fazenda', 'estate']);
const LEADING_MARK = /^[\s・•●○◆◇■□▶▷►>*\-–—|]+/;
const isAsciiWord = c => /[a-z0-9]/i.test(c || '');

/** 行の先頭が見出しなら { key, rest } を返す */
function matchCardLabel(line) {
  // 「農　園」「標　高」のように字の間を空けた見出しも拾う
  const t = line.replace(LEADING_MARK, '').replace(/^([一-龥]{1,3})((?:\s+[一-龥]){1,3})(?=\s|$)/, (m0, a, b) => a + b.replace(/\s+/g, ''));
  const low = t.toLowerCase();
  for (const { key, label } of CARD_LABEL_LIST) {
    if (!low.startsWith(label)) continue;
    const ascii = /^[a-z ]+$/.test(label);
    const next = t.charAt(label.length);
    if (ascii && isAsciiWord(next)) continue; // "origins" などの途中一致を避ける
    let rest = t.slice(label.length);
    // 英語ラベルは区切り（: や空白）が必要。「Process Washed」も可
    if (ascii && rest && !/^[\s:=|/／()（）\-–—]/.test(rest)) continue;
    // 見出しの直後がひらがななら文章（例:「焙煎したての…」「標高の高い…」）
    if (!ascii && /^[ぁ-ん]/.test(rest)) continue;
    // 銘柄に使われやすい語（Finca El Paraiso など）は「:」が続くときだけ見出しにする
    if (STRICT_LABELS.has(label) && !/^\s*:/.test(rest)) continue;
    // 漢字ラベルの直後に別の漢字が続くとき（例:「国内」）は見出しと見なさない
    if (!ascii && /^[一-龥]/.test(rest) && label.length <= 2) continue;
    rest = stripCardSeparators(rest);
    // 「品種 / Variety: ...」のような併記: 同じ項目の別の見出しを取り除く
    for (let i = 0; i < 2; i++) {
      const again = CARD_LABEL_LIST.find(x => x.key === key && rest.toLowerCase().startsWith(x.label) && !isAsciiWord(rest.charAt(x.label.length)));
      if (!again) break;
      rest = stripCardSeparators(rest.slice(again.label.length));
    }
    return { key, rest };
  }
  return null;
}
function stripCardSeparators(s) {
  return s.replace(/^[\s:=|/()（）\-–—]+/, '').replace(/^[(（][^)）]*[)）]\s*[:]?\s*/, '').trim();
}

function cardAltitude(v) {
  let s = v.replace(/(\d),(?=\d{3})/g, '$1');
  s = s.replace(/\s*(m\.?a\.?s\.?l\.?|masl|meters?|metres?|メートル|m)\b\.?/gi, '').replace(/\s*(m|メートル)$/i, '');
  s = s.replace(/\s*(?:[~〜～\-–—]|to)\s*/gi, ' - ');
  return s.trim();
}
function cardProcess(v) { return v.trim().replace(/\.$/, ''); } // カードの書き方のまま入れる（日本語への置き換えはしない）
function cardRoastLevel(v) {
  const low = v.toLowerCase();
  const map = [
    [/中深|フルシティ|full\s*city|medium[\s-]*dark/, '中深煎り'],
    [/中浅|ハイ|high|medium[\s-]*light|light[\s-]*medium/, '中浅煎り'],
    [/深|フレンチ|イタリアン|french|italian|dark/, '深煎り'],
    [/浅|ライト|シナモン|light|cinnamon|nordic/, '浅煎り'],
    [/中|ミディアム|シティ|city|medium/, '中煎り'],
  ];
  for (const [re, lv] of map) if (re.test(low)) return lv;
  return v;
}
function cardRoastDate(v) {
  let m = v.match(/(20\d{2})\s*[.\/\-年]\s*(\d{1,2})\s*[.\/\-月]\s*(\d{1,2})/);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  m = v.match(/(\d{1,2})\s*[.\/\-]\s*(\d{1,2})\s*[.\/\-]\s*(20\d{2})/); // 日.月.年（欧州式）とみなす
  if (m) return `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`;
  m = v.match(/(\d{1,2})\s*[月\/]\s*(\d{1,2})\s*日?/);
  if (m) {
    const now = new Date();
    let y = now.getFullYear();
    if (+m[1] > now.getMonth() + 1 + 1) y--; // 未来の月なら前年
    return `${y}-${pad(+m[1])}-${pad(+m[2])}`;
  }
  return '';
}
function splitVarieties(v) {
  // 行末の「.」は「,」の読み違いとして区切りにする（「Var. Typica」の途中の「.」は区切らない）
  return v.replace(/\.(?=\s+[A-Z0-9])(?<=\d\.|[A-Z0-9]{2}\.)/g, ',').replace(/\.$/, '').split(/\s*(?:[\/,、，&＋+;；]|\band\b)\s*/i).map(x => x.trim()).filter(Boolean);
}

/** 値が次の行に続いているか。「,」「、」「and」で終わるとき。品種は「,」が「.」と読まれることがあるので「.」も続きとみなす */
function cardContinues(key, val, next) {
  if (/(?:[,、/&]|\band)$/i.test(val)) return true;
  // 「SL-28, SL-34.」のように、すでに「,」で並べた品種の最後が「.」で、次の行が文章でないとき
  return key === 'variety' && /\.$/.test(val) && /[,、]/.test(val) && !!next && !/[。ぁ-ん]/.test(next);
}
const CARD_HEADINGS = /^(coffee information|information|product information|商品情報|コーヒー豆の情報|tasting notes?)$/i;
/** 文字を項目に振り分ける。戻り値 { fields: {key: value}, guessedName, unmatched: [行] } */
function parseCardText(text) {
  const lines = String(text || '').normalize('NFKC').split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const raw = {}; const unmatched = []; let guessedName = '';
  const put = (key, val) => {
    if (!val || key === 'ignore') return;
    if (key === 'variety') raw.variety = [...(raw.variety || []), ...splitVarieties(val)];
    else if (!raw[key]) raw[key] = val;
  };
  const labels = lines.map(l => matchCardLabel(l));
  const used = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = labels[i];
    if (!m) continue;
    used.add(i);
    if (m.rest) {
      let val = m.rest;
      // 値が「,」「、」「and」で終わるときは次の行に続いている
      while (cardContinues(m.key, val, lines[i + 1]) && i + 1 < lines.length && !labels[i + 1]) { val += ' ' + lines[++i]; used.add(i); }
      put(m.key, val);
      continue;
    }
    // 見出しだけの行: 見出しが続けて並ぶ（表を列ごとに読んだ）ときは、続く同じ数の行を順に値にする
    let j = i; const keys = [];
    while (j < lines.length && labels[j] && !labels[j].rest) { keys.push(labels[j].key); used.add(j); j++; }
    let k = 0;
    while (k < keys.length && j < lines.length && !labels[j]) {
      let val = lines[j]; used.add(j); j++;
      while (cardContinues(keys[k], val, lines[j]) && j < lines.length && !labels[j]) { val += ' ' + lines[j]; used.add(j); j++; }
      put(keys[k], val); k++;
    }
    i = j - 1;
  }
  lines.forEach((l, i) => { if (!used.has(i)) unmatched.push(l); });

  const f = {};
  if (raw.name) f.name = raw.name;
  // LOCATION「Gedeb, Yirgachefe / 2,100m」のように標高が同じ行にあるとき
  if (raw.location) {
    const am = raw.location.match(/^(.*?)[\s/,]*((?:\d[\d,.]*\s*(?:[~〜\-–—]|to)\s*)?\d[\d,.]*\s*(?:m|masl|meters?)\.?)\s*$/i);
    if (am) { raw.location = am[1].trim(); if (!raw.altitude) raw.altitude = am[2]; }
  }
  const place = [raw.origin, raw.region, raw.location].filter(Boolean);
  if (place.length) f.origin = place.join(' / ');
  if (raw.producer) f.producer = raw.producer;
  if (raw.farm) f.farm = raw.farm;
  if (raw.processor) f.processor = raw.processor;
  if (raw.altitude) f.altitude = cardAltitude(raw.altitude);
  if (raw.process) f.process = cardProcess(raw.process);
  if (raw.variety && raw.variety.length) f.variety = [...new Set(raw.variety)];
  // 焙煎度は「LIGHT ■■□□ DARK」のような目盛りだと読めないので使わない
  if (raw.roastLevel && !(/light|浅/i.test(raw.roastLevel) && /dark|深/i.test(raw.roastLevel))) {
    const lv = cardRoastLevel(raw.roastLevel);
    if (ROAST_LEVELS.includes(lv)) f.roastLevel = lv;
  }
  if (!f.roastLevel) { // 説明文の頭が「浅煎り。」のようなとき
    const lm = unmatched.map(l => l.match(/^(浅煎り|中浅煎り|中煎り|中深煎り|深煎り)/)).find(Boolean);
    if (lm) f.roastLevel = lm[1];
  }
  if (raw.roastDate) { const d = cardRoastDate(raw.roastDate); if (d) f.roastDate = d; }
  if (raw.roaster) f.shop = raw.roaster;
  // 銘柄の見出しが無いときは、見出しでも文章でもない最初の短い行を候補にする。
  // 英大文字の見出し行が続くとき（「TEMBO TEMBO」「TANZANIA」）はつなげる
  if (!f.name && Object.keys(f).length) {
    const isCand = l => l && !CARD_HEADINGS.test(l) && !/[:。、]/.test(l) && l.length <= 40 && !/^(https?:|www\.|[\w.-]+\.(com|jp|net))/i.test(l);
    const idx = lines.findIndex((l, i) => !used.has(i) && isCand(l));
    if (idx >= 0) {
      guessedName = lines[idx];
      const caps = l => /^[A-Z0-9 &'.\-]+$/.test(l);
      for (let n = idx + 1; caps(guessedName) && n < lines.length && !used.has(n) && caps(lines[n]) && isCand(lines[n]); n++) guessedName += ' ' + lines[n];
    }
  }
  return { fields: f, guessedName, unmatched };
}

/** 豆フォームの欄の今の値 */
function beanFormValue(form, key) {
  if (key === 'variety') return $$('input[name="variety"]', form).map(e => e.value.trim()).filter(Boolean);
  const name = { name: 'brand', altitude: 'altitudeM' }[key] || key;
  return (form.elements[name] && form.elements[name].value || '').trim();
}
function setBeanFormValue(form, key, value) {
  if (key === 'variety') {
    const have = $$('input[name="variety"]', form);
    const current = have.map(e => e.value.trim()).filter(Boolean);
    const add = value.filter(v => !current.includes(v));
    for (const v of add) {
      let empty = $$('input[name="variety"]', form).find(e => !e.value.trim());
      if (!empty) { $('#addVariety').click(); empty = $$('input[name="variety"]', form).pop(); }
      empty.value = v;
      empty.dispatchEvent(new Event('input', { bubbles: true }));
    }
    document.activeElement && document.activeElement.blur && document.activeElement.blur();
    return;
  }
  const name = { name: 'brand', altitude: 'altitudeM' }[key] || key;
  const el = form.elements[name];
  if (!el) return;
  if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === value || o.text === value)) {
    el.insertAdjacentHTML('beforeend', `<option>${esc(value)}</option>`);
  }
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function openCardImport(form) {
  const ov = document.createElement('div');
  ov.className = 'sheet-overlay';
  ov.setAttribute('data-testid', 'card-import');
  ov.innerHTML = `<div class="sheet" role="dialog" aria-label="豆のカードから入力">
    <h2 style="margin-top:0">豆のカードから入力</h2>
    <ol class="small card-howto">
      <li>カメラでカードを撮る</li>
      <li>写真アプリでその写真を開き、文字を長押し →「すべてを選択」→「コピー」</li>
      <li>このアプリに戻り、下の「貼り付けて振り分ける」を押す</li>
    </ol>
    <button type="button" class="btn primary block" data-act="paste" data-testid="card-paste">📋 貼り付けて振り分ける</button>
    <p class="hint">貼り付けがうまくいかないときは、下の欄を長押しして「ペースト」してから「項目に振り分ける」を押してください。</p>
    <textarea id="cardText" data-testid="card-text" rows="7" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="ここにカードの文字を入れます"></textarea>
    <div class="btn-row">
      <button type="button" class="btn" data-act="cancel" data-testid="card-cancel">閉じる</button>
      <button type="button" class="btn primary" data-act="parse" data-testid="card-parse">項目に振り分ける</button>
    </div>
    <div id="cardResult"></div>
  </div>`;
  document.body.appendChild(ov);
  const close = () => { ov.remove(); if (currentCleanup === close) currentCleanup = null; };
  currentCleanup = close;
  const ta = $('#cardText', ov), result = $('#cardResult', ov);
  $('[data-act=cancel]', ov).onclick = close;
  $('[data-act=paste]', ov).onclick = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (!t || !t.trim()) { toast('コピーした文字がありません。写真の文字をコピーしてから押してください'); return; }
      ta.value = t;
      $('[data-act=parse]', ov).click();
    } catch (_) {
      ta.focus();
      toast('欄を長押しして「ペースト」してから「項目に振り分ける」を押してください', 4000);
    }
  };
  $('[data-act=parse]', ov).onclick = () => {
    const { fields, guessedName, unmatched } = parseCardText(ta.value);
    const rows = [];
    const order = ['name', 'shop', 'origin', 'producer', 'farm', 'processor', 'altitude', 'process', 'variety', 'roastLevel', 'roastDate'];
    for (const key of order) {
      let value = fields[key], guessed = false;
      if (key === 'name' && !value && guessedName) { value = guessedName; guessed = true; }
      if (value == null || (Array.isArray(value) && !value.length)) continue;
      const cur = beanFormValue(form, key);
      const curText = Array.isArray(cur) ? cur.join(' / ') : cur;
      const valText = Array.isArray(value) ? value.join(' / ') : value;
      const same = key === 'variety' ? value.every(v => cur.includes(v)) : cur === value;
      // 空の欄だけ最初からチェック。入力済みの欄は上書きしない（自分で選べる）
      const checked = !same && (key === 'variety' || !cur);
      rows.push({ key, value, valText, curText, checked, same, guessed });
    }
    if (!rows.length) {
      result.innerHTML = `<div class="notice" data-testid="card-none">項目に当てはまる文字が見つかりませんでした。「品種: ゲイシャ」のように見出しの付いた行を読み取ります。</div>`;
      return;
    }
    result.innerHTML = `<div class="label" style="margin:12px 0 6px">入力する項目を選んでください</div>
      <ul class="card-fields">${rows.map((r, i) => `<li><label class="checkline" data-testid="card-field-${r.key}">
        <input type="checkbox" data-i="${i}" ${r.checked ? 'checked' : ''} ${r.same ? 'disabled' : ''}>
        <span><span class="small muted">${esc(CARD_FIELD_NAMES[r.key])}${r.guessed ? '（1行目から推測）' : ''}</span><br><strong>${esc(r.valText)}</strong>
        ${r.same ? '<br><span class="small muted">入力済みと同じ</span>' : r.curText ? `<br><span class="small muted">${r.key === 'variety' ? '今の品種に追加' : `今の値「${esc(r.curText)}」を置き換え`}</span>` : ''}</span>
      </label></li>`).join('')}</ul>
      ${unmatched.length ? `<details class="small" style="margin-top:8px"><summary>使わなかった行（${unmatched.length}）</summary><div class="muted pre" data-testid="card-unmatched">${esc(unmatched.join('\n'))}</div></details>` : ''}
      <button type="button" class="btn primary block" data-testid="card-apply" id="cardApply" style="margin-top:12px">選んだ項目を入力する</button>`;
    result.scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('#cardApply', ov).onclick = () => {
      let n = 0;
      $$('input[type=checkbox][data-i]', result).forEach(cb => {
        if (!cb.checked) return;
        const r = rows[+cb.dataset.i];
        setBeanFormValue(form, r.key, r.value); n++;
      });
      dirty = dirty || n > 0;
      close();
      toast(n ? `${n}項目を入力しました。内容を確かめて保存してください` : '入力した項目はありません');
    };
  };
}

/* ---------------- カメラで色を取る ---------------- */
/** 画像の (cx, cy) を中心とした size 四方の平均色。明るすぎる反射(テカリ)は除外 */
function sampleColor(ctx, cx, cy, size) {
  const x = Math.max(0, Math.round(cx - size / 2)), y = Math.max(0, Math.round(cy - size / 2));
  const w = Math.max(1, Math.min(size, ctx.canvas.width - x)), h = Math.max(1, Math.min(size, ctx.canvas.height - y));
  const d = ctx.getImageData(x, y, w, h).data;
  let r = 0, g = 0, b = 0, n = 0, r2 = 0, g2 = 0, b2 = 0, n2 = 0;
  for (let i = 0; i < d.length; i += 4) {
    r2 += d[i]; g2 += d[i + 1]; b2 += d[i + 2]; n2++;
    if (d[i] > 250 && d[i + 1] > 250 && d[i + 2] > 250) continue;
    r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
  }
  if (n < n2 * 0.3) { r = r2; g = g2; b = b2; n = n2; }
  const hx = v => Math.round(v / n).toString(16).padStart(2, '0');
  return ('#' + hx(r) + hx(g) + hx(b)).toUpperCase();
}

function openColorCamera(onPick, fileInput) {
  const ov = document.createElement('div');
  ov.className = 'cam-overlay';
  ov.setAttribute('data-testid', 'color-camera');
  ov.innerHTML = `
    <div class="cam-stage">
      <video playsinline autoplay muted></video>
      <canvas class="photo" hidden></canvas>
      <div class="reticle"></div>
    </div>
    <div class="cam-msg">ラベルの色を中央の枠に合わせてください</div>
    <div class="cam-bar">
      <span class="color-swatch" data-testid="color-camera-swatch"></span><span class="cam-hex" data-testid="color-camera-hex">—</span>
    </div>
    <div class="cam-actions">
      <button type="button" class="btn" data-act="cancel">キャンセル</button>
      <button type="button" class="btn" data-act="photo">写真から</button>
      <button type="button" class="btn primary" data-act="ok" data-testid="color-camera-ok" disabled>この色に決定</button>
    </div>`;
  document.body.appendChild(ov);
  const video = $('video', ov), photo = $('canvas.photo', ov), reticle = $('.reticle', ov);
  const sw = $('.color-swatch', ov), hexEl = $('.cam-hex', ov), okBtn = $('[data-act=ok]', ov), msg = $('.cam-msg', ov);
  const work = document.createElement('canvas');
  const wctx = work.getContext('2d', { willReadFrequently: true });
  let stream = null, timer = null, current = '';
  const show = h => { current = h; sw.style.background = h; hexEl.textContent = h; okBtn.disabled = !h; };
  const close = () => {
    clearInterval(timer);
    if (stream) stream.getTracks().forEach(t => t.stop());
    ov.remove();
    if (currentCleanup === close) currentCleanup = null;
  };
  currentCleanup = close; // 画面移動時にもカメラを止める
  $('[data-act=cancel]', ov).onclick = close;
  okBtn.onclick = () => { if (current) onPick(current); close(); };

  // 写真から: 撮影/選択した画像をタップした場所の色を取る（画像は保存しない）
  const usePhoto = () => {
    fileInput.value = '';
    fileInput.onchange = () => {
      const f = fileInput.files && fileInput.files[0];
      if (!f) return;
      const img = new Image();
      img.onload = () => {
        clearInterval(timer);
        if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
        video.hidden = true; photo.hidden = false;
        const scale = Math.min(1, 1200 / Math.max(img.width, img.height));
        photo.width = Math.round(img.width * scale); photo.height = Math.round(img.height * scale);
        const pctx = photo.getContext('2d', { willReadFrequently: true });
        pctx.drawImage(img, 0, 0, photo.width, photo.height);
        URL.revokeObjectURL(img.src);
        const pick = (cx, cy) => {
          show(sampleColor(pctx, cx, cy, Math.max(6, Math.round(Math.min(photo.width, photo.height) / 40))));
          const rect = photo.getBoundingClientRect(), stage = photo.parentElement.getBoundingClientRect();
          reticle.style.left = (rect.left - stage.left + cx / photo.width * rect.width) + 'px';
          reticle.style.top = (rect.top - stage.top + cy / photo.height * rect.height) + 'px';
        };
        pick(photo.width / 2, photo.height / 2);
        msg.textContent = '色を取りたい場所をタップしてください';
        photo.onclick = ev => {
          const rect = photo.getBoundingClientRect();
          pick((ev.clientX - rect.left) / rect.width * photo.width, (ev.clientY - rect.top) / rect.height * photo.height);
        };
      };
      img.src = URL.createObjectURL(f);
    };
    fileInput.click();
  };
  $('[data-act=photo]', ov).onclick = usePhoto;

  // ライブカメラ（使えなければ「写真から」と色コード入力で代替）
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    msg.textContent = 'この環境ではカメラ映像を使えません。「写真から」で写真を選ぶか、「キャンセル」で閉じて色コード（例 #00FFFF）を入力してください。';
    return;
  }
  navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }).then(s => {
    if (!ov.isConnected) { s.getTracks().forEach(t => t.stop()); return; }
    stream = s;
    video.srcObject = s;
    timer = setInterval(() => {
      if (!video.videoWidth) return;
      const vw = video.videoWidth, vh = video.videoHeight, size = Math.round(Math.min(vw, vh) / 12);
      work.width = size; work.height = size;
      wctx.drawImage(video, (vw - size) / 2, (vh - size) / 2, size, size, 0, 0, size, size);
      show(sampleColor(wctx, size / 2, size / 2, size));
    }, 200);
  }).catch(err => {
    console.warn('camera', err);
    msg.textContent = 'カメラを使えませんでした（許可されていない可能性があります）。「写真から」で写真を選ぶか、「キャンセル」で閉じて色コード（例 #00FFFF）を入力してください。';
  });
}

/* ---------------- レシピ ---------------- */
async function viewRecipeList() {
  setHeader('レシピ'); setTab('recipes');
  const [recipes, brews, photos] = await Promise.all([db.all('recipes'), db.all('brews'), devicePhotoMap()]);
  const count = new Map();
  for (const b of brews) count.set(b.recipeId, (count.get(b.recipeId) || 0) + 1);
  let html = '';
  for (const dev of deviceList(recipes)) {
    const rs = recipes.filter(r => r.device === dev).sort(byNameJa);
    if (!rs.length) continue;
    html += `<h2>${esc(deviceLabel(dev))}</h2><ul class="list">` + rs.map(r => swipeItem('recipes', r.id, `#/recipes/${esc(r.id)}`, `<div class="item recipe-item">
      ${deviceThumb(r.device, photos)}
      <div class="recipe-body">
        <div class="row1"><span>${esc(recipeSummary(r))}</span><span>${count.get(r.id) || 0}回</span></div>
        <div class="main">${esc(r.name)}</div>
        ${r.steps && r.steps.length ? `<div class="sub">${r.steps.length}ステップ</div>` : ''}
      </div>
    </div>`)).join('') + '</ul>';
  }
  view().innerHTML = (html || '<div class="empty">まだレシピが登録されていません。<br>右下の「＋」から登録しましょう。</div>')
    + '<a class="fab" data-testid="add-button" href="#/recipes/new" aria-label="レシピを登録">＋</a>';
  enableSwipe(view(), (kind, id) => deleteWithUndo('recipes', id, 'レシピ', viewRecipeList));
}

async function viewRecipeDetail(id) {
  setTab('recipes');
  const r = await db.get('recipes', id);
  if (!r) { setHeader('レシピ', '#/recipes'); view().innerHTML = '<div class="empty">レシピが見つかりません。</div>'; return; }
  setHeader('レシピ', '#/recipes');
  const brews = (await db.all('brews')).filter(b => b.recipeId === id).sort((a, b) => new Date(b.brewedAt) - new Date(a.brewedAt));
  const photos = await devicePhotoMap();
  view().innerHTML = `
    <div class="card">
      <div class="detail-thumb">${deviceThumb(r.device, photos)}</div>
      <div class="main"><strong>${esc(r.name)}</strong> <span class="badge">${esc(deviceLabel(r.device))}</span></div>
      <dl class="kv" style="margin-top:8px">
        <dt>豆の量</dt><dd>${r.doseG != null ? esc(r.doseG) + ' g' : '—'}</dd>
        <dt>湯量</dt><dd>${r.waterMl != null ? esc(r.waterMl) + ' ml' : '—'}${ratio(r) ? `<span class="muted small">（${esc(ratio(r))}）</span>` : ''}</dd>
        <dt>湯温</dt><dd>${r.waterTempC != null ? esc(r.waterTempC) + ' ℃' : '—'}</dd>
        <dt>挽き目</dt><dd>${r.grindSize ? esc(r.grindSize) : '—'}</dd>
        <dt>グラインダー</dt><dd>${r.grinder ? esc(r.grinder) : '—'}</dd>
      </dl>
      ${r.steps && r.steps.length ? `<div class="label" style="margin-top:10px">ステップ</div><ol class="steps">${r.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
    </div>
    <div class="btn-row">
      <a class="btn primary" data-testid="use-recipe-button" href="#/brews/new" id="useBtn">このレシピで記録</a>
      <a class="btn" data-testid="edit-button" href="#/recipes/${esc(r.id)}/edit">編集・別レシピ保存</a>
    </div>
    <h2>このレシピの記録（${brews.length}件）</h2>
    ${brews.length ? '<ul class="list">' + brews.slice(0, 20).map(b => `<li data-testid="list-item"><a href="#/brews/${esc(b.id)}"><div class="item">
      <div class="row1"><span>${esc(fmtDateTime(b.brewedAt))}</span>${b.recipeModified ? '<span class="badge">変更あり</span>' : ''}</div>
      <div class="main">${esc(b.beanName || '')}</div>
      ${b.tasteComment ? `<div class="comment">${esc(b.tasteComment)}</div>` : ''}
    </div></a></li>`).join('') + '</ul>' : '<div class="empty">まだ記録はありません。</div>'}
  `;
  $('#useBtn').addEventListener('click', async e => {
    e.preventDefault();
    await db.setMeta('preselectRecipeId', r.id);
    go('#/brews/new');
  });
}

async function viewRecipeForm(id, ret) {
  setTab('recipes');
  let r = { name: '', device: '', doseG: null, waterMl: null, waterTempC: null, grinder: '', grindSize: '', steps: [] };
  let usedCount = 0;
  if (id) {
    const x = await db.get('recipes', id);
    if (!x) { setHeader('レシピ', '#/recipes'); view().innerHTML = '<div class="empty">レシピが見つかりません。</div>'; return; }
    r = x;
    usedCount = (await db.all('brews')).filter(b => b.recipeId === id).length;
    setHeader('レシピを編集', `#/recipes/${id}`);
  } else setHeader('レシピを登録', ret === 'brew' ? brewReturnHash() : '#/recipes');
  const allRecipes = await db.all('recipes');
  const allBrews = await db.all('brews');
  const devs = deviceList(allRecipes, allBrews);
  updateGrinderOptions(allRecipes, allBrews);

  view().innerHTML = `<form id="recipeForm" novalidate>
    <div class="field"><label for="recipeLabel">レシピ名<span class="req">必須</span></label><input id="recipeLabel" data-testid="recipe-name" name="recipeLabel" type="text" value="${esc(r.name)}" required placeholder="例: 4:6メソッド / スイッチ ハイブリッド"></div>
    ${recipeFieldsHTML(r, '', devs, true)}
    ${id ? `
      <div class="notice small">「上書き保存」しても、過去の記録に残っているレシピ内容は変わりません（記録ごとに使った内容を保存しています）。</div>
      <div class="btn-row">
        <button class="btn primary" data-testid="save-button" type="submit" data-mode="overwrite">上書き保存</button>
        <button class="btn" data-testid="save-as-new-button" type="submit" data-mode="copy">別レシピとして保存</button>
      </div>
      <div class="btn-row"><button type="button" class="btn danger" data-testid="delete-button" id="delBtn" ${usedCount ? 'disabled' : ''}>このレシピを削除</button></div>
      ${usedCount ? `<p class="hint">このレシピは${usedCount}件の記録で使われているため削除できません。</p>` : ''}
    ` : '<button class="btn primary block" data-testid="save-button" type="submit" data-mode="new">保存</button>'}
  </form>`;
  const form = $('#recipeForm');
  trackDirty(form);
  bindCombos(form);

  // 器具の写真（器具ごとに1枚。レシピ一覧のサムネイルに使う。保存はこの場ですぐ）
  const photoRow = $('#devicePhotoRow'), photoFile = $('#devicePhotoFile');
  const renderPhotoRow = async () => {
    const dev = normalizeDevice(form.elements.device.value);
    const photos = await devicePhotoMap();
    const has = dev && photos.has(dev);
    photoRow.innerHTML = `<span class="label">器具の写真</span>
      <div class="device-photo">${deviceThumb(dev, photos)}
        <div class="device-photo-btns">
          <button type="button" class="btn" id="setPhoto" data-testid="device-photo-button" ${dev ? '' : 'disabled'}>${has ? '写真を変える' : '写真を設定'}</button>
          ${has ? '<button type="button" class="btn" id="clearPhoto" data-testid="device-photo-clear">外す</button>' : ''}
        </div>
      </div>
      <div class="hint">${dev ? `「${esc(deviceLabel(dev))}」のレシピすべてに表示されます。` : '器具を入力すると設定できます。'}写真はこのiPhoneの中にだけ保存します。</div>`;
    const setBtn = $('#setPhoto', photoRow);
    if (setBtn) setBtn.onclick = () => { photoFile.value = ''; photoFile.click(); };
    const clr = $('#clearPhoto', photoRow);
    if (clr) clr.onclick = async () => { await db.del('devices', dev); toast('写真を外しました'); renderPhotoRow(); };
  };
  photoFile.addEventListener('input', e => e.stopPropagation()); // 写真はその場で保存するので「未保存」扱いにしない
  photoFile.addEventListener('change', async e => {
    e.stopPropagation();
    const f = photoFile.files && photoFile.files[0];
    const dev = normalizeDevice(form.elements.device.value);
    if (!f || !dev) return;
    try {
      const photo = await imageToThumb(f);
      await db.put('devices', { id: dev, photo, updatedAt: nowISO() });
      toast('写真を設定しました');
      renderPhotoRow();
    } catch (e) { toast(e.message); }
  });
  form.elements.device.addEventListener('change', renderPhotoRow);
  form.elements.device.addEventListener('blur', renderPhotoRow);
  renderPhotoRow();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const mode = (e.submitter && e.submitter.dataset.mode) || (id ? 'overwrite' : 'new');
    const errors = [];
    let name = form.elements.recipeLabel.value.trim();
    if (!name) errors.push(['recipeLabel', 'レシピ名を入力してください']);
    const content = readRecipeFields(form, errors);
    if (mode === 'copy' && name === r.name) name = r.name + '（コピー）';
    if (name && allRecipes.some(x => x.name === name && (mode !== 'overwrite' || x.id !== id))) errors.push(['recipeLabel', '同じ名前のレシピがあります。別の名前にしてください']);
    showErrors(form, errors);
    if (errors.length) return;
    const now = nowISO();
    let rec;
    if (mode === 'overwrite') rec = { ...r, name, ...content, updatedAt: now };
    else rec = { id: uid(), name, ...content, basedOnRecipeId: mode === 'copy' ? id : null, createdAt: now, updatedAt: now };
    await db.put('recipes', rec);
    if (mode === 'overwrite' && name !== r.name) {
      const brews = (await db.all('brews')).filter(x => x.recipeId === id);
      for (const br of brews) await db.put('brews', { ...br, recipeName: name });
    }
    toast(mode === 'copy' ? `「${name}」として保存しました` : '保存しました');
    if (ret === 'brew') { await db.setMeta('preselectRecipeId', rec.id); go(brewReturnHash(), { replace: true }); }
    else go(`#/recipes/${rec.id}`, { replace: true });
  });
  const del = $('#delBtn');
  if (del) del.addEventListener('click', async () => {
    if (!confirm(`「${r.name}」を削除しますか？`)) return;
    await db.del('recipes', id);
    toast('削除しました');
    go('#/recipes', { replace: true });
  });
}

/* ---------------- データ（書き出し・読み込み） ---------------- */
/** 豆の属性（書き出し用。v1.0 のデータには無い項目は空文字） */
function beanContent(b) {
  return {
    origin: b.origin || '', producer: b.producer || '', farm: b.farm || '', processor: b.processor || '', altitudeM: b.altitudeM || '', process: b.process || '', varieties: beanVarieties(b),
    roastLevel: b.roastLevel || '', roastDate: b.roastDate || '', shop: b.shop || '', colorHex: normalizeHex(b.colorHex),
  };
}
async function buildExport() {
  const [beans, recipes, brews, devices] = await Promise.all([db.all('beans'), db.all('recipes'), db.all('brews'), db.all('devices')]);
  const beanMap = new Map(beans.map(b => [b.id, b]));
  beans.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  recipes.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  brews.sort((a, b) => new Date(a.brewedAt) - new Date(b.brewedAt));
  return {
    format: EXPORT_FORMAT,
    schemaVersion: SCHEMA_VERSION,
    appVersion: APP_VERSION,
    exportedAt: nowISO(),
    description: 'コーヒー抽出記録。brews の各記録には、その時に使った豆(bean)とレシピ内容(recipe, 注湯ステップ含む)が含まれます。recipeModified=true は登録済みレシピから一部変更して抽出したことを示します。bean.colorHex はパッケージの色ラベル(#RRGGBB)、altitudeM は標高(m, 範囲の場合あり)、origin は生産地、producer は生産者、farm は農園、varieties は品種(複数可)です。extractionYieldPct は抽出収率EXT(%)、tdsPct は TDS(%) です。recipe.grinder はグラインダー（機種名）、grindSize はその挽き目です。bypassAmount は抽出後の加水（バイパス）の量、totalAmount は総コーヒー量（yieldAmount + bypassAmount、単位は yieldUnit）です。devices は器具の写真(サムネイル用の画像データ)で、分析には使いません。',
    counts: { beans: beans.length, recipes: recipes.length, brews: brews.length, devices: devices.length },
    beans: beans.map(b => ({ id: b.id, name: b.name, ...beanContent(b), createdAt: b.createdAt, updatedAt: b.updatedAt })),
    recipes: recipes.map(r => ({ id: r.id, name: r.name, ...recipeContent(r), basedOnRecipeId: r.basedOnRecipeId || null, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    // 器具の写真（レシピ一覧のサムネイル用。分析には不要。photo は JPEG の data URL）
    devices: devices.filter(d => d.photo).map(d => ({ device: d.id, photo: d.photo, updatedAt: d.updatedAt || '' })),
    brews: brews.map(b => {
      const bean = beanMap.get(b.beanId);
      const daysSinceRoast = bean ? daysBetween(bean.roastDate, b.brewedAt) : null;
      return {
        id: b.id,
        brewedAt: b.brewedAt,
        beanId: b.beanId,
        beanName: bean ? bean.name : (b.beanName || ''),
        bean: bean ? beanContent(bean) : null,
        daysSinceRoast,
        recipeId: b.recipeId,
        recipeName: b.recipeName || '',
        recipeModified: !!b.recipeModified,
        recipe: recipeContent(b.recipe || {}),
        brewTimeSec: b.brewTimeSec ?? null,
        brewTime: b.brewTimeSec != null ? fmtDuration(b.brewTimeSec) : '',
        yieldAmount: b.yieldAmount ?? null,
        yieldUnit: b.yieldUnit || 'ml',
        bypassAmount: b.bypassAmount ?? null,
        totalAmount: totalAmount(b.yieldAmount, b.bypassAmount),
        extractionYieldPct: b.extractionYieldPct ?? null,
        tdsPct: b.tdsPct ?? null,
        tasteComment: b.tasteComment || '',
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
      };
    }),
  };
}

/** JSONを書き出す（共有シート → ファイルに保存）。保存できたら true */
async function exportBackup() {
  const data = await buildExport();
  const text = JSON.stringify(data, null, 2);
  const name = exportFileName();
  const file = new File([text], name, { type: 'application/json' });
  let done = false;
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      done = true;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') { toast('書き出しをキャンセルしました'); return false; }
    console.warn('share failed, fallback to download', e);
  }
  if (!done) {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  await db.setMeta('lastExportAt', nowISO());
  await db.setMeta('backupSnoozeUntil', null);
  toast(`✓ バックアップ完了（記録${data.counts.brews}件）`, 3500);
  return true;
}

/* ---- 定期バックアップのお知らせ ---- */
async function getBackupSchedule() { return (await db.getMeta('backupSchedule')) || 'monthly'; }
/** 直近の「バックアップする日」（その日の0時）。monthly=月末日 / weekly=日曜 */
function lastBackupDue(schedule, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (schedule === 'weekly') return new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay());
  const lastOfThisMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0);
  if (today.getTime() === lastOfThisMonth.getTime()) return today;
  return new Date(today.getFullYear(), today.getMonth(), 0); // 先月末
}
/** 次にお知らせが出る日の説明 */
function nextDueText(schedule, lastExport) {
  if (schedule === 'off') return 'お知らせはオフです';
  const due = lastBackupDue(schedule);
  const fmt = d => `${d.getMonth() + 1}/${d.getDate()}`;
  if (!lastExport || new Date(lastExport) < due) return `${fmt(due)} の分がまだです`;
  let next;
  if (schedule === 'weekly') next = new Date(due.getFullYear(), due.getMonth(), due.getDate() + 7);
  else { const t = new Date(); next = new Date(t.getFullYear(), t.getMonth() + 1, 0); if (next <= due) next = new Date(t.getFullYear(), t.getMonth() + 2, 0); }
  return `次は ${fmt(next)} 以降`;
}
/** お知らせを出すべきか（記録が1件以上あり、直近の期日以降に書き出していない） */
async function backupDue() {
  // データ画面の「お知らせを試す」から来たときは、期日に関係なく1回だけ表示
  if (await db.getMeta('backupPreview')) { await db.setMeta('backupPreview', null); return { schedule: await getBackupSchedule(), due: new Date(), preview: true }; }
  const schedule = await getBackupSchedule();
  if (schedule === 'off') return null;
  const [last, snooze, brews] = await Promise.all([db.getMeta('lastExportAt'), db.getMeta('backupSnoozeUntil'), db.all('brews')]);
  if (!brews.length) return null;
  const due = lastBackupDue(schedule);
  if (last && new Date(last) >= due) return null;
  if (snooze && new Date(snooze) > new Date()) return null;
  return { schedule, due };
}

/** 読み込みデータの検証・正規化。問題があれば Error を投げる */
function normalizeImport(data) {
  if (!data || typeof data !== 'object') throw new Error('JSONの形式が正しくありません');
  if (data.format !== EXPORT_FORMAT) throw new Error('このアプリで書き出したファイルではありません');
  if (typeof data.schemaVersion !== 'number' || data.schemaVersion > SCHEMA_VERSION) throw new Error('新しいバージョンのアプリで書き出されたファイルです。アプリを更新してください');
  for (const k of STORES) if (!Array.isArray(data[k])) throw new Error(`${k} のデータがありません`);
  const str = v => (v == null ? '' : String(v));
  const num = v => (v == null || v === '' || !isFinite(Number(v)) ? null : Number(v));
  const pctIn = (v, max) => { const n = num(v); return n != null && n > 0 && n <= max ? n : null; }; // 範囲外は未入力扱い
  const seen = new Set();
  const checkId = (x, kind, i) => {
    if (!x || typeof x !== 'object' || !x.id) throw new Error(`${kind} の${i + 1}件目にIDがありません`);
    const key = kind + ':' + x.id;
    if (seen.has(key)) throw new Error(`${kind} にIDの重複があります`);
    seen.add(key);
  };
  const beans = data.beans.map((b, i) => {
    checkId(b, 'beans', i);
    // 古い版に無い項目は空で補う（v1: processor など無し、v1〜3: 品種は単一の variety、producer / farm 無し）
    const varieties = [...new Set(Array.isArray(b.varieties) ? b.varieties.map(str).map(v => v.trim()).filter(Boolean) : (str(b.variety).trim() ? [str(b.variety).trim()] : []))];
    return {
      id: str(b.id), name: str(b.name) || '(名称なし)', origin: str(b.origin), producer: str(b.producer), farm: str(b.farm), processor: str(b.processor), altitudeM: str(b.altitudeM), process: str(b.process), varieties,
      roastLevel: str(b.roastLevel), roastDate: str(b.roastDate), shop: str(b.shop), colorHex: normalizeHex(b.colorHex), createdAt: str(b.createdAt) || nowISO(), updatedAt: str(b.updatedAt) || nowISO(),
    };
  });
  const rc = r => ({ device: normalizeDevice(r && r.device), doseG: num(r && r.doseG), waterMl: num(r && r.waterMl), waterTempC: num(r && r.waterTempC), grinder: str(r && r.grinder), grindSize: str(r && r.grindSize), steps: Array.isArray(r && r.steps) ? r.steps.map(str).filter(Boolean) : [] });
  const recipes = data.recipes.map((r, i) => {
    checkId(r, 'recipes', i);
    return { id: str(r.id), name: str(r.name) || '(名称なし)', ...rc(r), basedOnRecipeId: r.basedOnRecipeId ? str(r.basedOnRecipeId) : null, createdAt: str(r.createdAt) || nowISO(), updatedAt: str(r.updatedAt) || nowISO() };
  });
  const brews = data.brews.map((b, i) => {
    checkId(b, 'brews', i);
    if (!b || !b.brewedAt || isNaN(new Date(b.brewedAt))) throw new Error(`brews の${i + 1}件目の日時が正しくありません`);
    return {
      id: str(b.id), brewedAt: str(b.brewedAt), beanId: str(b.beanId), beanName: str(b.beanName), recipeId: str(b.recipeId), recipeName: str(b.recipeName),
      recipe: rc(b.recipe), recipeModified: !!b.recipeModified, brewTimeSec: num(b.brewTimeSec), yieldAmount: num(b.yieldAmount), yieldUnit: b.yieldUnit === 'g' ? 'g' : 'ml', bypassAmount: (v => v != null && v > 0 && v <= 5000 ? v : null)(num(b.bypassAmount)),
      extractionYieldPct: pctIn(b.extractionYieldPct, 100), tdsPct: pctIn(b.tdsPct, 30),
      tasteComment: str(b.tasteComment), createdAt: str(b.createdAt) || nowISO(), updatedAt: str(b.updatedAt) || nowISO(),
    };
  });
  // schemaVersion 3 から: 器具の写真。無いファイル（v1/v2）では今の写真を残す
  let devices = null;
  if (Array.isArray(data.devices)) {
    devices = data.devices
      .filter(d => d && d.device && typeof d.photo === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(d.photo) && d.photo.length < 2000000)
      .map(d => ({ id: normalizeDevice(d.device), photo: d.photo, updatedAt: str(d.updatedAt) }));
  }
  return { beans, recipes, brews, ...(devices ? { devices } : {}) };
}

function exportFileName() {
  const d = new Date();
  return `coffee-log-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
}

async function viewData() {
  setHeader('データ'); setTab('data');
  const [beans, recipes, brews, lastExport] = await Promise.all([db.all('beans'), db.all('recipes'), db.all('brews'), db.getMeta('lastExportAt')]);
  let persisted = null;
  try { if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted(); } catch (_) {}
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const daysSince = lastExport ? Math.floor((Date.now() - new Date(lastExport)) / 86400000) : null;
  const schedule = await getBackupSchedule();
  view().innerHTML = `
    <div class="card">
      <dl class="kv">
        <dt>記録</dt><dd>${brews.length}件</dd>
        <dt>豆</dt><dd>${beans.length}件</dd>
        <dt>レシピ</dt><dd>${recipes.length}件</dd>
        <dt>前回書き出し</dt><dd>${lastExport ? `${esc(fmtDateTime(lastExport))}${daysSince >= 14 ? ' <span class="badge">そろそろバックアップを</span>' : ''}` : '<span class="muted">まだありません</span>'}</dd>
      </dl>
    </div>

    <h2>書き出し（バックアップ）</h2>
    <div class="card">
      <p class="small" style="margin-top:0">全データを1つのJSONファイルに書き出します。iCloud Drive の「Coffee Log Apps」フォルダなどに保存しておくと、機種変更時の復元や Claude での分析に使えます。</p>
      <button class="btn primary block" data-testid="export-button" id="exportBtn">JSONを書き出す</button>
      <div class="hint">共有シートが開いたら「ファイルに保存」を選んでください。一度 iCloud Drive の保存先を選ぶと、次回からその場所が最初に出ます。</div>
      <div class="field" style="margin:14px 0 0"><label for="backupSchedule">定期バックアップのお知らせ</label>
        <select id="backupSchedule" data-testid="backup-schedule">
          ${[['monthly', '毎月末'], ['weekly', '毎週日曜'], ['off', 'お知らせしない']].map(([v, l]) => `<option value="${v}" ${schedule === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <div class="hint">その日を過ぎて最初にアプリを開いたとき、記録画面の上にお知らせを出します（${esc(nextDueText(schedule, lastExport))}）。ボタン1つで保存できます。</div>
        <button type="button" class="btn block" id="backupPreviewBtn" data-testid="backup-preview" style="margin-top:8px">お知らせを今すぐ表示して試す</button></div>
    </div>

    <h2>読み込み（復元）</h2>
    <div class="card">
      <p class="small" style="margin-top:0">書き出したJSONファイルから復元します。<strong>今このアプリにあるデータはすべて置き換わります。</strong></p>
      <input type="file" data-testid="import-input" id="importFile" accept="application/json,.json" hidden>
      <button class="btn block" data-testid="import-button" id="importBtn">JSONファイルを選んで読み込む</button>
    </div>

    <h2>このアプリについて</h2>
    <div class="card small">
      <dl class="kv">
        <dt>バージョン</dt><dd>${APP_VERSION} <button type="button" class="btn" id="updateBtn" data-testid="update-button" style="padding:4px 12px;font-size:14px;margin-left:6px">最新版を確認</button></dd>
        <dt>起動方法</dt><dd>${standalone ? 'ホーム画面から起動中' : '<strong>ブラウザのタブで表示中</strong><br>ホーム画面版とはデータが別です。共有メニューの「ホーム画面に追加」から追加し、アイコンから開いてください。'}</dd>
        <dt>保存の保護</dt><dd>${persisted === true ? '有効' : persisted === false ? '未許可（ホーム画面版なら通常は問題ありません）' : '不明'}</dd>
      </dl>
    </div>
  `;

  $('#updateBtn').addEventListener('click', checkForUpdate);
  $('#exportBtn').addEventListener('click', async () => { if (await exportBackup()) viewData(); });
  $('#backupPreviewBtn').addEventListener('click', async () => { await db.setMeta('backupPreview', true); go('#/brews'); });
  $('#backupSchedule').addEventListener('change', async e => {
    await db.setMeta('backupSchedule', e.target.value);
    await db.setMeta('backupSnoozeUntil', null);
    toast(e.target.value === 'off' ? 'お知らせをオフにしました' : 'お知らせの設定を保存しました');
  });

  const fileInput = $('#importFile');
  $('#importBtn').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    let parsed;
    try {
      const text = await f.text();
      parsed = normalizeImport(JSON.parse(text));
    } catch (e) {
      alert('読み込めませんでした: ' + (e instanceof SyntaxError ? 'JSONファイルとして読めません' : e.message));
      return;
    }
    const msg = `次の内容で置き換えます。\n記録 ${parsed.brews.length}件 / 豆 ${parsed.beans.length}件 / レシピ ${parsed.recipes.length}件\n\n現在のデータ（記録 ${brews.length}件）は消えます。よろしいですか？`;
    if (!confirm(msg)) return;
    try {
      await db.replaceAll(parsed);
    } catch (e) {
      alert('読み込み中にエラーが発生しました。データは変更されていません。\n' + e.message);
      return;
    }
    toast('読み込みました');
    viewData();
  });
}

/* ---------------- 更新（Service Worker） ---------------- */
let swReg = null;
function setupServiceWorker() {
  if (!('serviceWorker' in navigator) || !(location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) return;
  const hadController = !!navigator.serviceWorker.controller;
  // 新しい版の Service Worker に切り替わったら、入力中でなければ画面を読み直して新しい版にする
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded) return;
    if (dirty) { toast('新しい版があります。保存後にアプリを開き直すと切り替わります', 4000); return; }
    reloaded = true;
    location.reload();
  });
  // updateViaCache: 'none' … sw.js を HTTP キャッシュを通さずに確認する
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    swReg = reg;
    reg.update().catch(() => {});
  }).catch(e => console.warn('SW登録失敗', e));
  // ホーム画面アプリは閉じても裏で残っていることが多いので、前面に戻ったときにも更新を確認する
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && swReg) swReg.update().catch(() => {});
  });
}
/** 手動で最新版を確認（データ画面のボタン） */
async function checkForUpdate() {
  if (!swReg) { location.reload(); return; }
  try { await swReg.update(); } catch (_) {}
  if (swReg.installing || swReg.waiting) { toast('新しい版を読み込んでいます…'); return; } // controllerchange で読み直す
  location.reload();
}

/** v1.3.1: iPhone の「連絡先を自動入力」バーが出ると、日本語の変換候補がその場所に出ず変換できなくなる。
 *  文字入力欄すべてで自動入力を切る（画面を描くたびに新しい欄にも付ける） */
function disableAutofill(root) {
  $$('input:not([type]), input[type="text"], input[type="search"], textarea', root).forEach(el => {
    if (el.getAttribute('autocomplete') !== 'off') el.setAttribute('autocomplete', 'off');
  });
}
function preventContactAutofill() {
  const v = view();
  disableAutofill(v);
  new MutationObserver(() => disableAutofill(v)).observe(v, { childList: true, subtree: true });
}
/** v1.3.0: 豆の品種を単一の variety から配列 varieties へ移す（中身はそのまま） */
async function migrateVarieties() {
  for (const b of await db.all('beans')) {
    if (Array.isArray(b.varieties) && !('variety' in b)) continue;
    const rec = { ...b, varieties: beanVarieties(b) };
    delete rec.variety;
    await db.put('beans', rec);
  }
}
/* ---------------- 起動 ---------------- */
async function start() {
  try {
    await openDB();
  } catch (e) {
    view().innerHTML = `<div class="card error">データ保存領域を開けませんでした（${esc(e && e.message)}）。プライベートモードでは使えません。</div>`;
    return;
  }
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (_) {}
  if (IS_TRIAL) {
    document.title += '（試作版）';
    $('.topbar').insertAdjacentHTML('beforeend', '<span class="trial-badge" data-testid="trial-badge">試作版</span>');
  }
  try { await migrateVarieties(); } catch (_) {}
  preventContactAutofill();
  if (!location.hash) history.replaceState(null, '', '#/brews');
  lastHash = location.hash;
  router();
  setupServiceWorker();
  // 見出しタップで一番上へ（入れ子スクロールでは iPhone の上端タップが効かないため）
  document.querySelector('.topbar').addEventListener('click', (e) => {
    if (e.target.closest('button, a, input')) return;
    $('#scroller').scrollTo({ top: 0, behavior: 'smooth' });
  });
}
document.addEventListener('DOMContentLoaded', start);
