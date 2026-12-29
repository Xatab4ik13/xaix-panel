import { capturePanel, captureScript } from "./capture-page.js";

/** Self-contained UI for the loopback-only test platform. */
export const labPage = String.raw`<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Локальная тестовая трансляция</title>
  <style>
    :root{color-scheme:dark;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#101218;color:#e9edf5}
    *{box-sizing:border-box}body{margin:0}button,input,select{font:inherit}button,input,select{border-radius:8px;border:1px solid #394050;padding:10px;background:#141823;color:inherit}button{cursor:pointer;background:#303b59;font-weight:600}button:hover{background:#414f75}button:disabled{opacity:.5;cursor:wait}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid #a7b9ff;outline-offset:2px}
    input,select{min-width:0;width:100%}input[type=number]{font-variant-numeric:tabular-nums}h1,h2,p{margin:0}h1{font-size:clamp(21px,3vw,30px);letter-spacing:-.03em}h2{font-size:17px}small,.muted{color:#a9b3c5;line-height:1.5}.tag{display:inline-block;border:1px solid #495062;border-radius:30px;padding:3px 9px;color:#c7d0e3;font-size:12px}.header{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;margin-bottom:24px}.header p{margin-top:8px;max-width:760px}.shell{max-width:1380px;margin:0 auto;padding:28px}.layout{display:grid;grid-template-columns:minmax(0,1fr) 350px;gap:20px}.stack{display:grid;align-content:start;gap:20px}.card{background:#1a1f2b;border:1px solid #303849;border-radius:14px;overflow:hidden}.body{padding:20px}.card-head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px}.video-wrap{position:relative;min-height:220px;background:#080b11;aspect-ratio:16/9}video{display:block;width:100%;height:100%;object-fit:contain}.counter{position:absolute;right:16px;bottom:56px;background:#0b0e17df;border:1px solid #68738c;border-radius:8px;padding:8px 12px;pointer-events:none;font-size:14px;font-variant-numeric:tabular-nums}.counter strong{font-size:20px;margin-left:6px}.breakdown{display:flex;flex-wrap:wrap;gap:8px 24px;font-size:14px;margin-top:14px}.breakdown strong{font-variant-numeric:tabular-nums}.controls{display:grid;grid-template-columns:1fr 1fr;gap:20px}.field{display:grid;gap:6px;margin-top:14px;font-size:13px;color:#c9d0df}.buttons{display:flex;gap:8px;margin-top:16px}.buttons button{flex:1}.primary{background:#7186e8;color:#0c1022;border-color:#7186e8}.primary:hover{background:#92a4ff}.stop{background:transparent}.status{font-size:13px;line-height:1.6;margin-top:14px;color:#cbd4e6;white-space:pre-line}.error{color:#ffb9b9;white-space:pre-line;overflow-wrap:anywhere;font-size:13px;line-height:1.5;margin-top:10px}.error:empty{display:none}.chat-list{list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:14px;height:410px;overflow:auto;overscroll-behavior:contain}.chat-list li{font-size:14px;line-height:1.5;overflow-wrap:anywhere}.chat-author{font-weight:650;color:#b5c3ff}.chat-label{font-size:10px;color:#c5cfdf;border:1px solid #566179;border-radius:4px;padding:1px 4px;margin-left:6px}.chat-time{font-size:11px;color:#929db3;margin-left:8px}.chat-text{display:block;margin-top:3px}.empty{color:#9ca9c0}.scene{border-left:3px solid #7186e8;padding-left:12px;margin-top:16px;font-size:14px;line-height:1.6}.rules{margin-top:20px;font-size:13px}.divider{border-top:1px solid #343c4d;margin:18px 0}.account-fields{display:grid;grid-template-columns:1fr 1fr;gap:8px}.account-fields input{font-size:13px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}[hidden]{display:none!important}
    @media(max-width:1000px){.layout{grid-template-columns:1fr}.chat-list{height:300px}}@media(max-width:600px){.shell{padding:16px}.header{display:block}.header .tag{margin-top:12px}.controls{grid-template-columns:1fr}.body{padding:16px}.account-fields{grid-template-columns:1fr}.video-wrap{min-height:170px}.counter{right:8px;bottom:50px;padding:5px 8px}}
  </style>
</head>
<body>
  <main class="shell">
    <header class="header">
      <div><h1>Локальная тестовая трансляция</h1><p class="muted">Зрительские сессии и чат-боты управляются независимо. Все подключения и сообщения здесь тестовые.</p></div>
      <span class="tag">Тестовая площадка</span>
    </header>
    <div class="layout">
      <div class="stack">
        <section class="card" aria-label="Тестовый плеер">
          <div class="video-wrap">
            <video id="video" src="/media/demo.webm" controls loop muted playsinline preload="metadata" aria-label="Тестовая видеозапись"></video>
            <div class="counter">Зрительские сессии <strong id="viewer-total">—</strong></div>
          </div>
          <div class="body">
            <div class="card-head"><h2>Тестовое видео по кругу</h2><span class="tag" id="connection">Подключение…</span></div>
            <p class="muted">Нажми «Воспроизвести», чтобы эта вкладка отправляла события просмотра. Пауза и отсутствие прогресса исключают её из счётчика.</p>
            <div class="breakdown"><span>Вкладки плеера: <strong id="viewer-browser">—</strong></span><span>Синтетические сессии: <strong id="viewer-synthetic">—</strong></span><span>В чате: <strong id="chat-online">—</strong></span></div>
            <p class="scene" id="scene">Ожидание сценария трансляции…</p>
            <p class="error" id="presence-error" role="status"></p>
            <p class="error" id="state-error" role="status"></p>
          </div>
        </section>
        ${capturePanel}
        <div class="controls">
          <section class="card body">
            <div class="card-head"><h2>Зрительские сессии</h2><span class="tag">Без аккаунтов</span></div>
            <p class="muted">Проверка серверного счётчика через HTTP. Эти клиенты не декодируют видео и не пишут в чат.</p>
            <label class="field" for="viewer-count">Количество, от 1 до 1000<input id="viewer-count" type="number" min="1" max="1000" step="1" value="1000"></label>
            <div class="buttons"><button id="viewer-start" class="primary">Запустить зрителей</button><button id="viewer-stop" class="stop">Остановить</button></div>
            <p id="viewer-status" class="status">Ожидание состояния…</p>
            <p id="viewer-error" class="error" role="alert"></p>
          </section>
          <section class="card body">
            <div class="card-head"><h2>Чат-боты</h2><span class="tag">Отдельные аккаунты</span></div>
            <p class="muted">Вход и сообщения от тестовых аккаунтов. Запуск чата не увеличивает число зрителей.</p>
            <label class="field" for="chat-count">Количество, от 1 до 20<input id="chat-count" type="number" min="1" max="20" step="1" value="3"></label>
            <label class="field" for="chat-mode">Режим сообщений<select id="chat-mode"><option value="scripted">Демонстрационный сценарий</option><option value="ai">ИИ по общему контексту</option></select></label>
            <label class="field" for="chat-interval">Интервал сообщений всей группы, секунды<input id="chat-interval" type="number" min="5" max="120" step="1" value="15"></label>
            <small id="ai-note">Сценарий использует готовые реплики. ИИ требует настроенного ключа модели.</small>
            <div class="buttons"><button id="chat-start" class="primary">Запустить чат</button><button id="chat-stop" class="stop">Остановить</button></div>
            <p id="chat-status" class="status">Ожидание состояния…</p>
            <p id="chat-error" class="error" role="alert"></p>
          </section>
        </div>
      </div>
      <aside class="card body" aria-label="Чат трансляции">
        <div class="card-head"><h2>Чат трансляции</h2><span class="tag">Тестовые сообщения</span></div>
        <ul id="messages" class="chat-list" aria-label="Сообщения"><li class="empty">Сообщений пока нет</li></ul>
        <div class="divider"></div>
        <form id="login-form">
          <p class="muted">Можно войти вручную под отдельным тестовым аккаунтом.</p>
          <div class="account-fields" style="margin-top:12px">
            <label><span class="sr-only">Имя тестового аккаунта</span><input id="login-name" autocomplete="off" minlength="1" maxlength="32" pattern="[A-Za-z0-9_-]+" placeholder="Имя аккаунта" required></label>
            <label><span class="sr-only">Тестовый пароль</span><input id="login-password" type="password" autocomplete="new-password" minlength="8" maxlength="100" placeholder="Тестовый пароль" required></label>
          </div>
          <div class="buttons"><button id="login-button" type="submit">Создать / войти</button></div>
          <small>Используй выдуманный пароль только для этого стенда.</small>
        </form>
        <form id="message-form" hidden>
          <p class="muted" id="login-status"></p>
          <label class="field" for="message-text">Сообщение<input id="message-text" maxlength="300" required autocomplete="off"></label>
          <div class="buttons"><button id="message-send" type="submit">Отправить</button><button id="logout" type="button" class="stop">Выйти</button></div>
        </form>
        <p id="account-error" class="error" role="alert"></p>
      </aside>
    </div>
    <p class="muted rules" id="rules">Счётчик считает активные тестовые сессии. Это собственные правила стенда, а не воспроизведение внутренних правил сторонних площадок.</p>
  </main>
  <script>
    'use strict';
    const el = id => document.getElementById(id);
    const video = el('video');
    const clientId = crypto.randomUUID();
    let active = true, viewerId = null, heartbeatMs = 2000, lastHeartbeat = -Infinity;
    let heartbeatBusy = false, pausePending = false, stateBusy = false, lifecycle = 0;
    let token = null, lastMessages = '', labError = '', sceneElapsed = null, sceneReceivedAt = 0;
    function syncVideo(force = false) {
      if (sceneElapsed === null || video.readyState < 1 || (!force && video.paused)) return;
      const target = (sceneElapsed + (performance.now() - sceneReceivedAt) / 1000) % 12;
      const difference = Math.abs(video.currentTime - target);
      if (force || Math.min(difference, 12 - difference) > 2) video.currentTime = target;
    }
    async function request(path, method = 'GET', body, authToken) {
      const headers = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (authToken) headers.authorization = 'Bearer ' + authToken;
      const timeout = path.startsWith('/lab/') && path.endsWith('/start') ? 30000 : 5000;
      const response = await fetch(path, {method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout)});
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { const error = new Error(data.error || 'Ошибка HTTP ' + response.status); error.status = response.status; throw error; }
      return data;
    }
    function keepalive(path, method, body, authToken) {
      const headers = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (authToken) headers.authorization = 'Bearer ' + authToken;
      void fetch(path, {method, headers, body: body === undefined ? undefined : JSON.stringify(body), keepalive: true}).catch(() => {});
    }
    async function heartbeat(force = false) {
      if (!active) return;
      if (heartbeatBusy) { if (force && video.paused) pausePending = true; return; }
      if (!force && performance.now() - lastHeartbeat < heartbeatMs) return;
      if (!viewerId && (video.paused || video.ended || video.currentTime <= 0)) return;
      heartbeatBusy = true;
      const epoch = lifecycle;
      try {
        if (!viewerId) {
          const created = await request('/api/viewers', 'POST', {clientId, kind:'browser'});
          if (!active || lifecycle !== epoch) { keepalive('/api/viewers/' + encodeURIComponent(created.id), 'DELETE'); return; }
          viewerId = created.id;
          heartbeatMs = Math.max(250, Math.min(2000, Number(created.heartbeatMs) || 2000));
        }
        const id = viewerId;
        await request('/api/viewers/' + encodeURIComponent(id) + '/heartbeat', 'POST', {position:video.currentTime, playing:!video.paused && !video.ended && video.readyState >= 2});
        if (lifecycle === epoch) { lastHeartbeat = performance.now(); el('presence-error').textContent = ''; }
      } catch (error) {
        if (lifecycle === epoch) {
          if (error.status === 404) { viewerId = null; lastHeartbeat = -Infinity; }
          el('presence-error').textContent = 'Сессия плеера: ' + error.message;
        }
      } finally {
        heartbeatBusy = false;
        if (pausePending) { pausePending = false; void heartbeat(true); }
      }
    }
    video.addEventListener('play', () => { syncVideo(true); });
    video.addEventListener('timeupdate', () => { void heartbeat(); });
    video.addEventListener('pause', () => { void heartbeat(true); });
    video.addEventListener('ended', () => { void heartbeat(true); });
    video.addEventListener('error', () => { el('presence-error').textContent = 'Видео не загрузилось. Проверь, что тестовый сервер запущен.'; });
    function renderMessages(messages) {
      const key = JSON.stringify(messages);
      if (key === lastMessages) return;
      lastMessages = key;
      const list = el('messages'), follow = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
      const nodes = messages.map(message => {
        const row = document.createElement('li'), author = document.createElement('span'), label = document.createElement('span'), time = document.createElement('span'), text = document.createElement('span');
        author.className = 'chat-author'; author.textContent = message.user;
        label.className = 'chat-label'; label.textContent = message.bot ? 'ТЕСТ-БОТ' : 'ТЕСТ';
        time.className = 'chat-time';
        const date = new Date(message.at);
        time.textContent = Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('ru-RU');
        text.className = 'chat-text'; text.textContent = message.text;
        row.append(author, label, time, text); return row;
      });
      if (!nodes.length) { const empty = document.createElement('li'); empty.className = 'empty'; empty.textContent = 'Сообщений пока нет'; nodes.push(empty); }
      list.replaceChildren(...nodes);
      if (follow) list.scrollTop = list.scrollHeight;
    }
    function renderPlatform(state) {
      if (Number.isFinite(state.scene.elapsedSeconds)) {
        sceneElapsed = state.scene.elapsedSeconds; sceneReceivedAt = performance.now(); syncVideo();
      }
      el('viewer-total').textContent = state.viewers.total;
      el('viewer-browser').textContent = state.viewers.browser;
      el('viewer-synthetic').textContent = state.viewers.synthetic;
      el('chat-online').textContent = state.chatOnline;
      el('scene').textContent = 'Общий контекст: ' + state.scene.text;
      el('connection').textContent = 'Сервер доступен';
      el('rules').textContent = 'Счётчик считает активные тестовые сессии. Без подтверждения прогресса сессия истекает через ' + Math.round(state.rules.ttlMs / 1000) + ' с. Синтетические клиенты проверяют протокол, а не декодирование видео. Это собственные правила стенда.';
      renderMessages(state.messages);
    }
    function renderLab(state) {
      const v = state.viewers, c = state.chat;
      el('viewer-status').textContent = (v.running ? 'Запущено' : 'Остановлено') + ' · цель: ' + v.target + '\nПодключено: ' + v.connected + ' · ошибок: ' + v.errors + (v.lastError ? '\n' + v.lastError : '');
      el('chat-status').textContent = (c.running ? 'Запущено' : 'Остановлено') + ' · цель: ' + c.target + '\nВошли: ' + c.connected + ' · отправлено: ' + c.messages + ' · ошибок: ' + c.errors + (c.waitingForContext ? '\nОжидаю свежие кадры или речь выбранной трансляции.' : '') + (c.lastError ? '\n' + c.lastError : '');
      el('ai-note').textContent = state.aiReady ? 'ИИ использует свежие кадры, распознанную речь и чат. Сначала включи анализ трансляции; без свежего контекста боты ждут. Сценарный режим работает без ИИ.' : 'ИИ не настроен. Сейчас доступен демонстрационный сценарий с готовыми репликами.';
      el('chat-mode').querySelector('option[value="ai"]').disabled = !state.aiReady;
    }
    async function poll() {
      if (!active || stateBusy) return;
      stateBusy = true;
      try {
        const [platform, lab] = await Promise.allSettled([request('/api/state'), request('/lab/state')]);
        if (!active) return;
        if (platform.status === 'fulfilled') renderPlatform(platform.value);
        else {
          el('connection').textContent = 'Нет свежих данных';
          ['viewer-total', 'viewer-browser', 'viewer-synthetic', 'chat-online'].forEach(id => { el(id).textContent = '—'; });
        }
        if (lab.status === 'fulfilled') { renderLab(lab.value); labError = ''; }
        else labError = 'Пульт: ' + lab.reason.message;
        el('state-error').textContent = [platform.status === 'rejected' ? 'Счётчик: ' + platform.reason.message : '', labError].filter(Boolean).join('\n');
      } finally { stateBusy = false; }
    }
    function integer(id) {
      const input = el(id), value = Number(input.value);
      if (!input.reportValidity() || !Number.isSafeInteger(value)) throw new Error('Укажи целое число в допустимом диапазоне.');
      return value;
    }
    async function action(group, endpoint, body) {
      const button = el(group + (endpoint.endsWith('/stop') ? '-stop' : '-start'));
      button.disabled = true;
      el(group + '-error').textContent = '';
      try { await request(endpoint, 'POST', body()); await poll(); }
      catch (error) { el(group + '-error').textContent = error.message; }
      finally { button.disabled = false; }
    }
    el('viewer-start').addEventListener('click', () => { void action('viewer', '/lab/viewers/start', () => ({count:integer('viewer-count')})); });
    el('viewer-stop').addEventListener('click', () => { void action('viewer', '/lab/viewers/stop', () => ({})); });
    el('chat-start').addEventListener('click', () => { void action('chat', '/lab/chat/start', () => ({count:integer('chat-count'), mode:el('chat-mode').value, intervalSeconds:integer('chat-interval')})); });
    el('chat-stop').addEventListener('click', () => { void action('chat', '/lab/chat/stop', () => ({})); });
    el('login-form').addEventListener('submit', async event => {
      event.preventDefault(); el('login-button').disabled = true; el('account-error').textContent = '';
      const epoch = lifecycle;
      try {
        const body = {username:el('login-name').value.trim(), password:el('login-password').value};
        try { await request('/api/accounts', 'POST', body); } catch (error) { if (error.status !== 409) throw error; }
        if (!active || lifecycle !== epoch) return;
        const result = await request('/api/login', 'POST', body);
        if (!active || lifecycle !== epoch) { keepalive('/api/logout', 'POST', {}, result.token); return; }
        token = result.token; el('login-password').value = '';
        el('login-status').textContent = 'Тестовый аккаунт: ' + (typeof result.user === 'string' ? result.user : body.username);
        el('login-form').hidden = true; el('message-form').hidden = false; el('message-text').focus();
        await poll();
      } catch (error) { el('account-error').textContent = error.message; }
      finally { el('login-button').disabled = false; }
    });
    el('message-form').addEventListener('submit', async event => {
      event.preventDefault(); el('message-send').disabled = true; el('account-error').textContent = '';
      try { await request('/api/chat', 'POST', {text:el('message-text').value.trim()}, token); el('message-text').value = ''; await poll(); }
      catch (error) { el('account-error').textContent = error.message; }
      finally { el('message-send').disabled = false; }
    });
    el('logout').addEventListener('click', async () => {
      el('logout').disabled = true; el('account-error').textContent = '';
      try { await request('/api/logout', 'POST', {}, token); token = null; el('login-form').hidden = false; el('message-form').hidden = true; await poll(); }
      catch (error) { el('account-error').textContent = error.message; }
      finally { el('logout').disabled = false; }
    });
    window.addEventListener('pagehide', () => {
      active = false; lifecycle++;
      if (viewerId) keepalive('/api/viewers/' + encodeURIComponent(viewerId), 'DELETE');
      viewerId = null; lastHeartbeat = -Infinity;
      if (token) keepalive('/api/logout', 'POST', {}, token);
      token = null; el('login-form').hidden = false; el('message-form').hidden = true;
    });
    window.addEventListener('pageshow', () => { active = true; void poll(); void heartbeat(); });
    setInterval(() => { void poll(); void heartbeat(); }, 1000);
    void poll();
    ${captureScript}
  </script>
</body>
</html>`;
