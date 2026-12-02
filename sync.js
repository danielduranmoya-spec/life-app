/* Life · sincronización entre dispositivos (Firebase Auth + Firestore por REST, sin SDK).
 *
 * - Cuenta: correo + contraseña de Firebase. La contraseña nunca se guarda; solo el refresh token.
 * - Datos: un documento life/{uid} con el JSON completo de 'lifedash.v1'.
 * - Mezcla a tres bandas por elemento (por id), con la última versión sincronizada como base:
 *   lo que cambias en un dispositivo no pisa lo que cambiaste en otro, y los borrados se respetan.
 * - Se sincroniza al abrir, 1,5 s después de cada cambio, al volver a la app y cada 30 s.
 */
(function () {
  'use strict';
  var KEY = 'lifedash.v1', AUTH = 'lifedash.auth', BASE = 'lifedash.sync.base', DUENO = 'lifedash.owner';
  var CFG = window.LIFE_SYNC || {};
  var configurado = !!(CFG.apiKey && CFG.projectId);
  var U = CFG.urls || {}; // solo para pruebas locales
  var AUTH_URL = U.auth || 'https://identitytoolkit.googleapis.com', TOKEN_URL = U.token || 'https://securetoken.googleapis.com', FS_URL = U.firestore || 'https://firestore.googleapis.com';
  var store = window.localStorage;
  var setItemOrig = Storage.prototype.setItem;

  // ───────── Mezcla ─────────
  function estable(v) {
    if (Array.isArray(v)) return '[' + v.map(estable).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + estable(v[k]); }).join(',') + '}';
    return JSON.stringify(v);
  }
  var igual = function (a, b) { return estable(a) === estable(b); };
  var esLista = function (v) { return Array.isArray(v) && v.every(function (x) { return x && typeof x === 'object' && 'id' in x; }); };
  var porId = function (l) { var m = new Map(); (l || []).forEach(function (x) { m.set(String(x.id), x); }); return m; };

  function mezclarLista(base, local, remoto) {
    var B = porId(base), L = porId(local), R = porId(remoto), out = [], vistos = new Set();
    function decidir(id) {
      var b = B.get(id), l = L.get(id), r = R.get(id);
      if (l && r) return igual(r, b) ? l : igual(l, b) ? r : l;  // los dos cambiaron: gana este dispositivo
      if (l && !r) return b === undefined ? l : (igual(l, b) ? null : l); // borrado en el otro lado
      if (r && !l) return b === undefined ? r : (igual(r, b) ? null : r); // borrado aquí
      return null;
    }
    (local || []).concat(remoto || []).forEach(function (x) {
      var id = String(x.id); if (vistos.has(id)) return; vistos.add(id);
      var v = decidir(id); if (v) out.push(v);
    });
    return out;
  }

  function mezclar(base, local, remoto) {
    if (!remoto) return local;
    if (!local) return remoto;
    base = base || {};
    var out = {}, claves = new Set(Object.keys(local).concat(Object.keys(remoto)));
    claves.forEach(function (k) {
      var b = base[k], l = local[k], r = remoto[k];
      if (esLista(l || []) && esLista(r || []) && (Array.isArray(l) || Array.isArray(r))) out[k] = mezclarLista(esLista(b || []) ? b : [], l, r);
      else out[k] = igual(l, b) ? r : l;
      if (out[k] === undefined) delete out[k];
    });
    return out;
  }
  window.__lifeMezclar = mezclar; // para pruebas

  // ───────── Utilidades ─────────
  var leer = function (k) { try { return JSON.parse(store.getItem(k)); } catch (e) { return null; } };
  var escribir = function (k, v) { setItemOrig.call(store, k, JSON.stringify(v)); };
  var auth = leer(AUTH);
  // De quién son los datos guardados en este dispositivo (los dispositivos ya conectados son de su cuenta actual).
  if (auth && !store.getItem(DUENO)) setItemOrig.call(store, DUENO, auth.uid);

  // Otra cuenta entra en este dispositivo: sus datos no se mezclan con los del anterior.
  // Los del anterior se guardan aparte (siguen en su cuenta en la nube) y se cargan los de la nueva.
  function cambiarDueno(uid) {
    var antes = store.getItem(DUENO);
    if (antes === uid) return;
    if (antes) {
      var actual = store.getItem(KEY);
      if (actual) setItemOrig.call(store, KEY + '@' + antes, actual);
    }
    var suyo = store.getItem(KEY + '@' + uid);
    if (suyo) { setItemOrig.call(store, KEY, suyo); store.removeItem(KEY + '@' + uid); }
    else if (antes) store.removeItem(KEY); // la app empieza en limpio y la nube rellena el resto
    setItemOrig.call(store, DUENO, uid);
    window.dispatchEvent(new Event('lifedash-sync'));
  }
  var idToken = null, caduca = 0;

  function errorTexto(codigo) {
    var c = String(codigo || '');
    if (/EMAIL_NOT_FOUND|INVALID_PASSWORD|INVALID_LOGIN_CREDENTIALS/.test(c)) return 'Correo o contraseña incorrectos';
    if (/EMAIL_EXISTS/.test(c)) return 'Ese correo ya tiene cuenta: pulsa Entrar';
    if (/WEAK_PASSWORD/.test(c)) return 'La contraseña debe tener al menos 6 caracteres';
    if (/INVALID_EMAIL/.test(c)) return 'El correo no es válido';
    if (/TOO_MANY_ATTEMPTS/.test(c)) return 'Demasiados intentos; espera unos minutos';
    if (/ADMIN_ONLY_OPERATION/.test(c)) return 'Los registros están cerrados: pide a quien administra Life que te dé de alta y luego pulsa Entrar';
    if (/OPERATION_NOT_ALLOWED|CONFIGURATION_NOT_FOUND/.test(c)) return 'Activa Correo/contraseña en Firebase Authentication';
    if (/PERMISSION_DENIED/.test(c)) return 'Firestore rechazó el acceso: revisa las reglas';
    if (/Failed to fetch|NetworkError|Load failed/i.test(c)) return 'Sin conexión';
    return c || 'Error desconocido';
  }

  async function postJSON(url, body, form) {
    var r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form ? new URLSearchParams(body).toString() : JSON.stringify(body)
    });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
    return j;
  }

  // ───────── Cuenta ─────────
  async function entrar(email, password, crear) {
    var j = await postJSON(AUTH_URL + '/v1/accounts:' + (crear ? 'signUp' : 'signInWithPassword') + '?key=' + CFG.apiKey,
      { email: email, password: password, returnSecureToken: true });
    auth = { uid: j.localId, email: j.email, refresh: j.refreshToken };
    escribir(AUTH, auth);
    cambiarDueno(auth.uid);
    store.removeItem(BASE); // primera sincronización de esta cuenta en este dispositivo: se une todo
    idToken = j.idToken; caduca = Date.now() + (Number(j.expiresIn) - 120) * 1000;
  }
  function salir() { auth = null; idToken = null; store.removeItem(AUTH); store.removeItem(BASE); }

  async function token() {
    if (idToken && Date.now() < caduca) return idToken;
    var j = await postJSON(TOKEN_URL + '/v1/token?key=' + CFG.apiKey,
      { grant_type: 'refresh_token', refresh_token: auth.refresh }, true);
    idToken = j.id_token; caduca = Date.now() + (Number(j.expires_in) - 120) * 1000;
    if (j.refresh_token !== auth.refresh) { auth.refresh = j.refresh_token; escribir(AUTH, auth); }
    return idToken;
  }

  // ───────── Firestore ─────────
  var docUrl = function () { return FS_URL + '/v1/projects/' + CFG.projectId + '/databases/(default)/documents/life/' + auth.uid; };

  async function bajar() {
    var r = await fetch(docUrl(), { headers: { Authorization: 'Bearer ' + await token() }, cache: 'no-store' });
    if (r.status === 404) return { datos: null, version: null };
    var j = await r.json();
    if (!r.ok) throw new Error((j.error && (j.error.status || j.error.message)) || ('HTTP ' + r.status));
    var s = j.fields && j.fields.json && j.fields.json.stringValue;
    return { datos: s ? JSON.parse(s) : null, version: j.updateTime };
  }

  async function subir(datos, version) {
    var pre = version ? 'currentDocument.updateTime=' + encodeURIComponent(version) : 'currentDocument.exists=false';
    var r = await fetch(docUrl() + '?' + pre, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(datos) }, actualizado: { timestampValue: new Date().toISOString() } } })
    });
    if (r.status === 409 || r.status === 400 || r.status === 412) {
      var e = await r.json().catch(function () { return {}; });
      if (r.status !== 400 || /FAILED_PRECONDITION|ABORTED/.test(JSON.stringify(e))) return false; // otro dispositivo escribió antes
      throw new Error((e.error && e.error.message) || 'HTTP 400');
    }
    if (!r.ok) { var j = await r.json().catch(function () { return {}; }); throw new Error((j.error && (j.error.status || j.error.message)) || ('HTTP ' + r.status)); }
    return true;
  }

  // ───────── Ciclo de sincronización ─────────
  var estado = 'off', detalle = '', enCurso = false, repetir = false, ultima = 0;

  function aplicarLocal(datos) {
    escribir(KEY, datos);
    window.dispatchEvent(new Event('lifedash-sync'));
  }

  async function sincronizar() {
    if (!configurado || !auth) return pintar();
    if (enCurso) { repetir = true; return; }
    enCurso = true; estado = 'sync'; pintar();
    try {
      for (var intento = 0; intento < 4; intento++) {
        var local = leer(KEY), base = leer(BASE), rem = await bajar();
        var remoto = rem.datos, final;
        if (local && local.sample) final = remoto;               // datos de ejemplo: nunca se suben
        else final = mezclar(base, local, remoto);
        if (!final) break;
        if (!remoto || !igual(final, remoto)) {
          if (!(await subir(final, rem.version))) continue;      // conflicto: se vuelve a bajar y mezclar
        }
        escribir(BASE, final);
        if (!igual(final, local)) aplicarLocal(final);
        break;
      }
      estado = 'ok'; detalle = ''; ultima = Date.now();
    } catch (e) {
      estado = 'error'; detalle = errorTexto(e.message);
      if (/INVALID_REFRESH_TOKEN|TOKEN_EXPIRED|USER_NOT_FOUND|USER_DISABLED/.test(e.message)) { salir(); detalle = 'La sesión caducó: vuelve a entrar'; }
    } finally {
      enCurso = false; pintar();
      if (repetir) { repetir = false; setTimeout(sincronizar, 300); }
    }
  }

  var temporizador = null;
  function programar(ms) { clearTimeout(temporizador); temporizador = setTimeout(sincronizar, ms); if (auth && estado !== 'error') { estado = 'pend'; pintar(); } }

  // Cada vez que la app (o Gmail en el PC) guarda datos, se programa una subida.
  Storage.prototype.setItem = function (k, v) {
    setItemOrig.call(this, k, v);
    if (this === store && k === KEY && auth) programar(1500);
  };

  // ───────── Interfaz: botón con nube + panel ─────────
  var css = '' +
    '#lsync{position:fixed;right:14px;bottom:calc(84px + env(safe-area-inset-bottom));z-index:2147483000;font-family:"Space Grotesk",system-ui,-apple-system,sans-serif;color:#0B2150}' +
    '#lsync .lsb{width:38px;height:38px;border-radius:50%;border:1px solid rgba(11,33,80,.14);background:rgba(255,255,255,.92);box-shadow:0 4px 14px rgba(11,33,80,.12);display:grid;place-items:center;cursor:pointer;position:relative;padding:0;color:#0B2150}' +
    '#lsync .lsb svg{width:19px;height:19px}' +
    '#lsync .lsd{position:absolute;right:3px;top:3px;width:9px;height:9px;border-radius:50%;border:2px solid #fff;background:#B8C2D6}' +
    '#lsync[data-e=ok] .lsd{background:#1D63FF}#lsync[data-e=pend] .lsd,#lsync[data-e=sync] .lsd{background:#FFCE32}#lsync[data-e=error] .lsd{background:#E5484D}' +
    '#lsync[data-e=sync] .lsb svg{animation:lsp 1s ease-in-out infinite alternate}@keyframes lsp{to{opacity:.35}}' +
    '#lsync .lsp{position:absolute;right:0;bottom:48px;width:min(300px,calc(100vw - 28px));background:#fff;border:1px solid rgba(11,33,80,.12);border-radius:18px;box-shadow:0 18px 40px rgba(11,33,80,.18);padding:16px;display:none}' +
    '#lsync.abierto .lsp{display:block}' +
    '#lsync h4{margin:0 0 4px;font-size:15px;font-weight:600}#lsync p{margin:0 0 12px;font-size:12.5px;line-height:1.45;color:#4A5A7A}' +
    '#lsync input{width:100%;box-sizing:border-box;margin:0 0 8px;padding:10px 12px;border-radius:12px;border:1px solid rgba(11,33,80,.18);font:inherit;font-size:14px;color:#0B2150;background:#fff;outline:none}' +
    '#lsync input:focus{border-color:#1D63FF;box-shadow:0 0 0 3px rgba(29,99,255,.15)}' +
    '#lsync .lsr{display:flex;gap:8px;margin-top:4px}' +
    '#lsync button.lsx{flex:1;padding:9px 12px;border-radius:999px;border:1px solid rgba(11,33,80,.16);background:#fff;color:#0B2150;font:inherit;font-size:13px;font-weight:600;cursor:pointer}' +
    '#lsync button.lsx.pri{background:#1D63FF;border-color:#1D63FF;color:#fff}' +
    '#lsync button.lsx:disabled{opacity:.5;cursor:default}' +
    '#lsync .lse{color:#C52F35;font-size:12.5px;margin:0 0 10px;min-height:0}';
  var NUBE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18.5h10.5a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.5 9.2 4.7 4.7 0 0 0 7 18.5Z"/></svg>';
  var raiz = null, mensaje = '';

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function hace(ms) { var s = Math.round(ms / 1000); return s < 60 ? 'hace unos segundos' : s < 3600 ? 'hace ' + Math.round(s / 60) + ' min' : 'hace ' + Math.round(s / 3600) + ' h'; }

  function montar() {
    if (window.__lifeMenu) return;
    if (raiz && document.body && document.body.contains(raiz)) return;
    if (!document.body || !document.querySelector('[data-dc-root],#root,body > div')) return;
    if (!document.getElementById('lsync-css')) { var st = document.createElement('style'); st.id = 'lsync-css'; st.textContent = css; document.head.appendChild(st); }
    raiz = document.createElement('div'); raiz.id = 'lsync';
    raiz.addEventListener('click', alClic);
    raiz.addEventListener('submit', function (e) { e.preventDefault(); });
    document.body.appendChild(raiz);
    pintar();
  }

  function pintar() {
    try { window.dispatchEvent(new Event('lifesync')); } catch (e) {}
    if (window.__lifeMenu) { if (raiz) { raiz.remove(); raiz = null; } return; }
    if (!raiz) return;
    var e = !configurado ? 'off' : !auth ? 'off' : estado;
    raiz.setAttribute('data-e', e);
    var titulo = !configurado ? 'Sincronización sin configurar' : !auth ? 'Sincroniza tus dispositivos'
      : e === 'error' ? 'No se pudo sincronizar' : e === 'ok' ? 'Sincronizado' : 'Sincronizando…';
    var abierto = raiz.classList.contains('abierto');
    var html = '<button class="lsb" type="button" data-a="toggle" title="' + esc(titulo) + '" aria-label="' + esc(titulo) + '">' + NUBE + '<span class="lsd"></span></button><div class="lsp">';
    if (!configurado) {
      html += '<h4>Sincronización</h4><p>Falta pegar la configuración de Firebase en <b>sync-config.js</b>.</p>';
    } else if (!auth) {
      html += '<h4>Sincroniza tus dispositivos</h4><p>Usa la misma cuenta en el PC y en el iPhone.</p>' +
        (mensaje ? '<div class="lse">' + esc(mensaje) + '</div>' : '') +
        '<form><input name="e" type="email" autocomplete="username" placeholder="Correo" required>' +
        '<input name="p" type="password" autocomplete="current-password" placeholder="Contraseña (mín. 6)" required>' +
        '<div class="lsr"><button class="lsx" type="button" data-a="crear">Crear cuenta</button><button class="lsx pri" type="button" data-a="entrar">Entrar</button></div></form>';
    } else {
      html += '<h4>' + esc(titulo) + '</h4><p>' + esc(auth.email) + (ultima && e === 'ok' ? ' · ' + hace(Date.now() - ultima) : '') + '</p>' +
        (e === 'error' ? '<div class="lse">' + esc(detalle) + '</div>' : '') +
        '<div class="lsr"><button class="lsx" type="button" data-a="salir">Cerrar sesión</button><button class="lsx pri" type="button" data-a="ya"' + (e === 'sync' ? ' disabled' : '') + '>Sincronizar</button></div>';
    }
    html += '</div>';
    // No repintar el formulario mientras se escribe en él
    if (abierto && !auth && configurado && raiz.querySelector('form') && !mensaje && raiz.getAttribute('data-f') === '1') return;
    raiz.innerHTML = html;
    raiz.setAttribute('data-f', abierto && !auth ? '1' : '0');
  }

  async function alClic(ev) {
    var b = ev.target.closest('[data-a]'); if (!b) return;
    var a = b.getAttribute('data-a');
    if (a === 'toggle') { raiz.classList.toggle('abierto'); raiz.setAttribute('data-f', '0'); pintar(); return; }
    if (a === 'entrar' || a === 'crear') {
      var f = raiz.querySelector('form'), email = f.e.value.trim(), pass = f.p.value;
      if (!email || !pass) { mensaje = 'Escribe correo y contraseña'; raiz.setAttribute('data-f', '0'); pintar(); return; }
      b.disabled = true; b.textContent = '…';
      try { await entrar(email, pass, a === 'crear'); mensaje = ''; raiz.setAttribute('data-f', '0'); await sincronizar(); }
      catch (e) { mensaje = errorTexto(e.message); raiz.setAttribute('data-f', '0'); pintar(); }
      return;
    }
    if (a === 'salir') { salir(); estado = 'off'; raiz.setAttribute('data-f', '0'); pintar(); return; }
    if (a === 'ya') sincronizar();
  }


  // ───────── API para el menú de usuario de la app ─────────
  async function cambiarPassword(nueva) {
    if (!auth) throw new Error('Sin sesión');
    var j = await postJSON(AUTH_URL + '/v1/accounts:update?key=' + CFG.apiKey, { idToken: await token(), password: nueva, returnSecureToken: true });
    idToken = j.idToken; caduca = Date.now() + (Number(j.expiresIn || 3600) - 120) * 1000;
    if (j.refreshToken) { auth.refresh = j.refreshToken; escribir(AUTH, auth); }
  }
  async function restablecer(email) {
    if (!email) throw new Error(errorTexto('INVALID_EMAIL'));
    await postJSON(AUTH_URL + '/v1/accounts:sendOobCode?key=' + CFG.apiKey, { requestType: 'PASSWORD_RESET', email: email });
  }
  function conTexto(fn) { return async function () { try { return await fn.apply(null, arguments); } catch (e) { throw new Error(errorTexto(e.message)); } }; }
  window.LifeSync = {
    estado: function () { return { configurado: configurado, email: auth ? auth.email : '', estado: !auth ? 'off' : estado, detalle: detalle, ultima: ultima }; },
    entrar: conTexto(async function (email, pass, crear) { await entrar(email, pass, crear); await sincronizar(); }),
    salir: function () { salir(); estado = 'off'; pintar(); },
    sincronizar: function () { return sincronizar(); },
    token: function () { return auth ? token() : Promise.reject(new Error('Sin sesión')); },
    cambiarPassword: conTexto(cambiarPassword),
    restablecer: conTexto(restablecer)
  };

  // ───────── Arranque ─────────
  setInterval(montar, 1000);
  document.addEventListener('click', function (e) { if (raiz && raiz.classList.contains('abierto') && !raiz.contains(e.target)) { raiz.classList.remove('abierto'); raiz.setAttribute('data-f', '0'); } }, true);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') programar(200); });
  window.addEventListener('focus', function () { programar(200); });
  window.addEventListener('online', function () { programar(200); });
  setInterval(function () { if (document.visibilityState === 'visible') sincronizar(); }, 30000);
  setTimeout(sincronizar, 2500);
})();
