import { json } from '../lib.js';
import { ensureMarketTable } from './market.js';

// 契約書データベース（D1「keiyaku-master」、バインディング KEIYAKU）
// 買取在庫（このサイト）と MMS（car-auction-db）の両方から参照する、契約書だけの置き場。
// - 個人のお客様の名前は保存しない（法人名・オークション会社・業者名だけ残す）
// - 金額は円。走行距離は km
//
// POST /api/contracts-sync  { step: 'mms'|'aa', offset }  MMS の販売データ・このサイトの実績から作り直す（何度でも可）
// GET  /api/contracts-summary                             件数の確認

export async function ensureContractsTable(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slip_no TEXT NOT NULL,          -- 伝票No（オークションは出品番号と同じ）
      contract_date TEXT NOT NULL,    -- 契約日（オークションは開催日）YYYY-MM-DD
      delivery_date TEXT,
      kind TEXT,                      -- retail 小売 / wholesale 業販 / auction オークション / other その他
      channel TEXT,                   -- MMS の区分そのまま（retail / wholesale / exclude）
      customer TEXT,                  -- 法人名だけ。個人名は NULL
      venue TEXT,                     -- オークションの会場（名古屋・静岡）
      car_name TEXT, grade TEXT, model_code TEXT, first_reg TEXT,
      mileage_km INTEGER, color TEXT, chassis_no TEXT, stock_no TEXT,
      price INTEGER,                  -- 車輛本体価格（円）
      discount INTEGER, sales_amount INTEGER, cost INTEGER,
      staff TEXT, is_new INTEGER DEFAULT 0,
      source TEXT,                    -- mms / zaiko01 / csv
      source_file TEXT,
      created_at TEXT DEFAULT (datetime('now', '+9 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+9 hours')),
      UNIQUE (slip_no, contract_date, car_name))`),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_contracts_date ON contracts(contract_date)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_contracts_model ON contracts(model_code)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_contracts_slip ON contracts(slip_no, contract_date)'),
  ]);
}

const AUCTION = /USS|ジェイボーイ|ｼﾞｪｲﾎﾞｰｲ/i;
const CORP = /株式会社|有限会社|合同会社|合資会社|合名会社|[(（][株有][)）]|㈱|㈲|法人|組合|協会/;
const BIZ = /オート|モータ|自動車|カー|ｶｰ|商会|商事|店|ショップ|ガレージ|garage|auto|car|motor|サービス|販売|工業|整備|ボディ|代表|担当/i;
const NAMEPART = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー]{1,6}';
const PERSON = new RegExp(`^${NAMEPART}[\\s　]+${NAMEPART}$`, 'u');

// 個人名は残さない：小売は法人格のある名前だけ、業販・オークションは「姓 名」の形の名前を除く
export function safeCustomer(name, kind) {
  const s = String(name ?? '').trim();
  if (!s) return null;
  if (AUCTION.test(s) || CORP.test(s)) return s;
  if (kind === 'retail') return null;
  if (PERSON.test(s) && !BIZ.test(s)) return null;
  return s;
}

const auctionVenue = (customer) => (/静岡/.test(customer || '') ? '静岡' : /ジェイボーイ|ｼﾞｪｲﾎﾞｰｲ|名古屋/.test(customer || '') ? '名古屋' : null);
const nz = (v) => (v === '' || v === undefined ? null : v);

const UPSERT_COLS = ['slip_no', 'contract_date', 'delivery_date', 'kind', 'channel', 'customer', 'venue', 'car_name', 'grade',
  'model_code', 'first_reg', 'mileage_km', 'color', 'chassis_no', 'stock_no', 'price', 'discount', 'sales_amount', 'cost',
  'staff', 'is_new', 'source', 'source_file'];

// 同じ契約（伝票No・契約日・車名）がすでにあれば、空でない値で上書きする（空の値では消さない）
const upsert = (db, r) => db.prepare(
  `INSERT INTO contracts (${UPSERT_COLS.join(', ')}) VALUES (${UPSERT_COLS.map((_, i) => `?${i + 1}`).join(', ')})
   ON CONFLICT (slip_no, contract_date, car_name) DO UPDATE SET
   ${UPSERT_COLS.slice(3).map((c) => `${c} = COALESCE(excluded.${c}, ${c})`).join(', ')}, updated_at = datetime('now', '+9 hours')`
).bind(...UPSERT_COLS.map((c) => nz(r[c])));

const CHUNK = 1500;

async function syncMms(env, offset) {
  const { results } = await env.MMS_DB.prepare(
    `SELECT slip_no, contract_date, delivery_date, car_name, grade, price, discount, sales_amount, cost, staff, customer,
            channel, stock_no, chassis_no, is_new, mileage, color, filename
       FROM sales_items WHERE slip_no IS NOT NULL AND slip_no <> '' AND contract_date IS NOT NULL
      ORDER BY rowid LIMIT ?1 OFFSET ?2`
  ).bind(CHUNK, offset).all();
  const rows = results.map((r) => {
    const isAuction = AUCTION.test(r.customer || '');
    const kind = isAuction ? 'auction' : r.channel === 'retail' || r.channel === 'wholesale' ? r.channel : 'other';
    return {
      ...r, kind, customer: safeCustomer(r.customer, kind), venue: isAuction ? auctionVenue(r.customer) : null,
      car_name: r.car_name || '', mileage_km: r.mileage, source: 'mms', source_file: r.filename,
    };
  });
  for (let i = 0; i < rows.length; i += 100) await env.KEIYAKU.batch(rows.slice(i, i + 100).map((r) => upsert(env.KEIYAKU, r)));
  return { done: results.length < CHUNK, next: offset + results.length, count: results.length };
}

// このサイトの実績（オークションへの販売）から、型式・年式などを補う。MMS に無い契約は新しく足す
async function syncAuction(env, offset) {
  await ensureMarketTable(env.DB);
  const { results } = await env.DB.prepare(
    `SELECT auction_date, venue, lot_no, year, model_name, grade, mileage_k, color, type_code, price_k, serial
       FROM auction_results ORDER BY id LIMIT ?1 OFFSET ?2`
  ).bind(CHUNK, offset).all();
  const stmts = [];
  for (const r of results) {
    const vals = [r.venue, r.type_code, r.year, r.mileage_k == null ? null : r.mileage_k * 1000, r.grade, r.color, r.serial];
    // MMS から入った同じオークション契約（伝票No＋日付）があれば、空の欄だけ補う（伝票Noは小売と重なることがあるので kind で絞る）
    stmts.push(env.KEIYAKU.prepare(
      `UPDATE contracts SET venue = COALESCE(venue, ?1), model_code = COALESCE(model_code, ?2), first_reg = COALESCE(first_reg, ?3),
         mileage_km = COALESCE(mileage_km, ?4), grade = COALESCE(grade, ?5), color = COALESCE(color, ?6),
         chassis_no = COALESCE(chassis_no, ?7), kind = 'auction', updated_at = datetime('now', '+9 hours')
       WHERE slip_no = ?8 AND contract_date = ?9 AND kind = 'auction'`
    ).bind(...vals, r.lot_no, r.auction_date));
    // 無ければ新しく足す
    stmts.push(env.KEIYAKU.prepare(
      `INSERT INTO contracts (slip_no, contract_date, kind, customer, venue, car_name, grade, model_code, first_reg, mileage_km, color, chassis_no, price, source)
       SELECT ?1, ?2, 'auction', NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'zaiko01'
       WHERE NOT EXISTS (SELECT 1 FROM contracts WHERE slip_no = ?1 AND contract_date = ?2 AND kind = 'auction')`
    ).bind(r.lot_no, r.auction_date, r.venue, r.model_name || '', r.grade, r.type_code, r.year,
      r.mileage_k == null ? null : r.mileage_k * 1000, r.color, r.serial, r.price_k == null ? null : r.price_k * 1000));
  }
  for (let i = 0; i < stmts.length; i += 100) await env.KEIYAKU.batch(stmts.slice(i, i + 100));
  return { done: results.length < CHUNK, next: offset + results.length, count: results.length };
}

export async function sync({ request, env }) {
  if (!env.KEIYAKU) return json({ error: '契約書データベース（KEIYAKU）がつながっていません' }, 500);
  let body = {};
  try { body = await request.json(); } catch { /* 空でよい */ }
  const offset = Math.max(parseInt(body.offset, 10) || 0, 0);
  await ensureContractsTable(env.KEIYAKU);
  if (body.step === 'aa') return json({ step: 'aa', ...(await syncAuction(env, offset)) });
  if (!env.MMS_DB) return json({ error: 'MMS のデータベース（MMS_DB）がつながっていません' }, 500);
  return json({ step: 'mms', ...(await syncMms(env, offset)) });
}

export async function summary({ env }) {
  if (!env.KEIYAKU) return json({ error: '契約書データベース（KEIYAKU）がつながっていません' }, 500);
  await ensureContractsTable(env.KEIYAKU);
  const { results } = await env.KEIYAKU.prepare(
    `SELECT kind, COUNT(*) AS n, MIN(contract_date) AS from_date, MAX(contract_date) AS to_date,
            SUM(model_code IS NOT NULL AND model_code <> '') AS with_model
       FROM contracts GROUP BY kind ORDER BY n DESC`
  ).all();
  const last = await env.KEIYAKU.prepare('SELECT MAX(updated_at) AS t FROM contracts').first();
  return json({ kinds: results, total: results.reduce((a, r) => a + r.n, 0), updated_at: last?.t || null });
}
