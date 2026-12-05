import { esc } from './layout.mjs';
import { maskPhone } from './phone.mjs';

const fmtDate = s => s ? `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}` : '';
const fmtDateTime = s => s ? `${fmtDate(s)} ${s.slice(11, 16)}` : '';
const fmtNum = (v, digits = 0) => v === null || v === undefined ? '—' : Number(v).toLocaleString('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits }).replace(/\u00a0/g, ' ');
const rub = v => `${fmtNum(v, Number(v) % 1 ? 2 : 0)} ₽`;
export { fmtDate, fmtDateTime, rub };

// Порядок статусов 1С с нормализацией ё→е; неизвестные статусы (отмена/возврат) возвращают -1.
export const normStatus = s => String(s ?? '').trim().toLowerCase().replace(/ё/g, 'е');
export const statusOrder = ['открыт', 'принят на склад', 'размещен', 'выдан в рейс', 'отправлен', 'доставлен', 'выдан со склада', 'закрыт'];
export const statusIdx = s => statusOrder.indexOf(normStatus(s));
export const reached = (history, status) => {
  const target = statusIdx(status);
  return target >= 0 && history.some(h => statusIdx(h.status) >= target);
};

// Сумму видит только плательщик. Неплатящий отправитель сумму не видит (noAmount).
export function amountVisible(order, history, role, settings) {
  if (!role.includes('customer')) return false;
  if (order.customer_id !== order.receiver_id || role.includes('sender')) return true;
  return settings.recipientAmount === 'arrived' ? reached(history, 'Доставлен') : reached(history, 'Принят на склад');
}

export function eta(history, settings, transitHours = null, order = null) {
  if (settings.eta !== 'yes' || reached(history, 'Доставлен')) return null;
  const sent = history.find(h => normStatus(h.status) === 'отправлен');
  if (!sent) return null;
  const key = order?.from_point && order?.to_point ? `${order.from_point}:${order.to_point}` : '';
  const dir = key && transitHours?.[key];
  const hours = dir && dir.count >= 20 ? Number(dir.medianHours) : Number(settings.etaHours || 52);
  // Время 1С приходит в московском часовом поясе (+03:00), не UTC.
  const rawAt = sent.at.length === 19 ? `${sent.at}+03:00` : sent.at;
  const d = new Date(rawAt);
  if (Number.isNaN(d.getTime())) return null;
  d.setTime(d.getTime() + hours * 3600e3);
  return d.toISOString().slice(0, 10);
}

const payment = (o) => {
  const total = o.pay_total ?? o.amount ?? 0, paid = o.paid ?? 0;
  if (total > 0 && paid >= total) return '<span class="mt-badge mt-badge-ok">Оплачено</span>';
  return `<span class="mt-badge">К оплате ${esc(rub(total - paid))}</span>`;
};

export function orderCard({ order: o, history, showAmount, etaAt, base, inCabinet }) {
  const steps = history.map(h => `<li><span class="mt-time">${esc(fmtDateTime(h.at))}</span><span>${esc(h.status)}</span></li>`).join('');
  const accepted = history.find(h => normStatus(h.status) === 'принят на склад');
  return `<section class="mt-card">
<div class="mt-card-head"><div><p class="mt-muted">Заказ</p><h2>${esc(o.number)}</h2></div><div class="mt-status">${esc(o.status ?? 'Оформлен')}</div></div>
<div class="mt-route"><span>${esc(o.from_name ?? '—')}</span><span class="mt-arrow" aria-hidden="true">→</span><span>${esc(o.to_name ?? '—')}</span></div>
<dl class="mt-facts"><div><dt>Оформлен</dt><dd>${esc(fmtDate(o.date))}</dd></div>${accepted ? `<div><dt>Принят на склад</dt><dd>${esc(fmtDate(accepted.at))}</dd></div>` : ''}
<div><dt>Мест</dt><dd>${esc(fmtNum(o.places))}</dd></div><div><dt>Вес</dt><dd>${esc(fmtNum(o.weight, 1))} кг</dd></div><div><dt>Объём</dt><dd>${esc(fmtNum(o.volume, 2))} м³</dd></div>
${etaAt ? `<div><dt>Ориентировочно прибудет</dt><dd>${esc(fmtDate(etaAt))}</dd></div>` : ''}
${showAmount ? `<div><dt>Стоимость</dt><dd>${esc(rub(o.amount))} ${payment(o)}</dd></div>` : ''}</dl>
${inCabinet ? `<dl class="mt-facts mt-facts-parties"><div><dt>Груз</dt><dd>${esc(o.cargo ?? '—')}</dd></div><div><dt>Отправитель</dt><dd>${esc(o.sender_name || '—')}</dd></div><div><dt>Получатель</dt><dd>${esc(o.receiver_name || '—')}</dd></div><div><dt>Оплата</dt><dd>${o.pay_type === 'cashless' ? 'Безналичная' : 'Наличные'}</dd></div></dl>` : ''}
<h3>История</h3><ol class="mt-history">${steps || '<li><span>Статусов пока нет</span></li>'}</ol>
${inCabinet ? `<div class="mt-actions"><a class="mt-btn mt-btn-outline" href="${base}/cabinet/order/${encodeURIComponent(o.number)}/receipt">Печатная форма ЭР / квитанция</a></div>` : ''}
</section>`;
}


export function trackForm({ action, settings, error, values = {} }) {
  const needPhone = settings.trackAccess === 'phoneDigits';
  const body = settings.trackAccess === 'cabinetOnly'
    ? '<p>Статус груза доступен в личном кабинете после входа по номеру телефона.</p>'
    : `<form class="mt-form" method="post" action="${action}" autocomplete="off">
<label>Номер заказа<input name="number" required maxlength="12" placeholder="МСК5630" value="${esc(values.number)}"></label>
${needPhone ? '<label>Последние 4 цифры телефона<input name="digits" required inputmode="numeric" pattern="\\d{4}" maxlength="4" placeholder="1234"><small>Телефон отправителя, получателя или плательщика из накладной</small></label>' : ''}
<button class="mt-btn" type="submit">Найти груз</button></form>`;
  return `${error ? `<p class="mt-error" role="alert">${esc(error)}</p>` : ''}<section class="mt-card"><h2>Где мой груз</h2>${body}</section>`;
}

// Плашка «вы уже вошли»: видно, под каким номером открыт кабинет, и можно сразу выйти.
export function signedInCard({ base, phone }) {
  return `<section class="mt-card"><h2>Личный кабинет</h2><p>Вы вошли как <strong>${esc(maskPhone(phone))}</strong>.</p>
<div class="mt-actions"><a class="mt-btn" href="${base}/cabinet">В кабинет</a><form method="post" action="${base}/logout"><button class="mt-btn mt-btn-outline" type="submit">Выйти</button></form></div></section>`;
}

export function homePage({ base, settings, error, values = {}, signedInPhone }) {
  if (signedInPhone) return `<div class="mt-grid">${trackForm({ action: `${base}/track`, settings, error, values })}${signedInCard({ base, phone: signedInPhone })}</div>`;
  return `<div class="mt-grid">${trackForm({ action: `${base}/track`, settings, error, values })}
<section class="mt-card"><h2>Личный кабинет</h2><p>Все ваши заказы как отправителя, получателя и плательщика, квитанции и заявки на забор груза.</p><a class="mt-btn" href="${base}/login">Войти по номеру телефона</a></section></div>`;
}

export function publicTrackPage({ settings, error, values = {} }) {
  return `<div class="mt-grid">${trackForm({ action: '/track', settings, error, values })}
<section class="mt-card"><h2>Заявка или вопрос менеджеру</h2><p>Нужно забрать груз со склада в Москве или узнать детали маршрута? Оформите заявку онлайн или задайте общий вопрос.</p><div class="mt-actions"><a class="mt-btn" href="/pickup">Заявка на забор груза</a><a class="mt-btn mt-btn-outline" href="/inquiry">Общий запрос</a></div></section></div>`;
}

export function loginPage({ base, step, phone, error, stub, channel, vk, signedInPhone }) {
  if (signedInPhone && !step) return `<div class="mt-narrow">${signedInCard({ base, phone: signedInPhone })}</div><p class="mt-muted">Чтобы войти с другим номером, сначала выйдите.</p>`;
  const err = error ? `<p class="mt-error" role="alert">${esc(error)}</p>` : '';
  if (step === 'code') {
    const masked = esc(maskPhone(phone));
    const deliveryNote = channel === 'tg'
      ? `Код отправлен в <strong>Telegram</strong> на ${masked}. Сообщение придёт от официального аккаунта Verification Codes.`
      : `Тестовый вход для ${masked}.${stub ? ' <strong>Тест:</strong> используйте тестовый код из закрытой инструкции.' : ''}`;
    const codeLabel = channel === 'tg' ? 'Код из Telegram' : 'Код';
    return `${err}<section class="mt-card mt-narrow"><h2>Введите код</h2>
<p>${deliveryNote}</p>
<form class="mt-form" method="post" action="${base}/login/code" autocomplete="off"><input type="hidden" name="phone" value="${esc(phone)}">
<label>${codeLabel}<input name="code" required inputmode="numeric" pattern="\\d{4,8}" maxlength="8" autocomplete="one-time-code"></label><button class="mt-btn" type="submit">Войти</button></form>
<p><a href="${base}/login">Другой номер</a></p></section>`;
  }
  const lead = stub
    ? 'Укажите номер, который вы называли при оформлении груза. <strong>Тестовый режим:</strong> вход по тестовому коду.'
    : 'Укажите номер, который вы называли при оформлении груза. Затем мы покажем номер, на который нужно позвонить: звонок бесплатный и сбросится сам, код вводить не нужно.';
  return `${err}<section class="mt-card mt-narrow"><h2>Вход по телефону</h2>
<p>${lead}</p>
<form class="mt-form" method="post" action="${base}/login" autocomplete="off"><label>Ваш мобильный телефон<input name="phone" required type="tel" inputmode="tel" autocomplete="tel" maxlength="20" placeholder="+7 900 000-00-00"></label>
<button class="mt-btn" type="submit">Продолжить</button></form>
${vk ? `<p class="mt-muted">или</p><a class="mt-btn mt-btn-outline" href="${base}/login/vk">Войти через VK ID</a>` : ''}</section>`;
}

// Экран «позвоните»: на телефоне — кнопка набора, на компьютере — крупный номер.
// Статус проверяет callcheck.js (CSP разрешает только свои скрипты); без JS работает кнопка «Я позвонил».
export const fmtLeft = sec => `${Math.floor(Math.max(0, sec) / 60)}:${String(Math.max(0, sec) % 60).padStart(2, '0')}`;

export function callPage({ base, phone, callPhone, callPretty, callPhone2, callPretty2, tg, notice, leftSec = 300 }) {
  const tel = p => `tel:${String(p).replace(/[^\d+]/g, '')}`;
  return `${notice ? `<p class="mt-error" role="alert">${esc(notice)}</p>` : ''}<section class="mt-card mt-narrow mt-call" data-callcheck data-status-url="${base}/login/status" data-left="${Number(leftSec) | 0}">
<h2>Позвоните, чтобы войти</h2>
<p>Позвоните <strong>с номера ${esc(maskPhone(phone))}</strong> на номер:</p>
<a class="mt-btn mt-call-number" href="${esc(tel(callPhone))}">${esc(callPretty)}</a>
<p class="mt-muted">Звонок бесплатный и сбросится сам, разговаривать не нужно.</p>
${callPhone2 ? `<p class="mt-muted">Если вы за границей или номер не набирается: <a href="${esc(tel(callPhone2))}">${esc(callPretty2)}</a></p>` : ''}
<p class="mt-call-wait" data-cc-msg role="status" aria-live="polite">Ждём ваш звонок…</p>
<p class="mt-call-left">Осталось <span data-cc-left>${fmtLeft(leftSec)}</span></p>
<a class="mt-btn" data-cc-restart href="${base}/login" hidden>Начать заново</a>
<form id="cc-confirm" method="post" action="${base}/login/confirm"><button class="mt-btn mt-btn-outline" type="submit">Я позвонил</button></form>
${tg ? `<form method="post" action="${base}/login/tg"><button class="mt-btn mt-btn-outline" type="submit">Не получается позвонить? Код в Telegram</button></form>` : ''}
<p><a href="${base}/login">Другой номер</a></p>
<p class="mt-muted">Звонить нужно только вам самим. Если посторонний просит позвонить на этот номер, не звоните: так мошенники получают доступ к чужому кабинету.</p>
</section><script src="${base}/assets/callcheck.js" defer></script>`;
}

export function cabinetStubPage() {
  return `<section class="mt-card mt-narrow"><h2>Личный кабинет</h2>
<p>Вход в личный кабинет по номеру телефона откроется после финального запуска.</p>
<p>Сейчас вы можете без регистрации проверить статус груза по номеру заказа и 4 цифрам телефона, рассчитать стоимость перевозки или оставить заявку на забор груза.</p>
<div class="mt-actions"><a class="mt-btn" href="/track">Отследить груз</a><a class="mt-btn mt-btn-outline" href="/pickup">Заявка на забор</a><a class="mt-btn mt-btn-outline" href="/#calculator">Калькулятор</a></div></section>`;
}


export function cabinetPage({ base, phone, orders, requests, ambiguous }) {
  const rows = orders.map(o => `<tr><td><a href="${base}/cabinet/order/${encodeURIComponent(o.number)}">${esc(o.number)}</a></td><td>${esc(fmtDate(o.date))}</td><td>${esc(o.from_name ?? '')} → ${esc(o.to_name ?? '')}</td><td>${esc(fmtNum(o.places))} / ${esc(fmtNum(o.weight, 0))} кг</td><td>${esc(o.status ?? '')}</td><td>${esc(o.roleText)}</td></tr>`).join('');
  const reqs = requests.map(r => `<li>Заявка № ${r.id} от ${esc(fmtDateTime(r.created_at))}: ${esc(r.route)} — <strong>${esc(r.stateText)}</strong></li>`).join('');
  const ambigBox = ambiguous ? '<p class="mt-error">По этому номеру в базе найдено более 3 разных карточек контрагентов. Для защиты данных автоматическая склейка отключена — позвоните 8 (969) 144-05-05 для объединения.</p>' : '';
  return `<div class="mt-toolbar"><p>Вы вошли как ${esc(maskPhone(phone))}</p><div class="mt-actions"><a class="mt-btn" href="${base}/cabinet/pickup">Заявка на забор груза</a>
<form method="post" action="${base}/logout"><button class="mt-btn mt-btn-outline" type="submit">Выйти</button></form>
<form method="post" action="${base}/logout-all"><button class="mt-btn mt-btn-outline" type="submit">Выйти на всех устройствах</button></form></div></div>
${ambigBox}${reqs ? `<section class="mt-card"><h2>Мои заявки на забор</h2><ul class="mt-list">${reqs}</ul></section>` : ''}
<section class="mt-card"><h2>Заказы</h2>${rows ? `<div class="mt-table-wrap"><table class="mt-table"><thead><tr><th>Номер</th><th>Дата</th><th>Маршрут</th><th>Места / вес</th><th>Статус</th><th>Вы</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>По этому номеру телефона заказов не найдено. Если груз оформляли на другой номер, выйдите и войдите звонком с того номера или позвоните в филиал.</p>'}</section>`;
}

export function receiptPage({ base, order: o, history, showAmount, isPublic = false }) {
  const accepted = history.find(h => normStatus(h.status) === 'принят на склад');
  const printJs = `${isPublic ? '/portal-assets' : `${base}/assets`}/print.js`;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Квитанция ${esc(o.number)}</title>
<style>body{font:14px/1.45 Arial,sans-serif;color:#111;max-width:760px;margin:24px auto;padding:0 16px}h1{font-size:20px}table{width:100%;border-collapse:collapse;margin:12px 0}td{border:1px solid #999;padding:6px 8px;vertical-align:top}td:first-child{width:38%;color:#444}.no-print{margin:16px 0}@media print{.no-print{display:none}}</style></head>
<body><p class="no-print"><button id="print" type="button">Печать</button></p><script src="${printJs}"></script><h1>Квитанция к заказу № ${esc(o.number)}</h1><p>ООО «Мастер Транс», ИНН 2013010320 · ${isPublic ? 'предварительная печатная форма до выдачи ЭР на складе' : 'тестовая копия, не является документом'}</p>
<table><tr><td>Дата оформления</td><td>${esc(fmtDate(o.date))}</td></tr>${accepted ? `<tr><td>Принят на склад</td><td>${esc(fmtDateTime(accepted.at))}</td></tr>` : ''}
<tr><td>Откуда → куда</td><td>${esc(o.from_name ?? '')} → ${esc(o.to_name ?? '')}</td></tr><tr><td>Отправитель</td><td>${esc(o.sender_name ?? '')}</td></tr><tr><td>Получатель</td><td>${esc(o.receiver_name ?? '')}</td></tr>
<tr><td>Груз</td><td>${esc(o.cargo ?? '')}</td></tr><tr><td>Мест / вес / объём</td><td>${esc(fmtNum(o.places))} / ${esc(fmtNum(o.weight, 1))} кг / ${esc(fmtNum(o.volume, 2))} м³</td></tr>
${showAmount ? `<tr><td>Стоимость</td><td>${esc(rub(o.amount))}, оплачено ${esc(rub(o.paid ?? 0))}</td></tr>` : ''}<tr><td>Статус</td><td>${esc(o.status ?? '')}</td></tr></table></body></html>`;
}

// Компактный состав заявки по подсказке финальной анкеты (для 1С «ЗаявкаНаЗаборГруза»).
export const pickupGroups = [
  ['Маршрут и адреса', [['fromPoint', 'select', 'Откуда (филиал / пункт)', true], ['toPoint', 'select', 'Куда', true],
    ['fromAddress', 'text', 'Адрес забора груза (улица, рынок, склад)', false], ['pickupFromAddress', 'check', 'Забрать груз по адресу', false], ['deliveryToAddress', 'check', 'Доставить до адреса получателя', false]]],
  ['Отправитель и получатель', [['senderName', 'text', 'Отправитель (ФИО или компания)', true], ['senderPhone', 'tel', 'Телефон отправителя', true],
    ['receiverName', 'text', 'Получатель (ФИО или компания)', true], ['receiverPhone', 'tel', 'Телефон получателя', true]]],
  ['Груз и упаковка', [['cargo', 'text', 'Что за груз', true], ['places', 'int', 'Количество мест', true], ['weight', 'dec', 'Примерный вес, кг', true], ['volume', 'dec', 'Примерный объём, м³', false],
    ['hardPack', 'check', 'Жёсткая упаковка (обрешётка)', false], ['pallet', 'check', 'Паллетирование', false], ['softPack', 'check', 'Мягкая упаковка / стрейч', false], ['fragile', 'check', 'Хрупкий груз', false],
    ['comment', 'long', 'Комментарий (желаемая дата, время работы)', false]]],
];
export const pickupFields = pickupGroups.flatMap(([, f]) => f);

export function pickupPage({ action, cancelHref, points, values = {}, errors = {}, idemKey, renderToken = '', phone = '', privacyHref = '/privacy/' }) {
  const field = ([id, type, label, req]) => {
    const v = values[id] ?? (id === 'senderPhone' ? phone : '');
    const err = errors[id] ? `<span class="mt-field-error">${esc(errors[id])}</span>` : '';
    if (type === 'check') return `<label class="mt-check"><input type="checkbox" name="${id}" value="1"${v ? ' checked' : ''}> ${esc(label)}</label>`;
    if (type === 'select') return `<label>${esc(label)}${req ? ' *' : ''}<select name="${id}"${req ? ' required' : ''}><option value="">Выберите</option>${points.map(p => `<option value="${esc(p.id)}"${p.id === v ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>${err}</label>`;
    if (type === 'long') return `<label class="mt-wide">${esc(label)}<textarea name="${id}" maxlength="1000" rows="3">${esc(v)}</textarea>${err}</label>`;
    const attrs = type === 'int' ? 'inputmode="numeric" pattern="\\d{1,4}"' : type === 'dec' ? 'inputmode="decimal"' : type === 'tel' ? 'type="tel" inputmode="tel"' : '';
    return `<label>${esc(label)}${req ? ' *' : ''}<input name="${id}" ${attrs} maxlength="200" value="${esc(v)}"${req ? ' required' : ''}>${err}</label>`;
  };
  return `<section class="mt-card"><h2>Заявка на забор груза</h2><p>Заявка направляется в филиал отправления. Сотрудник свяжется с вами в рабочее время в течение часа для подтверждения деталей.</p>
${Object.keys(errors).length ? `<p class="mt-error" role="alert">${esc(errors.form || 'Проверьте отмеченные поля.')}</p>` : ''}
<form class="mt-form" method="post" action="${action}"><input type="hidden" name="idemKey" value="${esc(idemKey)}"><input type="hidden" name="renderToken" value="${esc(renderToken)}">
<div style="position:absolute;left:-9999px;opacity:0" aria-hidden="true"><label>Ваш сайт<input name="website" tabindex="-1" autocomplete="off"></label></div>
${pickupGroups.map(([title, f]) => `<fieldset class="mt-fieldset"><legend>${esc(title)}</legend><div class="mt-form-grid">${f.map(field).join('')}</div></fieldset>`).join('')}
<label class="mt-check"><input type="checkbox" name="consent" value="1" required> Согласен на <a href="${privacyHref}" target="_blank">обработку персональных данных</a> (ООО «Мастер Транс»)</label>${errors.consent ? `<span class="mt-field-error">${esc(errors.consent)}</span>` : ''}
<div class="mt-actions"><button class="mt-btn" type="submit">Отправить заявку</button><a href="${cancelHref}">Отмена</a></div></form></section>`;
}

export function pickupSuccessPage({ id, fromName, toName }) {
  return `<section class="mt-card mt-narrow"><h2>Заявка № ${id} принята</h2>
<p>Маршрут: <strong>${esc(fromName)} → ${esc(toName)}</strong>. Заявка поставлена в очередь передачи филиалу отправления (временно до подключения модуля 1С «МТ_Сайт»).</p>
<p>Сотрудник филиала свяжется с вами в течение часа в рабочее время. Срочный вопрос: <a href="tel:+79691440505">8 (969) 144-05-05</a>.</p>
<div class="mt-actions"><a class="mt-btn" href="/">На главную</a><a class="mt-btn mt-btn-outline" href="/track">Отследить груз</a></div></section>`;
}

export function inquiryPage({ values = {}, errors = {}, idemKey, renderToken = '', privacyHref = '/privacy/' }) {
  return `<section class="mt-card mt-narrow"><h2>Общий запрос или расчёт стоимости</h2><p>Обращение поступит менеджеру Алине. Ответ в рабочее время — в течение часа.</p>
${Object.keys(errors).length ? `<p class="mt-error" role="alert">${esc(errors.form || 'Проверьте отмеченные поля.')}</p>` : ''}
<form class="mt-form" method="post" action="/api/inquiry"><input type="hidden" name="idemKey" value="${esc(idemKey)}"><input type="hidden" name="renderToken" value="${esc(renderToken)}">
<div style="position:absolute;left:-9999px;opacity:0" aria-hidden="true"><label>Ваш сайт<input name="website" tabindex="-1" autocomplete="off"></label></div>
<label>Ваше имя *<input name="name" required maxlength="120" value="${esc(values.name)}">${errors.name ? `<span class="mt-field-error">${esc(errors.name)}</span>` : ''}</label>
<label>Телефон *<input name="phone" type="tel" inputmode="tel" required maxlength="25" placeholder="+7 900 000-00-00" value="${esc(values.phone)}">${errors.phone ? `<span class="mt-field-error">${esc(errors.phone)}</span>` : ''}</label>
<label>Вопрос или параметры груза<textarea name="comment" rows="3" maxlength="1000">${esc(values.comment)}</textarea>${errors.comment ? `<span class="mt-field-error">${esc(errors.comment)}</span>` : ''}</label>
<label class="mt-check"><input type="checkbox" name="consent" value="1" required> Согласен на <a href="${privacyHref}" target="_blank">обработку персональных данных</a> (ООО «Мастер Транс»)</label>${errors.consent ? `<span class="mt-field-error">${esc(errors.consent)}</span>` : ''}
<div class="mt-actions"><button class="mt-btn" type="submit">Отправить запрос</button><a href="/">На главную</a></div></form></section>`;
}
