import { createServer as createHttpServer } from 'node:http';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, unlinkSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, importSnapshot, syncCursor, syncStatus, clientIdsByPhoneStrict, orderByNumber, orderHistory, phonesOf, ordersForClients, activePoints } from './store.mjs';
import { loadSettings } from './settings.mjs';
import { loadTariffs, calculateTariff } from './pricing.mjs';
import { buildLayout } from './layout.mjs';
import { normalizePhone, normalizeOrderNumber } from './phone.mjs';
import { createSmscGatewayFromEnv, loadLocalEnv } from './smsc.mjs';
import { createSmsruCallCheckFromEnv, createStubCallCheck } from './smsru-callcheck.mjs';
import { createVkIdFromEnv, pkcePair } from './vkid.mjs';
import { homePage, publicTrackPage, loginPage, callPage, cabinetStubPage, cabinetPage, orderCard, receiptPage, pickupPage, pickupSuccessPage, pickupFields, inquiryPage, amountVisible, eta } from './views.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const sha = s => createHash('sha256').update(s).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const roleNames = { sender: 'отправитель', receiver: 'получатель', customer: 'плательщик' };
const SESSION_DAYS = 90;      // абсолютный срок сессии
const SESSION_IDLE_DAYS = 30; // без заходов дольше — вход заново
const CHECK_TTL_MS = 5 * 60e3; // у SMS.ru на звонок 5 минут
const STATUS_CACHE_MS = 3000;  // не чаще раза в 3 с на одну проверку
const callJs = readFileSync(join(here, 'callcheck.js'), 'utf8');
const stateNames = { queued: 'принята, ожидает передачи в 1С', queued_1c_stub: 'принята (заглушка до подключения 1С)', sent: 'передана в 1С', done: 'исполнена', error: 'ошибка передачи, менеджер свяжется с вами' };

export function createPortal({ token, origin, dbPath, siteDir, finalDbPath, tariffsPath, inboxDir, alertDir = join(dirname(dbPath), 'alerts'), stubCode, env = process.env, callCheck: callCheckOpt, callCheckFetch, smscFetch, vkFetch, resendCooldownMs = 30000, minSubmitMs = 2000, now = () => new Date() }) {
  if (!token || token.length < 32) throw new Error('PORTAL_TOKEN не задан или слишком короткий');
  const db = openStore(dbPath);
  const layout = buildLayout(siteDir);
  const tariffs = loadTariffs(tariffsPath);
  const hmacKey = createHash('sha256').update(`mt-form:${token}`).digest();
  const assets = {
    'site.css': ['text/css', layout.css],
    'portal.css': ['text/css', readFileSync(join(here, 'portal.css'), 'utf8')],
    'print.js': ['text/javascript', "document.getElementById('print')?.addEventListener('click',()=>print());"],
    'callcheck.js': ['text/javascript', callJs],
  };
  const base = `/portal/${token}`;
  const assetVersion = sha(assets['site.css'][1] + assets['portal.css'][1] + callJs).slice(0, 10);
  let settings = loadSettings({ env, finalDbPath });
  let settingsAt = Date.now();
  const getSettings = () => { if (Date.now() - settingsAt > 60000) { settings = loadSettings({ env, finalDbPath }); settingsAt = Date.now(); } return settings; };
  // Вход: основной способ — звонок клиента (SMS.ru CallCheck). Telegram-код (SMSC tg=1) — запасной,
  // включается только PORTAL_TG_CODES=1 (нужно уведомление РКН о трансграничной передаче).
  // stubCode без SMSRU_API_ID — тестовый стенд: вход по тестовому коду, ничего не отправляется.
  const callCheck = callCheckOpt
    ?? (env.PORTAL_CALLCHECK_STUB === '1' ? createStubCallCheck({ confirmAfterMs: 4000 })
      : createSmsruCallCheckFromEnv(env, callCheckFetch ? { fetchImpl: callCheckFetch } : {}));
  const tgGateway = env.PORTAL_TG_CODES === '1' && !stubCode
    ? createSmscGatewayFromEnv({ ...env, SMSC_CHANNELS: 'tg' }, smscFetch ? { fetchImpl: smscFetch } : {})
    : null;
  const codeLogin = Boolean(stubCode) && !callCheck;
  // VK ID: кнопка появляется, когда задан VKID_CLIENT_ID; адрес возврата — ${origin}/vk-callback (без ключа портала).
  const vkid = createVkIdFromEnv(env, { origin, ...(vkFetch ? { fetchImpl: vkFetch } : {}) });
  const lp = o => loginPage({ vk: Boolean(vkid), ...o });
  const inflight = new Map();
  // Тревоги: файл <вид>.txt в папке данных; хостовый mtportal-alerts шлёт его в Telegram (не чаще раза в час на вид).
  const alertedAt = new Map();
  const alert = (kind, text) => {
    if (!alertDir || Date.now() - (alertedAt.get(kind) ?? 0) < 10 * 60e3) return;
    alertedAt.set(kind, Date.now());
    console.error(`Тревога ${kind}: ${text}`);
    try { mkdirSync(alertDir, { recursive: true }); writeFileSync(join(alertDir, `${kind}.txt`), `${now().toISOString()} ${text}\n`); } catch (e) { console.error('Не удалось записать тревогу:', e.message); }
  };
  const checkExpiredRate = () => {
    const since = new Date(now().getTime() - 3600e3).toISOString();
    const r = db.prepare("SELECT SUM(state = 'expired') expired, SUM(state IN ('confirmed','consumed')) ok FROM login_checks WHERE created_at > ?").get(since);
    if ((r.expired ?? 0) >= 5 && r.expired >= (r.ok ?? 0)) alert('callcheck-expired', `за час ${r.expired} проверок звонком истекли без звонка, успешных ${r.ok ?? 0}. Возможно, звонки не доходят до SMS.ru.`);
  };
  const secureCookie = String(origin ?? '').startsWith('http://') ? '' : ' Secure;';

  const signRenderTs = () => {
    const ts = String(now().getTime());
    const sig = createHmac('sha256', hmacKey).update(ts).digest('base64url');
    return `${ts}.${sig}`;
  };
  const verifyRenderTs = (tok) => {
    if (minSubmitMs <= 0) return true;
    const [ts, sig] = String(tok ?? '').split('.');
    if (!ts || !sig || !/^\d{13}$/.test(ts)) return false;
    const expected = createHmac('sha256', hmacKey).update(ts).digest('base64url');
    if (!same(sig, expected)) return false;
    const age = now().getTime() - Number(ts);
    return age >= minSubmitMs && age <= 2 * 3600e3;
  };

  const limited = (key, max, windowMs) => {
    const t = Date.now();
    db.prepare('DELETE FROM attempts WHERE at < ?').run(t - 24 * 3600e3);
    return db.prepare('SELECT COUNT(*) n FROM attempts WHERE key = ? AND at > ?').get(key, t - windowMs).n >= max;
  };
  const hit = key => db.prepare('INSERT INTO attempts VALUES (?,?)').run(key, Date.now());

  function importInbox() {
    if (!inboxDir || !existsSync(inboxDir)) return;
    for (const name of readdirSync(inboxDir).filter(n => /^snapshot-\d+-(full|since)\.json$/.test(n)).sort()) {
      const file = join(inboxDir, name);
      const mode = name.includes('-full') ? 'full' : 'since';
      try {
        importSnapshot(db, JSON.parse(readFileSync(file, 'utf8')), { mode });
        unlinkSync(file);
        writeFileSync(join(dirname(inboxDir), 'sync-cursor.txt'), syncCursor(db) + '\n');
        writeFileSync(join(dirname(inboxDir), 'last-import-ok'), new Date().toISOString() + '\n');
      } catch (error) {
        mkdirSync(join(inboxDir, 'failed'), { recursive: true });
        renameSync(file, join(inboxDir, 'failed', name));
        console.error('Импорт снимка не удался:', error.message);
      }
    }
  }

  const cookie = (req, name) => {
    const raw = (req.headers.cookie ?? '').split(/;\s*/).find(c => c.startsWith(`${name}=`))?.slice(name.length + 1);
    return raw && /^[A-Za-z0-9_-]{43}$/.test(raw) ? raw : null;
  };
  // Сессия: 90 дней максимум и 30 дней без заходов; last_seen_at обновляется не чаще раза в сутки.
  const session = req => {
    const raw = cookie(req, 'mt_portal');
    if (!raw) return null;
    const row = db.prepare('SELECT phone, created_at, expires_at, last_seen_at FROM sessions WHERE token_hash = ?').get(sha(raw));
    const t = now();
    if (!row || row.expires_at <= t.toISOString()) return null;
    const seen = new Date(row.last_seen_at ?? row.created_at).getTime();
    if (t.getTime() - seen > SESSION_IDLE_DAYS * 86400e3) return null;
    if (t.getTime() - seen > 86400e3) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(t.toISOString(), sha(raw));
    return row.phone;
  };
  const issueSession = phone => {
    const raw = randomBytes(32).toString('base64url');
    const t = now();
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(t.toISOString());
    db.prepare('INSERT INTO sessions (token_hash, phone, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)')
      .run(sha(raw), phone, t.toISOString(), new Date(t.getTime() + SESSION_DAYS * 86400e3).toISOString(), t.toISOString());
    return `mt_portal=${raw}; Path=${base}; HttpOnly;${secureCookie} SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
  };
  const clearCheckCookie = () => `mt_lc=; Path=${base}; HttpOnly;${secureCookie} SameSite=Strict; Max-Age=0`;
  const checkOf = req => {
    const raw = cookie(req, 'mt_lc');
    return raw ? db.prepare('SELECT * FROM login_checks WHERE id_hash = ?').get(sha(raw)) : null;
  };
  // Статус проверки: кэш 3 с, один одновременный запрос к провайдеру на проверку, после 5 минут — без запроса.
  const refreshCheck = async (row, { force = false } = {}) => {
    if (row.state !== 'pending') return row.state;
    const t = now();
    const setState = state => {
      db.prepare("UPDATE login_checks SET state = ? WHERE id_hash = ? AND state = 'pending'").run(state, row.id_hash);
      if (state !== 'pending') console.log(`CallCheck: ${state === 'confirmed' ? 'подтверждён' : 'истёк'}, DEF ${row.phone.slice(1, 4)}, ${Math.round((t.getTime() - new Date(row.created_at).getTime()) / 1000)} с`);
      if (state === 'expired') checkExpiredRate();
      return state;
    };
    if (row.expires_at <= t.toISOString()) return setState('expired');
    if (!force && (t.getTime() - row.last_polled_at < STATUS_CACHE_MS || row.poll_count >= 300)) return row.state;
    if (!inflight.has(row.id_hash)) {
      db.prepare('UPDATE login_checks SET last_polled_at = ?, poll_count = poll_count + 1 WHERE id_hash = ?').run(t.getTime(), row.id_hash);
      inflight.set(row.id_hash, callCheck.checkStatus({ checkId: row.check_id }).finally(() => inflight.delete(row.id_hash)));
    }
    const res = await inflight.get(row.id_hash);
    if (!res.ok) alert('callcheck-down', `SMS.ru не отвечает на проверку статуса: ${res.error ?? 'ошибка'} (code=${res.statusCode ?? 'net'}).`);
    if (!res.ok || res.state === 'unknown') return 'pending';
    return setState(res.state);
  };
  const callView = (row, extra = {}) => callPage({
    base, phone: row.phone, callPhone: row.call_phone, callPretty: row.call_pretty,
    callPhone2: row.call_phone2, callPretty2: row.call_pretty2, tg: Boolean(tgGateway),
    leftSec: Math.max(0, Math.round((new Date(row.expires_at).getTime() - now().getTime()) / 1000)), ...extra,
  });
  // Код входа: в тестовом режиме (stubCode) не отправляется, иначе — Telegram через SMSC.
  const sendCode = async phone => {
    const t = now();
    const existing = db.prepare('SELECT * FROM login_codes WHERE phone = ?').get(phone);
    if (existing && existing.expires_at > t.toISOString() && resendCooldownMs > 0) {
      const elapsed = t.getTime() - new Date(existing.sent_at).getTime();
      if (elapsed >= 0 && elapsed < resendCooldownMs) return { ok: true, wait: Math.ceil((resendCooldownMs - elapsed) / 1000), channel: existing.channel };
    }
    const code = stubCode ?? String(randomBytes(4).readUInt32BE() % 1e6).padStart(6, '0');
    let sent;
    if (stubCode) {
      console.log(`Вход-заглушка: код для ***${phone.slice(-2)} не отправлен (тестовый режим)`);
      sent = { ok: true, channel: 'stub' };
    } else {
      sent = await tgGateway.sendOtp({ phone, code });
    }
    if (!sent?.ok) return { ok: false };
    db.prepare('INSERT INTO login_codes (phone, code_hash, expires_at, attempts, sent_at, channel) VALUES (?,?,?,0,?,?) ON CONFLICT(phone) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, sent_at=excluded.sent_at, channel=excluded.channel')
      .run(phone, sha(`${phone}:${code}`), new Date(t.getTime() + 10 * 60e3).toISOString(), t.toISOString(), sent.channel ?? 'tg');
    return { ok: true, channel: sent.channel ?? 'tg' };
  };
  const roleOf = (order, ids) => ['sender', 'receiver', 'customer'].filter(r => ids.includes(order[`${r}_id`]));
  const clientIp = req => {
    const xri = String(req.headers['x-real-ip'] ?? '').trim();
    if (xri) return xri;
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    return xff || String(req.socket.remoteAddress ?? 'unknown');
  };
  const getPoints = () => {
    const dbPts = activePoints(db);
    return dbPts.length ? dbPts : (tariffs.points ?? []).filter(p => !p.deleted).map(p => ({ id: p.id, name: p.name }));
  };

  async function readBody(req) {
    const ct = (req.headers['content-type'] ?? '').split(';')[0].trim();
    if (ct !== 'application/x-www-form-urlencoded' && ct !== 'application/json') return null;
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 16384) return null; chunks.push(c); }
    const raw = Buffer.concat(chunks).toString();
    if (ct === 'application/json') { try { return JSON.parse(raw); } catch { return null; } }
    return Object.fromEntries(new URLSearchParams(raw));
  }

  const server = createHttpServer(async (req, res) => {
    const send = (status, html, extra = {}) => {
      res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        ...extra });
      res.end(html);
    };
    const jsonRes = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(data));
    };
    const page = (status, title, main, crumbs, { isPublic = false, extra = {} } = {}) =>
      send(status, layout.render({ base: isPublic ? '' : base, title, crumbs, main, v: assetVersion, isPublic }), extra);
    const redirect = (to, extra = {}) => { res.writeHead(303, { Location: to, 'Cache-Control': 'no-store', ...extra }); res.end(); };

    try {
      const url = new URL(req.url, 'http://x');
      const pathRaw = url.pathname;
      if (pathRaw === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }

      if (req.method === 'GET' && pathRaw.startsWith('/portal-assets/')) {
        const a = assets[pathRaw.slice(15)];
        if (!a) return send(404, 'Не найдено');
        res.writeHead(200, { 'Content-Type': `${a[0]}; charset=utf-8`, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
        return res.end(a[1]);
      }

      const ip = clientIp(req);
      const cleanPath = pathRaw.replace(/\/+$/, '') || '/';
      const publicPaths = new Set(['/track', '/pickup', '/inquiry', '/cabinet-login', '/api/calc', '/api/inquiry', '/vk-callback']);
      const pm = pathRaw.match(/^\/portal\/([A-Za-z0-9_-]+)(\/.*)?$/);

      if (!publicPaths.has(cleanPath)) {
        if (!pm || !same(pm[1], token)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end('Страница не найдена');
        }
      }

      if (req.method === 'POST' && req.headers.origin !== origin) {
        if (cleanPath === '/api/calc' || cleanPath === '/api/inquiry') return jsonRes(403, { ok: false, error: 'Откройте страницу на сайте и повторите.' });
        return page(403, 'Ошибка', '<p class="mt-error">Откройте страницу на сайте и повторите.</p>', [], { isPublic: publicPaths.has(cleanPath) });
      }

      const s = getSettings();
      const handleTrack = async (isPublic) => {
        const prefix = isPublic ? '' : base;
        if (s.trackAccess === 'cabinetOnly') return redirect(isPublic ? '/cabinet-login' : `${base}/`);
        const form = await readBody(req) ?? {};
        const number = normalizeOrderNumber(form.number);
        const digits = String(form.digits ?? '');
        const renderTrack = (error) => {
          const html = isPublic ? publicTrackPage({ settings: s, error, values: { number: form.number } }) : homePage({ base, settings: s, error, values: { number: form.number }, signedInPhone: session(req) });
          return page(200, 'Отслеживание груза', html, isPublic ? [{ title: 'Отследить груз' }] : [], { isPublic });
        };
        if (!number) return renderTrack('Номер заказа выглядит так: МСК5630.');
        if (limited(`track-ip:${ip}`, 30, 3600e3) || limited(`track-no:${number}`, 5, 3600e3) || limited(`track-no-day:${number}`, 20, 24 * 3600e3)) {
          return renderTrack('Слишком много попыток. Повторите позже или войдите в личный кабинет.');
        }
        const order = orderByNumber(db, number);
        const role = [];
        if (order && s.trackAccess === 'phoneDigits') {
          if (!/^\d{4}$/.test(digits)) return renderTrack('Введите последние 4 цифры телефона.');
          for (const r of ['sender', 'receiver', 'customer']) if (phonesOf(db, order[`${r}_id`]).some(p => p.endsWith(digits))) role.push(r);
        }
        if (!order || (s.trackAccess === 'phoneDigits' && !role.length)) {
          hit(`track-ip:${ip}`); hit(`track-no:${number}`); hit(`track-no-day:${number}`);
          return renderTrack('Груз не найден. Проверьте номер заказа и цифры телефона.');
        }
        const history = orderHistory(db, order.id);
        const showAmount = s.trackAccess !== 'numberOnly' && amountVisible(order, history, role, s);
        const links = isPublic
          ? '<p><a href="/track">Найти другой груз</a> · <a href="/pickup">Оформить забор</a></p>'
          : `<p><a href="${base}/">Найти другой груз</a> · <a href="${base}/login">Войти в кабинет</a></p>`;
        return page(200, `Заказ ${order.number}`, orderCard({ order, history, showAmount, etaAt: eta(history, s, tariffs.transitHours, order), base: prefix, inCabinet: false }) + links, [{ title: order.number }], { isPublic });
      };

      if (cleanPath === '/api/calc' && req.method === 'POST') {
        if (limited(`calc-ip:${ip}`, 60, 60e3)) return jsonRes(429, { ok: false, error: 'Слишком много расчётов. Повторите через минуту.' });
        hit(`calc-ip:${ip}`);
        const body = await readBody(req) ?? {};
        return jsonRes(200, calculateTariff(body, tariffs));
      }
      if (cleanPath === '/track' && req.method === 'GET') {
        return page(200, 'Отслеживание груза', publicTrackPage({ settings: s }), [{ title: 'Отследить груз' }], { isPublic: true });
      }
      if (cleanPath === '/track' && req.method === 'POST') return await handleTrack(true);
      if (cleanPath === '/vk-callback' && req.method === 'GET') {
        // Возврат с id.vk.ru (межсайтовый переход): cookie mt_vk — SameSite=Lax, сессию выдаём здесь,
        // а в кабинет ведём через страницу с meta refresh, чтобы браузер отправил Strict-cookie сессии.
        const vkOut = (status, msg) => page(status, 'Вход через VK ID', `<section class="mt-card mt-narrow"><p class="mt-error" role="alert">${msg}</p><p><a class="mt-btn" href="${base}/login">Ко входу</a></p></section>`, [{ title: 'Вход' }], { isPublic: true, extra: { 'Set-Cookie': `mt_vk=; Path=/vk-callback; HttpOnly;${secureCookie} SameSite=Lax; Max-Age=0` } });
        if (!vkid) return vkOut(404, 'Вход через VK ID не настроен.');
        const state = String(url.searchParams.get('state') ?? '');
        const raw = cookie(req, 'mt_vk');
        const row = /^[A-Za-z0-9_-]{43}$/.test(state) ? db.prepare('SELECT * FROM vk_logins WHERE state = ?').get(state) : null;
        if (row) db.prepare('DELETE FROM vk_logins WHERE state = ?').run(state);
        db.prepare('DELETE FROM vk_logins WHERE created_at < ?').run(new Date(now().getTime() - 3600e3).toISOString());
        if (url.searchParams.get('error')) return vkOut(200, 'Вход через VK ID отменён. Можно войти звонком.');
        if (!row || !raw || !same(row.browser_hash, sha(raw)) || row.created_at < new Date(now().getTime() - 10 * 60e3).toISOString()) {
          return vkOut(400, 'Ссылка входа устарела или открыта в другом браузере. Начните вход заново.');
        }
        const got = await vkid.phoneByCode({ code: url.searchParams.get('code'), deviceId: url.searchParams.get('device_id'), verifier: row.verifier, state, ip });
        if (!got.ok) {
          if (got.reason !== 'no_phone') alert('vkid-down', `VK ID не выдал номер: ${got.error}.`);
          return vkOut(got.reason === 'no_phone' ? 200 : 502, got.reason === 'no_phone'
            ? 'VK не передал номер телефона. Разрешите доступ к номеру или войдите звонком.'
            : 'Не удалось получить данные от VK ID. Попробуйте ещё раз или войдите звонком.');
        }
        const next = `${base}/cabinet`;
        res.setHeader('Set-Cookie', [issueSession(got.phone), `mt_vk=; Path=/vk-callback; HttpOnly;${secureCookie} SameSite=Lax; Max-Age=0`]);
        return send(200, `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${next}"><meta name="robots" content="noindex"><title>Вход выполнен</title></head><body><p>Вход выполнен. <a href="${next}">Перейти в личный кабинет</a></p></body></html>`);
      }
      if (cleanPath === '/cabinet-login' && req.method === 'GET') {
        return page(200, 'Личный кабинет', cabinetStubPage(), [{ title: 'Личный кабинет' }], { isPublic: true });
      }
      if (cleanPath === '/inquiry' && req.method === 'GET') {
        return page(200, 'Общий запрос', inquiryPage({ idemKey: randomUUID(), renderToken: signRenderTs(), privacyHref: '/privacy/' }), [{ title: 'Общий запрос' }], { isPublic: true });
      }
      if (cleanPath === '/api/inquiry' && req.method === 'POST') {
        const form = await readBody(req) ?? {};
        const wantJson = (req.headers.accept ?? '').includes('application/json');
        const replyErr = (status, msg, fieldErrs = {}) => wantJson
          ? jsonRes(status, { ok: false, error: msg, fields: fieldErrs })
          : page(status, 'Общий запрос', inquiryPage({ values: form, errors: { ...fieldErrs, form: msg }, idemKey: form.idemKey || randomUUID(), renderToken: signRenderTs(), privacyHref: '/privacy/' }), [{ title: 'Общий запрос' }], { isPublic: true });
        if (String(form.website ?? '').trim()) return replyErr(422, 'Отклонено проверкой формы.');
        if (form.renderToken && !verifyRenderTs(form.renderToken)) return replyErr(422, 'Обновите страницу и отправьте запрос ещё раз.');
        const name = String(form.name ?? '').trim();
        const phone = normalizePhone(form.phone);
        const comment = String(form.comment ?? '').trim().slice(0, 1000);
        const idemKey = /^[0-9a-f-]{36}$/.test(form.idemKey ?? '') ? form.idemKey : randomUUID();
        if (!name || name.length > 120) return replyErr(422, 'Укажите ваше имя.', { name: 'Укажите имя.' });
        if (!phone) return replyErr(422, 'Укажите российский номер мобильного телефона.', { phone: 'Укажите номер +7 900 000-00-00.' });
        if (form.consent !== '1') return replyErr(422, 'Нужно согласие на обработку персональных данных.', { consent: 'Обязательно.' });
        if (limited(`inq-ip:${ip}`, 5, 3600e3) || limited(`inq-ph:${phone}`, 3, 24 * 3600e3)) {
          return replyErr(429, 'Слишком много обращений. Позвоните по номеру 8 (969) 144-05-05.');
        }
        const t = now().toISOString();
        const dup = db.prepare('SELECT id FROM inquiries WHERE idem_key = ?').get(idemKey)
          || db.prepare("SELECT id FROM inquiries WHERE phone = ? AND created_at > ?").get(phone, new Date(now().getTime() - 24 * 3600e3).toISOString());
        const id = dup ? dup.id : db.prepare('INSERT INTO inquiries (idem_key, name, phone, comment, route_hint, created_at, state, updated_at) VALUES (?,?,?,?,?,?,?,?)')
          .run(idemKey, name, phone, comment, String(form.routeHint ?? '').slice(0, 120), t, 'queued_1c_stub', t).lastInsertRowid;
        if (!dup) { hit(`inq-ip:${ip}`); hit(`inq-ph:${phone}`); }
        if (wantJson) return jsonRes(200, { ok: true, id, message: `Запрос № ${id} принят! Менеджер Алина свяжется с вами в течение часа.` });
        return page(200, 'Запрос принят', `<section class="mt-card mt-narrow"><h2>Запрос № ${id} принят</h2><p>Обращение поставлено в очередь (временно до подключения модуля 1С «МТ_Сайт»). Менеджер Алина свяжется с вами в рабочее время в течение часа.</p><p><a class="mt-btn" href="/">На главную</a></p></section>`, [{ title: 'Общий запрос' }], { isPublic: true });
      }

      if (cleanPath === '/pickup') {
        const points = getPoints();
        if (req.method === 'GET') {
          const values = {
            fromPoint: url.searchParams.get('fromPoint') || '',
            toPoint: url.searchParams.get('toPoint') || '',
            weight: url.searchParams.get('weight') || '',
            volume: url.searchParams.get('volume') || '',
          };
          return page(200, 'Заявка на забор груза', pickupPage({ action: '/pickup', cancelHref: '/', points, values, idemKey: randomUUID(), renderToken: signRenderTs(), privacyHref: '/privacy/' }), [{ title: 'Заявка на забор' }], { isPublic: true });
        }
        const form = await readBody(req) ?? {};
        const { values, errors } = validatePickup(form, points);
        if (String(form.website ?? '').trim()) errors.form = 'Отклонено проверкой формы.';
        if (!verifyRenderTs(form.renderToken)) errors.form = 'Обновите страницу и отправьте заявку ещё раз.';
        const idemKey = /^[0-9a-f-]{36}$/.test(form.idemKey ?? '') ? form.idemKey : null;
        if (!idemKey) errors.form = 'Обновите страницу и заполните заявку ещё раз.';
        if (Object.keys(errors).length) {
          return page(422, 'Заявка на забор груза', pickupPage({ action: '/pickup', cancelHref: '/', points, values: form, errors, idemKey: idemKey ?? randomUUID(), renderToken: signRenderTs(), privacyHref: '/privacy/' }), [{ title: 'Заявка на забор' }], { isPublic: true });
        }
        if (limited(`pickup-ip:${ip}`, 5, 3600e3) || limited(`pickup-ph:${values.senderPhone}`, 3, 24 * 3600e3)) {
          return page(429, 'Заявка на забор груза', '<p class="mt-error">Слишком много заявок. Позвоните в филиал: 8 (969) 144-05-05.</p>', [{ title: 'Заявка на забор' }], { isPublic: true });
        }
        const t = now().toISOString();
        const dayAgo = new Date(now().getTime() - 24 * 3600e3).toISOString();
        const existing = db.prepare('SELECT id FROM pickup_requests WHERE idem_key = ?').get(idemKey)
          || db.prepare("SELECT id FROM pickup_requests WHERE phone = ? AND created_at > ? AND json_extract(payload,'$.fromPoint') = ? AND json_extract(payload,'$.toPoint') = ?").get(values.senderPhone, dayAgo, values.fromPoint, values.toPoint);
        const id = existing ? existing.id : db.prepare('INSERT INTO pickup_requests (idem_key, phone, created_at, payload, state, updated_at) VALUES (?,?,?,?,?,?)')
          .run(idemKey, values.senderPhone, t, JSON.stringify(values), 'queued_1c_stub', t).lastInsertRowid;
        if (!existing) { hit(`pickup-ip:${ip}`); hit(`pickup-ph:${values.senderPhone}`); }
        const ptName = pid => points.find(p => p.id === pid)?.name ?? '—';
        return page(200, 'Заявка принята', pickupSuccessPage({ id, fromName: ptName(values.fromPoint), toName: ptName(values.toPoint) }), [{ title: 'Заявка на забор' }], { isPublic: true });
      }

      const path = (pm[2] ?? '/').replace(/\/+$/, '') || '/';
      if (req.method === 'GET' && path.startsWith('/assets/')) {
        const a = assets[path.slice(8).split('?')[0]];
        if (!a) return send(404, 'Не найдено');
        res.writeHead(200, { 'Content-Type': `${a[0]}; charset=utf-8`, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
        return res.end(a[1]);
      }
      if (req.method === 'GET' && path === '/api/sync-status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ...syncStatus(db), settings: getSettings() }));
      }
      if (req.method === 'GET' && path === '/') return page(200, 'Отслеживание груза', homePage({ base, settings: s, signedInPhone: session(req) }));
      if (req.method === 'POST' && path === '/track') return await handleTrack(false);

      const loginOut = (status, html, extra) => page(status, 'Вход в личный кабинет', html, [{ title: 'Вход' }], { extra });
      const loginLimited = phone => limited(`login-ip:${ip}`, 20, 3600e3) || limited(`login-ph:${phone}`, 5, 3600e3) || limited(`login-ph-day:${phone}`, 10, 24 * 3600e3);
      const loginHit = phone => { hit(`login-ip:${ip}`); hit(`login-ph:${phone}`); hit(`login-ph-day:${phone}`); };
      const unavailable = 'Вход временно недоступен. Позвоните 8 (969) 144-05-05.';
      const expiredMsg = 'Время на звонок истекло. Введите номер ещё раз.';

      if (path === '/login' && req.method === 'GET') {
        const ok = Boolean(callCheck || codeLogin || vkid);
        return loginOut(ok ? 200 : 503, lp({ base, stub: codeLogin, error: ok ? undefined : unavailable, signedInPhone: session(req) }));
      }
      if (path === '/login' && req.method === 'POST') {
        const form = await readBody(req) ?? {};
        const phone = normalizePhone(form.phone);
        if (!phone) return loginOut(200, lp({ base, stub: codeLogin, error: 'Укажите российский номер мобильного телефона.' }));
        if (!callCheck && !codeLogin) return loginOut(vkid ? 200 : 503, lp({ base, error: unavailable }));
        if (loginLimited(phone)) return loginOut(429, lp({ base, stub: codeLogin, error: 'Слишком много попыток входа. Повторите через час.' }));
        if (codeLogin) {
          const sent = await sendCode(phone);
          if (!sent.wait) loginHit(phone);
          return loginOut(200, lp({ base, step: 'code', phone, channel: 'stub', stub: true }));
        }
        if (limited('cc-global', Number(env.PORTAL_CALLCHECK_DAILY_MAX || 500), 24 * 3600e3)) {
          alert('callcheck-limit', `исчерпан суточный лимит проверок звонком (${Number(env.PORTAL_CALLCHECK_DAILY_MAX || 500)}). Вход закрыт до завтра; проверьте, не бот ли это, или поднимите PORTAL_CALLCHECK_DAILY_MAX.`);
          return loginOut(503, lp({ base, error: unavailable }));
        }
        loginHit(phone); hit('cc-global');
        const started = await callCheck.startCheck({ phone, ip });
        if (!started.ok) alert('callcheck-down', `SMS.ru не создал проверку звонком: ${started.error ?? 'ошибка'} (code=${started.statusCode ?? 'net'}). Клиенты не могут войти.`);
        if (!started.ok) return loginOut(503, lp({ base, error: 'Не удалось начать проверку номера. Повторите через минуту или позвоните 8 (969) 144-05-05.' }));
        const raw = randomBytes(32).toString('base64url');
        const t = now();
        const old = checkOf(req);
        if (old) db.prepare('DELETE FROM login_checks WHERE id_hash = ?').run(old.id_hash);
        db.prepare('DELETE FROM login_checks WHERE expires_at < ?').run(new Date(t.getTime() - 86400e3).toISOString());
        db.prepare('INSERT INTO login_checks (id_hash, phone, provider, check_id, call_phone, call_pretty, call_phone2, call_pretty2, created_at, expires_at, created_ip) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .run(sha(raw), phone, callCheck.provider ?? 'smsru', started.checkId, started.callPhone, started.callPhonePretty, started.callPhone2 ?? null, started.callPhone2Pretty ?? null,
            t.toISOString(), new Date(t.getTime() + CHECK_TTL_MS).toISOString(), ip);
        const row = db.prepare('SELECT * FROM login_checks WHERE id_hash = ?').get(sha(raw));
        return loginOut(200, callView(row), { 'Set-Cookie': `mt_lc=${raw}; Path=${base}; HttpOnly;${secureCookie} SameSite=Strict; Max-Age=${CHECK_TTL_MS / 1000 + 60}` });
      }
      if (path === '/login/vk' && req.method === 'GET') {
        if (!vkid) return loginOut(404, lp({ base, error: 'Вход через VK ID пока недоступен.' }));
        if (limited(`vk-ip:${ip}`, 20, 3600e3)) return loginOut(429, lp({ base, error: 'Слишком много попыток входа. Повторите через час.' }));
        hit(`vk-ip:${ip}`);
        const state = randomBytes(32).toString('base64url');
        const raw = randomBytes(32).toString('base64url');
        const { verifier, challenge } = pkcePair();
        db.prepare('INSERT INTO vk_logins (state, verifier, browser_hash, created_at) VALUES (?,?,?,?)').run(state, verifier, sha(raw), now().toISOString());
        return redirect(vkid.authorizeUrl({ state, challenge }), { 'Set-Cookie': `mt_vk=${raw}; Path=/vk-callback; HttpOnly;${secureCookie} SameSite=Lax; Max-Age=600` });
      }
      if (path === '/login/status' && req.method === 'GET') {
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin') return jsonRes(403, { state: 'error' });
        const row = callCheck && checkOf(req);
        if (!row) return jsonRes(200, { state: 'expired' });
        const state = await refreshCheck(row);
        return jsonRes(200, { state: state === 'consumed' ? 'confirmed' : state });
      }
      if (path === '/login/confirm' && req.method === 'POST') {
        const row = callCheck && checkOf(req);
        if (!row || row.state === 'consumed' || row.state === 'expired') return loginOut(200, lp({ base, error: expiredMsg }));
        const state = await refreshCheck(row, { force: true });
        if (state === 'confirmed') {
          // Одноразово: повторная отправка формы не создаст вторую сессию.
          const done = db.prepare("UPDATE login_checks SET state = 'consumed' WHERE id_hash = ? AND state = 'confirmed'").run(row.id_hash);
          if (done.changes !== 1) return loginOut(200, lp({ base, error: expiredMsg }));
          res.setHeader('Set-Cookie', [issueSession(row.phone), clearCheckCookie()]);
          return redirect(`${base}/cabinet`);
        }
        if (state === 'expired') return loginOut(200, lp({ base, error: expiredMsg }));
        return loginOut(200, callView(row, { notice: 'Звонок пока не поступил. Позвоните с вашего номера и подождите 5–10 секунд.' }));
      }
      if (path === '/login/tg' && req.method === 'POST') {
        const row = tgGateway && checkOf(req);
        if (!row || row.state !== 'pending') return loginOut(200, lp({ base, error: 'Начните вход заново.' }));
        if (limited(`tg-ph:${row.phone}`, 3, 3600e3) || limited('tg-global', Number(env.PORTAL_TG_DAILY_MAX || 100), 24 * 3600e3)) {
          return loginOut(429, callView(row, { notice: 'Слишком много запросов кода. Позвоните на номер выше или повторите позже.' }));
        }
        const sent = await sendCode(row.phone);
        if (!sent.ok) alert('tg-down', 'SMSC не отправил код в Telegram (см. журнал портала).');
        if (!sent.ok) return loginOut(503, callView(row, { notice: 'Не удалось отправить код в Telegram. Позвоните на номер выше.' }));
        if (!sent.wait) { hit(`tg-ph:${row.phone}`); hit('tg-global'); }
        return loginOut(200, lp({ base, step: 'code', phone: row.phone, channel: 'tg', error: sent.wait ? `Код уже отправлен. Повторить можно через ${sent.wait} сек.` : undefined }));
      }
      if (path === '/login/code' && req.method === 'POST') {
        const form = await readBody(req) ?? {};
        const phone = normalizePhone(form.phone);
        const row = phone && db.prepare('SELECT * FROM login_codes WHERE phone = ?').get(phone);
        const bad = msg => loginOut(200, lp({ base, step: phone ? 'code' : undefined, phone, channel: row?.channel, error: msg, stub: codeLogin }));
        if (!row || row.expires_at < now().toISOString() || row.attempts >= 5) return bad('Код устарел. Запросите новый.');
        if (!same(row.code_hash, sha(`${phone}:${String(form.code ?? '')}`))) {
          db.prepare('UPDATE login_codes SET attempts = attempts + 1 WHERE phone = ?').run(phone);
          return bad('Неверный код.');
        }
        db.prepare('DELETE FROM login_codes WHERE phone = ?').run(phone);
        const chk = checkOf(req);
        if (chk) db.prepare('DELETE FROM login_checks WHERE id_hash = ?').run(chk.id_hash);
        res.setHeader('Set-Cookie', [issueSession(phone), clearCheckCookie()]);
        return redirect(`${base}/cabinet`);
      }
      if ((path === '/logout' || path === '/logout-all') && req.method === 'POST') {
        const raw = cookie(req, 'mt_portal');
        if (raw && path === '/logout-all') {
          const phone = session(req);
          if (phone) db.prepare('DELETE FROM sessions WHERE phone = ?').run(phone);
        }
        if (raw) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(raw));
        return redirect(`${base}/`, { 'Set-Cookie': `mt_portal=; Path=${base}; HttpOnly;${secureCookie} SameSite=Strict; Max-Age=0` });
      }

      if (path.startsWith('/cabinet')) {
        const phone = session(req);
        if (!phone) return redirect(`${base}/login`);
        const { ids, ambiguous } = clientIdsByPhoneStrict(db, phone);
        if (req.method === 'GET' && path === '/cabinet') {
          const orders = ambiguous ? [] : ordersForClients(db, ids).map(o => ({ ...o, roleText: roleOf(o, ids).map(r => roleNames[r]).join(', ') }));
          const requests = db.prepare('SELECT id, created_at, payload, state FROM pickup_requests WHERE phone = ? ORDER BY id DESC LIMIT 20').all(phone).map(r => {
            const p = JSON.parse(r.payload); const name = id => db.prepare('SELECT name FROM points WHERE id = ?').get(id)?.name ?? '';
            return { ...r, route: `${name(p.fromPoint)} → ${name(p.toPoint)}`, stateText: stateNames[r.state] ?? r.state };
          });
          return page(200, 'Личный кабинет', cabinetPage({ base, phone, orders, requests, ambiguous }), [{ title: 'Кабинет' }]);
        }
        const om = path.match(/^\/cabinet\/order\/([^/]+)(\/receipt)?$/);
        if (req.method === 'GET' && om) {
          const order = !ambiguous ? orderByNumber(db, normalizeOrderNumber(decodeURIComponent(om[1])) ?? '') : null;
          const role = order ? roleOf(order, ids) : [];
          if (!order || !role.length) return page(404, 'Заказ не найден', `<p>Этот заказ не связан с вашим номером телефона. <a href="${base}/cabinet">К списку заказов</a></p>`, [{ title: 'Кабинет', href: `${base}/cabinet` }]);
          const history = orderHistory(db, order.id);
          const showAmount = amountVisible(order, history, role, s);
          if (om[2]) return send(200, receiptPage({ base, order, history, showAmount }));
          return page(200, `Заказ ${order.number}`, orderCard({ order, history, showAmount, etaAt: eta(history, s, tariffs.transitHours, order), base, inCabinet: true }) + `<p><a href="${base}/cabinet">← Все заказы</a></p>`, [{ title: 'Кабинет', href: `${base}/cabinet` }, { title: order.number }]);
        }
        if (path === '/cabinet/pickup') {
          const points = getPoints();
          if (req.method === 'GET') return page(200, 'Заявка на забор груза', pickupPage({ action: `${base}/cabinet/pickup`, cancelHref: `${base}/cabinet`, points, idemKey: randomUUID(), phone: `+${phone}`, privacyHref: '/privacy/' }), [{ title: 'Кабинет', href: `${base}/cabinet` }, { title: 'Заявка' }]);
          const form = await readBody(req) ?? {};
          const { values, errors } = validatePickup(form, points);
          const idemKey = /^[0-9a-f-]{36}$/.test(form.idemKey ?? '') ? form.idemKey : null;
          if (!idemKey) errors.form = 'Обновите страницу и заполните заявку ещё раз.';
          if (Object.keys(errors).length) return page(422, 'Заявка на забор груза', pickupPage({ action: `${base}/cabinet/pickup`, cancelHref: `${base}/cabinet`, points, values, errors, idemKey: idemKey ?? randomUUID(), phone: `+${phone}`, privacyHref: '/privacy/' }), [{ title: 'Кабинет', href: `${base}/cabinet` }, { title: 'Заявка' }]);
          if (limited(`pickup:${phone}`, 10, 24 * 3600e3)) return page(429, 'Заявка на забор груза', '<p class="mt-error">Слишком много заявок за сутки. Позвоните в филиал.</p>');
          const t = now().toISOString();
          const existing = db.prepare('SELECT id FROM pickup_requests WHERE idem_key = ?').get(idemKey);
          if (!existing) { db.prepare('INSERT INTO pickup_requests (idem_key, phone, created_at, payload, updated_at) VALUES (?,?,?,?,?)').run(idemKey, phone, t, JSON.stringify(values), t); hit(`pickup:${phone}`); }
          return redirect(`${base}/cabinet`);
        }
      }
      return page(404, 'Страница не найдена', `<p><a href="${base}/">На главную кабинета</a></p>`);
    } catch (error) {
      console.error(error);
      if (!res.headersSent) return send(500, '<p>Ошибка сервера. Повторите позже.</p>');
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  return { server, db, importInbox, base };
}

export function validatePickup(form, points) {
  const values = {}, errors = {};
  const pointIds = new Set(points.map(p => p.id));
  for (const [id, type, , required] of pickupFields) {
    const raw = String(form[id] ?? '').trim();
    if (type === 'check') { values[id] = raw === '1'; continue; }
    if (!raw) { if (required) errors[id] = 'Заполните поле.'; continue; }
    if (raw.length > (type === 'long' ? 1000 : 200)) { errors[id] = 'Слишком длинно.'; continue; }
    if (type === 'select' && !pointIds.has(raw)) errors[id] = 'Выберите из списка.';
    else if (type === 'tel' && !normalizePhone(raw)) errors[id] = 'Укажите номер вида +7 900 000-00-00.';
    else if (type === 'int' && !(/^\d{1,4}$/.test(raw) && Number(raw) > 0)) errors[id] = 'Целое число.';
    else if (type === 'dec' && !(/^\d{1,6}([.,]\d{1,3})?$/.test(raw) && Number(raw.replace(',', '.')) > 0)) errors[id] = 'Число, например 1,5.';
    values[id] = type === 'tel' ? normalizePhone(raw) : type === 'int' ? Number(raw) : type === 'dec' ? Number(raw.replace(',', '.')) : raw;
  }
  if (values.fromPoint && values.fromPoint === values.toPoint) errors.toPoint = 'Пункт назначения совпадает с отправлением.';
  if (form.consent !== '1') errors.consent = 'Нужно согласие на обработку персональных данных.';
  return { values, errors };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  loadLocalEnv();
  const dataDir = process.env.PORTAL_DATA_DIR || '/data';
  const stub = process.env.PORTAL_SMS_STUB_CODE;
  const app = createPortal({
    token: process.env.PORTAL_TOKEN, origin: process.env.PORTAL_ORIGIN, dbPath: join(dataDir, 'portal.db'),
    siteDir: process.env.PORTAL_SITE_DIR || '/site', finalDbPath: process.env.PORTAL_FINAL_DB || '/final/final.db',
    inboxDir: join(dataDir, 'inbox'), stubCode: /^\d{6}$/.test(stub ?? '') ? stub : undefined,
  });
  mkdirSync(join(dataDir, 'inbox'), { recursive: true });
  app.importInbox();
  const timer = setInterval(() => app.importInbox(), 15000);
  app.server.listen(Number(process.env.PORT || 8091), '0.0.0.0', () => console.log('Portal service listening'));
  const shutdown = () => { clearInterval(timer); app.server.close(() => { app.db.close(); process.exit(0); }); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
