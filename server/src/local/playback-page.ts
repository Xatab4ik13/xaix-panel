/** Original page for the owned playback fixture; no third-party assets or branding. */
export function playbackPage(): string {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><title>Эфир — тестовая трансляция</title>
<style>
:root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#ecedf3;background:#0d0f14;color-scheme:dark;font-synthesis:none}*{box-sizing:border-box}body{margin:0}button,input,select,textarea{font:inherit}button,select{cursor:pointer}button:disabled{cursor:wait;opacity:.55}button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid #9a8cff;outline-offset:3px}.topbar{height:68px;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:0 32px;border-bottom:1px solid #242731;background:#11131a}.brand{font-size:21px;font-weight:750;letter-spacing:-.8px;display:flex;align-items:center;gap:10px}.brand-mark{display:grid;place-items:center;height:31px;width:31px;border-radius:10px;background:#9b8bff;color:#161128;font-size:16px}.top-note{color:#999dab;font-size:12px}.shell{max-width:1680px;margin:auto;padding:28px 32px;display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:24px;align-items:start}.player-card{min-width:0}.player-wrap{position:relative;aspect-ratio:16/9;overflow:hidden;background:#000;border:1px solid #282c36;border-radius:12px}video{display:block;width:100%;height:100%;background:#000;object-fit:contain}.player-status{display:flex;justify-content:space-between;align-items:center;gap:16px;min-height:55px;font-size:12px;color:#a5a9b8}.quality-label{display:flex;gap:9px;align-items:center;white-space:nowrap}select{height:32px;border:1px solid #353847;border-radius:7px;background:#181b24;padding:0 8px;color:#ececf3}.stream-heading{display:flex;gap:14px;padding:16px 0 22px;border-bottom:1px solid #272a35}.avatar{flex-shrink:0;width:48px;height:48px;display:grid;place-items:center;background:linear-gradient(135deg,#6560c6,#a58af1);border-radius:15px;color:white;font-size:23px;font-weight:700}.stream-details{min-width:0;flex:1}.stream-topline{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.live{display:inline-flex;align-items:center;gap:5px;border-radius:5px;background:#d13850;color:white;padding:4px 6px;font-weight:750;font-size:10px;letter-spacing:.4px}.live::before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}.channel{font-size:13px;font-weight:650}h1{margin:8px 0;font-size:clamp(18px,2vw,25px);line-height:1.3;letter-spacing:-.5px}.stream-bottom{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;color:#a3a7b4}.tags{display:flex;gap:6px;flex-wrap:wrap}.tag{background:#1d202a;border:1px solid #2a2e3a;padding:3px 8px;border-radius:14px}.audience{color:#d6cfff;font-variant-numeric:tabular-nums;display:flex;gap:5px;align-items:center}.about{padding-top:21px;color:#a3a7b4;font-size:13px;line-height:1.7}.about h2{font-size:14px;color:#edeef5;margin:0 0 6px}.about p{max-width:760px;margin:0 0 8px}.presence{display:flex;align-items:center;gap:7px;font-size:12px;color:#9095a6}.presence-dot{width:6px;height:6px;background:#777b88;border-radius:50%}.presence[data-active=true] .presence-dot{background:#66d1b1}.chat-card{display:flex;flex-direction:column;min-height:560px;height:min(760px,calc(100vh - 125px));border:1px solid #2a2d39;border-radius:12px;background:#12151d;overflow:hidden}.chat-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:18px;border-bottom:1px solid #2a2d39}.chat-head h2{margin:0;font-size:14px}.chat-head span{color:#969bad;font-size:11px}.chat-list{list-style:none;padding:10px 17px;margin:0;overflow-y:auto;flex:1;min-height:120px;scrollbar-color:#3b3f4d transparent}.chat-empty{padding:28px 6px;color:#858c9d;line-height:1.7;text-align:center;font-size:12px}.chat-message{padding:9px 0;border-bottom:1px solid #1e222d;font-size:13px;line-height:1.5;overflow-wrap:anywhere}.message-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:3px}.user{font-size:12px;font-weight:650;color:#b9a8ff}.message-time{font-size:10px;color:#727b90}.message-text{color:#d4d8e3;white-space:pre-wrap}.chat-form{padding:16px;border-top:1px solid #2a2d39;background:#141821}.chat-form label{display:block;font-size:11px;color:#9da4b4;margin-bottom:6px}.chat-form input,.chat-form textarea{display:block;width:100%;border:1px solid #333847;border-radius:7px;background:#0f1219;color:#e6e9f1;font-size:12px;padding:9px 10px}.chat-form input{height:34px;margin-bottom:12px}.chat-form textarea{min-height:70px;max-height:180px;resize:vertical}.chat-actions{display:flex;align-items:center;justify-content:space-between;margin-top:11px;gap:10px}.chat-actions span{color:#7f8799;font-size:10px}.send-button{border:0;border-radius:7px;background:#a292ff;color:#171329;padding:9px 15px;font-size:12px;font-weight:700}.error{color:#ff9caa;font-size:12px;line-height:1.5;margin:8px 0 0}.error:empty{display:none}.connection-note{min-height:17px;font-size:11px;color:#9ca3b6;margin-top:8px}.source-note{color:#7f8797;font-size:11px}.player-error{color:#ff9caa}.footer{max-width:1680px;margin:auto;padding:0 32px 22px;font-size:11px;color:#71798b}@media(min-width:1700px){.shell{padding-top:40px}}@media(max-width:1050px){.shell{grid-template-columns:minmax(0,1fr) 300px;padding:22px;gap:18px}.topbar{padding:0 22px}}@media(max-width:800px){.shell{grid-template-columns:1fr;padding:16px;gap:24px}.chat-card{height:500px;min-height:400px}.topbar{padding:0 16px;height:60px}.top-note{max-width:180px;text-align:right;line-height:1.4}.footer{padding:0 16px 18px}.player-status{align-items:flex-start;padding-top:12px}.player-wrap{border-radius:9px}.stream-heading{padding-top:12px}.avatar{height:42px;width:42px}}
</style>
</head>
<body>
<header class="topbar"><div class="brand"><span class="brand-mark" aria-hidden="true">Э</span>Эфир</div><span class="top-note">Наша площадка · тестовая трансляция</span></header>
<main class="shell">
<section class="player-card" aria-label="Трансляция">
  <div class="player-wrap"><video id="stream" width="1280" height="720" autoplay muted playsinline controls aria-label="Видеоплеер трансляции"></video></div>
  <div class="player-status"><span id="player-status" role="status">Подключаем трансляцию…</span><label class="quality-label">Качество <select id="quality" aria-label="Качество видео"><option value="auto">Авто</option><option value="360p">360p</option><option value="720p">720p</option></select></label></div>
  <div class="stream-heading"><div class="avatar" aria-hidden="true">Э</div><div class="stream-details">
    <div class="stream-topline"><span class="channel">Тестовый канал</span><span class="live">LIVE</span></div>
    <h1>Движение и цвет — проверяем прямой эфир</h1>
    <div class="stream-bottom"><div class="tags"><span class="tag">Тестовая трансляция</span><span class="tag">Без звука</span></div><span class="audience"><strong id="viewer-count">—</strong> активных просмотров</span></div>
  </div></div>
  <div class="about"><h2>Об этом эфире</h2><p>Собственный тестовый видеопоток с движущимся изображением. Можно выбрать качество, проверить воспроизведение и отправить сообщение в чат.</p><p class="source-note">Счётчик обновляется по активным воспроизводящим сессиям нашей площадки. Открытая вкладка без воспроизведения не считается активным просмотром.</p>
  <p id="presence-status" class="presence" data-active="false"><span class="presence-dot" aria-hidden="true"></span><span id="presence-text">Проверяем активность плеера…</span></p><p id="audience-error" class="error" role="status"></p></div>
</section>
<aside class="chat-card" aria-label="Чат трансляции">
  <div class="chat-head"><h2>Чат трансляции</h2><span>Общий чат</span></div>
  <ul id="chat-list" class="chat-list" aria-label="Сообщения чата" aria-live="polite" aria-relevant="additions"><li id="chat-empty" class="chat-empty">Пока тихо.<br>Напиши первое сообщение в эфир.</li></ul>
  <form id="chat-form" class="chat-form"><label for="chat-name">Имя в чате</label><input id="chat-name" name="nickname" maxlength="32" minlength="1" value="Гость" required autocomplete="off"><label for="chat-text">Сообщение</label><textarea id="chat-text" name="message" maxlength="500" required></textarea><div class="chat-actions"><span id="chat-length">0 / 500</span><button id="chat-send" class="send-button" type="submit">Отправить</button></div><p id="chat-error" class="error" role="alert"></p><div id="chat-connection" class="connection-note" role="status">Подключаем чат…</div></form>
</aside>
</main>
<footer class="footer">Эфир · локальная площадка для проверки воспроизведения и чата</footer>
<script src="/hls.min.js"></script>
<script>
'use strict';
const el = (id) => document.getElementById(id);
const video = el('stream'), quality = el('quality');
let stopped = false, hls = null, presenceBusy = false, presenceAgain = false, pollBusy = false;
let sending = false, lastMessages = '', userScrolled = false;
let lastSessionRenewal = 0;
const rows = new Map();
const requestedQuality = new URLSearchParams(location.search).get('quality');
quality.value = ['360p', '720p'].includes(requestedQuality) ? requestedQuality : 'auto';
function playerStatus(message, failed = false) { el('player-status').textContent = message; el('player-status').className = failed ? 'player-error' : ''; }
async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options, signal: AbortSignal.timeout(6000) });
  const value = await response.json().catch(() => null);
  if (!response.ok) { const error = new Error(value && typeof value.error === 'string' ? value.error : 'Сервер временно недоступен'); error.status = response.status; throw error; }
  return value;
}
function json(method, value) { return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }; }
function applyQuality() {
  if (hls) {
    if (quality.value === 'auto') hls.currentLevel = -1;
    else {
      const height = Number.parseInt(quality.value, 10);
      const level = hls.levels.findIndex((item) => item.height === height);
      if (level >= 0) hls.currentLevel = level;
      else if (hls.levels.length) { quality.value = 'auto'; hls.currentLevel = -1; }
    }
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = quality.value === 'auto' ? '/live.m3u8' : '/hls/' + quality.value + '/live.m3u8';
    video.play().catch(() => playerStatus('Нажми кнопку воспроизведения'));
  }
}
quality.addEventListener('change', applyQuality);
if (typeof Hls !== 'undefined' && Hls.isSupported()) {
  hls = new Hls({ enableWorker: false, backBufferLength: 6, maxBufferLength: 8, maxMaxBufferLength: 12, liveSyncDurationCount: 3 });
  hls.loadSource('/live.m3u8'); hls.attachMedia(video);
  hls.on(Hls.Events.MANIFEST_PARSED, () => { applyQuality(); video.play().catch(() => playerStatus('Нажми кнопку воспроизведения')); });
  hls.on(Hls.Events.ERROR, (_event, data) => { if (data.fatal) playerStatus('Не удалось воспроизвести эфир. Попробуй обновить страницу.', true); });
} else if (video.canPlayType('application/vnd.apple.mpegurl')) applyQuality();
else playerStatus('Этот браузер не поддерживает плеер трансляции.', true);
video.addEventListener('playing', () => { playerStatus('Прямой эфир · ' + (video.videoHeight || '—') + 'p'); void heartbeat(); });
video.addEventListener('waiting', () => playerStatus('Загружаем видео…'));
video.addEventListener('pause', () => { playerStatus('Воспроизведение на паузе'); void heartbeat(); });
video.addEventListener('ended', () => { playerStatus('Воспроизведение завершено'); void heartbeat(); });
video.addEventListener('error', () => playerStatus('Ошибка воспроизведения видео.', true));
function presencePayload() {
  const quality = video.getVideoPlaybackQuality();
  return { position: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    frames: Math.max(0, quality.totalVideoFrames - quality.droppedVideoFrames),
    playing: !video.paused && !video.ended && video.readyState >= 2 };
}
async function heartbeat() {
  if (stopped) return;
  if (presenceBusy) { presenceAgain = true; return; }
  presenceBusy = true;
  try {
    const result = await api('/api/presence', json('POST', presencePayload()));
    if (!stopped) {
      el('presence-status').dataset.active = result.active ? 'true' : 'false';
      el('presence-text').textContent = result.active ? 'Эта сессия учитывается в счётчике' : 'Ожидаем подтверждение воспроизведения';
    }
  } catch (error) {
    if (!stopped) { el('presence-status').dataset.active = 'false'; el('presence-text').textContent = 'Нет свежего подтверждения активности'; }
    if (!stopped && error && error.status === 401 && Date.now() - lastSessionRenewal >= 10000) {
      lastSessionRenewal = Date.now();
      try {
        const response = await fetch('/watch', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(6000) });
        if (response.ok) presenceAgain = true;
      } catch { /* The next ordinary heartbeat can try after connectivity returns. */ }
    }
  } finally {
    presenceBusy = false;
    if (presenceAgain && !stopped) { presenceAgain = false; void heartbeat(); }
  }
}
function renderMessages(messages) {
  if (!Array.isArray(messages)) throw new Error('Некорректный ответ чата');
  const list = el('chat-list');
  const wasNearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
  const present = new Set();
  for (const message of messages.slice(-100)) {
    if (!message || !Number.isSafeInteger(message.id) || typeof message.name !== 'string' || typeof message.text !== 'string') continue;
    const key = String(message.id); present.add(key);
    let row = rows.get(key);
    if (!row) {
      row = document.createElement('li'); row.className = 'chat-message'; row.dataset.messageId = key;
      const head = document.createElement('div'); head.className = 'message-head';
      const name = document.createElement('span'); name.className = 'user';
      const time = document.createElement('span'); time.className = 'message-time';
      head.append(name, time);
      const text = document.createElement('div'); text.className = 'message-text';
      row.append(head, text); rows.set(key, row);
    }
    row.dataset.user = message.name;
    row.children[0].children[0].textContent = message.name;
    const date = new Date(message.at);
    row.children[0].children[1].textContent = Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    row.children[1].textContent = message.text;
    list.append(row);
  }
  for (const [key, row] of rows) if (!present.has(key)) { row.remove(); rows.delete(key); }
  el('chat-empty').hidden = present.size > 0;
  if (wasNearBottom || !userScrolled) list.scrollTop = list.scrollHeight;
}
async function pollState() {
  if (stopped || pollBusy) return;
  pollBusy = true;
  try {
    const [audience, chat] = await Promise.allSettled([api('/api/audience'), api('/api/chat')]);
    if (stopped) return;
    if (audience.status === 'fulfilled' && audience.value && Number.isSafeInteger(audience.value.active) && audience.value.active >= 0) {
      el('viewer-count').textContent = String(audience.value.active); el('audience-error').textContent = '';
    } else { el('viewer-count').textContent = '—'; el('audience-error').textContent = 'Не удалось обновить счётчик'; }
    if (chat.status === 'fulfilled' && chat.value && Array.isArray(chat.value.messages)) {
      const signature = JSON.stringify(chat.value.messages);
      if (signature !== lastMessages) { renderMessages(chat.value.messages); lastMessages = signature; }
      el('chat-connection').textContent = 'Чат подключён';
    } else el('chat-connection').textContent = 'Связь с чатом потеряна. Повторяем подключение…';
  } catch {
    if (!stopped) el('chat-connection').textContent = 'Не удалось обновить данные эфира';
  } finally { pollBusy = false; }
}
el('chat-list').addEventListener('scroll', () => { userScrolled = true; }, { passive: true });
el('chat-text').addEventListener('input', () => { el('chat-length').textContent = el('chat-text').value.length + ' / 500'; });
el('chat-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (sending || stopped) return;
  const name = el('chat-name').value.trim(), text = el('chat-text').value.trim();
  if (!name || name.length > 32 || !text || text.length > 500) { el('chat-error').textContent = 'Укажи имя до 32 символов и сообщение до 500 символов'; return; }
  sending = true; el('chat-send').disabled = true; el('chat-error').textContent = '';
  try {
    await api('/api/chat', json('POST', { name, text }));
    if (!stopped) { el('chat-text').value = ''; el('chat-length').textContent = '0 / 500'; el('chat-connection').textContent = 'Сообщение отправлено'; await pollState(); }
  } catch (error) { if (!stopped) el('chat-error').textContent = error instanceof Error ? error.message : 'Не удалось отправить сообщение'; }
  finally { sending = false; if (!stopped) el('chat-send').disabled = false; }
});
const heartbeatTimer = setInterval(() => void heartbeat(), 3000);
const pollTimer = setInterval(() => void pollState(), 2000);
void heartbeat(); void pollState();
window.addEventListener('pagehide', () => {
  stopped = true; clearInterval(heartbeatTimer); clearInterval(pollTimer); if (hls) hls.destroy();
  void fetch('/api/presence', { method: 'DELETE', credentials: 'same-origin', keepalive: true,
    headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
});
</script>
</body></html>`;
}
