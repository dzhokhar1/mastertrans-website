import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
let cachedTariffs = null;

export function loadTariffs(path = join(here, 'tariffs-1c.json')) {
  if (path === join(here, 'tariffs-1c.json') && cachedTariffs) return cachedTariffs;
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (path === join(here, 'tariffs-1c.json')) cachedTariffs = data;
  return data;
}

const round2 = v => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

function pickAeCost(aeService, weight, volume, dims = {}, km = 0) {
  if (!aeService?.rows?.length) return null;
  const rows = [...aeService.rows].sort((a, b) => a.line - b.line);
  const pick = (field, val) => {
    const v = Number(val) || 0;
    for (const r of rows) if (v <= Number(r[field])) return r;
    return rows[rows.length - 1];
  };
  const candidates = [
    pick('wTo', weight),
    pick('vTo', volume),
    pick('lTo', dims.length),
    pick('wiTo', dims.width),
    pick('hTo', dims.height),
  ];
  let best = candidates[0];
  for (const c of candidates) if (Number(c.price) > Number(best.price)) best = c;
  const k = Math.max(0, Number(km) || 0);
  return round2(Number(best.price) + (k ? Number(best.priceKm || 0) * k : 0));
}

function findAeService(tariffs, pointId, pointsById) {
  const exact = tariffs.aeServices.find(a => a.pointId === pointId && a.rows?.length && !a.name.includes('МастерТранс'));
  if (exact) return exact;
  const ptName = pointsById.get(pointId)?.name ?? '';
  if (ptName.startsWith('Москва')) {
    return tariffs.aeServices.find(a => a.name === 'Автоэкспедирование по г.Москва' && a.rows?.length) ?? null;
  }
  return null;
}

/**
 * Точный расчёт перевозки и доп. услуг по алгоритму 1С (`ИТ_Сервер_Разное`).
 */
export function calculateTariff(input, tariffs = loadTariffs()) {
  const fromPoint = String(input?.fromPoint ?? '').trim();
  const toPoint = String(input?.toPoint ?? '').trim();
  const weight = Number(String(input?.weight ?? '').replace(',', '.'));
  const volume = Number(String(input?.volume ?? '').replace(',', '.'));
  if (!fromPoint || !toPoint) return { ok: false, error: 'Выберите пункты отправления и назначения.' };
  if (fromPoint === toPoint) return { ok: false, error: 'Пункт назначения совпадает с пунктом отправления.' };
  if (!Number.isFinite(weight) || weight <= 0 || !Number.isFinite(volume) || volume <= 0) {
    return { ok: false, error: 'Укажите положительные вес (кг) и объём (м³).' };
  }

  const pointsById = new Map((tariffs.points ?? []).map(p => [p.id, p]));
  const route = (tariffs.routeTariffs ?? []).find(r => r.fromPoint === fromPoint && r.toPoint === toPoint);
  const transit = tariffs.transitHours?.[`${fromPoint}:${toPoint}`];
  const etaHours = transit && transit.count >= 20 ? transit.medianHours : (tariffs.defaultEtaHours ?? 52);

  if (!route || !route.tiers?.length) {
    return {
      ok: true,
      hasPrice: false,
      fromName: pointsById.get(fromPoint)?.name ?? '',
      toName: pointsById.get(toPoint)?.name ?? '',
      etaHours,
      basePrice: null,
      extras: [],
      total: null,
      note: 'Направление рассчитывается индивидуально по запросу — оставьте заявку, менеджер назовёт цену в течение часа.',
    };
  }

  const density = weight / volume;
  const limit = Number(route.density || 250);
  const by = density <= limit ? 'volume' : 'weight';
  const sortedTiers = [...route.tiers].sort((a, b) => (by === 'volume' ? a.volTo - b.volTo : a.weightTo - b.weightTo));
  const tier = sortedTiers.find(t => (by === 'volume' ? volume <= t.volTo : weight <= t.weightTo)) ?? sortedTiers[sortedTiers.length - 1];

  let basePrice = round2(by === 'volume' ? volume * tier.pricePerM3 : weight * tier.pricePerKg);
  let minApplied = false;
  if (route.minPrice && basePrice < route.minPrice) {
    basePrice = round2(route.minPrice);
    minApplied = true;
  }

  const extras = [];
  const svcByKind = kind => (tariffs.extraServices ?? []).find(s => s.kind === kind);
  const addFixedOrVol = (kind, label, perVol = false) => {
    const s = svcByKind(kind);
    if (!s) return;
    let sum = perVol ? round2(volume * s.cost) : round2(s.cost);
    if (s.minCost && sum < s.minCost) sum = round2(s.minCost);
    extras.push({ kind, label, sum, approx: false });
  };

  if (input.oversized) {
    extras.push({ kind: 'НегабаритныйГруз', label: 'Негабаритный груз (+30%)', sum: round2(basePrice * 0.3), approx: false });
  }
  if (input.hardPack) addFixedOrVol('ЖесткаяУпаковка', 'Жёсткая упаковка (обрешётка)', true);
  if (input.softPack) addFixedOrVol('МягкаяУпаковка', 'Мягкая упаковка');
  if (input.pallet) addFixedOrVol('Паллетирование', 'Паллетирование');

  const declared = Number(String(input?.declaredValue ?? 0).replace(',', '.'));
  if (input.insurance && Number.isFinite(declared) && declared > 0) {
    const ins = svcByKind('Страхование');
    const rate = ins ? Number(ins.cost) : 0.4;
    extras.push({ kind: 'Страхование', label: `Страхование (${rate}%)`, sum: round2(declared * rate / 100), approx: false });
  }

  let hasApprox = false;
  if (input.pickupFromAddress) {
    const ae = findAeService(tariffs, fromPoint, pointsById);
    const p = pickAeCost(ae, weight, volume, input, input.pickupKm);
    if (p !== null) { extras.push({ kind: 'АЭ_Забор', label: 'Забор по адресу (от)', sum: p, approx: true }); hasApprox = true; }
  }
  if (input.deliveryToAddress) {
    const ae = findAeService(tariffs, toPoint, pointsById);
    const p = pickAeCost(ae, weight, volume, input, input.deliveryKm);
    if (p !== null) { extras.push({ kind: 'АЭ_Доставка', label: 'Доставка до адреса (от)', sum: p, approx: true }); hasApprox = true; }
  }

  const extrasTotal = round2(extras.reduce((acc, x) => acc + x.sum, 0));
  const total = round2(basePrice + extrasTotal);

  return {
    ok: true,
    hasPrice: true,
    fromName: pointsById.get(fromPoint)?.name ?? '',
    toName: pointsById.get(toPoint)?.name ?? '',
    routeName: route.routeName,
    by,
    density: round2(density),
    rate: by === 'volume' ? tier.pricePerM3 : tier.pricePerKg,
    rateUnit: by === 'volume' ? '₽/м³' : '₽/кг',
    minApplied,
    basePrice,
    extras,
    extrasTotal,
    total,
    hasApprox,
    etaHours,
    note: hasApprox
      ? 'Стоимость автоэкспедирования указана «от» — итоговую сумму по точному адресу подтверждает менеджер при приёмке.'
      : 'Расчёт по действующему общему тарифу 1С; итоговую сумму подтверждает менеджер при взвешивании и замере на складе.',
  };
}
