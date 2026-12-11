// CSV の読み込みと、在庫データへの変換（ブラウザとテストで共用）

// Shift-JIS / UTF-8 を自動判定して文字列にする
export function decodeCsv(buf) {
  const bytes = new Uint8Array(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('shift_jis').decode(bytes);
  }
}

// RFC4180 準拠の CSV パーサ（"" のエスケープ・セル内改行に対応）
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

// 半角カナ→全角、全角英数→半角（「いすゞ」の「ゞ」などの踊り字はそのまま残す）
const nfkc = (s) => String(s ?? '').split(/([ゝゞヽヾ])/)
  .map((p) => (/^[ゝゞヽヾ]$/.test(p) ? p : p.normalize('NFKC'))).join('').replace(/\s+/g, ' ').trim();
export const normChassis = (s) => nfkc(s).toUpperCase().replace(/[ー－―‐−]/g, '-').replace(/[^A-Z0-9-]/g, '');
const UNKNOWN = new Set(['', 'フメイ', '不明', 'メイ', '-', '?']);

// 「白 No 070」「シルバー No 1C0」「黒 202」「パール」→ { color, color_code }
export function splitColor(raw) {
  let s = nfkc(raw).replace(/[★☆]/g, '').replace(/\s*他$/, '').replace(/\s*\?$/, '').trim();
  let color = s, code = '';
  const m = s.match(/^(.*?)\s*(?:No\.?|NO\.?|№)\s*(.*)$/i);
  if (m) { color = m[1]; code = m[2]; }
  else {
    const m2 = s.match(/^(.+?)\s+([A-Za-z0-9]{2,})$/);
    if (m2) { color = m2[1]; code = m2[2]; }
  }
  code = (code.split(' ')[0] || '').replace(/[?？]/g, '').toUpperCase();
  if (UNKNOWN.has(code) || !/^[A-Z0-9]+$/.test(code)) code = '';
  color = color.trim();
  if (UNKNOWN.has(color)) color = '';
  return { color, color_code: code };
}

// 見出し名 → 項目（列の順番が変わっても読めるように名前で探す）
const HEAD = {
  stock_no: ['在庫No', '在庫NO', '在庫番号'],
  maker: ['車名', 'メーカー'],
  model: ['愛称名', '車種', '車種名'],
  grade: ['グレード', 'グレード名'],
  first_reg: ['初度', '初度登録'],
  inspection: ['満了日', '車検満了日', '車検'],
  color: ['色', 'カラー'],
  mileage: ['走行距離', '走行'],
  type: ['型式'],
  chassis: ['車台番号', '車体番号'],
  purchase: ['仕入金額', '買取金額', '仕入価格', '買取価格'],
  list: ['予定売価本体予定', '予定売価', '予定価格', '予定売価本体'],
  plate: ['登録番号', '登録No', '登録ナンバー', '車両番号', 'ナンバー', 'ナンバープレート'],
};

export function csvToItems(rows) {
  if (rows.length < 2) throw new Error('データがありません');
  const head = rows[0].map((h) => nfkc(h));
  const idx = {};
  for (const [k, names] of Object.entries(HEAD)) idx[k] = head.findIndex((h) => names.includes(h));
  if (idx.chassis < 0) throw new Error('「車台番号」の列が見つかりません');
  if (idx.model < 0 && idx.maker < 0) throw new Error('「愛称名」または「車名」の列が見つかりません');
  const get = (r, k) => (idx[k] >= 0 ? nfkc(r[idx[k]]) : '');

  return rows.slice(1).map((r, i) => {
    const { color, color_code } = splitColor(get(r, 'color'));
    const km = Number(get(r, 'mileage').replace(/[^\d-]/g, ''));

    return {
      line: i + 2,
      name: get(r, 'model') || get(r, 'maker'),
      chassis_no: normChassis(get(r, 'chassis')),
      color,
      color_code,
      mileage: Number.isFinite(km) && km >= 0 && get(r, 'mileage') !== '' ? km : null,
      mileage_unit: 'km',
      grade: get(r, 'grade'),
      first_reg: get(r, 'first_reg'),
      plate_no: get(r, 'plate').replace(/\s+/g, ' ').trim(),
      list_price: (() => { const v = Number(get(r, 'list').replace(/[^\d]/g, '')); return get(r, 'list') !== '' && Number.isFinite(v) && v > 0 ? v : null; })(),
      purchase_price: (() => { const v = Number(get(r, 'purchase').replace(/[^\d]/g, '')); return get(r, 'purchase') !== '' && Number.isFinite(v) ? v : null; })(),
    };
  });
}

// ---- オークション結果（相場）CSV ----
// 見出しに「セリ結果」「応札額」があればオークション結果とみなす
export function isAuctionCsv(rows) {
  const head = (rows[0] || []).map((h) => nfkc(h).replace(/\s/g, ''));
  return head.includes('セリ結果') || head.includes('応札額');
}

const AUC_HEAD = {
  auction_date: ['開催日'], venue: ['会場'], lot_no: ['出品番号'], year: ['年式'], model_name: ['車種名'],
  grade: ['グレード'], shift: ['シフト'], cc: ['排気量'], mileage_k: ['走行'], inspection: ['車検'], color: ['色'],
  type_code: ['型式'], equipment: ['装備'], result: ['セリ結果'], region: ['落札地区'], price_k: ['応札額'],
  start_k: ['スタート金額'], score: ['評価点'], serial: ['車台番号'], interior: ['内装評価点'],
};
const AUC_INT = new Set(['cc', 'mileage_k', 'price_k', 'start_k']);

// 26/11/07 → 2026-11-07
function aucDate(s) {
  const m = nfkc(s).match(/^(\d{2,4})[/.-](\d{1,2})[/.-](\d{1,2})/);
  if (!m) return nfkc(s);
  const y = m[1].length === 2 ? 2000 + Number(m[1]) : Number(m[1]);
  return `${y}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

export function auctionToRows(rows) {
  const head = rows[0].map((h) => nfkc(h).replace(/\s/g, ''));
  const idx = Object.fromEntries(Object.entries(AUC_HEAD).map(([k, names]) => [k, head.findIndex((h) => names.includes(h))]));
  return rows.slice(1).map((r) => {
    const o = {};
    for (const [k, i] of Object.entries(idx)) {
      let v = i >= 0 ? nfkc(r[i]).replace(/^="(.*)"$/, '$1') : '';
      if (AUC_INT.has(k)) { const n = Number(v.replace(/[^\d-]/g, '')); v = v === '' || !Number.isFinite(n) ? null : n; }
      o[k] = v;
    }
    o.auction_date = aucDate(o.auction_date);
    o.type_code = String(o.type_code || '').toUpperCase().replace(/\s/g, '');
    return o;
  }).filter((o) => o.auction_date && o.lot_no);
}

// ---- 契約書CSV（社内システムの「契約一覧表集計」。小売・業販・オークション会社への販売がすべて入っている） ----
// 見出しに「伝票No」「車輛本体価格」があれば契約書とみなす
export function isContractCsv(rows) {
  const head = (rows[0] || []).map((h) => nfkc(h).replace(/\s/g, ''));
  return head.includes('伝票No') && head.includes('車輛本体価格');
}

const AUCTION_RE = /USS|ジェイボーイ/i;
const CORP_RE = /株式会社|有限会社|合同会社|合資会社|合名会社|[(（][株有][)）]|㈱|㈲|法人|組合|協会/;
const BIZ_RE = /オート|モータ|自動車|カー|商会|商事|店|ショップ|ガレージ|garage|auto|car|motor|サービス|販売|工業|整備|ボディ|担当/i;
const NAMEPART = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー々]{1,6}';
const PERSON_RE = new RegExp(`^${NAMEPART}\\s+${NAMEPART}$`, 'u');

// 顧客名から個人名を除く：小売は法人格のある名前だけ、業販・オークションは「姓 名」の形の名前を除く。
// 「■稟議まち」などのメモ、「代表取締役〇〇」などの代表者名は落とす
export function safeCustomer(name, kind) {
  let s = nfkc(name).replace(/■.*$/, '').replace(/\s*(代表取締役|代表者|代表).*$/, '').trim();
  if (!s) return null;
  if (AUCTION_RE.test(s) || CORP_RE.test(s)) return s;
  if (kind === 'retail') return null;
  if (PERSON_RE.test(s) && !BIZ_RE.test(s)) return null;
  return s;
}
export const isAuctionCustomer = (name) => AUCTION_RE.test(nfkc(name));
export const auctionVenue = (name) => (/静岡/.test(nfkc(name)) ? '静岡' : AUCTION_RE.test(nfkc(name)) ? '名古屋' : null);

// 令和08年12月01日 / 2026/12/01 → 2026-12-01
function contractDate(s) {
  const t = nfkc(s);
  let m = t.match(/^(令和|平成)(\d+)年(\d+)月(\d+)日/);
  if (m) return `${Number(m[2]) + (m[1] === '令和' ? 2018 : 1988)}-${m[3].padStart(2, '0')}-${m[4].padStart(2, '0')}`;
  m = t.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
}
// 初度「平成28年10月」「H28/10」→ H28/10（相場の年式の形）
function shortReg(s) {
  const t = nfkc(s);
  const m = t.match(/(令和|平成|昭和|[RHS])\s*(\d{1,2})[年/.-]\s*(\d{1,2})/);
  return m ? `${{ 令和: 'R', 平成: 'H', 昭和: 'S' }[m[1]] || m[1]}${Number(m[2])}/${Number(m[3])}` : (t || null);
}

// 契約書CSV → [{ slip_no, contract_date, kind, channel, customer(個人名なし), venue, car_name, grade, model_code, first_reg, mileage_km, color, price, discount, cost, staff }]
export function contractToRows(rows) {
  const head = rows[0].map((h) => nfkc(h).replace(/\s/g, ''));
  const col = (...names) => head.findIndex((h) => names.includes(h));
  const ix = {
    slip: col('伝票No'), date: col('日付', '契約日'), cust: col('顧客名'), car: col('愛称名'), maker: col('車名'), price: col('車輛本体価格'),
    disc: col('本体値引'), cost: col('本体価格原価'), model: col('型式'), grade: col('グレード'), km: col('走行距離'),
    color: col('ボディー色', 'ボディ色', '色'), staff: col('担当者名', '担当者'), reg: col('初度', '初度登録', '初年度登録'),
  };
  const get = (r, k) => (ix[k] >= 0 ? nfkc(r[ix[k]]) : '');
  const num = (r, k) => { const v = get(r, k).replace(/[,円]/g, ''); return /^-?\d+$/.test(v) ? Number(v) : null; };
  return rows.slice(1).map((r) => {
    const cust = get(r, 'cust');
    const staff = get(r, 'staff');
    const auction = isAuctionCustomer(cust);
    const kind = auction ? 'auction' : /^業販/.test(staff) ? 'wholesale' : 'retail';
    return {
      slip_no: get(r, 'slip'), contract_date: contractDate(get(r, 'date')), kind, channel: auction ? 'exclude' : kind,
      customer: safeCustomer(cust, kind), venue: auction ? auctionVenue(cust) : null,
      car_name: get(r, 'car') || get(r, 'maker'), grade: get(r, 'grade') || null,
      model_code: get(r, 'model').toUpperCase().replace(/\s/g, '').replace(/^[A-Z0-9]{1,4}-/, '') || null,
      first_reg: ix.reg >= 0 ? shortReg(get(r, 'reg')) : null,
      mileage_km: num(r, 'km'), color: get(r, 'color') || null, price: num(r, 'price'), discount: num(r, 'disc'),
      cost: num(r, 'cost'), staff: staff || null,
    };
  }).filter((o) => o.slip_no && o.contract_date);
}
