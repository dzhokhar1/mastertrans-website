import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSmscGateway, parseChannels } from './smsc.mjs';

const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
});

test('parseChannels: по умолчанию оставляет только tg и отфильтровывает запрещённый для OTP voice', () => {
  assert.deepEqual(parseChannels(''), ['tg']);
  assert.deepEqual(parseChannels(undefined), ['tg']);
  assert.deepEqual(parseChannels('tg,voice'), ['tg']);
  assert.deepEqual(parseChannels(' voice , sms , tg , sms , unknown '), ['sms', 'tg']);
  assert.deepEqual(parseChannels('voice,bad'), ['tg']);
});

test('Telegram Gateway (tg): отправляет только цифровой код с tg=1 без sender и без лишних фолбэков по умолчанию', async () => {
  const calls = [];
  const logs = [];
  const gw = createSmscGateway({
    apiKey: 'secret-api-key-123',
    sender: 'MasterTrans',
    fetchImpl: async (url, init) => {
      calls.push({ url, params: Object.fromEntries(new URLSearchParams(init.body)) });
      return jsonResponse({ id: 901, cnt: 1 });
    },
    log: msg => logs.push(msg),
  });

  const res = await gw.sendOtp({ phone: '79001112233', code: '482910' });
  assert.equal(res.ok, true);
  assert.equal(res.channel, 'tg');
  assert.equal(res.nextChannel, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.apikey, 'secret-api-key-123');
  assert.equal(calls[0].params.phones, '79001112233');
  assert.equal(calls[0].params.mes, '482910');
  assert.equal(calls[0].params.tg, '1');
  assert.equal(calls[0].params.fmt, '3');
  assert.equal(calls[0].params.sender, undefined);
  assert.doesNotMatch(logs.join('\n'), /secret-api-key-123|482910|79001112233/);
});

test('Явно включённый каскад tg -> sms переключается на SMS при недоступности Telegram', async () => {
  const calls = [];
  const gw = createSmscGateway({
    apiKey: 'secret-key',
    sender: 'MasterTrans',
    channels: 'tg,sms',
    fetchImpl: async (url, init) => {
      const params = Object.fromEntries(new URLSearchParams(init.body));
      calls.push(params);
      if (params.tg === '1') return jsonResponse({ error: 'cannot deliver', error_code: 8 });
      return jsonResponse({ id: 777, cnt: 1 });
    },
    log: () => {},
  });

  const res = await gw.sendOtp({ phone: '79001112233', code: '123456' });
  assert.equal(res.ok, true);
  assert.equal(res.channel, 'sms');
  assert.equal(res.nextChannel, null);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tg, '1');
  assert.equal(calls[1].sender, 'MasterTrans');
  assert.match(calls[1].mes, /123456/);
});

test('Фатальные коды SMSC (2 — неверный ключ/IP, 7 — неверный номер) останавливают каскад сразу', async () => {
  let calls = 0;
  const gw = createSmscGateway({
    apiKey: 'bad-key',
    channels: 'tg,sms',
    fetchImpl: async () => {
      calls++;
      return jsonResponse({ error: 'wrong key', error_code: 2 });
    },
    log: () => {},
  });

  const res = await gw.sendOtp({ phone: '79001112233', code: '123456' });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 2);
  assert.equal(calls, 1);
});

test('startChannel начинает отправку с указанного шага каскада, пустой sender не передаётся в SMS', async () => {
  const calls = [];
  const gw = createSmscGateway({
    apiKey: 'key',
    sender: '   ',
    channels: 'tg,sms',
    fetchImpl: async (url, init) => {
      calls.push(Object.fromEntries(new URLSearchParams(init.body)));
      return jsonResponse({ id: 55, cnt: 1 });
    },
    log: () => {},
  });

  const res = await gw.sendOtp({ phone: '79001112233', code: '654321', startChannel: 'sms' });
  assert.equal(res.ok, true);
  assert.equal(res.channel, 'sms');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sender, undefined);
});

test('checkBalance запрашивает balance.php с cur=1 и fmt=3, а сетевые ошибки сохраняют cause.code', async () => {
  const gw = createSmscGateway({
    apiKey: 'key',
    fetchImpl: async (url, init) => {
      const p = Object.fromEntries(new URLSearchParams(init.body));
      assert.equal(p.cur, '1');
      assert.equal(p.fmt, '3');
      return jsonResponse({ balance: '15.00', currency: 'RUR' });
    },
    log: () => {},
  });
  assert.deepEqual(await gw.checkBalance(), { ok: true, balance: '15.00', currency: 'RUR' });

  const netGw = createSmscGateway({
    apiKey: 'key',
    fetchImpl: async () => { throw new Error('fetch failed', { cause: { code: 'ETIMEDOUT' } }); },
    log: () => {},
  });
  const fail = await netGw.checkBalance();
  assert.equal(fail.ok, false);
  assert.match(fail.error, /ETIMEDOUT/);
});
