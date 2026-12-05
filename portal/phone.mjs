// Телефоны в 1С записаны по-разному: «8 (928) 123-45-67», «+7928…», «928…». Приводим к 79281234567.
export function normalizePhone(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
  if (digits.length === 10 && digits[0] === '9') digits = '7' + digits;
  return /^7\d{10}$/.test(digits) ? digits : null;
}

export function maskPhone(phone) {
  return phone ? `+7 *** ***-${phone.slice(7, 9)}-${phone.slice(9)}` : '';
}

// Номера заказов кириллические (МСК5630); латинские двойники букв заменяем.
const lookalikes = { A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х', Y: 'У' };
export function normalizeOrderNumber(value) {
  const upper = String(value ?? '').toUpperCase().replace(/[\s-]/g, '');
  const converted = [...upper].map(ch => lookalikes[ch] ?? ch).join('');
  return /^[А-ЯЁ]{2,4}\d{1,7}$/.test(converted) ? converted : null;
}
