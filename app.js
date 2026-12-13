/* コーヒー抽出記録アプリ  (仕様書 v0.2 準拠)
 * - データ: IndexedDB (beans / recipes / brews / meta)
 * - バックアップ: JSON書き出し・読み込み
 * - 依存ライブラリなし
 */
'use strict';

const APP_VERSION = '1.1.2';
const EXPORT_FORMAT = 'coffee-brew-log';
const SCHEMA_VERSION = 2; // v1.1.0: 豆に processor / altitudeM / process / variety / colorHex を追加。器具は自由入力
const DEVICES = ['V60', 'V60 Neo Switch', 'AeroPress'];
const DEVICE_LABEL = { 'V60': 'V60', 'V60 Neo Switch': 'V60 Neo スイッチ', 'AeroPress': 'エアロプレス' };
const ROAST_LEVELS = ['浅煎り', '中浅煎り', '中煎り', '中深煎り', '深煎り'];
const PROCESS_DEFAULTS = ['ウォッシュト', 'ナチュラル', 'ハニー', 'アナエロビック'];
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
const DB_NAME = 'coffee-brew-log';
const DB_VERSION = 1;
const STORES = ['beans', 'recipes', 'brews'];
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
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
    const tx = d.transaction(STORES, 'readwrite');
    for (const s of STORES) {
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
  if (r.grindSize) parts.push(`挽き目 ${r.grindSize}`);
  const rt = ratio(r);
  if (rt) parts.push(rt);
  return parts.join(' / ');
}
function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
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
function colorChip(hex, testid = 'bean-color-chip') {
  const h = normalizeHex(hex);
  return h ? `<span class="color-dot" data-testid="${testid}" style="background:${h}" title="${h}"></span>` : '';
}
function byNameJa(a, b) { return (a.name || '').localeCompare(b.name || '', 'ja'); }

/* レシピの中身（比較・スナップショット用） */
const RECIPE_FIELDS = ['device', 'doseG', 'waterMl', 'waterTempC', 'grindSize', 'steps'];
function recipeContent(r) {
  return { device: r.device || '', doseG: r.doseG ?? null, waterMl: r.waterMl ?? null, waterTempC: r.waterTempC ?? null, grindSize: r.grindSize || '', steps: Array.isArray(r.steps) ? r.steps.slice() : [] };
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
      window.scrollTo(0, 0);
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
      return `<li data-testid="list-item"><a href="#/brews/${esc(b.id)}"><div class="item">
        <div class="row1"><span>${esc(fmtDateTime(b.brewedAt))}</span>${dev ? `<span class="badge">${esc(dev)}</span>` : ''}</div>
        <div class="main">${bean ? colorChip(bean.colorHex) : ''}${esc(beanName)}</div>
        <div class="sub">${esc(b.recipeName || '')}${b.recipeModified ? '（変更あり）' : ''}${b.brewTimeSec != null ? ` ・ ${esc(fmtDuration(b.brewTimeSec))}` : ''}${b.yieldAmount != null ? ` ・ ${esc(b.yieldAmount)}${esc(b.yieldUnit || 'ml')}` : ''}</div>
        ${b.tasteComment ? `<div class="comment">${esc(b.tasteComment)}</div>` : ''}
      </div></a></li>`;
    };
    body = groups.map((g, i) => {
      const open = openMonths.has(g.key) || (i === 0 && !closedMonths.has(g.key));
      return `<details class="month" data-testid="month-group" data-month="${g.key}" ${open ? 'open' : ''}>
        <summary data-testid="month-header"><span>${esc(g.label)}</span><span class="muted small">${g.items.length}件</span></summary>
        <ul class="list">${g.items.map(itemHTML).join('')}</ul>
      </details>`;
    }).join('');
  }
  view().innerHTML = `${brews.length ? `<div class="chips">${chips}</div>` : ''}${body}
    ${brews.length ? `<p class="muted small" style="text-align:center">${filtered.length}件</p>` : ''}
    <a class="fab" data-testid="add-button" href="#/brews/new" aria-label="新しい記録">＋</a>`;
  $$('.chip', view()).forEach(c => c.addEventListener('click', () => { brewFilter = c.dataset.f; viewBrewList(); }));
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
      </dl>
    </div>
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

function recipeFieldsHTML(r, prefix = '', devices = DEVICES) {
  const p = prefix;
  return `
    <div class="field"><label for="${p}device">器具<span class="req">必須</span></label>
      ${comboHTML({ id: `${p}device`, name: 'device', value: deviceLabel(r.device), options: devices, display: deviceLabel, testid: 'recipe-equipment', placeholder: '例: V60 / オリガミ', required: true })}
      <div class="hint">「候補」から選ぶか、新しい器具名を入力できます。</div></div>
    <div class="inline">
      <div class="field"><label for="${p}doseG">豆の量 (g)</label><input id="${p}doseG" data-testid="recipe-coffee-g" name="doseG" type="number" inputmode="decimal" step="0.1" min="0" value="${esc(r.doseG ?? '')}"></div>
      <div class="field"><label for="${p}waterMl">湯量 (ml)</label><input id="${p}waterMl" data-testid="recipe-water-ml" name="waterMl" type="number" inputmode="decimal" step="1" min="0" value="${esc(r.waterMl ?? '')}"></div>
    </div>
    <div class="inline">
      <div class="field"><label for="${p}waterTempC">湯温 (℃)</label><input id="${p}waterTempC" data-testid="recipe-water-temp" name="waterTempC" type="number" inputmode="decimal" step="1" min="0" max="100" value="${esc(r.waterTempC ?? '')}"></div>
      <div class="field"><label for="${p}grindSize">挽き目</label><input id="${p}grindSize" data-testid="recipe-grind" name="grindSize" type="text" placeholder="例: 中細挽き / 22クリック" value="${esc(r.grindSize || '')}"></div>
    </div>
    <div class="field"><label for="${p}steps">注湯・抽出ステップ（1行に1ステップ）</label>
      <textarea id="${p}steps" data-testid="recipe-step-input" name="steps" rows="5" placeholder="0:00 蒸らし 30g&#10;0:30 2投目 60g（1:00まで）&#10;1:30 スイッチを開く">${esc((r.steps || []).join('\n'))}</textarea>
      <div class="hint">スイッチの開閉や、エアロプレスの「浸漬○分→プレス」もステップとして書けます。</div></div>
  `;
}
/** フォームからレシピ内容を読む。errors にエラーを積む */
function readRecipeFields(form, errors) {
  const get = n => form.elements[n].value;
  const out = { device: normalizeDevice(get('device')), grindSize: get('grindSize').trim(), steps: stepsFromText(get('steps')) };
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
const DRAFT_KEY = 'brewFormDraft';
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
      yieldUnit: (base && base.yieldUnit) || 'ml',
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
    <div class="field"><label for="tasteComment">味のコメント</label>
      <textarea id="tasteComment" data-testid="brew-taste" name="tasteComment" rows="5" placeholder="酸味・甘さ・苦味・濃さ、次に試したいことなど">${esc(brew.tasteComment || '')}</textarea></div>

    <button class="btn primary block" data-testid="save-button" type="submit">保存</button>
  </form>`;

  const form = $('#brewForm');
  trackDirty(form);
  bindCombos(form);
  const box = $('#recipeBox'), modBox = $('#modifiedBox'), saveAsNew = $('#saveAsNew'), nameField = $('#newNameField');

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
  $('#recipeFields').addEventListener('input', refreshModified);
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
      for (const k of ['device', 'doseG', 'waterMl', 'waterTempC', 'grindSize', 'steps']) setVal(k, f[k]);
    } else fillRecipe(baseRecipe());
    for (const k of ['brewedAt', 'beanId', 'brewTime', 'yieldAmount', 'yieldUnit', 'tasteComment', 'saveAsNew', 'newRecipeName']) setVal(k, f[k]);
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
    return `<li data-testid="list-item"><a href="#/beans/${esc(b.id)}/edit"><div class="item bean-item">
      <span class="color-label ${hex ? '' : 'none'}" data-testid="bean-color-label" ${hex ? `style="background:${hex}" data-color="${hex}"` : ''}></span>
      <div class="bean-body">
        <div class="row1"><span>${esc([b.origin, b.process, b.roastLevel].filter(Boolean).join(' / '))}</span><span>${count.get(b.id) || 0}回</span></div>
        <div class="main">${esc(b.name)}</div>
        <div class="sub">${esc([b.roastDate ? `焙煎 ${fmtDate(b.roastDate)}${d != null && d >= 0 ? `（${d}日経過）` : ''}` : '', b.shop].filter(Boolean).join(' ・ '))}</div>
      </div>
    </div></a></li>`;
  }).join('') + '</ul>' : '<div class="empty">まだ豆が登録されていません。<br>右下の「＋」から登録しましょう。</div>')
    + '<a class="fab" data-testid="add-button" href="#/beans/new" aria-label="豆を登録">＋</a>';
}

const BEAN_TEXT_FIELDS = ['origin', 'processor', 'altitudeM', 'process', 'variety', 'roastLevel', 'roastDate', 'shop'];

async function viewBeanForm(id, ret) {
  setTab('beans');
  let bean = { name: '', origin: '', processor: '', altitudeM: '', process: '', variety: '', roastLevel: '', roastDate: '', shop: '', colorHex: '' };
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

  view().innerHTML = `<form id="beanForm" novalidate>
    <div class="field"><label for="name">銘柄<span class="req">必須</span></label><input id="name" data-testid="bean-name" name="name" type="text" value="${esc(bean.name)}" required placeholder="例: エチオピア イルガチェフェ"></div>
    <div class="field"><label for="origin">産地</label>${comboHTML({ id: 'origin', name: 'origin', value: bean.origin, options: hist('origin'), testid: 'bean-origin', placeholder: '例: エチオピア' })}</div>
    <div class="field"><label for="processor">精製所</label><input id="processor" data-testid="bean-processor" name="processor" type="text" value="${esc(bean.processor)}" placeholder="例: コンガ ウォッシングステーション"></div>
    <div class="field"><label for="altitudeM">標高 (m)</label><input id="altitudeM" data-testid="bean-altitude" name="altitudeM" type="text" inputmode="numeric" value="${esc(bean.altitudeM)}" placeholder="例: 1950 / 1800-2100"></div>
    <div class="field"><label for="process">精製方法</label>${comboHTML({ id: 'process', name: 'process', value: bean.process, options: hist('process', PROCESS_DEFAULTS), testid: 'bean-process', placeholder: '例: ウォッシュト' })}</div>
    <div class="field"><label for="variety">品種</label>${comboHTML({ id: 'variety', name: 'variety', value: bean.variety, options: hist('variety'), testid: 'bean-variety', placeholder: '例: ゲイシャ / 74110' })}</div>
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
    const name = form.elements.name.value.trim();
    if (!name) errors.push(['name', '銘柄を入力してください']);
    const rawHex = hexInput.value.trim();
    const colorHex = normalizeHex(rawHex);
    if (rawHex && !colorHex) errors.push(['colorHex', '色コードは #00FFFF のように # と16進数6桁で入力してください']);
    showErrors(form, errors);
    if (errors.length) return;
    const now = nowISO();
    const rec = { id: bean.id || uid(), name, colorHex, createdAt: bean.createdAt || now, updatedAt: now };
    for (const k of BEAN_TEXT_FIELDS) rec[k] = form.elements[k].value.trim();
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
  const [recipes, brews] = await Promise.all([db.all('recipes'), db.all('brews')]);
  const count = new Map();
  for (const b of brews) count.set(b.recipeId, (count.get(b.recipeId) || 0) + 1);
  let html = '';
  for (const dev of deviceList(recipes)) {
    const rs = recipes.filter(r => r.device === dev).sort(byNameJa);
    if (!rs.length) continue;
    html += `<h2>${esc(deviceLabel(dev))}</h2><ul class="list">` + rs.map(r => `<li data-testid="list-item"><a href="#/recipes/${esc(r.id)}"><div class="item">
      <div class="row1"><span>${esc(recipeSummary(r))}</span><span>${count.get(r.id) || 0}回</span></div>
      <div class="main">${esc(r.name)}</div>
      ${r.steps && r.steps.length ? `<div class="sub">${r.steps.length}ステップ</div>` : ''}
    </div></a></li>`).join('') + '</ul>';
  }
  view().innerHTML = (html || '<div class="empty">まだレシピが登録されていません。<br>右下の「＋」から登録しましょう。</div>')
    + '<a class="fab" data-testid="add-button" href="#/recipes/new" aria-label="レシピを登録">＋</a>';
}

async function viewRecipeDetail(id) {
  setTab('recipes');
  const r = await db.get('recipes', id);
  if (!r) { setHeader('レシピ', '#/recipes'); view().innerHTML = '<div class="empty">レシピが見つかりません。</div>'; return; }
  setHeader('レシピ', '#/recipes');
  const brews = (await db.all('brews')).filter(b => b.recipeId === id).sort((a, b) => new Date(b.brewedAt) - new Date(a.brewedAt));
  view().innerHTML = `
    <div class="card">
      <div class="main"><strong>${esc(r.name)}</strong> <span class="badge">${esc(deviceLabel(r.device))}</span></div>
      <dl class="kv" style="margin-top:8px">
        <dt>豆の量</dt><dd>${r.doseG != null ? esc(r.doseG) + ' g' : '—'}</dd>
        <dt>湯量</dt><dd>${r.waterMl != null ? esc(r.waterMl) + ' ml' : '—'}${ratio(r) ? `<span class="muted small">（${esc(ratio(r))}）</span>` : ''}</dd>
        <dt>湯温</dt><dd>${r.waterTempC != null ? esc(r.waterTempC) + ' ℃' : '—'}</dd>
        <dt>挽き目</dt><dd>${r.grindSize ? esc(r.grindSize) : '—'}</dd>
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
  let r = { name: '', device: '', doseG: null, waterMl: null, waterTempC: null, grindSize: '', steps: [] };
  let usedCount = 0;
  if (id) {
    const x = await db.get('recipes', id);
    if (!x) { setHeader('レシピ', '#/recipes'); view().innerHTML = '<div class="empty">レシピが見つかりません。</div>'; return; }
    r = x;
    usedCount = (await db.all('brews')).filter(b => b.recipeId === id).length;
    setHeader('レシピを編集', `#/recipes/${id}`);
  } else setHeader('レシピを登録', ret === 'brew' ? brewReturnHash() : '#/recipes');
  const allRecipes = await db.all('recipes');
  const devs = deviceList(allRecipes, await db.all('brews'));

  view().innerHTML = `<form id="recipeForm" novalidate>
    <div class="field"><label for="name">レシピ名<span class="req">必須</span></label><input id="name" data-testid="recipe-name" name="name" type="text" value="${esc(r.name)}" required placeholder="例: 4:6メソッド / スイッチ ハイブリッド"></div>
    ${recipeFieldsHTML(r, '', devs)}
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
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const mode = (e.submitter && e.submitter.dataset.mode) || (id ? 'overwrite' : 'new');
    const errors = [];
    let name = form.elements.name.value.trim();
    if (!name) errors.push(['name', 'レシピ名を入力してください']);
    const content = readRecipeFields(form, errors);
    if (mode === 'copy' && name === r.name) name = r.name + '（コピー）';
    if (name && allRecipes.some(x => x.name === name && (mode !== 'overwrite' || x.id !== id))) errors.push(['name', '同じ名前のレシピがあります。別の名前にしてください']);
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
    origin: b.origin || '', processor: b.processor || '', altitudeM: b.altitudeM || '', process: b.process || '', variety: b.variety || '',
    roastLevel: b.roastLevel || '', roastDate: b.roastDate || '', shop: b.shop || '', colorHex: normalizeHex(b.colorHex),
  };
}
async function buildExport() {
  const [beans, recipes, brews] = await Promise.all([db.all('beans'), db.all('recipes'), db.all('brews')]);
  const beanMap = new Map(beans.map(b => [b.id, b]));
  beans.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  recipes.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  brews.sort((a, b) => new Date(a.brewedAt) - new Date(b.brewedAt));
  return {
    format: EXPORT_FORMAT,
    schemaVersion: SCHEMA_VERSION,
    appVersion: APP_VERSION,
    exportedAt: nowISO(),
    description: 'コーヒー抽出記録。brews の各記録には、その時に使った豆(bean)とレシピ内容(recipe, 注湯ステップ含む)が含まれます。recipeModified=true は登録済みレシピから一部変更して抽出したことを示します。bean.colorHex はパッケージの色ラベル(#RRGGBB)、altitudeM は標高(m, 範囲の場合あり)です。',
    counts: { beans: beans.length, recipes: recipes.length, brews: brews.length },
    beans: beans.map(b => ({ id: b.id, name: b.name, ...beanContent(b), createdAt: b.createdAt, updatedAt: b.updatedAt })),
    recipes: recipes.map(r => ({ id: r.id, name: r.name, ...recipeContent(r), basedOnRecipeId: r.basedOnRecipeId || null, createdAt: r.createdAt, updatedAt: r.updatedAt })),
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
        tasteComment: b.tasteComment || '',
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
      };
    }),
  };
}

/** 読み込みデータの検証・正規化。問題があれば Error を投げる */
function normalizeImport(data) {
  if (!data || typeof data !== 'object') throw new Error('JSONの形式が正しくありません');
  if (data.format !== EXPORT_FORMAT) throw new Error('このアプリで書き出したファイルではありません');
  if (typeof data.schemaVersion !== 'number' || data.schemaVersion > SCHEMA_VERSION) throw new Error('新しいバージョンのアプリで書き出されたファイルです。アプリを更新してください');
  for (const k of STORES) if (!Array.isArray(data[k])) throw new Error(`${k} のデータがありません`);
  const str = v => (v == null ? '' : String(v));
  const num = v => (v == null || v === '' || !isFinite(Number(v)) ? null : Number(v));
  const seen = new Set();
  const checkId = (x, kind, i) => {
    if (!x || typeof x !== 'object' || !x.id) throw new Error(`${kind} の${i + 1}件目にIDがありません`);
    const key = kind + ':' + x.id;
    if (seen.has(key)) throw new Error(`${kind} にIDの重複があります`);
    seen.add(key);
  };
  const beans = data.beans.map((b, i) => {
    checkId(b, 'beans', i);
    // schemaVersion 1 には processor / altitudeM / process / variety / colorHex が無い → 空で補う
    return {
      id: str(b.id), name: str(b.name) || '(名称なし)', origin: str(b.origin), processor: str(b.processor), altitudeM: str(b.altitudeM), process: str(b.process), variety: str(b.variety),
      roastLevel: str(b.roastLevel), roastDate: str(b.roastDate), shop: str(b.shop), colorHex: normalizeHex(b.colorHex), createdAt: str(b.createdAt) || nowISO(), updatedAt: str(b.updatedAt) || nowISO(),
    };
  });
  const rc = r => ({ device: normalizeDevice(r && r.device), doseG: num(r && r.doseG), waterMl: num(r && r.waterMl), waterTempC: num(r && r.waterTempC), grindSize: str(r && r.grindSize), steps: Array.isArray(r && r.steps) ? r.steps.map(str).filter(Boolean) : [] });
  const recipes = data.recipes.map((r, i) => {
    checkId(r, 'recipes', i);
    return { id: str(r.id), name: str(r.name) || '(名称なし)', ...rc(r), basedOnRecipeId: r.basedOnRecipeId ? str(r.basedOnRecipeId) : null, createdAt: str(r.createdAt) || nowISO(), updatedAt: str(r.updatedAt) || nowISO() };
  });
  const brews = data.brews.map((b, i) => {
    checkId(b, 'brews', i);
    if (!b || !b.brewedAt || isNaN(new Date(b.brewedAt))) throw new Error(`brews の${i + 1}件目の日時が正しくありません`);
    return {
      id: str(b.id), brewedAt: str(b.brewedAt), beanId: str(b.beanId), beanName: str(b.beanName), recipeId: str(b.recipeId), recipeName: str(b.recipeName),
      recipe: rc(b.recipe), recipeModified: !!b.recipeModified, brewTimeSec: num(b.brewTimeSec), yieldAmount: num(b.yieldAmount), yieldUnit: b.yieldUnit === 'g' ? 'g' : 'ml',
      tasteComment: str(b.tasteComment), createdAt: str(b.createdAt) || nowISO(), updatedAt: str(b.updatedAt) || nowISO(),
    };
  });
  return { beans, recipes, brews };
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
      <div class="hint">共有シートが開いたら「ファイルに保存」を選んでください。</div>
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
  $('#exportBtn').addEventListener('click', async () => {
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
      if (e && e.name === 'AbortError') { toast('書き出しをキャンセルしました'); return; }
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
    toast(`書き出しました（記録${data.counts.brews}件）`);
    viewData();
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

/* ---------------- 起動 ---------------- */
async function start() {
  try {
    await openDB();
  } catch (e) {
    view().innerHTML = `<div class="card error">データ保存領域を開けませんでした（${esc(e && e.message)}）。プライベートモードでは使えません。</div>`;
    return;
  }
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (_) {}
  if (!location.hash) history.replaceState(null, '', '#/brews');
  lastHash = location.hash;
  router();
  setupServiceWorker();
}
document.addEventListener('DOMContentLoaded', start);
