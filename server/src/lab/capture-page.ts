/** Browser-owned capture: no microphone and no media transfer before an explicit selection. */
export const capturePanel = String.raw`
        <section class="card body" aria-label="Анализ трансляции">
          <div class="card-head"><h2>Что происходит в трансляции</h2><span class="tag" id="analysis-freshness">Анализ выключен</span></div>
          <p class="muted">Выбери вкладку со своей трансляцией. Кадры и звук выбранной вкладки отправляются настроенным ИИ-сервисам; микрофон не используется. Ключи остаются на сервере.</p>
          <label class="field" style="display:flex;align-items:center;gap:8px" for="analysis-audio"><input id="analysis-audio" type="checkbox" checked style="width:auto">Распознавать речь из звука вкладки</label>
          <p class="muted" id="analysis-config" style="margin-top:10px">Проверяю настройки моделей…</p>
          <div class="buttons"><button id="analysis-start" class="primary" disabled>Выбрать трансляцию</button><button id="analysis-stop" class="stop" disabled>Остановить анализ</button></div>
          <p class="muted" style="margin-top:10px">Встроенный цветной ролик без звука. Для речи выбери вкладку с говорящим стримером и включи «Передавать звук вкладки» в окне браузера.</p>
          <p class="status" id="analysis-capture-status">Захват не запущен. Чат-боты в режиме ИИ ждут свежего контекста.</p>
          <video id="analysis-preview" muted playsinline hidden aria-label="Предпросмотр выбранной трансляции" style="max-height:240px;margin-top:14px;border-radius:8px;background:#080b11"></video>
          <div class="scene"><strong>На экране</strong><p id="analysis-visual" style="margin-top:5px">Кадры ещё не анализировались.</p><small id="analysis-visual-time"></small></div>
          <div style="margin-top:16px"><strong>Речь стримера</strong><ul id="analysis-transcript" aria-label="Расшифровка речи" style="padding:0;list-style:none;display:grid;gap:8px;max-height:220px;overflow:auto;margin-bottom:0"><li class="muted">Распознанной речи пока нет.</li></ul></div>
          <p class="error" id="analysis-error" role="status"></p>
        </section>`;

export const captureScript = String.raw`
    (() => {
      const node = id => document.getElementById(id);
      const preview = node('analysis-preview');
      const startButton = node('analysis-start'), stopButton = node('analysis-stop'), audioOption = node('analysis-audio');
      const supported = !!globalThis.navigator?.mediaDevices?.getDisplayMedia;
      let visible = true, epoch = 0, starting = false, sessionId = null, stream = null, recorder = null;
      let capabilities = null, latestState = null, pollBusy = false, heartbeatBusy = false;
      let frameBusy = false, audioBusy = false, pendingAudio = null;
      let recordTimer = null, frameTimer = null, leaseTimer = null;
      let frameSequence = 0, audioSequence = 0, droppedAudio = 0;
      let clientError = '', pollError = '', captureNotice = '';
      const requests = new Set();

      function controls() {
        startButton.disabled = !supported || !visible || starting || !!sessionId || !capabilities?.visionReady || !!latestState?.active;
        stopButton.disabled = !starting && !sessionId && !stream;
        audioOption.disabled = starting || !!sessionId || !capabilities?.speechReady;
      }
      function showErrors() {
        node('analysis-error').textContent = [clientError, pollError,
          latestState?.errors?.vision ? 'Кадры: ' + latestState.errors.vision : '',
          latestState?.errors?.speech ? 'Речь: ' + latestState.errors.speech : ''
        ].filter(Boolean).join('\n');
      }
      function captureStatus() {
        node('analysis-capture-status').textContent = captureNotice + (droppedAudio ? '\nПропущено аудиофрагментов из-за медленного анализа: ' + droppedAudio + '. Отправляется самый свежий доступный фрагмент.' : '');
      }
      function time(value) {
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('ru-RU');
      }
      function stale(value) {
        const timestamp = new Date(value).getTime();
        return !Number.isFinite(timestamp) || Date.now() - timestamp > 45000;
      }
      function render(state) {
        latestState = state;
        capabilities = {visionReady:!!state.visionReady, speechReady:!!state.speechReady};
        if (!capabilities.speechReady) audioOption.checked = false;
        node('analysis-config').textContent = !supported
          ? 'Этот браузер не поддерживает выбор вкладки для захвата. Открой стенд в актуальном Chrome или Edge на компьютере.'
          : !state.visionReady ? 'Анализ кадров не настроен. Добавь ключ и модель на сервере, затем перезапусти стенд.'
          : !state.speechReady ? 'Анализ кадров настроен. Для речи дополнительно настрой сервис распознавания на сервере.'
          : 'Модели кадров и речи настроены. Чат получает один общий контекст выбранной трансляции.';
        const hasResult = !!state.visual || !!state.transcript?.length;
        node('analysis-freshness').textContent = !state.active ? 'Анализ выключен' : state.fresh ? 'Свежий контекст' : hasResult ? 'Контекст устарел — боты ждут' : 'Ожидаю первые данные';
        node('analysis-visual').textContent = state.visual?.text || 'Кадры ещё не анализировались.';
        node('analysis-visual').className = state.visual && stale(state.visual.at) ? 'muted' : '';
        node('analysis-visual-time').textContent = state.visual ? 'Кадр: ' + time(state.visual.at) + (stale(state.visual.at) ? ' · устарел' : '') : '';
        const lines = (state.transcript || []).map(item => {
          const li = document.createElement('li'), stamp = document.createElement('small'), text = document.createElement('span');
          const old = stale(item.at); li.className = old ? 'muted' : '';
          stamp.textContent = time(item.at) + (old ? ' · устарело' : '') + ' · '; text.textContent = item.text;
          li.append(stamp, text); return li;
        });
        if (!lines.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = state.audioEnabled ? 'Ожидаю распознанную речь…' : 'Распознанной речи пока нет.'; lines.push(li); }
        node('analysis-transcript').replaceChildren(...lines);
        controls(); showErrors();
      }
      async function api(path, body, options = {}) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), options.timeout || 40000);
        if (options.cancel !== false) requests.add(controller);
        try {
          const response = await fetch(path, {
            method:body === undefined ? 'GET' : 'POST',
            headers:body === undefined ? {} : {'content-type':'application/json'},
            ...(body === undefined ? {} : {body:JSON.stringify(body)}), signal:controller.signal
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) { const error = new Error(data.error || 'Ошибка HTTP ' + response.status); error.status = response.status; throw error; }
          return data;
        } finally { clearTimeout(timeout); requests.delete(controller); }
      }
      function revoke(id) {
        if (!id) return;
        void fetch('/lab/analysis/stop', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:id}),keepalive:true}).catch(() => {});
      }
      function stopCapture(reason = 'Анализ остановлен. ИИ-боты ждут нового контекста.') {
        epoch++; starting = false;
        clearTimeout(recordTimer); clearInterval(frameTimer); clearInterval(leaseTimer);
        recordTimer = frameTimer = leaseTimer = null;
        if (recorder) {
          recorder.ondataavailable = null; recorder.onstop = null; recorder.onerror = null;
          if (recorder.state !== 'inactive') { try { recorder.stop(); } catch {} }
          recorder = null;
        }
        const previousStream = stream; stream = null;
        previousStream?.getTracks().forEach(track => track.stop());
        preview.srcObject = null; preview.hidden = true;
        requests.forEach(controller => controller.abort()); requests.clear();
        const previousId = sessionId; sessionId = null; revoke(previousId);
        frameBusy = audioBusy = heartbeatBusy = false; pendingAudio = null;
        captureNotice = reason; captureStatus(); controls();
      }
      function failed(error, generation, prefix) {
        if (generation !== epoch || !visible) return;
        if (error.status === 409 || error.status === 404) {
          stopCapture('Сессия анализа завершилась. Выбери трансляцию заново.');
        }
        clientError = prefix + ': ' + error.message; showErrors();
      }
      async function base64(blob) {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
        return btoa(binary);
      }
      async function sendFrame(generation) {
        if (generation !== epoch || !sessionId || frameBusy || preview.readyState < 2 || !preview.videoWidth || !preview.videoHeight) return;
        frameBusy = true;
        try {
          const canvas = document.createElement('canvas');
          const ratio = Math.min(640 / preview.videoWidth, 360 / preview.videoHeight, 1);
          canvas.width = Math.max(1, Math.round(preview.videoWidth * ratio)); canvas.height = Math.max(1, Math.round(preview.videoHeight * ratio));
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Не удалось подготовить кадр');
          const capturedAt = performance.now();
          context.drawImage(preview, 0, 0, canvas.width, canvas.height);
          const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.7));
          if (generation !== epoch) return;
          if (!image || image.size > 300000) throw new Error('Кадр пустой или слишком большой');
          const data = await base64(image);
          if (generation !== epoch || !sessionId) return;
          const ageMs = Math.max(0, Math.round(performance.now() - capturedAt));
          if (ageMs > 15000) return;
          await api('/lab/analysis/frame', {sessionId, sequence:++frameSequence, ageMs, data});
          if (generation === epoch && clientError.startsWith('Захват кадра:')) { clientError = ''; showErrors(); }
        } catch (error) { failed(error, generation, 'Захват кадра'); }
        finally { if (generation === epoch) frameBusy = false; }
      }
      async function uploadAudio(item, generation) {
        if (generation !== epoch || !sessionId) return;
        audioBusy = true;
        try {
          if (performance.now() - item.capturedAt > 15000) { droppedAudio++; captureStatus(); return; }
          const data = await base64(item.blob);
          if (generation !== epoch || !sessionId) return;
          const ageMs = Math.max(0, Math.round(performance.now() - item.capturedAt));
          if (ageMs > 15000) { droppedAudio++; captureStatus(); return; }
          await api('/lab/analysis/audio', {sessionId,sequence:item.sequence,mimeType:item.mimeType,ageMs,data});
          if (generation === epoch && clientError.startsWith('Распознавание речи:')) { clientError = ''; showErrors(); }
        } catch (error) { failed(error, generation, 'Распознавание речи'); }
        finally {
          if (generation === epoch) {
            audioBusy = false;
            const next = pendingAudio; pendingAudio = null;
            if (next) void uploadAudio(next, generation);
          }
        }
      }
      function enqueueAudio(blob, mimeType, generation, capturedAt) {
        if (generation !== epoch || !sessionId) return;
        if (!blob.size) return;
        if (blob.size > 2 * 1024 * 1024) { droppedAudio++; clientError = 'Аудиофрагмент превышает 2 МБ и пропущен.'; captureStatus(); showErrors(); return; }
        const item = {blob,mimeType,sequence:++audioSequence,capturedAt};
        if (audioBusy) {
          if (pendingAudio) { droppedAudio++; captureStatus(); }
          pendingAudio = item;
        } else void uploadAudio(item, generation);
      }
      function recordSegment(generation, mimeType) {
        if (generation !== epoch || !stream || !sessionId) return;
        try {
          const audio = new MediaStream(stream.getAudioTracks());
          const next = new MediaRecorder(audio, {mimeType,audioBitsPerSecond:64000});
          recorder = next;
          const parts = []; let bytes = 0;
          next.ondataavailable = event => {
            if (generation !== epoch || !event.data.size) return;
            bytes += event.data.size;
            if (bytes <= 2 * 1024 * 1024) parts.push(event.data);
          };
          next.onerror = () => { if (generation === epoch) { clientError = 'Браузер не смог записать звук выбранной вкладки.'; stopCapture(); showErrors(); } };
          next.onstop = () => {
            if (generation !== epoch) return;
            const capturedAt = performance.now();
            clearTimeout(recordTimer); recorder = null;
            // A fresh recorder produces a complete playable container for every ASR request.
            recordSegment(generation, mimeType);
            if (bytes > 2 * 1024 * 1024) { droppedAudio++; captureStatus(); return; }
            enqueueAudio(new Blob(parts, {type:mimeType}), mimeType.split(';')[0], generation, capturedAt);
          };
          next.start();
          recordTimer = setTimeout(() => { if (generation === epoch && next.state !== 'inactive') next.stop(); }, 6000);
        } catch (error) { if (generation === epoch) { clientError = 'Запись звука: ' + error.message; stopCapture(); showErrors(); } }
      }
      async function lease(generation) {
        if (generation !== epoch || !sessionId || heartbeatBusy) return;
        heartbeatBusy = true;
        try { await api('/lab/analysis/heartbeat', {sessionId}, {timeout:5000}); if (generation === epoch && clientError.startsWith('Связь с анализатором:')) { clientError = ''; showErrors(); } }
        catch (error) { failed(error, generation, 'Связь с анализатором'); }
        finally { if (generation === epoch) heartbeatBusy = false; }
      }
      async function startCapture() {
        if (!supported || starting || sessionId || !capabilities?.visionReady || !visible || latestState?.active) return;
        const generation = ++epoch;
        starting = true; clientError = ''; droppedAudio = 0; frameSequence = audioSequence = 0;
        captureNotice = 'Выбери вкладку и разреши передачу её звука.'; captureStatus(); controls(); showErrors();
        let chosen = null;
        try {
          // Must happen directly in the click gesture, before any network await.
          chosen = await navigator.mediaDevices.getDisplayMedia({video:true,audio:audioOption.checked && !!capabilities.speechReady});
          if (generation !== epoch || !visible) { chosen.getTracks().forEach(track => track.stop()); return; }
          stream = chosen;
          if (!chosen.getVideoTracks().length) throw new Error('Источник не содержит видеодорожку');
          const audioTracks = chosen.getAudioTracks().filter(track => track.readyState !== 'ended');
          const mimeType = typeof MediaRecorder === 'undefined' ? null : ['audio/webm;codecs=opus','audio/ogg;codecs=opus','audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
          const withAudio = audioOption.checked && !!capabilities.speechReady && !!audioTracks.length && !!mimeType;
          if (!withAudio) audioTracks.forEach(track => track.stop());
          const created = await api('/lab/analysis/start', {audio:withAudio}, {timeout:5000,cancel:false});
          if (generation !== epoch || !visible) { revoke(created.sessionId); chosen.getTracks().forEach(track => track.stop()); return; }
          sessionId = created.sessionId;
          chosen.getTracks().filter(track => track.readyState !== 'ended').forEach(track => track.addEventListener('ended', () => { if (generation === epoch) stopCapture('Передача вкладки завершена. Для продолжения выбери её снова.'); }));
          preview.srcObject = chosen; preview.muted = true; preview.hidden = false;
          await preview.play();
          if (generation !== epoch || !visible) return;
          starting = false;
          captureNotice = withAudio ? 'Захват включён: кадр примерно раз в 5 секунд, речь фрагментами по 6 секунд.'
            : 'Захват включён только для кадров. Звук не передаётся: выбери вкладку со звуком и включи его передачу, если нужна речь.';
          captureStatus(); controls();
          frameTimer = setInterval(() => { void sendFrame(generation); }, 5000);
          leaseTimer = setInterval(() => { void lease(generation); }, 5000);
          void sendFrame(generation);
          if (withAudio) recordSegment(generation, mimeType);
        } catch (error) {
          if (generation !== epoch) { chosen?.getTracks().forEach(track => track.stop()); return; }
          const message = error.name === 'NotAllowedError' ? 'Выбор трансляции отменён или браузер не разрешил передачу.' : error.message;
          stopCapture(); clientError = message; showErrors();
        }
      }
      async function pollAnalysis() {
        if (!visible || pollBusy) return;
        pollBusy = true;
        const generation = epoch, observedSession = sessionId;
        try {
          const state = await api('/lab/analysis/state', undefined, {timeout:5000,cancel:false});
          if (!visible || generation !== epoch) return;
          pollError = ''; render(state);
          if (sessionId && observedSession === sessionId && !state.active) stopCapture('Сессия анализа завершилась. Выбери трансляцию заново.');
        } catch (error) {
          if (visible && generation === epoch) { pollError = 'Состояние анализа: ' + error.message; node('analysis-freshness').textContent = 'Нет свежего состояния'; showErrors(); }
        } finally { pollBusy = false; }
      }
      startButton.addEventListener('click', () => { void startCapture(); });
      stopButton.addEventListener('click', () => { clientError = ''; stopCapture(); showErrors(); });
      window.addEventListener('pagehide', () => { visible = false; stopCapture('Захват остановлен при закрытии страницы.'); });
      window.addEventListener('pageshow', () => { visible = true; controls(); void pollAnalysis(); });
      setInterval(() => { void pollAnalysis(); }, 2000);
      controls(); void pollAnalysis();
    })();`;
