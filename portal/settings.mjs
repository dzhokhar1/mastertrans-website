import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// Решения владельца из финальной анкеты (/data/final.db). Пока анкета не отправлена — значения по умолчанию;
// переменные окружения PORTAL_* перекрывают и то и другое.
export const defaults = {
  trackAccess: 'phoneDigits',   // phoneDigits | cabinetOnly | numberOnly
  eta: 'no',                    // yes | no — показывать примерную дату прибытия
  etaHours: 52,                 // среднее «Отправлен → Доставлен» по базе (1C-DATA-MAP.md)
  recipientAmount: 'accepted',  // accepted | arrived — когда получателю-плательщику видна сумма
};
const allowed = {
  trackAccess: ['phoneDigits', 'cabinetOnly', 'numberOnly'],
  eta: ['yes', 'no'],
  recipientAmount: ['accepted', 'arrived'],
};

export function readFinalAnswers(path) {
  if (!path || !existsSync(path)) return null;
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare('SELECT submitted, answers FROM response WHERE id = 1').get();
    return row && row.submitted ? JSON.parse(row.answers) : null;
  } catch { return null; } finally { db?.close(); }
}

export function loadSettings({ env = process.env, finalDbPath } = {}) {
  const answers = readFinalAnswers(finalDbPath) ?? {};
  const out = { ...defaults, source: Object.keys(answers).length ? 'final.db' : 'defaults' };
  for (const key of Object.keys(allowed)) {
    if (allowed[key].includes(answers[key])) out[key] = answers[key];
    const fromEnv = env[`PORTAL_${key.replace(/[A-Z]/g, c => '_' + c).toUpperCase()}`];
    if (allowed[key].includes(fromEnv)) out[key] = fromEnv;
  }
  const hours = Number(env.PORTAL_ETA_HOURS);
  if (Number.isFinite(hours) && hours > 0 && hours < 24 * 30) out.etaHours = hours;
  return out;
}
