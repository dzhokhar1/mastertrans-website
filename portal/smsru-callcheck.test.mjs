import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSmsruCallCheck, createSmsruCallCheckFromEnv, createStubCallCheck, formatCallPhone } from './smsru-callcheck.mjs';

const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
});

test('formatCallPhone: формирует безопасную tel:-ссылку и читаемый номер', () => {
  assert.deepEqual(formatCallPhone('74993221627'), {
    telHref: 'tel:+74993221627',
    pretty: '+7 (499) 322-16-27',
  });
  assert.deepEqual(formatCallPhone('+78005008275', '+7 (800) 500-8275'), {
    telHref: 'tel:+78005008275',
    pretty: '+7 (800) 500-8275',
  });
  assert.deepEqual(formatCallPhone('8 (495) 111-22-33'), {
    telHref: 'tel:+74951112233',
    pretty: '+7 (495) 111-22-33',
  });
});

test('startCheck: отправляет api_id, phone и json=1 в callcheck/add и маскирует секреты в логах', async () => {
  const calls = [];
  const logs = [];
  const cc = createSmsruCallCheck({
    apiId: 'secret-smsru-id-999',
    fetchImpl: async (url, init) => {
      calls.push({ url, params: Object.fromEntries(new URLSearchParams(init.body)) });
      return jsonResponse({
        status: 'OK',
        status_code: 100,
        check_id: '202612-7788',
        call_phone: '74993221627',
        call_phone_pretty: '+7 (499) 322-16-27',
      });
    },
    log: msg => logs.push(msg),
  });

  const res = await cc.startCheck({ phone: '79004445566' });
  assert.equal(res.ok, true);
  assert.equal(res.checkId, '202612-7788');
  assert.equal(res.callPhone, '+74993221627');
  assert.equal(res.callPhonePretty, '+7 (499) 322-16-27');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://sms.ru/callcheck/add');
  assert.deepEqual(calls[0].params, {
    api_id: 'secret-smsru-id-999',
    phone: '79004445566',
    json: '1',
  });
  assert.doesNotMatch(logs.join('\n'), /secret-smsru-id-999|79004445566/);
});

test('checkStatus: распознаёт коды 400 (pending), 401 (confirmed) и 402 (expired)', async () => {
  const queue = [
    { status: 'OK', status_code: 100, check_status: '400', check_status_text: 'Номер пока не подтвержден' },
    { status: 'OK', status_code: 100, check_status: 401, check_status_text: 'Номер подтвержден' },
    { status: 'OK', status_code: 100, check_status: '402', check_status_text: 'Истекло время' },
  ];
  const cc = createSmsruCallCheck({
    apiId: 'api-key',
    fetchImpl: async () => jsonResponse(queue.shift()),
    log: () => {},
  });

  const s1 = await cc.checkStatus({ checkId: 'chk-1' });
  assert.deepEqual(s1, { ok: true, state: 'pending', checkStatus: 400 });

  const s2 = await cc.checkStatus({ checkId: 'chk-1' });
  assert.deepEqual(s2, { ok: true, state: 'confirmed', checkStatus: 401 });

  const s3 = await cc.checkStatus({ checkId: 'chk-1' });
  assert.deepEqual(s3, { ok: true, state: 'expired', checkStatus: 402 });
});

test('обработка ошибок API SMS.ru, сетевых сбоев и проверка баланса', async () => {
  const errCc = createSmsruCallCheck({
    apiId: 'bad-key',
    fetchImpl: async () => jsonResponse({ status: 'ERROR', status_code: 204, status_text: 'Неверный api_id' }),
    log: () => {},
  });
  const bad = await errCc.startCheck({ phone: '79001112233' });
  assert.equal(bad.ok, false);
  assert.equal(bad.statusCode, 204);

  const netCc = createSmsruCallCheck({
    apiId: 'key',
    fetchImpl: async () => { throw new Error('fetch failed', { cause: { code: 'ECONNRESET' } }); },
    log: () => {},
  });
  const net = await netCc.checkStatus({ checkId: 'chk-2' });
  assert.equal(net.ok, false);
  assert.match(net.error, /ECONNRESET/);

  const balCc = createSmsruCallCheckFromEnv({ SMSRU_API_ID: '  live-id  ' }, {
    fetchImpl: async (url, init) => {
      const p = Object.fromEntries(new URLSearchParams(init.body));
      assert.equal(url, 'https://sms.ru/my/balance');
      assert.equal(p.api_id, 'live-id');
      assert.equal(p.json, '1');
      return jsonResponse({ status: 'OK', status_code: 100, balance: 125.5 });
    },
    log: () => {},
  });
  assert.deepEqual(await balCc.checkBalance(), { ok: true, balance: '125.5' });
  assert.equal(createSmsruCallCheckFromEnv({ SMSRU_API_ID: '   ' }), null);
});

test('formatCallPhone: мусор и не российские номера отбрасываются, подозрительный pretty заменяется своим', () => {
  assert.equal(formatCallPhone('abc'), null);
  assert.equal(formatCallPhone('+380441234567'), null);
  assert.equal(formatCallPhone('+78007779999', '<script>').pretty, '+7 (800) 777-99-99');
});

test('startCheck: передаёт ip клиента, понимает call_number и запасной номер, не принимает ответ без check_id', async () => {
  const calls = [];
  const replies = [
    { status: 'OK', status_code: 100, check_id: '202649-1', call_number: '+78007779999', call_number_pretty: '8-800-777-9999', call_phone2: '+74995555555', call_phone2_pretty: '8-499-555-5555' },
    { status: 'OK', status_code: 100, call_phone: '+78007779999' },
  ];
  const cc = createSmsruCallCheck({
    apiId: 'k',
    fetchImpl: async (url, init) => { calls.push(Object.fromEntries(new URLSearchParams(init.body))); return jsonResponse(replies.shift()); },
    log: () => {},
  });
  const res = await cc.startCheck({ phone: '79991112233', ip: '203.0.113.7' });
  assert.equal(calls[0].ip, '203.0.113.7');
  assert.equal(res.callPhone, '+78007779999');
  assert.equal(res.callPhonePretty, '8-800-777-9999');
  assert.equal(res.callPhone2, '+74995555555');
  assert.equal(res.callPhone2Pretty, '8-499-555-5555');

  const bad = await cc.startCheck({ phone: '79991112233', ip: 'unknown' });
  assert.equal(calls[1].ip, undefined);
  assert.equal(bad.ok, false);
});

test('checkStatus: шлёт check_id в callcheck/status, неизвестный код не считается подтверждением, HTTP 500 — ошибка', async () => {
  const calls = [];
  const replies = [
    jsonResponse({ status: 'OK', status_code: 100, check_status: 999 }),
    new Response('Bad gateway', { status: 502 }),
    jsonResponse({ status: 'ERROR', status_code: 200, status_text: 'Неправильный api_id' }),
  ];
  const cc = createSmsruCallCheck({
    apiId: 'k',
    fetchImpl: async (url, init) => { calls.push({ url, p: Object.fromEntries(new URLSearchParams(init.body)) }); return replies.shift(); },
    log: () => {},
  });
  assert.deepEqual(await cc.checkStatus({ checkId: 'chk-9' }), { ok: true, state: 'unknown', checkStatus: 999 });
  assert.equal(calls[0].url, 'https://sms.ru/callcheck/status');
  assert.deepEqual(calls[0].p, { api_id: 'k', check_id: 'chk-9', json: '1' });
  const http = await cc.checkStatus({ checkId: 'chk-9' });
  assert.equal(http.ok, false);
  assert.match(http.error, /HTTP 502/);
  const api = await cc.checkStatus({ checkId: 'chk-9' });
  assert.equal(api.ok, false);
  assert.equal(api.statusCode, 200);
});

test('таймаут запроса к SMS.ru превращается в ошибку, а не зависание', async () => {
  const cc = createSmsruCallCheck({
    apiId: 'k',
    timeoutMs: 1000,
    fetchImpl: (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
    log: () => {},
  });
  const res = await cc.checkStatus({ checkId: 'chk' });
  assert.equal(res.ok, false);
  assert.match(res.error, /timeout|aborted/i);
});

test('заглушка CallCheck подтверждает звонок через заданное время', async () => {
  let t = 1000;
  const stub = createStubCallCheck({ confirmAfterMs: 5000, now: () => t });
  const { checkId } = await stub.startCheck({ phone: '79990000000' });
  assert.equal((await stub.checkStatus({ checkId })).state, 'pending');
  t += 5000;
  assert.equal((await stub.checkStatus({ checkId })).state, 'confirmed');
  assert.equal((await stub.checkStatus({ checkId: 'nope' })).state, 'expired');
});
