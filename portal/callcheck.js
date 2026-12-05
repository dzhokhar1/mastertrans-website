// Экран входа звонком: опрос статуса раз в 2,5 с (пауза на скрытой вкладке), обратный отсчёт 5 минут.
// При подтверждении отправляет форму «Я позвонил», по истечении времени предлагает начать заново.
(() => {
  const box = document.querySelector('[data-callcheck]');
  if (!box) return;
  const url = box.getAttribute('data-status-url');
  const form = document.getElementById('cc-confirm');
  const msg = box.querySelector('[data-cc-msg]');
  const left = box.querySelector('[data-cc-left]');
  const restart = box.querySelector('[data-cc-restart]');
  const deadline = Date.now() + (Number(box.getAttribute('data-left')) || 0) * 1000;
  let timer = null;
  let done = false;

  const expire = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    box.classList.add('mt-call-expired');
    msg.textContent = 'Время на звонок истекло.';
    if (left) left.textContent = '0:00';
    if (restart) restart.hidden = false;
    if (form) form.hidden = true;
  };
  const clock = setInterval(() => {
    const sec = Math.max(0, Math.round((deadline - Date.now()) / 1000));
    if (left) left.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    if (sec <= 0) { clearInterval(clock); tick(); }
  }, 1000);

  const schedule = () => { clearTimeout(timer); if (!done) timer = setTimeout(tick, 2500); };
  async function tick() {
    if (done || (document.hidden && Date.now() < deadline)) return;
    try {
      const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      const data = await res.json();
      if (data.state === 'confirmed') {
        done = true;
        clearInterval(clock);
        msg.textContent = 'Номер подтверждён, входим…';
        form.submit();
        return;
      }
      if (data.state === 'expired') { clearInterval(clock); expire(); return; }
    } catch { /* сеть пропала — попробуем ещё раз */ }
    if (Date.now() > deadline + 10000) { clearInterval(clock); expire(); return; }
    schedule();
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearTimeout(timer); tick(); } });
  schedule();
})();
