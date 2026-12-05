import { fileURLToPath } from 'node:url';
import { loadLocalEnv } from './smsc.mjs';

// Вход звонком через SMS.ru CallCheck: клиент сам звонит на показанный номер, звонок сбрасывается
// и бесплатен для него; сервер опрашивает callcheck/status. Документация: https://sms.ru/api/call
export const SMSRU_BASE_URL = 'https://sms.ru';

// Коды check_status: 400 — ещё не подтверждён, 401 — подтверждён, 402 — время вышло или неверный check_id.
const STATES = { 400: 'pending', 401: 'confirmed', 402: 'expired' };

// Номер для звонка приходит то как «+78007779999», то как «74993221627»; поле pretty — строка от провайдера,
// поэтому принимаем только «телефонные» символы, иначе собираем читаемый вид сами.
export function formatCallPhone(raw, pretty) {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
  if (!/^7\d{10}$/.test(digits)) return null;
  const cleanPretty = String(pretty ?? '').trim();
  const ownPretty = `+7 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7, 9)}-${digits.slice(9)}`;
  return {
    telHref: `tel:+${digits}`,
    pretty: /^[\d\s()+-]{10,24}$/.test(cleanPretty) ? cleanPretty : ownPretty,
  };
}

async function postSmsru(url, params, { fetchImpl, timeoutMs }) {
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!res.ok || !data || typeof data !== 'object') return { ok: false, statusCode: null, error: `HTTP ${res.status}` };
    if (data.status !== 'OK') {
      return { ok: false, statusCode: data.status_code !== undefined ? Number(data.status_code) : null, error: String(data.status_text ?? 'SMS.ru error') };
    }
    return { ok: true, data };
  } catch (err) {
    const code = err?.cause?.code;
    const msg = String(err?.message ?? 'network error');
    return { ok: false, statusCode: null, error: code ? `${msg} (${code})` : msg };
  }
}

export function createSmsruCallCheck({ apiId, baseUrl = SMSRU_BASE_URL, timeoutMs = 10000, fetchImpl = fetch, log = console.log } = {}) {
  const cleanId = String(apiId ?? '').trim();
  if (!cleanId) throw new Error('SMSRU_API_ID не задан');
  const opts = { fetchImpl, timeoutMs: Math.max(1000, Number(timeoutMs) || 10000) };

  return {
    provider: 'smsru',

    // ip — адрес клиента: по нему SMS.ru понимает, что человек за границей, и даёт номер вместо 8-800.
    async startCheck({ phone, ip } = {}) {
      const params = { api_id: cleanId, phone: String(phone ?? ''), json: '1' };
      if (ip && /^[0-9a-f.:]{3,45}$/i.test(String(ip))) params.ip = String(ip);
      const res = await postSmsru(`${baseUrl}/callcheck/add`, params, opts);
      if (!res.ok) {
        log(`SMS.ru CallCheck: не удалось создать проверку (code=${res.statusCode ?? 'net'}): ${res.error}`);
        return res;
      }
      const d = res.data;
      // В документации встречается и call_phone, и call_number.
      const main = formatCallPhone(d.call_phone ?? d.call_number, d.call_phone_pretty ?? d.call_number_pretty);
      const checkId = String(d.check_id ?? '').trim();
      if (!main || !/^[\w-]{1,64}$/.test(checkId)) {
        log('SMS.ru CallCheck: неожиданный ответ callcheck/add (нет check_id или номера)');
        return { ok: false, statusCode: null, error: 'bad response' };
      }
      const backup = formatCallPhone(d.call_phone2 ?? d.call_number2, d.call_phone2_pretty ?? d.call_number2_pretty);
      log(`SMS.ru CallCheck: проверка создана, DEF ${String(phone).slice(1, 4)}`);
      return {
        ok: true,
        checkId,
        callPhone: main.telHref.slice(4),
        callPhonePretty: main.pretty,
        ...(backup ? { callPhone2: backup.telHref.slice(4), callPhone2Pretty: backup.pretty } : {}),
      };
    },

    async checkStatus({ checkId } = {}) {
      const res = await postSmsru(`${baseUrl}/callcheck/status`, { api_id: cleanId, check_id: String(checkId ?? ''), json: '1' }, opts);
      if (!res.ok) {
        log(`SMS.ru CallCheck: ошибка статуса (code=${res.statusCode ?? 'net'}): ${res.error}`);
        return res;
      }
      const checkStatus = Number(res.data.check_status);
      return { ok: true, state: STATES[checkStatus] ?? 'unknown', checkStatus };
    },

    async checkBalance() {
      const res = await postSmsru(`${baseUrl}/my/balance`, { api_id: cleanId, json: '1' }, opts);
      if (!res.ok) return res;
      return { ok: true, balance: String(res.data.balance ?? '0') };
    },
  };
}

export function createSmsruCallCheckFromEnv(env = process.env, extra = {}) {
  const apiId = String(env.SMSRU_API_ID ?? '').trim();
  if (!apiId) return null;
  return createSmsruCallCheck({ apiId, timeoutMs: Number(env.SMSRU_TIMEOUT_MS || 10000), ...extra });
}

// Заглушка для тестового стенда и автотестов: номер фиктивный, звонок «подтверждается» через confirmAfterMs.
export function createStubCallCheck({ confirmAfterMs = 0, now = () => Date.now() } = {}) {
  const started = new Map();
  let seq = 0;
  return {
    provider: 'stub',
    async startCheck() {
      const checkId = `stub-${++seq}-${now()}`;
      started.set(checkId, now());
      return { ok: true, checkId, callPhone: '+70000000000', callPhonePretty: '+7 (000) 000-00-00 (тест)' };
    },
    async checkStatus({ checkId }) {
      const at = started.get(checkId);
      if (at === undefined) return { ok: true, state: 'expired', checkStatus: 402 };
      return now() - at >= confirmAfterMs ? { ok: true, state: 'confirmed', checkStatus: 401 } : { ok: true, state: 'pending', checkStatus: 400 };
    },
    async checkBalance() { return { ok: true, balance: '0' }; },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--balance')) {
  loadLocalEnv();
  const cc = createSmsruCallCheckFromEnv(process.env);
  if (!cc) {
    console.error('SMSRU_API_ID не найден в переменных окружения или .env');
    process.exit(1);
  }
  const res = await cc.checkBalance();
  if (!res.ok) {
    console.error(`Ошибка проверки баланса SMS.ru (code=${res.statusCode ?? 'net'}): ${res.error}`);
    process.exit(1);
  }
  console.log(`SMS.ru подключён: баланс ${res.balance} ₽`);
}
