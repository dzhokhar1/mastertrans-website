import { DatabaseSync } from 'node:sqlite';
import { normalizePhone } from './phone.mjs';

// Своя БД сайта (SQLite в portal-data). Копия нужных данных 1С + заявки/обращения с сайта.
const schema = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS points (
  id TEXT PRIMARY KEY, code TEXT, name TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, inn TEXT, deleted INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS client_phones (
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE, phone TEXT NOT NULL, PRIMARY KEY (client_id, phone));
CREATE INDEX IF NOT EXISTS client_phones_phone ON client_phones(phone);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, number TEXT NOT NULL, date TEXT NOT NULL, version TEXT,
  posted INTEGER NOT NULL, deleted INTEGER NOT NULL,
  from_point TEXT, to_point TEXT, places REAL, weight REAL, volume REAL, cargo TEXT,
  amount REAL, pay_type TEXT, paid REAL, pay_total REAL,
  sender_id TEXT, receiver_id TEXT, customer_id TEXT,
  status TEXT, status_at TEXT, synced_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS orders_number ON orders(number);
CREATE INDEX IF NOT EXISTS orders_sender ON orders(sender_id);
CREATE INDEX IF NOT EXISTS orders_receiver ON orders(receiver_id);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id);
CREATE TABLE IF NOT EXISTS order_status (
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, at TEXT NOT NULL, status TEXT NOT NULL,
  PRIMARY KEY (order_id, at, status));
CREATE TABLE IF NOT EXISTS pickup_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, idem_key TEXT NOT NULL UNIQUE, phone TEXT NOT NULL,
  created_at TEXT NOT NULL, payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  onec_ref TEXT, onec_number TEXT, onec_status TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pickup_requests_phone ON pickup_requests(phone);
CREATE TABLE IF NOT EXISTS inquiries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, idem_key TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  phone TEXT NOT NULL, comment TEXT, route_hint TEXT, created_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued_1c_stub', onec_ref TEXT, onec_status TEXT,
  error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS inquiries_phone ON inquiries(phone);
CREATE TABLE IF NOT EXISTS sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT, source TEXT NOT NULL,
  mode TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, counts TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, phone TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS login_codes (
  phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at TEXT NOT NULL, channel TEXT);
CREATE TABLE IF NOT EXISTS login_checks (
  id_hash TEXT PRIMARY KEY, phone TEXT NOT NULL, provider TEXT NOT NULL, check_id TEXT NOT NULL,
  call_phone TEXT NOT NULL, call_pretty TEXT NOT NULL, call_phone2 TEXT, call_pretty2 TEXT,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, created_ip TEXT,
  state TEXT NOT NULL DEFAULT 'pending', last_polled_at INTEGER NOT NULL DEFAULT 0, poll_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS vk_logins (
  state TEXT PRIMARY KEY, verifier TEXT NOT NULL, browser_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS attempts (
  key TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS attempts_key ON attempts(key, at);
`;

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(schema);
  const cols = db.prepare('PRAGMA table_info(login_codes)').all();
  if (!cols.some(c => c.name === 'channel')) {
    db.exec('ALTER TABLE login_codes ADD COLUMN channel TEXT');
  }
  if (!db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'last_seen_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN last_seen_at TEXT');
  }
  return db;
}

const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
const hex = v => (v && !/^0+$/.test(v) ? v : null);

// Снимок из 1С: { maxOrderVersion, maxClientVersion, dbNow, points, orders, statuses, clients }.
export function importSnapshot(db, snap, { source = 'tl_test2-sql', mode = 'since', now = new Date().toISOString() } = {}) {
  if (!snap || typeof snap !== 'object' || !Array.isArray(snap.points ?? []) || !snap.maxOrderVersion) throw new Error('Неверный формат снимка');
  const log = db.prepare('INSERT INTO sync_log(started_at, source, mode) VALUES (?,?,?)').run(now, source, mode).lastInsertRowid;
  const counts = { points: 0, clients: 0, phones: 0, orders: 0, statuses: 0, removed: 0 };
  db.exec('BEGIN IMMEDIATE');
  try {
    const upPoint = db.prepare('INSERT INTO points VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET code=excluded.code, name=excluded.name, deleted=excluded.deleted');
    for (const p of snap.points ?? []) { upPoint.run(p.id, p.code ?? null, p.name ?? '', p.deleted ? 1 : 0); counts.points++; }

    const upClient = db.prepare('INSERT INTO clients VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, inn=excluded.inn, deleted=excluded.deleted, synced_at=excluded.synced_at');
    const delPhones = db.prepare('DELETE FROM client_phones WHERE client_id = ?');
    const addPhone = db.prepare('INSERT OR IGNORE INTO client_phones VALUES (?,?)');
    for (const c of snap.clients ?? []) {
      if (c.isFolder) continue;
      upClient.run(c.id, c.name ?? '', c.inn || null, c.deleted ? 1 : 0, now); counts.clients++;
      delPhones.run(c.id);
      for (const ph of c.phones ?? []) {
        const phone = normalizePhone(ph.d) ?? normalizePhone(ph.n) ?? normalizePhone(ph.p);
        if (phone) { addPhone.run(c.id, phone); counts.phones++; }
      }
    }

    const ensureClient = db.prepare("INSERT OR IGNORE INTO clients VALUES (?, '', NULL, 0, ?)");
    const upOrder = db.prepare(`INSERT INTO orders (id, number, date, version, posted, deleted, from_point, to_point, places, weight, volume, cargo,
      amount, pay_type, paid, pay_total, sender_id, receiver_id, customer_id, synced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET number=excluded.number, date=excluded.date, version=excluded.version, posted=excluded.posted, deleted=excluded.deleted,
      from_point=excluded.from_point, to_point=excluded.to_point, places=excluded.places, weight=excluded.weight, volume=excluded.volume, cargo=excluded.cargo,
      amount=excluded.amount, pay_type=excluded.pay_type, paid=excluded.paid, pay_total=excluded.pay_total,
      sender_id=excluded.sender_id, receiver_id=excluded.receiver_id, customer_id=excluded.customer_id, synced_at=excluded.synced_at`);
    const seen = new Set();
    for (const o of snap.orders ?? []) {
      if (!o?.id || !o.number) continue;
      const parties = [hex(o.sender), hex(o.receiver), hex(o.customer)];
      for (const id of parties) if (id) ensureClient.run(id, now);
      db.prepare('DELETE FROM orders WHERE number = ? AND id <> ?').run(o.number, o.id);
      upOrder.run(o.id, o.number, o.date, o.ver ?? null, o.posted ? 1 : 0, o.deleted ? 1 : 0, hex(o.fromPoint), hex(o.toPoint),
        num(o.places), num(o.weight), num(o.volume), o.cargo ?? null, num(o.amount),
        o.payType === 0 ? 'cash' : o.payType === 1 ? 'cashless' : null, num(o.paid), num(o.payTotal), ...parties, now);
      seen.add(o.id); counts.orders++;
    }

    const byOrder = new Map();
    for (const s of snap.statuses ?? []) {
      if (!s?.orderId || !s.at || !s.status) continue;
      if (!byOrder.has(s.orderId)) byOrder.set(s.orderId, []);
      byOrder.get(s.orderId).push(s);
    }
    const hasOrder = db.prepare('SELECT 1 FROM orders WHERE id = ?');
    const delStatus = db.prepare('DELETE FROM order_status WHERE order_id = ?');
    const addStatus = db.prepare('INSERT OR IGNORE INTO order_status VALUES (?,?,?)');
    for (const [orderId, list] of byOrder) {
      if (!hasOrder.get(orderId)) continue;
      delStatus.run(orderId);
      for (const s of list) { addStatus.run(orderId, s.at, s.status); counts.statuses++; }
    }
    db.exec(`UPDATE orders SET status = (SELECT status FROM order_status s WHERE s.order_id = orders.id ORDER BY at DESC, rowid DESC LIMIT 1),
      status_at = (SELECT MAX(at) FROM order_status s WHERE s.order_id = orders.id)`);

    if (mode === 'full') {
      const ids = db.prepare('SELECT id FROM orders WHERE deleted = 0').all();
      const mark = db.prepare('UPDATE orders SET deleted = 1, synced_at = ? WHERE id = ?');
      for (const { id } of ids) if (!seen.has(id)) { mark.run(now, id); counts.removed++; }
    }
    const setState = db.prepare('INSERT INTO sync_state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    setState.run('orderVersion', snap.maxOrderVersion);
    setState.run('clientVersion', snap.maxClientVersion ?? '0x0000000000000000');
    setState.run('sourceTime', String(snap.dbNow ?? '').slice(0, 19));
    setState.run('lastOkAt', now);
    db.prepare('UPDATE sync_log SET finished_at = ?, ok = 1, counts = ? WHERE id = ?').run(new Date().toISOString(), JSON.stringify(counts), log);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.prepare('UPDATE sync_log SET finished_at = ?, ok = 0, error = ? WHERE id = ?').run(new Date().toISOString(), String(error.message).slice(0, 500), log);
    throw error;
  }
  return counts;
}

export function syncCursor(db) {
  const get = key => db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key)?.value;
  const ov = get('orderVersion'), cv = get('clientVersion'), t = get('sourceTime');
  if (!ov || !cv || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(t ?? '')) return 'full';
  return `since ${ov} ${cv} ${t}`;
}

export function syncStatus(db) {
  const state = Object.fromEntries(db.prepare('SELECT key, value FROM sync_state').all().map(r => [r.key, r.value]));
  const last = db.prepare('SELECT started_at, finished_at, mode, ok, counts, error FROM sync_log ORDER BY id DESC LIMIT 10').all();
  const totals = db.prepare('SELECT (SELECT COUNT(*) FROM orders WHERE deleted = 0) orders, (SELECT COUNT(*) FROM clients) clients, (SELECT COUNT(*) FROM order_status) statuses, (SELECT COUNT(*) FROM pickup_requests) pickups, (SELECT COUNT(*) FROM inquiries) inquiries').get();
  return { lastOkAt: state.lastOkAt ?? null, sourceTime: state.sourceTime ?? null, totals, last };
}

export function clientIdsByPhone(db, phone) {
  return db.prepare('SELECT DISTINCT p.client_id id FROM client_phones p JOIN clients c ON c.id = p.client_id WHERE p.phone = ? AND c.deleted = 0').all(phone).map(r => r.id);
}

export function clientIdsByPhoneStrict(db, phone, maxCards = 3) {
  const ids = clientIdsByPhone(db, phone);
  return { ids, ambiguous: ids.length > maxCards };
}

export function orderByNumber(db, number) {
  return db.prepare(`SELECT o.*, pf.name from_name, pt.name to_name, cs.name sender_name, cr.name receiver_name, cc.name customer_name
    FROM orders o LEFT JOIN points pf ON pf.id = o.from_point LEFT JOIN points pt ON pt.id = o.to_point
    LEFT JOIN clients cs ON cs.id = o.sender_id LEFT JOIN clients cr ON cr.id = o.receiver_id LEFT JOIN clients cc ON cc.id = o.customer_id
    WHERE o.number = ? AND o.deleted = 0`).get(number);
}

export function orderHistory(db, orderId) {
  return db.prepare('SELECT at, status FROM order_status WHERE order_id = ? ORDER BY at, rowid').all(orderId);
}

export function phonesOf(db, clientId) {
  return clientId ? db.prepare('SELECT phone FROM client_phones WHERE client_id = ?').all(clientId).map(r => r.phone) : [];
}

export function ordersForClients(db, ids, limit = 200) {
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  return db.prepare(`SELECT o.*, pf.name from_name, pt.name to_name FROM orders o
    LEFT JOIN points pf ON pf.id = o.from_point LEFT JOIN points pt ON pt.id = o.to_point
    WHERE o.deleted = 0 AND (o.sender_id IN (${marks}) OR o.receiver_id IN (${marks}) OR o.customer_id IN (${marks}))
    ORDER BY o.date DESC LIMIT ?`).all(...ids, ...ids, ...ids, limit);
}

export function activePoints(db) {
  return db.prepare('SELECT id, name FROM points WHERE deleted = 0 ORDER BY name').all();
}
