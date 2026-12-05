import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SMSC_SEND_URL = 'https://smsc.ru/sys/send.php';
export const SMSC_BALANCE_URL = 'https://smsc.ru/sys/balance.php';
// Голосовые коды запрещены договором SMSC («не допускается отправка Voice-сообщений, содержащих коды
// подтверждения»), поэтому канала voice нет. SMS без буквенного имени отправителя SMSC отклоняет — включается
// только явно через SMSC_CHANNELS, когда имя отправителя оплачено.
export const DEFAULT_CHANNELS = ['tg'];
const VALID_CHANNELS = new Set(['tg', 'sms']);

// Коды SMSC.ru, при которых переключение на другой канал бессмысленно:
// 2 — неверный API-ключ / IP не в белом списке; 7 — неверный формат номера.
const FATAL_ERROR_CODES = new Set([2, 7]);

export function parseChannels(raw) {
  const list = [];
  for (const part of String(raw ?? '').split(',')) {
    const ch = part.trim().toLowerCase();
    if (VALID_CHANNELS.has(ch) && !list.includes(ch)) list.push(ch);
  }
  return list.length ? list : [...DEFAULT_CHANNELS];
}

export function buildChannelParams({ apiKey, phone, code, channel, sender = '' }) {
  const params = {
    apikey: apiKey,
    phones: phone,
    fmt: '3',
    charset: 'utf-8',
  };
  if (channel === 'tg') {
    // Официальный Telegram Gateway принимает строго цифровой код 4–8 знаков без текста и sender.
    params.mes = String(code);
    params.tg = '1';
  } else {
    params.mes = `Код входа Master Транс: ${code}`;
    const cleanSender = String(sender ?? '').trim();
    if (cleanSender) params.sender = cleanSender;
  }
  return params;
}

async function postSmsc(url, params, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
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
    if (!res.ok || !data || typeof data !== 'object') {
      return { ok: false, errorCode: null, error: `HTTP ${res.status}` };
    }
    if (data.error_code || data.error) {
      return {
        ok: false,
        errorCode: data.error_code !== undefined ? Number(data.error_code) : null,
        error: String(data.error ?? 'SMSC error'),
      };
    }
    return { ok: true, data };
  } catch (err) {
    const code = err?.cause?.code;
    const msg = String(err?.message ?? 'network error');
    return { ok: false, errorCode: null, error: code ? `${msg} (${code})` : msg };
  }
}

export function createSmscGateway({
  apiKey,
  sender = '',
  channels = DEFAULT_CHANNELS,
  timeoutMs = 10000,
  sendUrl = SMSC_SEND_URL,
  balanceUrl = SMSC_BALANCE_URL,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const cleanKey = String(apiKey ?? '').trim();
  if (!cleanKey) throw new Error('SMSC_API_KEY не задан');
  const ordered = Array.isArray(channels) ? parseChannels(channels.join(',')) : parseChannels(channels);
  const cleanTimeout = Math.max(1000, Number(timeoutMs) || 10000);

  return {
    channels: ordered,

    async checkBalance() {
      const res = await postSmsc(balanceUrl, { apikey: cleanKey, cur: '1', fmt: '3' }, { fetchImpl, timeoutMs: cleanTimeout });
      if (!res.ok) return { ok: false, errorCode: res.errorCode, error: res.error };
      return { ok: true, balance: String(res.data.balance ?? '0'), currency: String(res.data.currency ?? 'RUR') };
    },

    async sendOtp({ phone, code, startChannel = null } = {}) {
      let candidates = ordered;
      if (startChannel && ordered.includes(startChannel)) {
        candidates = ordered.slice(ordered.indexOf(startChannel));
      }
      const attempts = [];
      const tail = String(phone ?? '').slice(-2);

      for (const channel of candidates) {
        const params = buildChannelParams({ apiKey: cleanKey, phone, code, channel, sender });
        const res = await postSmsc(sendUrl, params, { fetchImpl, timeoutMs: cleanTimeout });
        if (res.ok) {
          const idx = ordered.indexOf(channel);
          const nextChannel = idx >= 0 && idx + 1 < ordered.length ? ordered[idx + 1] : null;
          attempts.push({ channel, ok: true, id: res.data.id ?? null });
          log(`SMSC OTP отправлен (${channel}) на ***${tail}, id=${res.data.id ?? '-'}`);
          return { ok: true, channel, id: res.data.id ?? null, nextChannel, attempts };
        }
        attempts.push({ channel, ok: false, errorCode: res.errorCode, error: res.error });
        log(`SMSC OTP канал ${channel} отклонён для ***${tail} (code=${res.errorCode ?? 'net'}): ${res.error}`);
        if (res.errorCode !== null && FATAL_ERROR_CODES.has(res.errorCode)) {
          return { ok: false, channel: null, nextChannel: null, attempts, errorCode: res.errorCode, error: res.error };
        }
      }

      const last = attempts[attempts.length - 1] ?? { errorCode: null, error: 'Не доступно ни одного канала' };
      return { ok: false, channel: null, nextChannel: null, attempts, errorCode: last.errorCode, error: last.error };
    },
  };
}

export function createSmscGatewayFromEnv(env = process.env, extra = {}) {
  const apiKey = String(env.SMSC_API_KEY ?? '').trim();
  if (!apiKey) return null;
  return createSmscGateway({
    apiKey,
    sender: env.SMSC_SENDER ?? '',
    channels: env.SMSC_CHANNELS ?? 'tg',
    timeoutMs: Number(env.SMSC_TIMEOUT_MS || 10000),
    ...extra,
  });
}

export function loadLocalEnv(envPath) {
  const target = envPath ?? join(dirname(fileURLToPath(import.meta.url)), '..', '.env');
  if (existsSync(target) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(target);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--balance')) {
  loadLocalEnv();
  const gw = createSmscGatewayFromEnv(process.env);
  if (!gw) {
    console.error('SMSC_API_KEY не найден в переменных окружения или .env');
    process.exit(1);
  }
  const res = await gw.checkBalance();
  if (!res.ok) {
    console.error(`Ошибка проверки баланса SMSC.ru (code=${res.errorCode ?? 'net'}): ${res.error}`);
    process.exit(1);
  }
  console.log(`SMSC.ru подключён: баланс ${res.balance} ${res.currency}`);
}
