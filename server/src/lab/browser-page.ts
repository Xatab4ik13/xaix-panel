/** Opt-in localhost fixture for exercising the real browser adapter. */
export const browserTestPage = String.raw`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Тест браузерных ботов</title><style>
body{font:16px system-ui;background:#141824;color:#eef1f8;margin:0;padding:24px}main{max-width:1000px;margin:auto}section{background:#202737;border:1px solid #3c4558;padding:20px;border-radius:12px;margin:16px 0}video{width:100%;max-height:320px;background:#000}label{display:block;margin:12px 0}input,button{font:inherit;padding:10px;border:1px solid #65738d;border-radius:5px}input{background:#101622;color:#fff}button{cursor:pointer;background:#a3b5ff;color:#141824}ul{padding:0;list-style:none;max-height:260px;overflow:auto}li{padding:8px;border-bottom:1px solid #3c4558}li span:first-child{font-weight:700;margin-right:10px}#test-error{color:#ffabac;min-height:24px}[hidden]{display:none!important}
</style></head><body><main>
<h1>Проверка браузерных ботов</h1><p>Локальная площадка: обычный вход, подтверждение тестовым кодом и общий чат. Аккаунты временные.</p>
<section><video src="/media/demo.webm" controls loop muted autoplay playsinline></video></section>
<section><h2>Вход в тестовый чат</h2>
<form id="test-login-form"><label>Логин <input id="test-login" name="username" autocomplete="username" required></label><label>Пароль <input id="test-password" name="password" type="password" autocomplete="current-password" required></label><button id="test-submit" type="submit">Войти</button></form>
<form id="test-code-form" hidden><p>Введи код подтверждения тестового сценария.</p><label>Код <input id="test-code" name="code" autocomplete="one-time-code" inputmode="numeric" required></label><button type="submit">Подтвердить код</button></form>
<form id="test-message-form" hidden><p id="test-user"></p><label>Сообщение <input id="test-message" name="message" autocomplete="off" maxlength="300" required></label><button type="submit">Отправить</button><button id="test-logout" type="button">Выйти</button></form>
<p id="test-error" role="alert"></p><h2>Общий чат площадки</h2><ul id="test-messages"></ul>
</section></main><script>
'use strict';
const el=id=>document.getElementById(id);
let user='',active=true,polling=false,version=0,lastMessages='';
async function api(path,body){
 const response=await fetch(path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
 const data=await response.json().catch(()=>({}));
 if(!response.ok){const error=new Error(data.error||'HTTP '+response.status);error.status=response.status;throw error;}return data;
}
function loggedIn(name){user=name;version++;el('test-login-form').hidden=true;el('test-code-form').hidden=true;el('test-message-form').hidden=false;el('test-user').textContent='Тестовый аккаунт: '+name;el('test-password').value='';el('test-code').value='';el('test-error').textContent='';lastMessages='';el('test-message').focus();}
function loggedOut(){user='';version++;el('test-login-form').hidden=false;el('test-code-form').hidden=true;el('test-message-form').hidden=true;lastMessages='';}
function render(messages){const key=JSON.stringify(messages);if(key===lastMessages)return;lastMessages=key;const list=el('test-messages'),rows=new Map(Array.from(list.children).map(row=>[row.dataset.id,row])),ids=new Set();for(const message of messages){const id=String(message.id);ids.add(id);let row=rows.get(id);if(!row){row=document.createElement('li');row.dataset.id=id;row.append(document.createElement('span'),document.createElement('span'));list.append(row);}row.dataset.own=String(message.user.toLowerCase()===user.toLowerCase());if(row.children[0].textContent!==message.user)row.children[0].textContent=message.user;if(row.children[1].textContent!==message.text)row.children[1].textContent=message.text;}for(const [id,row]of rows)if(!ids.has(id))row.remove();}
async function poll(){if(!active||polling)return;polling=true;const generation=version;try{const messages=await api('/api/chat');if(!active||generation!==version)return;render(messages);if(user){try{await api('/test/api/health');}catch(error){if(active&&generation===version&&error.status===401){loggedOut();el('test-error').textContent='Сессия завершилась. Войди снова.';}}}}catch(error){if(active)el('test-error').textContent=error.message;}finally{polling=false;}}
el('test-login-form').addEventListener('submit',async event=>{event.preventDefault();const generation=++version;el('test-submit').disabled=true;el('test-error').textContent='';try{const result=await api('/test/api/login',{username:el('test-login').value,password:el('test-password').value});if(!active||generation!==version)return;if(result.challenge){el('test-login-form').hidden=true;el('test-code-form').hidden=false;el('test-code').focus();}else loggedIn(result.user);}catch(error){if(active)el('test-error').textContent=error.message;}finally{el('test-submit').disabled=false;}});
el('test-code-form').addEventListener('submit',async event=>{event.preventDefault();el('test-error').textContent='';try{const result=await api('/test/api/code',{code:el('test-code').value});if(active)loggedIn(result.user);}catch(error){if(active)el('test-error').textContent=error.message;}});
el('test-message-form').addEventListener('submit',async event=>{event.preventDefault();el('test-error').textContent='';try{await api('/test/api/chat',{text:el('test-message').value});el('test-message').value='';await poll();}catch(error){if(error.status===401)loggedOut();el('test-error').textContent=error.message;}});
el('test-logout').addEventListener('click',async()=>{try{await api('/test/api/logout',{});loggedOut();}catch(error){el('test-error').textContent=error.message;}});
window.addEventListener('pagehide',()=>{active=false;version++;if(user)void fetch('/test/api/logout',{method:'POST',headers:{'content-type':'application/json'},body:'{}',keepalive:true}).catch(()=>{});});
window.addEventListener('pageshow',()=>{active=true;});
setInterval(()=>void poll(),300);void poll();
</script></body></html>`;
