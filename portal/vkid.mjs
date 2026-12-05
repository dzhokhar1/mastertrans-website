import { createHash, randomBytes } from 'node:crypto';
import { normalizePhone } from './phone.mjs';

// Вход через VK ID без JS SDK: OAuth 2.1 + PKCE, обмен кода и запрос номера на сервере.
// Документация: https://id.vk.ru/about/business/go/docs/ru/vkid/latest/vk-id/connection/api-integration/api-description
export const VKID_BASE_URL = 'https://id.vk.ru';
const b64url = buf => Buffer.from(buf).toString('base64url');

export function pkcePair() {
  const verifier = b64url(randomBytes(48)); // 64 символа a-zA-Z0-9_-
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

async function postForm(url, params, { fetchImpl, timeoutMs }) {
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data = null;
    try { data = JSON.parse(await res.text()); } catch { data = null; }
    if (!data || typeof data !== 'object') return { ok: false, error: `HTTP ${res.status}` };
    if (!res.ok || data.error) return { ok: false, error: String(data.error_description ?? data.error ?? `HTTP ${res.status}`) };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? 'network error') };
  }
}

export function createVkId({ clientId, serviceToken = '', redirectUri, baseUrl = VKID_BASE_URL, timeoutMs = 10000, fetchImpl = fetch, log = console.log } = {}) {
  const id = String(clientId ?? '').trim();
  if (!/^\d{1,20}$/.test(id)) throw new Error('VKID_CLIENT_ID не задан или неверен');
  if (!redirectUri) throw new Error('Не задан redirect_uri для VK ID');
  const opts = { fetchImpl, timeoutMs };

  return {
    redirectUri,

    authorizeUrl({ state, challenge }) {
      const q = new URLSearchParams({
        response_type: 'code', client_id: id, redirect_uri: redirectUri, state,
        code_challenge: challenge, code_challenge_method: 'S256', scope: 'vkid.personal_info phone', lang_id: '0',
      });
      return `${baseUrl}/authorize?${q}`;
    },

    // Код → токен → номер телефона. Возвращает только нормализованный номер 7XXXXXXXXXX.
    async phoneByCode({ code, deviceId, verifier, state, ip }) {
      const params = {
        grant_type: 'authorization_code', code: String(code ?? ''), code_verifier: verifier,
        redirect_uri: redirectUri, client_id: id, device_id: String(deviceId ?? ''), state,
      };
      if (serviceToken) params.service_token = serviceToken;
      if (ip && /^[0-9a-f.:]{3,45}$/i.test(String(ip))) params.ip = String(ip);
      const tok = await postForm(`${baseUrl}/oauth2/auth`, params, opts);
      if (!tok.ok || !tok.data.access_token) {
        log(`VK ID: обмен кода не удался: ${tok.error ?? 'нет access_token'}`);
        return { ok: false, reason: 'auth', error: tok.error ?? 'no token' };
      }
      const info = await postForm(`${baseUrl}/oauth2/user_info`, { client_id: id, access_token: tok.data.access_token }, opts);
      if (!info.ok) {
        log(`VK ID: user_info не удался: ${info.error}`);
        return { ok: false, reason: 'user_info', error: info.error };
      }
      const phone = normalizePhone(info.data.user?.phone);
      if (!phone) return { ok: false, reason: 'no_phone', error: 'VK не передал российский номер' };
      log(`VK ID: номер получен, DEF ${phone.slice(1, 4)}`);
      return { ok: true, phone };
    },
  };
}

export function createVkIdFromEnv(env = process.env, { origin, ...extra } = {}) {
  const clientId = String(env.VKID_CLIENT_ID ?? '').trim();
  if (!clientId || !origin) return null;
  return createVkId({ clientId, serviceToken: String(env.VKID_SERVICE_TOKEN ?? '').trim(), redirectUri: `${origin}/vk-callback`, ...extra });
}
