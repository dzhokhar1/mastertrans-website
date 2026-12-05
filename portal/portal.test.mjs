import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPortal } from './server.mjs';
import { normalizePhone, normalizeOrderNumber } from './phone.mjs';
import { importSnapshot, openStore, syncCursor } from './store.mjs';
import { loadSettings } from './settings.mjs';

const TOKEN = 'T'.repeat(43);
const ORIGIN = 'https://example.test';
const P = { msk: 'A1', hsv: 'A2', grz: 'A3' };
// Вымышленные данные, не из 1С.
const snapshot = (extra = {}) => ({
  maxOrderVersion: '0x0000000000000010', maxClientVersion: '0x0000000000000020', dbNow: '2026-09-24T12:00:00',
  points: [{ id: P.msk, code: '1', name: 'Москва' }, { id: P.hsv, code: '3', name: 'Хасавюрт' }, { id: P.grz, code: '5', name: 'Грозный' }],
  clients: [
    { id: 'C1', name: 'Тестов Отправитель', phones: [{ d: '9001112233' }] },
    { id: 'C2', name: 'Тестова Получатель', phones: [{ d: '', n: '8 (900) 444-55-66' }] },
    { id: 'C3', name: 'Посторонний', phones: [{ d: '79007778899' }] },
  ],
  orders: [
    { id: 'O1', ver: '0x01', number: 'МСК100', date: '2026-09-01T10:00:00', posted: true, deleted: false, fromPoint: P.msk, toPoint: P.hsv,
      places: 10, weight: 300, volume: 1.5, cargo: 'Хоз.товары', amount: 4350, payType: 0, sender: 'C1', receiver: 'C2', customer: 'C2', paid: 0, payTotal: 4350 },
    { id: 'O2', ver: '0x02', number: 'МСК101', date: '2026-09-02T10:00:00', posted: true, deleted: false, fromPoint: P.msk, toPoint: P.grz,
      places: 1, weight: 20, volume: 0.1, cargo: 'Текстиль', amount: 700, payType: 0, sender: 'C3', receiver: 'C3', customer: 'C3', paid: 700, payTotal: 700 },
  ],
  statuses: [
    { orderId: 'O1', at: '2026-09-01T10:00:00', status: 'Открыт' },
    { orderId: 'O1', at: '2026-09-01T12:00:00', status: 'Принят на склад' },
    { orderId: 'O1', at: '2026-09-02T09:00:00', status: 'Отправлен' },
    { orderId: 'O2', at: '2026-09-02T10:00:00', status: 'Открыт' },
  ],
  ...extra,
});

function setup(env = {}, extraOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-'));
  const site = join(dir, 'site'); mkdirSync(join(site, 'address'), { recursive: true });
  writeFileSync(join(site, 'address', 'index.html'), '<!doctype html><html lang="ru"><head><style>.x{background:url(../images/a.png)}</style><link rel="stylesheet" href="../assets/css/mt-a.css" crossorigin></head><body><div id="__nuxt"><div class="public"><div class="public-header"><a href="../index.html">Главная</a><script>alert(1)</script></div><div class="public-main">старое</div><div class="public-footer">подвал</div></div></div></body></html>');
  const inbox = join(dir, 'inbox'); mkdirSync(inbox);
  const app = createPortal({ token: TOKEN, origin: ORIGIN, dbPath: join(dir, 'portal.db'), siteDir: site, finalDbPath: join(dir, 'final.db'), inboxDir: inbox, stubCode: '123456', env, ...extraOpts });
  return { dir, inbox, app };
}

async function withServer(app, fn) {
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}/portal/${TOKEN}`;
  try { return await fn(base); } finally { await new Promise(r => app.server.close(r)); }
}
const post = (url, data, headers = {}) => fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, ...headers }, body: new URLSearchParams(data) });

test('нормализация телефонов и номеров', () => {
  assert.equal(normalizePhone('8 (928) 123-45-67'), '79281234567');
  assert.equal(normalizePhone('9281234567'), '79281234567');
  assert.equal(normalizePhone('+7 928 123 45 67'), '79281234567');
  assert.equal(normalizePhone('123'), null);
  assert.equal(normalizeOrderNumber(' mck 5630 '), 'МСК5630');
  assert.equal(normalizeOrderNumber('ЮЖВ839'), 'ЮЖВ839');
  assert.equal(normalizeOrderNumber('<script>'), null);
});

test('миграция openStore добавляет колонку channel в старую таблицу login_codes без потери данных', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-'));
  const dbFile = join(dir, 'legacy.db');
  const raw = new DatabaseSync(dbFile);
  raw.exec('CREATE TABLE login_codes (phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at TEXT NOT NULL)');
  raw.prepare('INSERT INTO login_codes VALUES (?,?,?,0,?)').run('79001112233', 'hash1', '2099-01-01T00:00:00Z', '2026-12-04T00:00:00Z');
  raw.close();

  const migrated = openStore(dbFile);
  const cols = migrated.prepare('PRAGMA table_info(login_codes)').all().map(c => c.name);
  assert.ok(cols.includes('channel'));
  assert.equal(migrated.prepare('SELECT phone FROM login_codes').get().phone, '79001112233');
  migrated.close();
});

test('импорт: заказы, статусы, телефоны, курсор, полный снимок помечает пропавшие', () => {
  const db = openStore(':memory:');
  importSnapshot(db, snapshot(), { mode: 'full' });
  assert.equal(db.prepare("SELECT status FROM orders WHERE id='O1'").get().status, 'Отправлен');
  assert.equal(db.prepare("SELECT phone FROM client_phones WHERE client_id='C2'").get().phone, '79004445566');
  assert.equal(syncCursor(db), 'since 0x0000000000000010 0x0000000000000020 2026-09-24T12:00:00');
  importSnapshot(db, snapshot({ orders: [], clients: [], statuses: [{ orderId: 'O1', at: '2026-09-04T09:00:00', status: 'Доставлен' }] }));
  assert.equal(db.prepare("SELECT status FROM orders WHERE id='O1'").get().status, 'Доставлен');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM order_status WHERE order_id='O1'").get().n, 1, 'история заказа заменяется целиком');
  importSnapshot(db, snapshot({ orders: [snapshot().orders[0]] }), { mode: 'full' });
  assert.equal(db.prepare("SELECT deleted FROM orders WHERE id='O2'").get().deleted, 1);
  assert.throws(() => importSnapshot(db, { bad: 1 }));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sync_log WHERE ok = 1').get().n, 3);
});

test('настройки из финальной анкеты и окружения', () => {
  const dir = mkdtempSync(join(tmpdir(), 'final-'));
  const path = join(dir, 'final.db');
  const fdb = new DatabaseSync(path);
  fdb.exec('CREATE TABLE response (id INTEGER PRIMARY KEY, revision INTEGER, submitted INTEGER, answers TEXT, updated_at TEXT)');
  fdb.prepare('INSERT INTO response VALUES (1, 1, 0, ?, ?)').run(JSON.stringify({ trackAccess: 'numberOnly', eta: 'yes' }), '');
  assert.equal(loadSettings({ env: {}, finalDbPath: path }).trackAccess, 'phoneDigits', 'черновик анкеты не применяется');
  fdb.prepare('UPDATE response SET submitted = 1').run(); fdb.close();
  const s = loadSettings({ env: { PORTAL_ETA: 'no' }, finalDbPath: path });
  assert.equal(s.trackAccess, 'numberOnly'); assert.equal(s.eta, 'no'); assert.equal(s.source, 'final.db');
});

test('отслеживание: ключ ссылки, проверка цифр телефона, сумма плательщику, лимит попыток', async () => {
  const { app, inbox, dir } = setup();
  writeFileSync(join(inbox, 'snapshot-1-full.json'), JSON.stringify(snapshot()));
  app.importInbox();
  assert.ok(!existsSync(join(inbox, 'snapshot-1-full.json')));
  assert.match(readFileSync(join(dir, 'sync-cursor.txt'), 'utf8'), /^since /);
  await withServer(app, async base => {
    assert.equal((await fetch(base.replace(TOKEN, 'x'.repeat(43)) + '/')).status, 404);
    const home = await (await fetch(base + '/')).text();
    assert.match(home, /Где мой груз/); assert.doesNotMatch(home, /alert\(1\)/); assert.match(home, /href="\/"/);
    assert.equal((await post(base + '/track', { number: 'МСК100', digits: '2233' }, { origin: 'https://evil.test' })).status, 403);
    let html = await (await post(base + '/track', { number: 'мск100', digits: '0000' })).text();
    assert.match(html, /Груз не найден/);
    html = await (await post(base + '/track', { number: 'МСК100', digits: '2233' })).text();
    assert.match(html, /Отправлен/); assert.match(html, /Хасавюрт/);
    assert.doesNotMatch(html, /4 350/, 'отправитель не плательщик — суммы нет');
    assert.doesNotMatch(html, /Тестов Отправитель|Тестова Получатель/, 'в трекинге нет имён');
    html = await (await post(base + '/track', { number: 'МСК100', digits: '5566' })).text();
    assert.match(html, /4 350 ₽/, 'получатель-плательщик после приёма на склад видит сумму');
    for (let i = 0; i < 4; i++) await post(base + '/track', { number: 'МСК101', digits: '0000' });
    assert.match(await (await post(base + '/track', { number: 'МСК101', digits: '8899' })).text(), /МСК101/, 'после 4 ошибок ещё можно');
    await post(base + '/track', { number: 'МСК101', digits: '0000' });
    html = await (await post(base + '/track', { number: 'МСК101', digits: '8899' })).text();
    assert.match(html, /Слишком много попыток/, 'после 5 ошибок номер закрыт на час');
    const status = await (await fetch(base + '/api/sync-status')).json();
    assert.equal(status.totals.orders, 2); assert.doesNotMatch(JSON.stringify(status), /Тестов|7900/, 'в статусе синхронизации нет ПДн');
  });
});

test('вход по коду, кабинет только со своими заказами, квитанция, заявка без дублей', async () => {
  const { app, inbox } = setup();
  writeFileSync(join(inbox, 'snapshot-1-full.json'), JSON.stringify(snapshot()));
  app.importInbox();
  await withServer(app, async base => {
    assert.equal((await fetch(base + '/cabinet', { redirect: 'manual' })).status, 303);
    assert.match(await (await post(base + '/login', { phone: '8 900 444-55-66' })).text(), /Введите код/);
    assert.match(await (await post(base + '/login/code', { phone: '79004445566', code: '000000' })).text(), /Неверный код/);
    const ok = await post(base + '/login/code', { phone: '79004445566', code: '123456' });
    assert.equal(ok.status, 303);
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    assert.match(ok.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
    const h = { cookie };
    const list = await (await fetch(base + '/cabinet', { headers: h })).text();
    assert.match(list, /МСК100/); assert.doesNotMatch(list, /МСК101/);
    const card = await (await fetch(base + '/cabinet/order/' + encodeURIComponent('МСК100'), { headers: h })).text();
    assert.match(card, /Тестов Отправитель/); assert.match(card, /К оплате 4 350 ₽/);
    assert.equal((await fetch(base + '/cabinet/order/' + encodeURIComponent('МСК101'), { headers: h })).status, 404);
    assert.match(await (await fetch(base + '/cabinet/order/' + encodeURIComponent('МСК100') + '/receipt', { headers: h })).text(), /Квитанция к заказу № МСК100/);
    const form = await (await fetch(base + '/cabinet/pickup', { headers: h })).text();
    const idemKey = form.match(/name="idemKey" value="([^"]+)"/)[1];
    const data = { idemKey, fromPoint: P.msk, toPoint: P.hsv, senderName: 'А', senderPhone: '+79004445566', receiverName: 'Б', receiverPhone: '89001112233', cargo: 'Посуда', places: '3', weight: '45,5', consent: '1', fragile: '1' };
    assert.equal((await post(base + '/cabinet/pickup', { ...data, weight: 'abc' }, h)).status, 422);
    assert.equal((await post(base + '/cabinet/pickup', data, h)).status, 303);
    assert.equal((await post(base + '/cabinet/pickup', data, h)).status, 303);
    const rows = app.db.prepare('SELECT payload, state FROM pickup_requests').all();
    assert.equal(rows.length, 1);
    const p = JSON.parse(rows[0].payload);
    assert.equal(p.weight, 45.5); assert.equal(p.receiverPhone, '79001112233'); assert.equal(p.fragile, true); assert.equal(rows[0].state, 'queued');
    assert.match(await (await fetch(base + '/cabinet', { headers: h })).text(), /Москва → Хасавюрт/);
    assert.equal((await post(base + '/logout', {}, h)).status, 303);
    assert.equal((await fetch(base + '/cabinet', { headers: h, redirect: 'manual' })).status, 303);
  });
});


test('калькулятор 1С: контрольный пример 14 500 ₽, направление без прайса, АЭ от', async () => {
  const { app } = setup();
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const calc = body => fetch(root + '/api/calc', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify(body),
    }).then(r => r.json());
    // Москва -> Хасавюрт: 400 кг, 5 м³, 10 мест => 14 500 ₽
    const msk = 'B03D8D72EECD083711F103368468D525', hsv = 'B03E8B9715DB150811F10B1E86CF968B', krd = 'B04282C4B76A228B11F10E94FECD7675';
    const r1 = await calc({ fromPoint: msk, toPoint: hsv, weight: 400, volume: 5 });
    assert.equal(r1.ok, true); assert.equal(r1.hasPrice, true); assert.equal(r1.basePrice, 14500); assert.equal(r1.total, 14500);
    // С АЭ (доставка до адреса в Хасавюрте)
    const r2 = await calc({ fromPoint: msk, toPoint: hsv, weight: 400, volume: 5, deliveryToAddress: true });
    assert.equal(r2.hasApprox, true); assert.ok(r2.total > 14500);
    // Без общего прайса (Москва -> Краснодар)
    const r3 = await calc({ fromPoint: msk, toPoint: krd, weight: 100, volume: 0.5 });
    assert.equal(r3.ok, true); assert.equal(r3.hasPrice, false); assert.equal(r3.total, null);
  } finally { await new Promise(r => app.server.close(r)); }
});

test('публичные /track, /pickup, /api/inquiry, /cabinet-login, ё/е, МСК ETA и >3 дублей телефона', async () => {
  const { app, inbox } = setup();
  const snap = snapshot({
    clients: [
      ...snapshot().clients,
      { id: 'D1', name: 'Дубль 1', phones: [{ d: '79991112233' }] },
      { id: 'D2', name: 'Дубль 2', phones: [{ d: '79991112233' }] },
      { id: 'D3', name: 'Дубль 3', phones: [{ d: '79991112233' }] },
      { id: 'D4', name: 'Дубль 4', phones: [{ d: '79991112233' }] },
    ],
    orders: [
      ...snapshot().orders,
      { id: 'O3', ver: '0x03', number: 'МСК102', date: '2026-09-03T10:00:00', posted: true, deleted: false, fromPoint: P.msk, toPoint: P.hsv,
        places: 2, weight: 50, volume: 0.2, cargo: 'Одежда', amount: 1200, payType: 0, sender: 'C1', receiver: 'C2', customer: 'C2', paid: 0, payTotal: 1200 },
      { id: 'O4', ver: '0x04', number: 'МСК103', date: '2026-09-03T11:00:00', posted: true, deleted: false, fromPoint: P.msk, toPoint: P.hsv,
        places: 1, weight: 10, volume: 0.1, cargo: 'Обувь', amount: 700, payType: 0, sender: 'D1', receiver: 'D1', customer: 'D1', paid: 0, payTotal: 700 },
    ],
    statuses: [
      ...snapshot().statuses,
      { orderId: 'O3', at: '2026-09-03T12:00:00', status: 'Размещён' },
      { orderId: 'O3', at: '2026-09-03T15:00:00', status: 'Аннулировано' },
    ],
  });
  writeFileSync(join(inbox, 'snapshot-1-full.json'), JSON.stringify(snap));
  app.importInbox();
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${app.server.address().port}`;
  try {
    // 1. Отмена не должна ломать статус и нормализация ё/е работает, публичный /track без токена
    const tr = await (await post(root + '/track', { number: 'МСК102', digits: '5566' }, { 'x-real-ip': '203.0.113.10' })).text();
    assert.match(tr, /1 200 ₽/, 'Размещён прошёл этап Принят на склад и открыл сумму плательщику');
    assert.doesNotMatch(tr, /Оплатить онлайн/, 'кнопка эквайринга удалена');
    // 2. Заглушка кабинета
    assert.match(await (await fetch(root + '/cabinet-login')).text(), /по номеру телефона/);
    // 3. Публичная форма А (Алине) + антиспам honeypot
    assert.equal((await post(root + '/api/inquiry', { name: 'Бот', phone: '89001112233', consent: '1', website: 'spam.ru' }, { accept: 'application/json' })).status, 422);
    const inq = await (await post(root + '/api/inquiry', { name: 'Магомед', phone: '89001112234', comment: 'Нужен расчёт', consent: '1' }, { accept: 'application/json', 'x-real-ip': '203.0.113.11' })).json();
    assert.equal(inq.ok, true);
    assert.equal(app.db.prepare('SELECT state FROM inquiries WHERE id = ?').get(inq.id).state, 'queued_1c_stub');
    // 4. Публичная форма Б (Забор в филиал) с проверкой renderToken
    const pForm = await (await fetch(root + `/pickup?fromPoint=${P.msk}`)).text();
    const idemKey = pForm.match(/name="idemKey" value="([^"]+)"/)[1];
    const renderToken = pForm.match(/name="renderToken" value="([^"]+)"/)[1];
    assert.equal((await post(root + '/pickup', { idemKey, renderToken, fromPoint: P.msk, toPoint: P.hsv, senderName: 'А', senderPhone: '+79005556677', receiverName: 'Б', receiverPhone: '+79005556688', cargo: 'Текстиль', places: '2', weight: '20', consent: '1' }, { 'x-real-ip': '203.0.113.12' })).status, 422, 'слишком быстрая отправка <2s отклоняется');
    // 5. >3 дублей карточек на телефон в ЛК не смешивают заказы
    const base = `${root}/portal/${TOKEN}`;
    await post(base + '/login', { phone: '79991112233' });
    const ok = await post(base + '/login/code', { phone: '79991112233', code: '123456' });
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    const cab = await (await fetch(base + '/cabinet', { headers: { cookie } })).text();
    assert.match(cab, /более 3 разных карточек/);
    assert.doesNotMatch(cab, /МСК103/);
  } finally { await new Promise(r => app.server.close(r)); }
});

test('публичный /pickup при нормальном времени заполнения пишет queued_1c_stub и проверяет МСК ETA', async () => {
  const { app, inbox } = setup({}, { minSubmitMs: 0 });
  const snap = snapshot({
    statuses: [
      ...snapshot().statuses,
      { orderId: 'O2', at: '2026-09-02T12:00:00', status: 'Отправлен' },
    ],
  });
  writeFileSync(join(inbox, 'snapshot-1-full.json'), JSON.stringify(snap));
  app.importInbox();
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const pForm = await (await fetch(root + `/pickup?fromPoint=${P.msk}&toPoint=${P.hsv}`)).text();
    const idemKey = pForm.match(/name="idemKey" value="([^"]+)"/)[1];
    const renderToken = pForm.match(/name="renderToken" value="([^"]+)"/)[1];
    const ok = await (await post(root + '/pickup', { idemKey, renderToken, fromPoint: P.msk, toPoint: P.hsv, senderName: 'Али', senderPhone: '+79005556677', receiverName: 'Вали', receiverPhone: '+79005556688', cargo: 'Текстиль', places: '2', weight: '20', consent: '1' }, { 'x-real-ip': '203.0.113.19' })).text();
    assert.match(ok, /Заявка № 1 принята/);
    assert.equal(app.db.prepare('SELECT state FROM pickup_requests WHERE id = 1').get().state, 'queued_1c_stub');
  } finally { await new Promise(r => app.server.close(r)); }
});

function fakeCallCheck() {
  const cc = {
    provider: 'fake', state: 'pending', starts: [], statusCalls: 0,
    async startCheck(args) {
      cc.starts.push(args);
      return { ok: true, checkId: `chk-${cc.starts.length}`, callPhone: '+78007779999', callPhonePretty: '8-800-777-9999', callPhone2: '+74995555555', callPhone2Pretty: '8-499-555-5555' };
    },
    async checkStatus() { cc.statusCalls++; return { ok: true, state: cc.state, checkStatus: { pending: 400, confirmed: 401, expired: 402 }[cc.state] }; },
  };
  return cc;
}
const cookieOf = (res, name) => res.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(';')[0];

test('вход звонком: номер для звонка, опрос с кэшем, чужая cookie, подтверждение одноразовое', async () => {
  let clock = new Date('2026-12-05T12:00:00Z');
  const cc = fakeCallCheck();
  const { app, inbox } = setup({}, { stubCode: undefined, callCheck: cc, now: () => new Date(clock) });
  writeFileSync(join(inbox, 'snapshot-1-full.json'), JSON.stringify(snapshot()));
  app.importInbox();

  await withServer(app, async base => {
    const start = await post(base + '/login', { phone: '8 (900) 444-55-66' }, { 'x-real-ip': '203.0.113.50' });
    const html = await start.text();
    assert.match(html, /Позвоните, чтобы войти/);
    assert.match(html, /href="tel:\+78007779999"/);
    assert.match(html, /8-499-555-5555/, 'запасной номер для роуминга');
    assert.match(html, /assets\/callcheck\.js/);
    assert.match(html, /Осталось <span data-cc-left>5:00<\/span>/);
    assert.match(html, /data-left="300"/);
    assert.doesNotMatch(html, /chk-1/, 'check_id не уходит в браузер');
    assert.deepEqual(cc.starts[0], { phone: '79004445566', ip: '203.0.113.50' });
    const lc = cookieOf(start, 'mt_lc');
    assert.ok(lc);

    const status = async (cookie = lc) => (await fetch(base + '/login/status', { headers: { cookie } })).json();
    assert.deepEqual(await status(), { state: 'pending' });
    assert.deepEqual(await status(), { state: 'pending' });
    assert.equal(cc.statusCalls, 1, 'второй опрос в течение 3 с берётся из кэша');
    assert.deepEqual(await status(`mt_lc=${'x'.repeat(43)}`), { state: 'expired' }, 'чужая cookie не видит проверку');

    const early = await (await post(base + '/login/confirm', {}, { cookie: lc })).text();
    assert.match(early, /Звонок пока не поступил/);
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0);

    cc.state = 'confirmed';
    clock = new Date(clock.getTime() + 3000);
    assert.deepEqual(await status(), { state: 'confirmed' });
    const ok = await post(base + '/login/confirm', {}, { cookie: lc });
    assert.equal(ok.status, 303);
    assert.match(ok.headers.get('location'), /\/cabinet$/);
    const session = cookieOf(ok, 'mt_portal');
    assert.match(ok.headers.getSetCookie().join('\n'), /Max-Age=7776000/, 'сессия 90 дней');
    assert.match(ok.headers.getSetCookie().join('\n'), /mt_lc=;/, 'cookie проверки стирается');
    assert.match(await (await fetch(base + '/cabinet', { headers: { cookie: session } })).text(), /МСК100/);

    const again = await post(base + '/login/confirm', {}, { cookie: lc });
    assert.equal(again.status, 200, 'повторная отправка формы не создаёт сессию');
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 1);
  });
});

test('вход звонком: через 5 минут проверка истекает без запроса к провайдеру, без Origin подтверждение отклоняется', async () => {
  let clock = new Date('2026-12-05T12:00:00Z');
  const cc = fakeCallCheck();
  const { app } = setup({}, { stubCode: undefined, callCheck: cc, now: () => new Date(clock) });
  await withServer(app, async base => {
    const lc = cookieOf(await post(base + '/login', { phone: '79004445566' }), 'mt_lc');
    assert.equal((await post(base + '/login/confirm', {}, { cookie: lc, origin: 'https://evil.test' })).status, 403);
    clock = new Date(clock.getTime() + 5 * 60e3 + 1000);
    const calls = cc.statusCalls;
    assert.deepEqual(await (await fetch(base + '/login/status', { headers: { cookie: lc } })).json(), { state: 'expired' });
    assert.equal(cc.statusCalls, calls);
    assert.match(await (await post(base + '/login/confirm', {}, { cookie: lc })).text(), /Время на звонок истекло/);
  });
});

test('сессия: 30 дней без заходов — вход заново; «выйти на всех устройствах» удаляет все сессии номера', async () => {
  let clock = new Date('2026-12-05T12:00:00Z');
  const { app } = setup({}, { now: () => new Date(clock) });
  await withServer(app, async base => {
    const login = async () => {
      await post(base + '/login', { phone: '79004445566' });
      return cookieOf(await post(base + '/login/code', { phone: '79004445566', code: '123456' }), 'mt_portal');
    };
    const a = await login();
    const b = await login();
    const cab = cookie => fetch(base + '/cabinet', { redirect: 'manual', headers: { cookie } });
    assert.equal((await cab(a)).status, 200);
    clock = new Date(clock.getTime() + 20 * 86400e3);
    assert.equal((await cab(a)).status, 200, 'заход продлевает сессию');
    clock = new Date(clock.getTime() + 20 * 86400e3);
    assert.equal((await cab(a)).status, 200);
    assert.equal((await cab(b)).status, 303, 'сессия b простаивала 40 дней');
    await post(base + '/logout-all', {}, { cookie: a });
    assert.equal(app.db.prepare("SELECT COUNT(*) n FROM sessions WHERE phone = '79004445566'").get().n, 0);
    assert.equal((await cab(a)).status, 303);
  });
});

test('Telegram-код как запасной путь: только при PORTAL_TG_CODES=1, только tg без голоса, вход по коду', async () => {
  const smscCalls = [];
  const smscFetch = async (url, init) => {
    smscCalls.push(Object.fromEntries(new URLSearchParams(init.body)));
    return new Response(JSON.stringify({ id: smscCalls.length, cnt: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const off = setup({ SMSC_API_KEY: 'live-smsc-key' }, { stubCode: undefined, callCheck: fakeCallCheck(), smscFetch });
  await withServer(off.app, async base => {
    const res = await post(base + '/login', { phone: '79004445566' });
    assert.doesNotMatch(await res.text(), /Код в Telegram/);
    assert.match(await (await post(base + '/login/tg', {}, { cookie: cookieOf(res, 'mt_lc') })).text(), /Начните вход заново/);
  });
  assert.equal(smscCalls.length, 0);

  const { app, inbox } = setup({ SMSC_API_KEY: 'live-smsc-key', SMSC_CHANNELS: 'tg,sms', PORTAL_TG_CODES: '1' }, { stubCode: undefined, callCheck: fakeCallCheck(), smscFetch });
  writeFileSync(join(inbox, 'snapshot-1-full.json'), JSON.stringify(snapshot()));
  app.importInbox();
  await withServer(app, async base => {
    const res = await post(base + '/login', { phone: '79004445566' });
    assert.match(await res.text(), /Код в Telegram/);
    const lc = cookieOf(res, 'mt_lc');
    assert.match(await (await post(base + '/login/tg', {}, { cookie: lc })).text(), /Код отправлен в <strong>Telegram<\/strong>/);
    assert.equal(smscCalls.length, 1);
    assert.equal(smscCalls[0].tg, '1');
    assert.equal(smscCalls[0].call, undefined);
    assert.match(await (await post(base + '/login/tg', {}, { cookie: lc })).text(), /Повторить можно через/);
    assert.equal(smscCalls.length, 1, 'кулдаун 30 с');
    const ok = await post(base + '/login/code', { phone: '79004445566', code: smscCalls[0].mes }, { cookie: lc });
    assert.equal(ok.status, 303);
    assert.match(await (await fetch(base + '/cabinet', { headers: { cookie: cookieOf(ok, 'mt_portal') } })).text(), /МСК100/);
  });
});

test('без SMSRU_API_ID и без тестового кода вход честно недоступен; тестовый код не вызывает провайдеров', async () => {
  const { app } = setup({}, { stubCode: undefined });
  await withServer(app, async base => {
    const res = await fetch(base + '/login');
    assert.equal(res.status, 503);
    assert.match(await res.text(), /Вход временно недоступен/);
  });
  let calls = 0;
  const { app: stubApp } = setup({ SMSC_API_KEY: 'k', PORTAL_TG_CODES: '1' }, { stubCode: '654321', smscFetch: async () => { calls++; return new Response('{}'); } });
  await withServer(stubApp, async base => {
    assert.match(await (await post(base + '/login', { phone: '89004445566' })).text(), /Тест:/);
    assert.equal((await post(base + '/login/code', { phone: '79004445566', code: '654321' })).status, 303);
  });
  assert.equal(calls, 0);
});

test('тревоги: сбой SMS.ru и суточный лимит пишут файлы для mtportal-alerts', async () => {
  const failing = { provider: 'fake', async startCheck() { return { ok: false, statusCode: 200, error: 'Неправильный api_id' }; }, async checkStatus() { return { ok: false }; } };
  const { app, dir } = setup({ PORTAL_CALLCHECK_DAILY_MAX: '1' }, { stubCode: undefined, callCheck: failing });
  await withServer(app, async base => {
    assert.equal((await post(base + '/login', { phone: '79004445566' })).status, 503);
    assert.match(readFileSync(join(dir, 'alerts', 'callcheck-down.txt'), 'utf8'), /Неправильный api_id/);
    assert.equal((await post(base + '/login', { phone: '79004445567' })).status, 503);
    assert.match(readFileSync(join(dir, 'alerts', 'callcheck-limit.txt'), 'utf8'), /суточный лимит/);
  });
});

test('VK ID: кнопка, PKCE и state, привязка к браузеру, номер из VK открывает кабинет', async () => {
  const vkCalls = [];
  const vkFetch = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(init.body));
    vkCalls.push({ url, p });
    const body = url.endsWith('/oauth2/auth') ? { access_token: 'vk-access', user_id: 1 } : { user: { user_id: 1, phone: '79004445566' } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { app, inbox } = setup({ VKID_CLIENT_ID: '54321' }, { stubCode: undefined, callCheck: fakeCallCheck(), vkFetch });
  writeFileSync(join(inbox, 'snapshot-1-full.json'), JSON.stringify(snapshot()));
  app.importInbox();
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${app.server.address().port}`;
  const base = `${root}/portal/${TOKEN}`;
  try {
    assert.match(await (await fetch(base + '/login')).text(), /Войти через VK ID/);
    const go = await fetch(base + '/login/vk', { redirect: 'manual' });
    assert.equal(go.status, 303);
    const to = new URL(go.headers.get('location'));
    assert.equal(to.origin + to.pathname, 'https://id.vk.ru/authorize');
    assert.equal(to.searchParams.get('client_id'), '54321');
    assert.equal(to.searchParams.get('redirect_uri'), `${ORIGIN}/vk-callback`);
    assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
    assert.match(to.searchParams.get('scope'), /\bphone\b/);
    const state = to.searchParams.get('state');
    assert.match(state, /^[A-Za-z0-9_-]{43}$/);
    const vk = cookieOf(go, 'mt_vk');
    assert.match(go.headers.getSetCookie()[0], /Path=\/vk-callback.*SameSite=Lax/);

    const cb = q => fetch(`${root}/vk-callback?${new URLSearchParams(q)}`, { redirect: 'manual', headers: { cookie: q.cookie ?? '' } });
    assert.equal((await cb({ code: 'c1', device_id: 'd1', state, cookie: `mt_vk=${'z'.repeat(43)}` })).status, 400, 'чужой браузер не войдёт');
    assert.equal(vkCalls.length, 0);

    const go2 = await fetch(base + '/login/vk', { redirect: 'manual' });
    const state2 = new URL(go2.headers.get('location')).searchParams.get('state');
    const ok = await cb({ code: 'c2', device_id: 'd2', state: state2, cookie: cookieOf(go2, 'mt_vk') });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), new RegExp(`http-equiv="refresh" content="0;url=/portal/${TOKEN}/cabinet"`));
    assert.equal(vkCalls[0].p.grant_type, 'authorization_code');
    assert.equal(vkCalls[0].p.device_id, 'd2');
    assert.equal(vkCalls[0].p.redirect_uri, `${ORIGIN}/vk-callback`);
    assert.match(vkCalls[0].p.code_verifier, /^[A-Za-z0-9_-]{43,128}$/);
    assert.equal(vkCalls[1].p.access_token, 'vk-access');
    const session = cookieOf(ok, 'mt_portal');
    assert.match(await (await fetch(base + '/cabinet', { headers: { cookie: session } })).text(), /МСК100/);
    assert.equal((await cb({ code: 'c2', device_id: 'd2', state: state2, cookie: cookieOf(go2, 'mt_vk') })).status, 400, 'state одноразовый');
  } finally { await new Promise(r => app.server.close(r)); }
});

test('VK ID: без VKID_CLIENT_ID кнопки нет, /vk-callback отвечает 404', async () => {
  const { app } = setup({}, { stubCode: undefined, callCheck: fakeCallCheck() });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${app.server.address().port}`;
  try {
    assert.doesNotMatch(await (await fetch(`${root}/portal/${TOKEN}/login`)).text(), /VK ID/);
    assert.equal((await fetch(`${root}/vk-callback?state=x`)).status, 404);
  } finally { await new Promise(r => app.server.close(r)); }
});

test('вошедший пользователь видит свой номер и кнопку выхода на главной и на странице входа', async () => {
  const { app } = setup();
  await withServer(app, async base => {
    assert.match(await (await fetch(base + '/')).text(), /Войти по номеру телефона/);
    await post(base + '/login', { phone: '79004445566' });
    const cookie = cookieOf(await post(base + '/login/code', { phone: '79004445566', code: '123456' }), 'mt_portal');
    for (const path of ['/', '/login']) {
      const html = await (await fetch(base + path, { headers: { cookie } })).text();
      assert.match(html, /Вы вошли как <strong>\+7 \*\*\* \*\*\*-55-66<\/strong>/, path);
      assert.match(html, /action="[^"]*\/logout"/, path);
      assert.doesNotMatch(html, /name="phone"/, path);
    }
    assert.equal((await post(base + '/logout', {}, { cookie })).status, 303);
    assert.match(await (await fetch(base + '/login', { headers: { cookie } })).text(), /name="phone"/, 'после выхода снова форма входа');
  });
});
