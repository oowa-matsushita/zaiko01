const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KM_PER_MILE = 1.609344;
const num = (n) => Number(n).toLocaleString('ja-JP');
const yen = (n) => '¥' + Number(n).toLocaleString('ja-JP');
// 予定価格は税抜で保存し、表示・入力は税込（×1.1）で行う
const TAX = 1.1;
const withTax = (v) => (v ? Math.round(v * TAX) : v);
const fromTaxInput = (s) => {
  const t = String(s ?? '').normalize('NFKC').replace(/[,，円¥\s]/g, '');
  if (t === '') return '';
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n / TAX) : s; // 数字でなければそのまま送ってサーバーでエラー表示
};
const fmtMileage = (it) => it.mileage == null ? null
  : it.mileage_unit === 'mile'
    ? `${num(it.mileage)}マイル（約${num(Math.round(it.mileage * KM_PER_MILE))}km）`
    : `${num(it.mileage)}km`;

// D1 の datetime('now') は UTC なので日本時間の日付にする
const jstDate = (t) => t ? new Date(Date.parse(t.replace(' ', 'T') + 'Z') + 9 * 3600e3).toISOString().slice(0, 10) : '';
// 2026-11-05 → 11月5日（今年以外は年も付ける）
const mdDate = (d) => {
  if (!d) return '';
  const [y, m, day] = d.split('-').map(Number);
  const thisYear = new Date(Date.now() + 9 * 3600e3).getUTCFullYear();
  return `${y !== thisYear ? y + '年' : ''}${m}月${day}日`;
};
const state = { q: '', event_date: '', shipped_date: '', beforeShip: true, noHaisha: true, own: '', venue: '', carrier: '', months: '', items: [], total: 0, plateMode: false };
const plateSel = new Set(); // ナンバー外し依頼でチェックした車両の id
try {
  // 出庫前のみ表示は既定でオン（自分でオフにした場合だけオフのまま）
  state.beforeShip = localStorage.getItem('zaiko-before-ship-v2') !== '0';
  // 廃車除くは既定でオン（自分でオフにした場合だけオフのまま）
  state.noHaisha = localStorage.getItem('zaiko-no-haisha') !== '0';
  state.own = ['done', 'wait'].includes(localStorage.getItem('zaiko-own')) ? localStorage.getItem('zaiko-own') : '';
  state.venue = ['名古屋', '静岡', '廃車', 'none'].includes(localStorage.getItem('zaiko-venue')) ? localStorage.getItem('zaiko-venue') : '';
  state.carrier = localStorage.getItem('zaiko-carrier') || '';
  state.months = ['3', '6'].includes(localStorage.getItem('zaiko-mk-months')) ? localStorage.getItem('zaiko-mk-months') : ''; // 実績の期間
} catch { /* 既定はオフ */ }

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.login) { location.href = '/login'; throw new Error('ログインしてください'); }
  if (!res.ok) throw new Error(data.error || `エラー (${res.status})`);
  return data;
}

// ---- 開催日・出庫日のプルダウン ----
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const jstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const dow = (iso) => new Date(iso + 'T00:00:00Z').getUTCDay();
const shortDate = (iso) => { const [, m, d] = iso.split('-').map(Number); return `${m}/${d}(${WD[dow(iso)]})`; };

// 会場と開催曜日：名古屋＝金曜、静岡＝土曜
const VENUE_DAY = { 5: '名古屋', 6: '静岡' };
const VENUE_WEEKDAY = { 名古屋: 5, 静岡: 6 };
const VENUE_CLASS = { 名古屋: 'nagoya', 静岡: 'shizuoka', 廃車: 'haisha' };
// 表示する期間を、今日からどれだけずらしているか（日数。マイナスは過去）。行ごとに別々に動かせる
const dateShift = { event_date: 0, shipped_date: 0 };
const SHIFT_STEP = { event_date: 28, shipped_date: 7 }; // 矢印1回で動く日数（開催日＝4週間、出庫日＝1週間）
let lastDateCounts = null;
// 開催日：今日から4週間の金曜・土曜
function eventDates() {
  const t = addDays(jstToday(), dateShift.event_date), out = [];
  for (let i = 0; i < 28; i++) { const d = addDays(t, i); if (dow(d) === 5 || dow(d) === 6) out.push(d); }
  return out;
}
// 出庫日：今日から7日分
// 出庫日：今日から7日分 ＋ それより先で出庫予定のある日
function shippedDates(counts = {}) {
  const t = addDays(jstToday(), dateShift.shipped_date);
  const week = Array.from({ length: 7 }, (_, i) => addDays(t, i));
  // 「それより先で出庫予定のある日」は、今日を見ているときだけ足す（過去を見ているときは、その1週間だけ）
  const later = dateShift.shipped_date === 0 ? Object.keys(counts).filter((d) => d > week[6] && counts[d] > 0) : [];
  return [...week, ...later].sort();
}

// 開催日（金・土）と出庫日（7日分）を、同じ日付が上下にそろう表にする。
// 列はどちらかに枠がある日付だけ。該当しない側は空きマス
function renderDateGrid(counts) {
  lastDateCounts = counts;
  const ev = eventDates(), sh = shippedDates(counts.shipped_date);
  const extra = [state.event_date, state.shipped_date].filter((d) => d && !ev.includes(d) && !sh.includes(d));
  const cols = [...new Set([...ev, ...sh, ...extra])].sort();
  const box = (field, d) => {
    const n = counts[field][d] || 0;
    // 開催日：金曜は名古屋、土曜は静岡の色を付ける
    const venue = field === 'event_date' ? VENUE_DAY[dow(d)] : null;
    const cls = [n ? '' : 'zero', dow(d) === 6 ? 'sat' : dow(d) === 0 ? 'sun' : '', venue ? `v-${VENUE_CLASS[venue]}` : ''].join(' ');
    return `<button type="button" class="date-box ${cls}" data-field="${field}" data-date="${d}" aria-pressed="${state[field] === d}">
      <span class="d">${shortDate(d)}</span><span class="n">${n}<small>台</small></span>${venue ? `<span class="vtag">${venue}</span>` : ''}</button>`;
  };
  // 出庫日の枠の中に、その日の陸送会社ボタン（例：シンセイ① 2台）を並べる
  const carrierOrder = (c) => { const i = CARRIERS.indexOf(c); return i < 0 ? 99 : i; };
  const shipCell = (d) => {
    const cs = Object.entries(counts.shipped_carriers?.[d] || {}).sort((a, b) => carrierOrder(a[0]) - carrierOrder(b[0]));
    const chips = cs.map(([c, n]) => `<button type="button" class="carrier-chip" data-ship="${d}" data-carrier="${esc(c)}"
        aria-pressed="${state.shipped_date === d && state.carrier === c}">${esc(c)} <b>${n}台</b></button>`).join('');
    return `<div class="ship-cell">${box('shipped_date', d)}${chips ? `<div class="ship-carriers">${chips}</div>` : ''}</div>`;
  };
  // 行の左：見出しと、期間を前後に動かす矢印（◀ 過去へ／▶ 先へ／ずらしているときだけ「今日」に戻す）
  const nav = (field, label) => {
    const past = dateShift[field] < 0, shifted = dateShift[field] !== 0, unit = field === 'event_date' ? '4週間' : '1週間';
    return `<span class="df-label"><span class="df-name">${label}</span><span class="df-nav">` +
      `<button type="button" data-nav="${field}" data-dir="-1" title="${label}を${unit}前へ（過去）" aria-label="${label}を${unit}前へ">◀</button>` +
      `<button type="button" data-nav="${field}" data-dir="1" title="${label}を${unit}先へ" aria-label="${label}を${unit}先へ">▶</button></span>` +
      (shifted ? `<button type="button" class="df-today" data-nav="${field}" data-dir="0" title="${past ? '過去を表示中。' : '先を表示中。'}押すと今日の表示に戻ります">今日へ</button>` : '') + '</span>';
  };
  const row = (field, label, list) =>
    nav(field, label) +
    `<button type="button" class="date-box all" data-field="${field}" data-date="" aria-pressed="${!state[field]}"><span class="n">すべて</span></button>` +
    cols.map((d) => (list.includes(d) || state[field] === d
      ? (field === 'shipped_date' ? shipCell(d) : box(field, d))
      : '<span class="date-empty"></span>')).join('');
  const g = $('#f-dates');
  g.style.gridTemplateColumns = `var(--df-w) minmax(58px, 1fr) repeat(${cols.length}, minmax(64px, 1fr))`;
  requestAnimationFrame(updateScrollHints);
  g.innerHTML = row('event_date', '開催日', ev) + row('shipped_date', '出庫日', sh);
}

async function loadDateCounts() {
  try {
    renderDateGrid(await api('/api/date-counts'));
  } catch { /* 台数が取れなくても一覧は表示する */ }
}

// 枠をクリックで絞り込み（選択中の枠をもう一度押すと解除）
$('#f-dates').addEventListener('click', (e) => {
  // 矢印：表示する期間を前後に動かす（今日に戻すボタンも）
  const nv = e.target.closest('[data-nav]');
  if (nv) {
    const f = nv.dataset.nav, dir = Number(nv.dataset.dir);
    dateShift[f] = dir === 0 ? 0 : dateShift[f] + dir * SHIFT_STEP[f];
    if (lastDateCounts) renderDateGrid(lastDateCounts); else loadDateCounts();
    return;
  }
  // 陸送会社ボタン：その出庫日・その陸送会社に絞り込む（もう一度押すと陸送会社だけ解除）
  const chip = e.target.closest('.carrier-chip');
  if (chip) {
    const same = state.shipped_date === chip.dataset.ship && state.carrier === chip.dataset.carrier;
    state.shipped_date = chip.dataset.ship;
    setCarrier(same ? '' : chip.dataset.carrier);
    load();
    return;
  }
  const b = e.target.closest('.date-box');
  if (!b) return;
  const field = b.dataset.field;
  state[field] = state[field] === b.dataset.date ? '' : b.dataset.date;
  load();
});

async function load() {
  const p = new URLSearchParams({ sort: 'created_desc', limit: '1000' });
  if (state.q) p.set('q', state.q);
  if (state.event_date) p.set('event_date', state.event_date);
  if (state.shipped_date) p.set('shipped_date', state.shipped_date);
  if (state.beforeShip) p.set('before_ship', jstToday());
  if (state.noHaisha && state.venue !== '廃車') p.set('no_haisha', '1');
  if (state.own) p.set('own', state.own);
  if (state.venue) p.set('venue', state.venue);
  if (state.carrier) p.set('carrier', state.carrier);
  loadDateCounts();
  try {
    const data = await api('/api/items?' + p);
    state.items = data.items;
    state.total = data.total;
    render(data);
    if (state.plateMode) updatePlateUi();
  } catch (e) {
    setBody(`<tbody><tr><td class="empty" colspan="${colCount()}">読み込みに失敗しました：${esc(e.message)}</td></tr></tbody>`);
  }
}

// 表の列: [キー, 見出し, 種類]
const COLS = [
  ['id', 'No.', 'rowno'],
  ['first_reg', '初度登録'],
  ['name', '車名'],
  ['grade', 'グレード'],
  ['chassis_no', '車台番号'],
  ['color', '色'],
  ['color_code', 'カラーコード'],
  ['mileage', '走行距離', 'num'],
  ['purchase_price', '買取金額', 'num'],
  ['landing_price', '着地予想', 'num'],
  ['list_price', '予定価格', 'num'],
  ['own_date', '自社名', 'date'],
  ['venue', '会場', 'center'],
  ['event_date', '開催日', 'date'],
  ['shipped_date', '出庫日', 'date'],
  ['carrier', '陸送会社', 'center'],
  ['notes', 'メモ', 'wrap'],
  ['plate_no', '登録番号'],
  ['plate_no_new', '変更後の登録番号'],
  ['created_at', '登録日'],
  ['plate_requests', 'ナンバー外し回数', 'center'],
];
const COL = Object.fromEntries(COLS.map(([k, label, cls]) => [k, { label, cls }]));
COL.blank = { label: '', cls: 'blank' };
// 表示レイアウト。2段は縦型モニター向けに1台を2行で表示（No. は2行分）
const LAYOUTS = {
  1: [COLS.map((c) => c[0])],
  2: [
    ['id', 'first_reg', 'name', 'grade', 'chassis_no', 'color', 'color_code', 'mileage', 'purchase_price', 'landing_price', 'list_price'],
    ['blank', 'own_date', 'blank', 'venue', 'event_date', 'shipped_date', 'carrier', 'created_at', 'notes*2'],
  ],
};
// 表示は1段（横長）のみ
// ナンバー外し依頼の選択中は、登録番号を車名の近く（グレードの位置）に出し、グレードは登録番号の位置に入れ替える
const SWAP_IN_PLATE_MODE = { grade: 'plate_no', plate_no: 'grade' };
// ---- 表に出す列（利用者が選ぶ。ブラウザごとに覚える） ----
// No. と車名はいつも表示。ナンバー外し依頼の選択中は、登録番号・変更後の登録番号もいつも表示
const ALWAYS_SHOWN = new Set(['id', 'name']);
const PLATE_MODE_SHOWN = new Set(['plate_no', 'plate_no_new']);
let hiddenCols = new Set();
try { hiddenCols = new Set(JSON.parse(localStorage.getItem('zaiko-hidden-cols') || '[]')); } catch { /* 既定は全部表示 */ }
const isShown = (k) => ALWAYS_SHOWN.has(k) || (state.plateMode && PLATE_MODE_SHOWN.has(k)) || !hiddenCols.has(k);
const layout = () => layoutAll().map((keys) => keys.filter((e) => isShown(e.split('*')[0])));
const layoutAll = () => (state.plateMode
  ? LAYOUTS[1].map((keys) => {
    const sw = keys.map((k) => SWAP_IN_PLATE_MODE[k] ?? k).filter((k) => k !== 'plate_no_new');
    sw.splice(sw.indexOf('plate_no') + 1, 0, 'plate_no_new'); // 変更後の登録番号は、登録番号のすぐ右に
    return sw;
  })
  : LAYOUTS[1]);
// ---- 列の幅（Excelのように、見出しの右端をドラッグして変える。ブラウザごとに覚える） ----
let colWidths = {};
try { colWidths = JSON.parse(localStorage.getItem('zaiko-col-widths') || '{}') || {}; } catch { colWidths = {}; }
let colResizedAt = 0;
const widthStyle = document.createElement('style');
document.head.appendChild(widthStyle);
function applyColWidths() {
  widthStyle.textContent = Object.entries(colWidths)
    .filter(([k, w]) => /^[a-z_]+$/.test(k) && Number.isFinite(w))
    .map(([k, w]) => `#tbl th[data-key="${k}"], #tbl td[data-key="${k}"]:not(.editing) { width: ${w}px; min-width: ${w}px; max-width: ${w}px; overflow: hidden; ${k === 'notes'
      ? 'white-space: normal; overflow-wrap: anywhere;' : 'white-space: nowrap; text-overflow: ellipsis;'} }`).join('\n');
}
function saveColWidths() {
  try { localStorage.setItem('zaiko-col-widths', JSON.stringify(colWidths)); } catch { /* 無視 */ }
  applyColWidths();
}
applyColWidths();
let resizing = null;
document.addEventListener('pointerdown', (e) => {
  const h = e.target.closest('#tbl .col-rs');
  if (!h) return;
  e.preventDefault();
  e.stopPropagation();
  resizing = { k: h.dataset.rs, x: e.clientX, w: h.closest('th').getBoundingClientRect().width, id: e.pointerId };
  document.body.classList.add('col-resizing');
});
document.addEventListener('pointermove', (e) => {
  if (!resizing || e.pointerId !== resizing.id) return;
  colWidths[resizing.k] = Math.max(36, Math.round(resizing.w + e.clientX - resizing.x));
  applyColWidths();
  updateFreeze();
});
const endResize = () => {
  if (!resizing) return;
  resizing = null;
  colResizedAt = Date.now();
  document.body.classList.remove('col-resizing');
  saveColWidths();
  renderColsMenu();
  fitTable();
};
document.addEventListener('pointerup', endResize);
document.addEventListener('pointercancel', endResize);
// つまみをダブルクリック：その列だけ元の幅に戻す
document.addEventListener('dblclick', (e) => {
  const h = e.target.closest('#tbl .col-rs');
  if (!h) return;
  e.stopPropagation();
  delete colWidths[h.dataset.rs];
  colResizedAt = Date.now();
  saveColWidths();
  renderColsMenu();
  fitTable();
}, true);

const sortState = { key: 'id', dir: -1 };
// 並び替え用の値（マイルは km に換算して比較）
// 和暦（昭和・平成・令和）の年月を並び替え用の数値に（例：平成24年06月 → 201206）
const ERA = { 昭和: 1925, 平成: 1988, 令和: 2018 };
function warekiNum(s) {
  const m = String(s || '').match(/(昭和|平成|令和)\s*(\d+|元)\s*年?\s*(\d+)?/);
  if (m) return (ERA[m[1]] + (m[2] === '元' ? 1 : Number(m[2]))) * 100 + Number(m[3] || 0);
  const w = String(s || '').match(/(\d{4})\D*(\d{1,2})?/);
  return w ? Number(w[1]) * 100 + Number(w[2] || 0) : null;
}
// 表示用：平成24年06月 → H24/6、令和03年11月 → R3/11、昭和 → S（データはそのまま）
const ERA_ABBR = { 昭和: 'S', 平成: 'H', 令和: 'R' };
function shortWareki(s) {
  const m = String(s || '').match(/(昭和|平成|令和)\s*(\d+|元)\s*年?\s*(\d+)?/);
  if (!m) return s || '';
  const y = m[2] === '元' ? 1 : Number(m[2]);
  return `${ERA_ABBR[m[1]]}${y}${m[3] ? '/' + Number(m[3]) : ''}`;
}
// 色名を「白（ホワイト）」の形にそろえて表示する（保存されているデータはそのまま）
// 色の言葉が複数あるときは先に出てくるものを採用。「パール」は他の色の言葉がないときだけ白とみなす
const COLOR_GROUPS = [
  ['白（ホワイト）', ['白', 'ホワイト', 'ﾎﾜｲﾄ']],
  ['黒（ブラック）', ['黒', 'ブラック']],
  ['赤（レッド）', ['赤', 'レッド', 'ワイン', 'ボルドー']],
  ['青（ブルー）', ['青', 'ブルー', 'アオ']],
  ['紺（ネイビー）', ['紺', 'ネイビー']],
  ['銀（シルバー）', ['銀', 'シルバー']],
  ['灰（グレー）', ['灰', 'グレー', 'グレイ', 'ガンメタ']],
  ['緑（グリーン）', ['緑', 'グリーン', 'カーキ']],
  ['黄（イエロー）', ['黄', 'イエロー']],
  ['橙（オレンジ）', ['橙', 'オレンジ']],
  ['茶（ブラウン）', ['茶', 'ブラウン', 'ベージュ']],
  ['紫（パープル）', ['紫', 'ムラサキ', 'パープル']],
  ['桃（ピンク）', ['桃', 'ピンク']],
  ['金（ゴールド）', ['金', 'ゴールド']],
  ['アイボリー', ['アイボリー', 'クリーム']],
];
function colorLabel(raw) {
  const s = String(raw || '').normalize('NFKC');
  if (!s) return '';
  let best = null;
  for (const [label, words] of COLOR_GROUPS) {
    for (const w of words) {
      const i = s.indexOf(w);
      if (i >= 0 && (!best || i < best.i)) best = { i, label };
    }
  }
  if (best) return best.label;
  if (s.includes('パール')) return '白（ホワイト）';
  return s;
}
const sortVal = (it, k) => k === 'mileage'
  ? (it.mileage == null ? null : it.mileage_unit === 'mile' ? it.mileage * KM_PER_MILE : it.mileage)
  : k === 'first_reg' ? warekiNum(it.first_reg)
  : k === 'blank' ? null
  : it[k];
const cellHtml = (it, k) => {
  switch (k) {
    case 'first_reg': return esc(shortWareki(it.first_reg));
    case 'name': {
      const n = marketCount(it);
      return esc(it.name ?? '') + (n ? ` <span class="mk-badge" data-mk="${it.id}" title="実績を表示">実績${n}</span>` : '');
    }
    case 'color': return esc(colorLabel(it.color));
    case 'mileage': return esc(fmtMileage(it) ?? '');
    case 'list_price': return it[k] ? esc(yen(withTax(it[k]))) : '';
    case 'purchase_price': case 'landing_price': return it[k] ? esc(yen(it[k])) : '';
    case 'has_warranty': case 'has_manual': return it[k] ? '✓' : '';
    case 'created_at': return esc(mdDate(jstDate(it.created_at)));
    case 'plate_requests': return it.plate_requests ? `${it.plate_requests}回` : '';
    case 'own_date': case 'event_date': case 'shipped_date': return esc(mdDate(it[k]));
    default: return esc(it[k] ?? '');
  }
};

// 表に表示している順の車両一覧
function sortedItems(list = state.items) {
  const { key, dir } = sortState;
  return [...list].sort((a, b) => {
    const x = sortVal(a, key), y = sortVal(b, key);
    if (x == null || x === '') return 1;
    if (y == null || y === '') return -1;
    return (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'ja')) * dir;
  });
}

// レイアウトの 'notes*2' は2列分の幅（colspan）
const spec = (e) => { const [k, n] = e.split('*'); return { k, span: Number(n) || 1 }; };
const colspanAttr = (n) => (n > 1 ? ` colspan="${n}"` : '');

// 横スクロールしても左に固定する列（No.・初度登録・車名の3列）
const freezeCount = () => layout()[0].indexOf('name') + 1; // No.・（初度登録）・車名 まで
const fzClass = (r, i) => { const col = r === 0 ? i : i + 1, n = freezeCount(); return col < n ? ` fz fz${col}${col === n - 1 ? ' fz-last' : ''}` : ''; };

function renderHead() {
  const rows = layout();
  $('#tbl thead').innerHTML = rows.map((keys, r) => `<tr>${keys.map((e, i) => {
    const { k, span: cs } = spec(e);
    const { cls } = COL[k];
    const label = k === 'id' && state.plateMode ? '選択' : COL[k].label; // ナンバー外し依頼中は No. をチェック欄に
    const arrow = sortState.key === k ? (sortState.dir > 0 ? '▲' : '▼') : '';
    const span = (k === 'id' && rows.length > 1 ? ` rowspan="${rows.length}"` : '') + colspanAttr(cs);
    return `<th data-key="${k}"${span} class="${cls === 'center' ? cls : ''}${r > 0 ? ' sub' : ''}${rows.length > 1 || r === 0 ? fzClass(r, i) : ''}">${label}<span class="arrow">${arrow}</span>${k !== 'id' && k !== 'blank' ? `<span class="col-rs" data-rs="${k}" title="ドラッグで幅を変更（ダブルクリックで元の幅）"></span>` : ''}</th>`;
  }).join('')}</tr>`).join('');
  updateStickyHead();
}

// 会場の色：会場の欄と、会場に合った曜日の開催日の欄に色を付ける（曜日が合わないときは警告色）
function venueCellClass(it, k) {
  const v = VENUE_CLASS[it.venue];
  if (!v) return '';
  if (k === 'venue') return `v-${v}`;
  if (k === 'event_date' && it.event_date && VENUE_WEEKDAY[it.venue] != null) {
    return dow(it.event_date) === VENUE_WEEKDAY[it.venue] ? `v-${v}` : 'v-mismatch';
  }
  return '';
}

function rowHtml(it) {
  const rows = layout();
  return rows.map((keys, r) => `<tr data-id="${it.id}"${r === rows.length - 1 ? ' class="last"' : ''}>${keys.map((e, i) => {
    const { k, span } = spec(e);
    if (k === 'id' && state.plateMode) {
      return `<td class="rowno fz fz0 plate-cell"><label class="plate-lbl" title="No.${it.id} ${esc(it.name ?? '')}"><input type="checkbox" class="plate-chk" data-id="${it.id}"${plateSel.has(it.id) ? ' checked' : ''} aria-label="No.${it.id} ${esc(it.name ?? '')} を選ぶ"></label></td>`;
    }
    if (k === 'id') {
      return `<td class="rowno fz fz0"${rows.length > 1 ? ` rowspan="${rows.length}"` : ''}><button class="edit-btn" data-open="${it.id}" title="フォームで編集" aria-label="フォームで編集">✎</button>${it.id}</td>`;
    }
    const cls = [COL[k].cls, EDITABLE.has(k) ? 'editable' : '', venueCellClass(it, k)].filter(Boolean).join(' ') + fzClass(r, i);
    return `<td class="${cls}" data-key="${k}"${k === 'color' && it.color ? ` title="${esc(it.color)}"` : ''}${colspanAttr(span)}>${cellHtml(it, k)}</td>`;
  }).join('')}</tr>`).join('');
}

function setBody(html) {
  document.querySelectorAll('#tbl tbody').forEach((t) => t.remove());
  $('#tbl').insertAdjacentHTML('beforeend', html);
}
const colCount = () => Math.max(...layout().map((r) => r.reduce((n, e) => n + spec(e).span, 0)));

function render({ total }) {
  $('#count').textContent = `${total} 台`;
  const qr = $('#q-result');
  qr.hidden = !state.q;
  if (state.q) {
    qr.textContent = total ? `「${state.q}」で ${total} 台見つかりました` : `「${state.q}」に当てはまる車両はありません`;
    qr.classList.toggle('none', !total);
  }
  for (const [k, id] of [['color', '#dl-color']]) {
    const vals = [...new Set(state.items.map((i) => i[k]).filter(Boolean))].sort();
    $(id).innerHTML = vals.map((v) => `<option value="${esc(v)}">`).join('');
  }
  renderHead();
  if (!state.items.length) {
    setBody(`<tbody><tr><td class="empty" colspan="${colCount()}">${state.q || state.event_date || state.shipped_date || state.beforeShip || state.noHaisha || state.own || state.venue || state.carrier ? '該当する車両がありません' : 'まだ登録がありません。「＋ 買取登録」から追加してください'}</td></tr></tbody>`);
    return;
  }
  const rows = sortedItems();
  // 1台ごとに tbody を分けて、2段表示でも1台単位で色分け・ハイライトする
  setBody(rows.map((it) => `<tbody class="vehicle${it.id === selectedId ? ' selected' : ''}" data-vid="${it.id}">${rowHtml(it)}</tbody>`).join(''));
  fitTable();
}

$('#tbl thead').addEventListener('click', (e) => {
  if (e.target.closest('.col-rs') || colResizedAt > Date.now() - 300) return; // 幅を変えた直後のクリックは並べ替えにしない
  const th = e.target.closest('th');
  if (!th) return;
  const k = th.dataset.key;
  if (k === 'blank') return;
  sortState.dir = sortState.key === k ? -sortState.dir : 1;
  sortState.key = k;
  render({ total: state.items.length });
});

// ---- フォーム ----
const dlg = $('#dlg');
const form = $('#form');

function openForm(item) {
  form.reset();
  $('#form-error').textContent = '';
  $('#dlg-title').textContent = item ? '車両を編集' : '買取登録';
  $('#btn-delete').hidden = !item;
  const data = item || { mileage_unit: 'km' };
  for (const el of form.elements) {
    if (!el.name || !(el.name in data)) continue;
    if (el.type === 'checkbox') el.checked = !!data[el.name];
    else {
      // 選択肢にない以前の値（例：シンセイ）は一時的に選択肢へ加えて消えないようにする
      el.querySelectorAll?.('option.old').forEach((o) => o.remove());
      if (el.tagName === 'SELECT' && data[el.name] && ![...el.options].some((o) => o.value === data[el.name])) {
        el.add(Object.assign(document.createElement('option'), { value: data[el.name], textContent: data[el.name], className: 'old' }));
      }
      el.value = (el.name === 'list_price' ? withTax(data[el.name]) : data[el.name]) ?? '';
    }
  }
  if (!item) form.elements.id.value = '';
  updateMileage();
  dlg.showModal();
  if (!item) form.elements.name.focus();
}

function updateMileage() {
  const mv = form.elements.mileage.value;
  $('.mileage-conv').textContent = mv !== '' && form.elements.mileage_unit.value === 'mile'
    ? `約 ${num(Math.round(Number(mv.replace(/[,，\s]/g, "")) * KM_PER_MILE))} km` : "";
}
form.addEventListener('input', updateMileage);
form.addEventListener('change', updateMileage);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {};
  for (const el of form.elements) {
    if (!el.name || el.name === 'id') continue;
    body[el.name] = el.type === 'checkbox' ? el.checked : el.name === 'list_price' ? fromTaxInput(el.value) : el.value;
  }
  const id = form.elements.id.value;
  try {
    await api(id ? `/api/items/${id}` : '/api/items', { method: id ? 'PATCH' : 'POST', body: JSON.stringify(body) });
    dlg.close();
    load();
  } catch (err) {
    $('#form-error').textContent = err.message;
  }
});

$('#btn-cancel').addEventListener('click', () => dlg.close());
$('#btn-delete').addEventListener('click', async () => {
  const id = form.elements.id.value;
  if (!id || !confirm('この車両を削除しますか？')) return;
  try { await api(`/api/items/${id}`, { method: 'DELETE' }); dlg.close(); load(); }
  catch (err) { $('#form-error').textContent = err.message; }
});
$('#btn-add').addEventListener('click', () => openForm(null));

// 日付欄はクリックでカレンダーを開く
function openPicker(input) {
  try { input.showPicker(); } catch { /* 未対応ブラウザは標準の動作 */ }
}
document.addEventListener('click', (e) => {
  if (e.target.matches?.('input[type=date]')) openPicker(e.target);
});

// ---- 一覧での直接編集（ダブルクリック／ダブルタップ） ----
const EDITABLE = new Set(['first_reg', 'name', 'grade', 'chassis_no', 'color', 'color_code', 'mileage', 'own_date', 'venue',
  'event_date', 'shipped_date', 'carrier', 'purchase_price', 'landing_price', 'list_price', 'has_warranty', 'has_manual', 'notes', 'plate_no', 'plate_no_new']);
const DATE_KEYS = new Set(['own_date', 'event_date', 'shipped_date']);
const VENUES = ['名古屋', '静岡', '廃車'];
const CARRIERS = ['シンセイ①', 'シンセイ②', 'シンセイ③', 'シンセイ④', 'タカラ', '自社'];
const SELECTS = { venue: VENUES, carrier: CARRIERS };
let editing = null; // { td, item, key }

function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = 'toast'; }, 2500);
}

async function saveField(item, patch) {
  try {
    const row = await api(`/api/items/${item.id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    Object.assign(item, row);
    toast('保存しました');
    if ('event_date' in patch || 'shipped_date' in patch) loadDateCounts();
  } catch (err) {
    toast(err.message, true);
  }
}

function finishEdit(save) {
  if (!editing) return;
  const { td, item, key, read } = editing;
  editing = null;
  const patch = save ? read() : null;
  const changed = patch && Object.keys(patch).some((k) => String(patch[k] ?? '') !== String(item[k] ?? ''));
  const done = changed ? saveField(item, patch) : Promise.resolve();
  done.then(() => {
    td.classList.remove('editing');
    td.innerHTML = cellHtml(item, key);
    // 会場・開催日を変えたら、両方の欄の色を付け直す
    if (key === 'venue' || key === 'event_date') {
      td.closest('tbody').querySelectorAll('td[data-key="venue"], td[data-key="event_date"]').forEach((c) => {
        c.classList.remove('v-nagoya', 'v-shizuoka', 'v-haisha', 'v-mismatch');
        const v = venueCellClass(item, c.dataset.key);
        if (v) c.classList.add(v);
      });
    }
  });
}

function startEdit(td) {
  if (editing) finishEdit(true);
  const key = td.dataset.key;
  const item = state.items.find((i) => i.id == td.parentElement.dataset.id);
  if (!item || !EDITABLE.has(key)) return;

  // 保証書・取説はダブルクリックで あり／なし を切り替え
  if (key === 'has_warranty' || key === 'has_manual') {
    saveField(item, { [key]: !item[key] }).then(() => { td.innerHTML = cellHtml(item, key); });
    return;
  }

  let html, read;
  if (key === 'mileage') {
    html = `<span class="with-unit"><input type="text" inputmode="numeric" autocomplete="off" value="${esc(item.mileage ?? '')}">
      <select><option value="km">km</option><option value="mile">マイル</option></select></span>`;
    read = () => ({ mileage: td.querySelector('input').value, mileage_unit: td.querySelector('select').value });
  } else if (SELECTS[key]) {
    const opts = item[key] && !SELECTS[key].includes(item[key]) ? [...SELECTS[key], item[key]] : SELECTS[key];
    html = `<select><option value="">未選択</option>${opts.map((v) => `<option>${esc(v)}</option>`).join('')}</select>`;
    read = () => ({ [key]: td.querySelector('select').value });
  } else if (key === 'notes') {
    html = `<textarea rows="3">${esc(item[key] ?? '')}</textarea>`;
    read = () => ({ [key]: td.querySelector('textarea').value });
  } else {
    const type = DATE_KEYS.has(key) ? 'date' : 'text';
    const numAttr = key === 'purchase_price' || key === 'landing_price' || key === 'list_price' ? ' inputmode="numeric" autocomplete="off"' : '';
    const shown = key === 'list_price' ? withTax(item[key]) : item[key];
    html = `<input type="${type}"${numAttr} value="${esc(shown ?? '')}"${key === 'color' ? ' list="dl-color"' : ''}>`;
    read = () => ({ [key]: key === 'list_price' ? fromTaxInput(td.querySelector('input').value) : td.querySelector('input').value });
  }
  td.classList.add('editing');
  td.innerHTML = html;
  if (key === 'mileage') td.querySelector('select').value = item.mileage_unit || 'km';
  if (SELECTS[key]) td.querySelector('select').value = item[key] || '';
  editing = { td, item, key, read };
  const first = td.querySelector('input, select, textarea');
  first.focus();
  if (first.type === 'date') openPicker(first);
  if (first.select && first.type === 'text') first.select();
  if (first.tagName === 'TEXTAREA') first.setSelectionRange(first.value.length, first.value.length); // メモは末尾から書き足せるように

  td.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); finishEdit(false); }
    else if (e.key === 'Enter' && !e.isComposing && (e.target.tagName !== 'TEXTAREA' || e.ctrlKey || e.metaKey)) {
      e.preventDefault(); finishEdit(true);
    }
  });
  // セルの外に出たら保存（距離の数値→単位の移動では保存しない）
  td.addEventListener('focusout', (e) => {
    if (td.contains(e.relatedTarget)) return;
    setTimeout(() => { if (editing && editing.td === td) finishEdit(true); }, 0);
  });
  // 会場・日付は選んだ時点で保存
  if (SELECTS[key]) td.querySelector('select').addEventListener('change', () => finishEdit(true));
  if (DATE_KEYS.has(key)) td.querySelector('input').addEventListener('change', () => finishEdit(true));
}

// スマホでも確実に動くよう、2回のクリックの間隔で判定する
let lastTap = { td: null, t: 0 };
// クリックした車両の行に色を付けて、どれを見ているかわかるようにする
let selectedId = null;
function selectVehicle(tb) {
  document.querySelectorAll('#tbl tbody.selected').forEach((t) => t.classList.remove('selected'));
  tb.classList.add('selected');
  selectedId = Number(tb.dataset.vid);
}
$('#tbl').addEventListener('click', (e) => {
  if (e.target.closest('thead')) return;
  const tb = e.target.closest('tbody.vehicle');
  if (tb) selectVehicle(tb);
  const open = e.target.closest('[data-open]');
  if (open) { openForm(state.items.find((i) => i.id == open.dataset.open)); return; }
  if (state.plateMode) return; // ナンバー外し依頼中は、表の直接編集をしない
  const td = e.target.closest('td.editable');
  if (!td || td.classList.contains('editing')) return;
  const now = Date.now();
  if (lastTap.td === td && now - lastTap.t < 400) {
    lastTap = { td: null, t: 0 };
    startEdit(td);
  } else {
    lastTap = { td, t: now };
  }
});

let timer;
// 検索欄：入力中は枠を強調し、クリアボタンと「〇台見つかりました」を表示
function updateSearchUi() {
  const on = !!state.q;
  $('.search-box').classList.toggle('active', on);
  $('#q-clear').hidden = !$('#q').value;
}
$('#q').addEventListener('input', (e) => {
  clearTimeout(timer);
  $('#q-clear').hidden = !e.target.value;
  // 全角の英数字も半角にして探す（例：２１４５ → 2145）
  timer = setTimeout(() => { state.q = e.target.value.normalize('NFKC').trim(); updateSearchUi(); load(); }, 250);
});
$('#q').addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#q-clear').click(); });
$('#q-clear').addEventListener('click', () => {
  $('#q').value = '';
  state.q = '';
  updateSearchUi();
  load();
  $('#q').focus();
});


// ---- 依頼する（メール / PDF） ----
// 対象は表に表示中の車両（検索・日付の絞り込み・並び順をそのまま反映）
const REQ_FIELDS = [
  ['name', '車名'], ['chassis_no', '車台番号'], ['color', '色'], ['color_code', 'カラーコード'],
  ['mileage', '走行距離'], ['own_date', '自社名'], ['venue', '会場'], ['event_date', '開催日'], ['shipped_date', '出庫日'],
];
const DATE_FIELDS_REQ = new Set(['own_date', 'event_date', 'shipped_date']);
// 一覧印刷はすべての項目（No. は通し番号）
// 一覧印刷は、表に出している列だけ（No. は通し番号、ナンバー外し回数は出さない）
const listFields = () => layout()[0].filter((k) => k !== 'id' && k !== 'plate_requests').map((k) => [k, COL[k].label]);
const WIDE_FIELDS = new Set(['notes']);
const CENTER_FIELDS = new Set(['venue', 'carrier', 'has_warranty', 'has_manual']);
const reqVal = (it, k) => k === 'mileage' ? (fmtMileage(it) ?? '')
  : k === 'first_reg' ? shortWareki(it.first_reg)
  : k === 'color' ? colorLabel(it.color)
  : k === 'has_warranty' || k === 'has_manual' ? (it[k] ? '✓' : '')
  : k === 'created_at' ? mdDate(jstDate(it.created_at))
  : k === 'list_price' ? (it[k] ? yen(withTax(it[k])) : '')
  : k === 'purchase_price' || k === 'landing_price' ? (it[k] ? yen(it[k]) : '')
  : DATE_FIELDS_REQ.has(k) ? (it[k] ? `${mdDate(it[k])}(${WD[dow(it[k])]})` : '')
  : (it[k] ?? '');
const todayLabel = () => { const t = jstToday(); return `${mdDate(t)}(${WD[dow(t)]})`; };
// いま選んでいる絞り込み（印刷・依頼の「対象」に表示する）
function filterLabel() {
  const f = [];
  if (state.event_date) f.push(`開催日 ${shortDate(state.event_date)}`);
  if (state.shipped_date) f.push(`出庫日 ${shortDate(state.shipped_date)}`);
  if (state.beforeShip) f.push('出庫前のみ');
  if (state.noHaisha && state.venue !== '廃車') f.push('廃車除く');
  if (state.own === 'done') f.push('自社名済');
  if (state.own === 'wait') f.push('自社名待ち');
  if (state.venue) f.push(`会場 ${state.venue === 'none' ? '空欄' : state.venue}`);
  if (state.carrier) f.push(`陸送会社 ${state.carrier === 'none' ? '未選択' : state.carrier}`);
  if (state.q) f.push(`検索「${state.q}」`);
  return f.join('／');
}

// 依頼文：開催日・会場・出庫日が同じ車両をまとめ、その条件を依頼日の下に書く。
// 車両は「車名　車台番号の右から4桁　色」だけのシンプルな形
const last4 = (c) => (c ? String(c).replace(/\s/g, '').slice(-4) : '－');
const reqDate = (d) => (d ? `${mdDate(d)}(${WD[dow(d)]})` : '未定');
function requestGroups(items) {
  const groups = new Map();
  for (const it of items) {
    const key = [it.event_date || '', it.venue || '', it.shipped_date || ''].join('|');
    if (!groups.has(key)) groups.set(key, { event_date: it.event_date, venue: it.venue, shipped_date: it.shipped_date, items: [] });
    groups.get(key).items.push(it);
  }
  return [...groups.values()];
}
function requestText(items) {
  const groups = requestGroups(items);
  const cond = (g) => [`開催日：${reqDate(g.event_date)}`, `会場：${g.venue || '未定'}`, `出庫日：${reqDate(g.shipped_date)}`];
  const list = (g) => g.items.map((it) => [it.name, last4(it.chassis_no), colorLabel(it.color)].filter(Boolean).join('　'));
  const lines = [`【依頼】${todayLabel()}`];
  if (groups.length === 1) {
    // すべて同じ条件 → 依頼日の下にまとめて書く
    lines.push(...cond(groups[0]), `全${items.length}台`, '', ...list(groups[0]));
  } else {
    lines.push(`全${items.length}台`);
    groups.forEach((g) => lines.push('', `■${cond(g).join('／')}（${g.items.length}台）`, ...list(g)));
  }
  return lines.join('\n') + '\n\nよろしくお願いいたします。';
}

const POPUP_STYLE = `body{font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;margin:0;padding:16px;color:#1d2330;background:#fff}
button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid #c9ced6;background:#fff;cursor:pointer}
button.primary{background:#2563eb;border-color:#2563eb;color:#fff}`;

function openMailWindow(items) {
  const text = requestText(items);
  const w = window.open('', '_blank', 'width=560,height=760');
  if (!w) { toast('ポップアップがブロックされました。ブラウザの設定で許可してください', true); return; }
  w.document.write(`<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>依頼文（${items.length}台）</title><style>${POPUP_STYLE}
.bar{display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap}
textarea{width:100%;box-sizing:border-box;height:calc(100vh - 90px);font:inherit;font-size:15px;line-height:1.6;padding:10px;border:1px solid #c9ced6;border-radius:8px}
#msg{color:#15803d}</style></head><body>
<div class="bar"><button class="primary" id="copy">コピーする</button><a id="mail" href="#"><button type="button">メールアプリで開く</button></a><span id="msg"></span></div>
<textarea id="t"></textarea></body></html>`);
  w.document.close();
  const ta = w.document.getElementById('t');
  ta.value = text;
  const subject = `【依頼】${todayLabel()} ${items.length}台`;
  w.document.getElementById('mail').href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
  w.document.getElementById('copy').addEventListener('click', async () => {
    const msg = w.document.getElementById('msg');
    try {
      await w.navigator.clipboard.writeText(ta.value);
    } catch {
      ta.select(); w.document.execCommand('copy');
    }
    msg.textContent = 'コピーしました。メールやLINEに貼り付けてください';
  });
  ta.focus();
}

function openPdfWindow(items, fields = REQ_FIELDS, title = '依頼一覧', opts = {}) {
  const w = window.open('', '_blank', 'width=1000,height=760');
  if (!w) { toast('ポップアップがブロックされました。ブラウザの設定で許可してください', true); return false; }
  const fl = filterLabel();
  const cls = (k) => k === 'mileage' ? ' class="r"' : WIDE_FIELDS.has(k) ? ' class="w"' : CENTER_FIELDS.has(k) ? ' class="c"' : '';
  const rows = items.map((it, i) => `<tr><td class="n">${i + 1}</td>${fields.map(([k]) => `<td${cls(k)}>${esc(reqVal(it, k))}</td>`).join('')}</tr>`).join('');
  const n = fields.length + 1;
  // 用紙の余白は 0 にして、上下の余白は表の見出し・末尾の空白行で作る。
  // （余白があると、ブラウザが「about:blank」などを右下に印字してしまうため）
  w.document.write(`<!doctype html><html lang="ja"><head><meta charset="utf-8">
<title>${title}_${jstToday()}</title><style>${POPUP_STYLE}
@page{size:A4 ${opts.portrait ? 'portrait' : 'landscape'};margin:0}
body{padding:0}.page{padding:12mm 12mm 0}
h1{font-size:18px;margin:0 0 4px}.sub{font-size:12px;color:#444;margin:0 0 6px}
.cond{font-size:13px;margin:0 0 6px;padding:5px 9px;border:1px solid #444;display:inline-block;max-width:100%}.cond b{font-weight:700}
table{border-collapse:collapse;width:100%;font-size:11px}
th,td{border:1px solid #888;padding:4px 6px;text-align:left;vertical-align:top}
${opts.big ? 'table{font-size:15px}th,td{padding:8px 12px}th,td{white-space:normal}' : ''}th{background:#eef0f3}td.n{text-align:right;width:2em}td.r{text-align:right;white-space:nowrap}th,td{white-space:nowrap}td.w{white-space:normal;min-width:10em}.c{text-align:center}
tr{break-inside:avoid}thead{display:table-header-group}tfoot{display:table-footer-group}
.sp td{border:0;padding:0;height:0}
.bar{margin:12px;display:flex;gap:8px;align-items:center}
@media print{.bar{display:none}.sp td{height:12mm}.page{padding:0 12mm}.head{padding-top:12mm}}</style></head><body>
<div class="bar"><button class="primary" onclick="print()">印刷 / PDFで保存</button><span style="font-size:13px;color:#555">印刷画面で「送信先：PDFに保存」を選ぶとPDFになります</span></div>
<div class="page"><div class="head">
<h1>${title}</h1>
<p class="sub">${esc(todayLabel())}　全${items.length}台</p>
${opts.showFilter === false ? '' : `<p class="cond"><b>対象：</b>${fl ? esc(fl) : 'すべて（絞り込みなし）'}</p>`}</div>
<table><thead><tr class="sp"><td colspan="${n}"></td></tr><tr><th>No.</th>${fields.map(([k, l]) => `<th${CENTER_FIELDS.has(k) ? ' class="c"' : ''}>${l}</th>`).join('')}</tr></thead><tfoot><tr class="sp"><td colspan="${n}"></td></tr></tfoot><tbody>${rows}</tbody></table></div>
</body></html>`);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 300);
  return true;
}

// ---- ナンバー外し依頼 ----
// ボタンを押すと表の左端（No.）がチェック欄に変わる。チェックして OK を押すと、
// 車名・車台番号・登録番号・色 を PDF（印刷画面）にする
const PLATE_FIELDS = [['name', '車名'], ['chassis_no', '車台番号'], ['plate_no', '登録番号'], ['color', '色']];
// チェックした車両は、検索や絞り込みで表から見えなくなっても覚えておく（あとで別の車両を検索してチェックを足せるように）
const plateItems = new Map(); // id → 車両のデータ
const plateChecked = () => [...plateSel].map((id) => plateItems.get(id)).filter(Boolean);
function updatePlateUi() {
  // 表に出ている車両は最新のデータに入れ替える
  for (const it of state.items) if (plateSel.has(it.id)) plateItems.set(it.id, it);
  const sel = plateChecked();
  const visible = new Set(state.items.map((it) => it.id));
  const hidden = sel.filter((it) => !visible.has(it.id)).length;
  const noPlate = sel.filter((it) => !String(it.plate_no || '').trim()).length;
  $('#plate-count').textContent = sel.length
    ? `${sel.length}台 選択中${hidden ? `（いま表に出ていない車両 ${hidden}台を含む）` : ''}${noPlate ? `（登録番号が空：${noPlate}台）` : ''}`
    : '選択中：0台';
  $('#plate-ok').disabled = !sel.length;
}
function setPlateMode(on) {
  if (editing) finishEdit(true);
  state.plateMode = on;
  if (!on) { plateSel.clear(); plateItems.clear(); }
  document.body.classList.toggle('plate-mode', on); // 選択中は背景を薄い青にする
  $('#btn-plate').setAttribute('aria-pressed', String(on));
  $('#plate-bar').hidden = !on;
  hidePop();
  render({ total: state.total });
  updatePlateUi();
}
$('#btn-plate').addEventListener('click', () => setPlateMode(!state.plateMode));
$('#plate-cancel').addEventListener('click', () => setPlateMode(false));
$('#plate-all').addEventListener('click', () => {
  state.items.forEach((it) => { plateSel.add(it.id); plateItems.set(it.id, it); });
  document.querySelectorAll('.plate-chk').forEach((c) => { c.checked = true; });
  updatePlateUi();
});
$('#plate-none').addEventListener('click', () => {
  plateSel.clear(); plateItems.clear();
  document.querySelectorAll('.plate-chk').forEach((c) => { c.checked = false; });
  updatePlateUi();
});
$('#tbl').addEventListener('change', (e) => {
  const c = e.target.closest('.plate-chk');
  if (!c) return;
  const id = Number(c.dataset.id);
  if (c.checked) { plateSel.add(id); plateItems.set(id, state.items.find((it) => it.id === id)); } else { plateSel.delete(id); plateItems.delete(id); }
  updatePlateUi();
});
$('#plate-ok').addEventListener('click', async () => {
  // チェックした車両すべて（検索で見えなくなったものも）を、表の並び順で印刷する
  const items = sortedItems(plateChecked());
  if (!items.length) { toast('ナンバーを外す車両にチェックを入れてください', true); return; }
  const noPlate = items.filter((it) => !String(it.plate_no || '').trim() && !String(it.plate_no_new || '').trim()).length;
  // 登録番号が変わった車両があるときだけ、PDFに「変更後の登録番号」の列を足す
  const fields = items.some((it) => String(it.plate_no_new || '').trim())
    ? PLATE_FIELDS.flatMap((f) => (f[0] === 'plate_no' ? [f, ['plate_no_new', '変更後の登録番号']] : [f]))
    : PLATE_FIELDS;
  if (!openPdfWindow(items, fields, 'ナンバー外し依頼', { big: true, showFilter: false, portrait: true })) return;
  setPlateMode(false);
  // PDF を出した車両の「ナンバー外し回数」を 1 つ増やす
  try {
    await api('/api/plate-request', { method: 'POST', body: JSON.stringify({ ids: items.map((it) => it.id) }) });
    load();
  } catch (e) { toast(`回数を記録できませんでした：${e.message}`, true); }
  if (noPlate) toast(`登録番号が空の車両が ${noPlate} 台あります（PDFでは空欄です）`, true);
});
document.addEventListener('keydown', (e) => {
  // 検索欄などの入力中の Esc（検索を消す操作）では、ナンバー外しのモードを終わらせない
  if (e.key === 'Escape' && state.plateMode && !dlg.open && !e.target.closest?.('input, textarea, select')) setPlateMode(false);
});

const reqMenu = $('#req-menu');
$('#btn-request').addEventListener('click', (e) => {
  e.stopPropagation();
  reqMenu.hidden = !reqMenu.hidden;
});
document.addEventListener('click', () => { reqMenu.hidden = true; colsMenu.hidden = true; $('#btn-cols').setAttribute('aria-expanded', 'false'); });

// ---- 表示する列の選択 ----
const colsMenu = $('#cols-menu');
const CHOOSABLE = COLS.filter(([k]) => !ALWAYS_SHOWN.has(k));
function renderColsMenu() {
  const n = CHOOSABLE.filter(([k]) => hiddenCols.has(k)).length;
  $('#btn-cols').textContent = n ? `☰ 表示する列（${n}列 非表示）` : '☰ 表示する列';
  $('#btn-cols').classList.toggle('active', n > 0);
  colsMenu.innerHTML = `<p class="cols-note">表に出す列にチェック（No.と車名はいつも表示）</p>
    <div class="cols-list">${CHOOSABLE.map(([k, l]) => `<label><input type="checkbox" data-col="${k}"${hiddenCols.has(k) ? '' : ' checked'}> ${esc(l)}</label>`).join('')}</div>
    <div class="cols-actions"><button type="button" data-cols="widths"${Object.keys(colWidths).length ? '' : ' disabled'}>列の幅を元に戻す</button><button type="button" data-cols="all">すべて表示</button><button type="button" data-cols="close" class="primary">閉じる</button></div>`;
}
function saveCols() {
  try { localStorage.setItem('zaiko-hidden-cols', JSON.stringify([...hiddenCols])); } catch { /* 無視 */ }
  renderColsMenu();
  render({ total: state.total });
}
$('#btn-cols').addEventListener('click', (e) => {
  e.stopPropagation();
  reqMenu.hidden = true;
  colsMenu.hidden = !colsMenu.hidden;
  $('#btn-cols').setAttribute('aria-expanded', String(!colsMenu.hidden));
});
colsMenu.addEventListener('click', (e) => {
  e.stopPropagation();
  const b = e.target.closest('[data-cols]');
  if (b?.dataset.cols === 'close') { colsMenu.hidden = true; $('#btn-cols').setAttribute('aria-expanded', 'false'); }
  if (b?.dataset.cols === 'all') { hiddenCols.clear(); saveCols(); }
  if (b?.dataset.cols === 'widths') { colWidths = {}; saveColWidths(); renderColsMenu(); fitTable(); }
});
colsMenu.addEventListener('change', (e) => {
  const c = e.target.closest('[data-col]');
  if (!c) return;
  if (c.checked) hiddenCols.delete(c.dataset.col); else hiddenCols.add(c.dataset.col);
  saveCols();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !colsMenu.hidden) { colsMenu.hidden = true; $('#btn-cols').setAttribute('aria-expanded', 'false'); } });
renderColsMenu();
reqMenu.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-req]');
  if (!b) return;
  reqMenu.hidden = true;
  const items = sortedItems();
  if (!items.length) { toast('表に車両がありません', true); return; }
  if (b.dataset.req === 'mail') openMailWindow(items);
  else openPdfWindow(items);
});

// ---- 音声入力（セールスポイント） ----
// ブラウザ内蔵の音声認識（Chrome / Android、iPhone の Safari などで利用可）
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
let recBtn = null;

function stopVoice() {
  if (rec) { try { rec.stop(); } catch { /* 停止済み */ } }
}

function startVoice(btn) {
  const ta = document.getElementById(btn.dataset.target);
  const status = btn.closest('.field-voice').querySelector('.voice-status');
  rec = new SpeechRec();
  rec.lang = 'ja-JP';
  rec.interimResults = true;
  rec.continuous = true;
  recBtn = btn;
  let base = ta.value;

  rec.onstart = () => {
    btn.setAttribute('aria-pressed', 'true');
    btn.textContent = '■ 停止';
    status.textContent = '聞き取り中…話し終わったら「停止」を押してください';
  };
  rec.onresult = (e) => {
    let finalText = '', interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript;
    }
    if (finalText) {
      const sep = base && !/[、。\s]$/.test(base) ? '、' : '';
      base = base + sep + finalText.trim();
      ta.value = base;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    status.innerHTML = interim ? `<span class="interim">${esc(interim)}</span>` : '聞き取り中…';
  };
  rec.onerror = (e) => {
    const msg = {
      'not-allowed': 'マイクの使用が許可されていません。ブラウザの設定でマイクを許可してください',
      'service-not-allowed': 'マイクの使用が許可されていません。ブラウザの設定でマイクを許可してください',
      'no-speech': '音声が聞き取れませんでした。もう一度お試しください',
      'audio-capture': 'マイクが見つかりません',
      'network': '通信エラーで音声認識できませんでした',
    }[e.error] || `音声入力エラー（${e.error}）`;
    status.textContent = msg;
  };
  rec.onend = () => {
    btn.setAttribute('aria-pressed', 'false');
    btn.textContent = '🎤 音声入力';
    if (status.textContent.startsWith('聞き取り中') || status.querySelector('.interim')) status.textContent = '';
    rec = null; recBtn = null;
  };
  try { rec.start(); } catch (err) { status.textContent = '音声入力を開始できませんでした'; }
}

document.querySelectorAll('.mic').forEach((btn) => {
  if (!SpeechRec) {
    btn.addEventListener('click', () => {
      btn.closest('.field-voice').querySelector('.voice-status').textContent =
        'このブラウザは音声入力に対応していません。キーボードのマイクボタンをお使いください';
    });
    return;
  }
  btn.addEventListener('click', () => {
    if (rec && recBtn === btn) stopVoice(); else { stopVoice(); startVoice(btn); }
  });
});
// フォームを閉じたら音声入力も止める
dlg.addEventListener('close', () => {
  stopVoice();
  document.querySelectorAll('.voice-status').forEach((s) => { s.textContent = ''; });
});

// ---- コーションプレート撮影 → 車台番号・カラーコードを自動入力 ----
// 写真は保存せず、読み取りにだけ使う
async function shrinkImage(file, max = 1600) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return c.toDataURL('image/jpeg', 0.85);
}

function resetPlateScan() {
  $('.scan-result').hidden = true;
  $('#plate-status').textContent = '';
  $('#plate-file').value = '';
  form.querySelectorAll('input.filled').forEach((el) => el.classList.remove('filled'));
}
dlg.addEventListener('close', resetPlateScan);

$('#plate-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const status = $('#plate-status');
  form.querySelectorAll('input.filled').forEach((el) => el.classList.remove('filled'));
  $('.scan-result').hidden = false;
  status.className = '';
  status.textContent = '読み取り中…（数秒かかります）';
  try {
    const image = await shrinkImage(file);
    $('#plate-preview').src = image;
    const r = await api('/api/ocr-plate', { method: 'POST', body: JSON.stringify({ image }) });
    const got = [];
    for (const [k, label] of [['chassis_no', '車台番号'], ['color_code', 'カラーコード']]) {
      if (r[k]) {
        form.elements[k].value = r[k];
        form.elements[k].classList.add('filled');
        got.push(`${label} ${r[k]}`);
      }
    }
    if (got.length) {
      status.className = 'ok';
      status.textContent = `読み取りました：${got.join('、')}。間違いがないか確認してください`;
    } else {
      status.className = 'ng';
      status.textContent = '読み取れませんでした。明るい場所で、プレートが画面いっぱいになるよう撮り直してください';
    }
  } catch (err) {
    status.className = 'ng';
    status.textContent = `読み取りに失敗しました：${err.message}`;
  } finally {
    e.target.value = '';
  }
});
form.addEventListener('input', (e) => e.target.classList?.remove('filled'));

$('#btn-print').addEventListener('click', () => {
  const items = sortedItems();
  if (!items.length) { toast('表に車両がありません', true); return; }
  openPdfWindow(items, listFields(), '在庫一覧');
});

// ---- 出庫前のみ表示（出庫日が今日以降、または未定の車両だけ） ----
const beforeBtn = $('#btn-before-ship');
const updateBeforeBtn = () => beforeBtn.setAttribute('aria-pressed', String(state.beforeShip));
updateBeforeBtn();
beforeBtn.addEventListener('click', () => {
  state.beforeShip = !state.beforeShip;
  try { localStorage.setItem('zaiko-before-ship-v2', state.beforeShip ? '1' : '0'); } catch { /* 無視 */ }
  updateBeforeBtn();
  load();
});

// ---- 自社名：すべて／自社名済（日付が入っている）／自社名待ち（まだ入っていない）。1つだけ選ぶ ----
const ownBtns = document.querySelectorAll('[data-own]');
const updateOwnBtns = () => ownBtns.forEach((b) => b.setAttribute('aria-pressed', String(state.own === b.dataset.own)));
updateOwnBtns();
ownBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.own === b.dataset.own) return;
  state.own = b.dataset.own;
  try { localStorage.setItem('zaiko-own', state.own); } catch { /* 無視 */ }
  updateOwnBtns();
  load();
}));

// ---- 画面幅に合わせて表の文字サイズを自動調整 ----
// 表が枠からはみ出す間は文字を少しずつ小さくする（下限 0.66rem）。それでも入らなければ横スクロール
const FONT_MAX = 1.0, FONT_MIN = 0.78;
function fitTable() {
  const wrap = $('.table-wrap'), tbl = $('#tbl');
  if (!wrap || !tbl) return;
  // 文字の大きさは、列の幅を変えていない状態で決める（列の幅を広げても狭めても、文字の大きさは変わらない）
  const custom = widthStyle.textContent;
  widthStyle.textContent = '';
  let size = FONT_MAX;
  tbl.style.fontSize = size + 'rem';
  while (tbl.scrollWidth > wrap.clientWidth + 1 && size > FONT_MIN) {
    size = Math.max(FONT_MIN, +(size - 0.03).toFixed(2));
    tbl.style.fontSize = size + 'rem';
  }
  widthStyle.textContent = custom;
  updateStickyHead();
  updateScrollHints();
}
// 固定列の左位置を、実際の列幅から計算する
function updateFreeze() {
  const ths = [...document.querySelectorAll('#tbl thead tr:first-child th')].slice(0, freezeCount());
  let left = 0;
  ths.forEach((th, i) => {
    $('#tbl').style.setProperty(`--fz${i}`, left + 'px');
    left += th.getBoundingClientRect().width;
  });
}
// 2段目の見出しを1段目の下に固定する
function updateStickyHead() {
  updateFreeze();
  const first = $('#tbl thead tr');
  const h = first ? first.getBoundingClientRect().height : 0;
  document.querySelectorAll('#tbl thead th.sub').forEach((th) => { th.style.top = h + 'px'; });
}
// 横スクロールできるときだけ「← 横にスクロールできます →」を表示
function updateScrollHints() {
  for (const [box, id] of [[$('.table-wrap'), 'hint-table'], [$('.date-scroll'), 'hint-dates']]) {
    if (!box) continue;
    let hint = document.getElementById(id);
    const over = box.scrollWidth > box.clientWidth + 1;
    if (over && !hint) {
      box.insertAdjacentHTML('afterend', `<p class="scroll-hint" id="${id}">← 横にスクロールできます →</p>`);
    } else if (!over && hint) hint.remove();
  }
}
let fitTimer;
window.addEventListener('resize', () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitTable, 150); });

// ---- 実績の期間（3ヶ月以内／6ヶ月以内／全て）：バッジの件数と吹き出しの中身が、その期間の実績だけになる ----
const periodBtns = document.querySelectorAll('#mk-period [data-months]');
const updatePeriodBtns = () => periodBtns.forEach((b) => b.setAttribute('aria-pressed', String(state.months === b.dataset.months)));
updatePeriodBtns();
periodBtns.forEach((b) => b.addEventListener('click', async () => {
  if (state.months === b.dataset.months) return;
  state.months = b.dataset.months;
  try { localStorage.setItem('zaiko-mk-months', state.months); } catch { /* 無視 */ }
  updatePeriodBtns();
  hidePop();
  await loadMarketCounts();
  load();
}));

// ---- 会場（名古屋／静岡）で絞り込み ----
// ---- 廃車除く（会場が「廃車」の車両を表示しない。既定でオン） ----
// 会場で「廃車」を選んでいるときは、このボタンは効かない（押せない表示にする）
const noHaishaBtn = $('#btn-no-haisha');
function updateNoHaishaBtn() {
  noHaishaBtn.setAttribute('aria-pressed', String(state.noHaisha));
  noHaishaBtn.disabled = state.venue === '廃車';
}
noHaishaBtn.addEventListener('click', () => {
  state.noHaisha = !state.noHaisha;
  try { localStorage.setItem('zaiko-no-haisha', state.noHaisha ? '1' : '0'); } catch { /* 無視 */ }
  updateNoHaishaBtn();
  load();
});

const venueSel = $('#f-venue');
venueSel.value = state.venue;
venueSel.classList.toggle('active', !!state.venue);
updateNoHaishaBtn();
venueSel.addEventListener('change', () => {
  state.venue = venueSel.value;
  venueSel.classList.toggle('active', !!state.venue);
  try { localStorage.setItem('zaiko-venue', state.venue); } catch { /* 無視 */ }
  updateNoHaishaBtn();
  load();
});

// ---- 陸送会社で絞り込み ----
const carrierSel = $('#f-carrier');
carrierSel.value = state.carrier;
carrierSel.classList.toggle('active', !!state.carrier);
function setCarrier(v) {
  state.carrier = v;
  carrierSel.value = v;
  carrierSel.classList.toggle('active', !!v);
  try { localStorage.setItem('zaiko-carrier', v); } catch { /* 無視 */ }
}
carrierSel.addEventListener('change', () => { setCarrier(carrierSel.value); load(); });

// ---- 「データをアップロード」の下に最終取り込み日時 ----
function showLastImport() {
  api('/api/import').then(({ last_import: li }) => {
    if (!li) return;
    const t = new Date(li.at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });
    $('#last-import').textContent = `最終取込 ${t}`;
    $('#last-import').title = `追加 ${li.added} 台・更新 ${li.updated} 台${li.file ? '（' + li.file + '）' : ''}`;
  }).catch(() => {});
}
showLastImport();

// ---- 実績（過去のオークション結果）をマウスオーバーで表示 ----
let marketTypes = {};
const marketCache = new Map();
const chassisType = (c) => { const s = String(c || '').normalize('NFKC').toUpperCase().replace(/\s/g, ''); const i = s.indexOf('-'); return i > 0 ? s.slice(0, i) : ''; };
function marketCount(it) {
  const t = chassisType(it.chassis_no);
  if (!t) return 0;
  let n = 0;
  for (const [k, v] of Object.entries(marketTypes)) if (k.startsWith(t)) n += v;
  return n;
}
async function loadMarketCounts() {
  try { marketTypes = (await api('/api/market-counts' + (state.months ? `?months=${state.months}` : ''))).types || {}; } catch { marketTypes = {}; }
}

const man = (k) => (k == null ? '' : '¥' + (k * 1000).toLocaleString('ja-JP'));
// 年式（H28/10・平成28年10月・2016）→ 年×100＋月（新しいほど大きい）。読めなければ null
function yearKey(r) {
  const t = String(r.year || '').normalize('NFKC').toUpperCase().replace(/\s/g, '');
  let y = null, mo = 0, m;
  if ((m = t.match(/^([SHR])(\d{1,2})(?:\D+(\d{1,2}))?/))) { y = { S: 1925, H: 1988, R: 2018 }[m[1]] + Number(m[2]); mo = Number(m[3] || 0); }
  else if ((m = t.match(/^(昭和|平成|令和)(\d+|元)年?(?:(\d{1,2})月?)?/))) { y = { 昭和: 1925, 平成: 1988, 令和: 2018 }[m[1]] + (m[2] === '元' ? 1 : Number(m[2])); mo = Number(m[3] || 0); }
  else if ((m = t.match(/^((?:19|20)\d{2})(?:\D+(\d{1,2}))?/))) { y = Number(m[1]); mo = Number(m[2] || 0); }
  return y == null ? (r.west_year ? r.west_year * 100 : null) : y * 100 + mo;
}
// 列：[キー, 見出し, 表示, 並べ替えの値, セルのクラス]。全部の行で空の列は出さない（画面に収めるため）
const MK_COLS = [
  ['date', '開催日', (r) => esc(String(r.auction_date || '').slice(2).replaceAll('-', '/')), (r) => r.auction_date || '', ''],
  ['venue', '会場', (r) => esc(r.venue || ''), (r) => r.venue || '', ''],
  ['year', '年式', (r) => esc(r.year || ''), yearKey, ''],
  ['name', '車種', (r) => esc(r.model_name || ''), (r) => r.model_name || '', 'w nm'],
  ['grade', 'グレード', (r) => esc(r.grade || ''), (r) => r.grade || '', 'w gr'],
  ['km', '走行', (r) => (r.mileage_k != null ? r.mileage_k + '千km' : ''), (r) => r.mileage_k, 'r'],
  ['color', '色', (r) => esc(r.color || ''), (r) => r.color || '', 'w co'],
  ['score', '評価', (r) => esc(r.score || ''), (r) => r.score || '', 'c'],
  ['result', '結果', (r) => esc(r.result || ''), (r) => r.result || '', ''],
  ['price', '金額', (r) => man(r.price_k), (r) => r.price_k, 'r b'],
];
// 並べ替えの状態（表ごと）。初期は年式の新しい順
const MK_DEFAULT = () => ({ own: { key: 'year', dir: 'desc' }, sim: { key: 'year', dir: 'desc' } }); // 初期は年式の新しい順
let mkSort = MK_DEFAULT();
let mkVenue = ''; // 吹き出しの会場の絞り込み（''＝すべて）
let mkCut = ''; // 切り口（''＝すべて／year＝同じ年式／grade＝同じグレード／yg＝年式×グレード）
// グレードの比べ方：全角半角・大文字小文字・空白・記号の違いは無視する
const gradeNorm = (g) => String(g || '').normalize('NFKC').toUpperCase().replace(/[\s・･\-_.,/()（）]/g, '');
const yearOnly = (v) => { const k = yearKey({ year: v }); return k == null ? null : Math.floor(k / 100); };
// 在庫の車両と同じ年式（年だけ。月は見ない）・同じグレードかどうか
function mkCutTest(it) {
  const y = yearOnly(it.first_reg), g = gradeNorm(it.grade);
  const sameY = (r) => y != null && yearOnly(r.year) === y;
  const sameG = (r) => !!g && gradeNorm(r.grade) === g;
  return { y, g, year: sameY, grade: sameG, yg: (r) => sameY(r) && sameG(r) };
}
let mkCur = null; // 表示中の { it, d }
function sortedRows(list, sort) {
  if (!sort) return list;
  const col = MK_COLS.find((c) => c[0] === sort.key);
  if (!col) return list;
  const val = col[3], dir = sort.dir === 'desc' ? -1 : 1;
  // 空の値は昇順・降順どちらでも最後に置く
  return [...list].sort((x, y) => {
    const a = val(x), b = val(y), ea = a == null || a === '', eb = b == null || b === '';
    if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
    return (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'ja')) * dir;
  });
}
// 落札の中央値・平均・幅（千円単位）
function mkStat(list) {
  const v = list.filter((r) => /落札/.test(r.result || '') && r.price_k > 0).map((r) => r.price_k).sort((x, y) => x - y);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return { n: v.length, avg: Math.round(v.reduce((x, y) => x + y, 0) / v.length), median: v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2), min: v[0], max: v[v.length - 1] };
}
function marketHtml(it, d) {
  if (!d.own.length && !d.similar.length) return `<p class="mk-none">型式 ${esc(d.type)} の${d.months ? `直近${d.months}ヶ月の` : ''}実績データはありません</p>`;
  const venues = [...new Set([...d.own, ...d.similar].map((r) => r.venue).filter(Boolean))];
  if (mkVenue && !venues.includes(mkVenue)) mkVenue = '';
  const pick = (list) => (mkVenue ? list.filter((r) => r.venue === mkVenue) : list);
  const ct = mkCutTest(it);
  const simV = pick(d.similar); // 会場だけで絞った同じ型式の実績（切り口ボタンの件数に使う）
  const own = pick(d.own), sim = mkCut ? simV.filter(ct[mkCut]) : simV;
  const all = [...d.own, ...d.similar];
  const cols = MK_COLS.filter((c) => all.some((r) => c[2](r) !== ''));
  const row = (r) => `<tr class="${/落札/.test(r.result || '') ? '' : 'mk-unsold'}">${cols.map((c) => `<td class="${c[4]}">${c[2](r)}</td>`).join('')}</tr>`;
  const table = (t, list, cls) => {
    const sort = mkSort[t];
    const head = `<tr>${cols.map((c) => {
      const on = sort?.key === c[0];
      return `<th class="mk-sort" data-t="${t}" data-k="${c[0]}" title="押すと並べ替え" aria-sort="${on ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none'}">${c[1]}${on ? (sort.dir === 'desc' ? ' ▼' : ' ▲') : ''}</th>`;
    }).join('')}</tr>`;
    // スマホ用：見出しの代わりに「並べ替え［項目］［昇順／降順］」の1行にまとめる（パソコンでは見出しを押す）
    const bar = `<div class="mk-sortbar"><label>並べ替え <select class="mk-sortsel" data-t="${t}">${cols.map((c) => `<option value="${c[0]}"${sort?.key === c[0] ? ' selected' : ''}>${c[1]}</option>`).join('')}</select></label>
      <button type="button" class="mk-dir" data-t="${t}">${sort?.dir === 'asc' ? '▲ 昇順' : '▼ 降順'}</button></div>`;
    return `${bar}<table class="mk-tbl ${cls}">${head}${sortedRows(list, sort).map(row).join('')}</table>`;
  };
  const stat = mkVenue || mkCut ? mkStat(sim) : d.stat;
  // 切り口ボタン：この車両の年式・グレードと同じ実績に絞る（件数つき）
  const yLabel = ct.y == null ? '' : (shortWareki(it.first_reg).replace(/\/\d+$/, '') || String(ct.y));
  const cuts = [['', 'すべて', simV.length, true],
    ['year', `年式${yLabel ? `（${esc(yLabel)}）` : ''}`, ct.y != null ? simV.filter(ct.year).length : 0, ct.y != null],
    ['grade', `グレード${it.grade ? `（${esc(it.grade)}）` : ''}`, ct.g ? simV.filter(ct.grade).length : 0, !!ct.g],
    ['yg', '年式×グレード', ct.y != null && ct.g ? simV.filter(ct.yg).length : 0, ct.y != null && !!ct.g]];
  const why = (k) => (k === 'grade' || (k === 'yg' && ct.y != null) ? 'この車両のグレードが空です' : 'この車両の初度登録が読めません');
  const cutBar = d.similar.length ? `<div class="mk-filter mk-cuts"><span class="mk-cut-label">切り口</span><span class="seg" role="group" aria-label="実績の切り口">${cuts.map(([k, l, n, ok]) =>
    `<button type="button" class="mk-cut" data-cut="${k}" aria-pressed="${mkCut === k}"${ok ? '' : ` disabled title="${why(k)}"`}>${l} <b>${ok ? n : '—'}</b></button>`).join('')}</span></div>` : '';
  const cutName = { year: '同じ年式', grade: '同じグレード', yg: '同じ年式×グレード' }[mkCut] || '';
  const venueBar = venues.length > 1 ? `<div class="mk-filter"><label>会場 <select class="mk-venuesel"><option value="">すべて</option>${venues.map((v) => `<option${v === mkVenue ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></label></div>` : '';
  const count = mkVenue || mkCut ? `${sim.length}件／全${d.similar.length}件中` : `${d.similar.length}件`;
  return `<div class="mk-title"><button type="button" class="mk-close" aria-label="実績を閉じる">✕ 閉じる</button>📈 実績　型式 <b>${esc(d.type)}</b>${d.months ? `　<span class="mk-period-note">（直近${d.months}ヶ月）</span>` : ''}</div>
    ${venueBar}
    ${cutBar}
    ${stat ? `<div class="mk-stat">${mkVenue ? esc(mkVenue) + 'の' : ''}${cutName ? cutName + 'の' : '似た車両の'}落札 <b>${stat.n}</b> 台：中央値 <b>${man(stat.median)}</b>・平均 <b>${man(stat.avg)}</b>（${man(stat.min)} 〜 ${man(stat.max)}）</div>` : ''}
    ${own.length ? `<div class="mk-sub">この車両の過去の出品</div>${table('own', own, 'own')}` : ''}
    ${d.similar.length ? `<div class="mk-sub">同じ型式の実績（${count}）</div>${sim.length ? table('sim', sim, '') : `<p class="mk-none">${mkCut ? '条件に合う' : 'この会場の'}実績はありません</p>`}` : ''}
    <div class="mk-more">↓ 下に続きがあります（この中でスクロールできます）</div>`;
}

const pop = document.createElement('div');
pop.className = 'mk-pop';
pop.hidden = true;
document.body.appendChild(pop);
let popTimer, popFor = null, mkAnchor = null, mkPinned = false; // mkPinned：クリックで固定（マウスを外しても閉じない）
async function showMarket(anchor, id) {
  const it = state.items.find((i) => i.id == id);
  if (!it) return;
  mkAnchor = anchor;
  if (popFor === id && !pop.hidden) return; // すでに表示中の車両は作り直さない（スクロール位置が先頭に戻ってしまうため）
  if (popFor !== id) { mkSort = MK_DEFAULT(); mkVenue = ''; mkCut = ''; } // 別の車両を開いたら並べ替え・絞り込みを戻す
  popFor = id;
  pop.innerHTML = '<p class="mk-none">読み込み中…</p>';
  pop.hidden = false;
  placePop(anchor);
  try {
    const ck = `${id}|${state.months}`; // 期間ごとに別々に覚える
    if (!marketCache.has(ck)) marketCache.set(ck, await api(`/api/market/${id}${state.months ? `?months=${state.months}` : ''}`));
    if (popFor !== id) return;
    mkCur = { it, d: marketCache.get(ck) };
    pop.innerHTML = marketHtml(it, mkCur.d);
    placePop(anchor);
  } catch (e) {
    pop.innerHTML = `<p class="mk-none">実績を読み込めませんでした：${esc(e.message)}</p>`;
  }
}
function placePop(anchor) {
  const r = anchor.getBoundingClientRect();
  // いま見えている範囲（スマホでピンチ拡大しているときは、その見えている部分）に収める
  const vv = window.visualViewport;
  const X = vv ? vv.offsetLeft : 0, Y = vv ? vv.offsetTop : 0;
  const vw = vv ? vv.width : document.documentElement.clientWidth, vh = vv ? vv.height : window.innerHeight;
  const m = 8, gap = 6;
  const w = Math.min(1020, vw - m * 2); // 広い画面では横に広げて、グレードなどの折り返し（行数）を減らす
  pop.style.width = w + 'px';
  pop.style.left = Math.max(X + m, Math.min(r.left, X + vw - w - m)) + 'px';
  // 本来の高さを測ってから、下・上のうち収まる方（どちらも無理なら広い方）に出す
  pop.style.maxHeight = 'none';
  const h = pop.offsetHeight;
  const below = Y + vh - r.bottom - gap - m, above = r.top - Y - gap - m;
  let top, max;
  if (h <= below) { top = r.bottom + gap; max = below; }
  else if (h <= above) { top = r.top - gap - h; max = above; }
  else { top = Y + m; max = vh - m * 2; } // 上にも下にも入らないときは、見えている範囲いっぱいを使い、中でスクロールする
  pop.style.maxHeight = max + 'px';
  pop.style.top = Math.max(Y + m, top) + 'px';
  updateMore();
}
// 中身が枠に入りきらないときは「続きがある」表示を出す（一番下までスクロールしたら消す）
function updateMore() {
  const title = pop.querySelector('.mk-title');
  if (title) pop.style.setProperty('--mk-th-top', Math.max(0, title.offsetHeight - 10) + 'px'); // 表の見出しをタイトルの下に固定するための位置
  const over = pop.scrollHeight > pop.clientHeight + 2;
  pop.classList.toggle('mk-over', over);
  pop.classList.toggle('mk-end', !over || pop.scrollTop + pop.clientHeight >= pop.scrollHeight - 4);
}
pop.addEventListener('scroll', updateMore, { passive: true });
// 見出しを押すと昇順→降順→昇順…と切り替わる（表ごと）／「閉じる」で閉じる
// 表を作り直す（押した見出しなどが消えるので、「外をクリックした」と誤判定されないよう各処理で stopPropagation する）
function rerenderMarket() {
  const top = pop.scrollTop;
  pop.innerHTML = marketHtml(mkCur.it, mkCur.d);
  pop.scrollTop = top;
  updateMore();
}
const NEWER_FIRST = new Set(['date', 'year', 'km', 'price', 'score']); // 項目を切り替えたとき、最初は大きい順（新しい順）にする
pop.addEventListener('click', (e) => {
  if (e.target.closest('.mk-close')) { e.stopPropagation(); hidePop(); return; }
  if (!mkCur) return;
  const cut = e.target.closest('.mk-cut');
  if (cut) { e.stopPropagation(); if (!cut.disabled) { mkCut = cut.dataset.cut; rerenderMarket(); } return; } // 切り口（年式・グレード）
  const dir = e.target.closest('.mk-dir');
  if (dir) { // スマホ：昇順⇔降順
    e.stopPropagation();
    const t = dir.dataset.t, cur = mkSort[t] || { key: 'year', dir: 'desc' };
    mkSort[t] = { key: cur.key, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
    rerenderMarket();
    return;
  }
  const th = e.target.closest('th.mk-sort');
  if (!th) return;
  e.stopPropagation();
  const t = th.dataset.t, k = th.dataset.k, cur = mkSort[t];
  mkSort[t] = { key: k, dir: cur?.key === k && cur.dir === 'asc' ? 'desc' : 'asc' };
  rerenderMarket();
});
pop.addEventListener('change', (e) => {
  if (e.target.closest('.mk-venuesel')) { mkVenue = e.target.value; rerenderMarket(); return; } // 会場の絞り込み
  const sel = e.target.closest('.mk-sortsel');
  if (!sel || !mkCur) return;
  mkSort[sel.dataset.t] = { key: sel.value, dir: NEWER_FIRST.has(sel.value) ? 'desc' : 'asc' };
  rerenderMarket();
});
function hidePop() { pop.hidden = true; popFor = null; mkPinned = false; pop.classList.remove('mk-pinned'); }
// 車名の欄（実績バッジがある車両）にマウスを乗せると表示
// スマホ・タブレット（マウスを乗せられない端末）では、タップでの開閉だけにする
const noHover = () => window.matchMedia('(hover: none)').matches;
$('#tbl').addEventListener('mouseover', (e) => {
  if (noHover() || mkPinned) return;
  const td = e.target.closest('td[data-key="name"]');
  const badge = td?.querySelector('.mk-badge');
  if (!badge) return;
  clearTimeout(popTimer);
  popTimer = setTimeout(() => showMarket(td, badge.dataset.mk), 250);
});
$('#tbl').addEventListener('mouseout', (e) => {
  if (noHover() || mkPinned) return;
  const td = e.target.closest('td[data-key="name"]');
  if (!td || td.contains(e.relatedTarget) || pop.contains(e.relatedTarget)) return;
  clearTimeout(popTimer);
  popTimer = setTimeout(hidePop, 200);
});
pop.addEventListener('mouseenter', () => clearTimeout(popTimer));
pop.addEventListener('mouseleave', () => { if (!mkPinned) popTimer = setTimeout(hidePop, 200); });
// 実績バッジのクリック／タップ
//  スマホ：タップで表示、もう一度タップで閉じる
//  パソコン：クリックで「固定」（マウスを外しても閉じない。✕閉じる・Esc・ほかの場所のクリックで閉じる）
$('#tbl').addEventListener('click', (e) => {
  const badge = e.target.closest('.mk-badge');
  if (!badge) return;
  e.stopPropagation();
  const id = badge.dataset.mk;
  if (noHover()) {
    if (popFor === id && !pop.hidden) hidePop(); else showMarket(badge.closest('td'), id);
    return;
  }
  if (mkPinned && popFor === id && !pop.hidden) { hidePop(); return; }
  clearTimeout(popTimer);
  mkPinned = true;
  pop.classList.add('mk-pinned');
  showMarket(badge.closest('td'), id);
}, true);
// 吹き出しが開いていて、バッジの上でホイールを回したときは、吹き出しの中をスクロールする
document.addEventListener('wheel', (e) => {
  if (pop.hidden || pop.contains(e.target) || !mkAnchor?.contains(e.target)) return;
  if (pop.scrollHeight <= pop.clientHeight + 2) return;
  e.preventDefault();
  pop.scrollTop += e.deltaY * (e.deltaMode === 1 ? 16 : 1);
  updateMore();
}, { passive: false });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) hidePop(); });
document.addEventListener('click', (e) => { if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('.mk-badge')) hidePop(); });
$('.table-wrap').addEventListener('scroll', () => { if (!mkPinned) hidePop(); });

// 最初の表示：相場データの件数（型式ごと）を読み込んでから一覧を表示
loadMarketCounts().finally(load);
