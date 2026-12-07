'use strict';
const $ = s => document.querySelector(s);
let me = null, services = [], cfg = { googleMapsKey: '' };
let lang = localStorage.getItem('cc_lang') === 'mr' ? 'mr' : 'en';
let pos = null;            // customer's GPS position (only kept in this browser tab)
let providers = [];        // last search result
let view = 'list';
let ws = null, wsRetry = 0, chatWith = null, unread = 0, typingTimer = null;

/* ---------------------------------------------------------------- helpers */
const t = k => (I18N[lang][k] ?? I18N.en[k] ?? k);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toast = s => { const e = $('#toast'); e.textContent = s; e.style.display = 'block'; clearTimeout(toast.h); toast.h = setTimeout(() => (e.style.display = 'none'), 3200); };
const fmtDate = d => { try { return new Date(d).toLocaleDateString(lang === 'mr' ? 'mr-IN' : 'en-IN', { day: 'numeric', month: 'short', year: 'numeric' }); } catch (e) { return d || ''; } };
const fmtTime = d => { try { return new Date(String(d).replace(' ', 'T') + 'Z').toLocaleTimeString(lang === 'mr' ? 'mr-IN' : 'en-IN', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };
const digits = p => String(p || '').replace(/\D/g, '');
const waLink = (phone, text) => `https://wa.me/${digits(phone)}?text=${encodeURIComponent(text || '')}`;
const same = (a, b) => digits(a).slice(-10) === digits(b).slice(-10);

async function api(url, opt = {}) {
  const isForm = opt.body instanceof FormData;
  const r = await fetch(url, { ...opt, headers: { 'x-lang': lang, ...(isForm ? {} : { 'Content-Type': 'application/json' }), ...(opt.headers || {}) } });
  let d = {}; try { d = await r.json(); } catch (e) { /* non-JSON */ }
  if (!r.ok) throw Error(d.error || t('offline'));
  return d;
}
const post = (url, body = {}) => api(url, { method: 'POST', body: JSON.stringify(body) });
const fail = e => toast(e.message || String(e));

function translate() {
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-i]').forEach(e => (e.innerHTML = t(e.dataset.i)));
  document.querySelectorAll('[data-ph]').forEach(e => (e.placeholder = t(e.dataset.ph)));
  $('#lang').textContent = lang === 'en' ? 'मराठी' : 'English';
  $('#account').textContent = me ? me.name.split(' ')[0] + ' · ' + t('account') : t('login');
  $('#inbox').classList.toggle('hide', !me);
  $('#count').textContent = providers.length + ' ' + t('providers');
}
function showModal(html, wide) {
  $('#inside').innerHTML = html;
  $('.dialog').classList.toggle('wide', !!wide);
  $('#modal').classList.remove('hide');
}
function closeModal() { $('#modal').classList.add('hide'); chatWith = null; }
function setUnread(n) { unread = Math.max(0, n); const b = $('#unread'); b.textContent = unread; b.classList.toggle('hide', !unread); }

/* ---------------------------------------------------------------- init */
async function init() {
  [services, cfg] = await Promise.all([api('/api/services'), api('/api/config')]);
  me = (await api('/api/me')).user;
  translate(); renderChips();
  $('#close').onclick = closeModal;
  $('#modal').onclick = e => { if (e.target.id === 'modal') closeModal(); };
  $('#account').onclick = () => (me ? accountModal() : authModal());
  $('#inbox').onclick = inboxModal;
  $('#lang').onclick = () => { lang = lang === 'en' ? 'mr' : 'en'; localStorage.setItem('cc_lang', lang); translate(); renderChips(); renderProviders(); locNote(); };
  $('#search').onclick = search;
  ['q', 'city', 'village'].forEach(id => ($('#' + id).onkeydown = e => { if (e.key === 'Enter') search(); }));
  $('#near').onclick = nearMe;
  $('#radius').onchange = $('#sort').onchange = search;
  $('#vList').onclick = () => setView('list');
  $('#vMap').onclick = () => setView('map');
  $('#adminOpen').onclick = adminLogin;
  document.querySelectorAll('.planAction').forEach(b => (b.onclick = () => planAction(b.dataset.plan)));
  document.addEventListener('click', onAction);
  if (me) { connectWs(); premiumNotice(); }
  await search();
}

/* ---------------------------------------------------------------- GPS */
function getPos() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(Error(t('locFail')));
    if (!window.isSecureContext) return reject(Error(t('locHttps')));
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
      e => reject(Error(e.code === 1 ? t('locDenied') : t('locFail'))),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });
}
function locNote() { $('#locNote').textContent = pos ? t('locOn') : ''; }
async function nearMe() {
  const b = $('#near'); b.disabled = true; $('#locNote').textContent = t('locating');
  try { pos = await getPos(); $('#sort').value = 'distance'; locNote(); await search(); }
  catch (e) { pos = null; locNote(); toast(e.message); }
  finally { b.disabled = false; }
}

/* ---------------------------------------------------------------- search + list */
function renderChips() {
  const list = ['Plumber', 'Electrician', 'AC Repair', 'Washing Machine Repair', 'Camera Man / Photographer', 'Carpenter', 'Mobile Repair', 'CCTV Installation'];
  $('#chips').innerHTML = list.map(s => `<button class="chip" data-act="chip" data-name="${esc(s)}">${esc(s)}</button>`).join('');
}
async function search() {
  const p = new URLSearchParams({ q: $('#q').value, city: $('#city').value, village: $('#village').value, sort: $('#sort').value });
  if (pos) { p.set('lat', pos.lat); p.set('lng', pos.lng); p.set('radius', $('#radius').value); }
  try { providers = await api('/api/providers?' + p); renderProviders(); } catch (e) { fail(e); }
}
function renderProviders() {
  $('#count').textContent = providers.length + ' ' + t('providers');
  $('#providers').innerHTML = providers.length ? providers.map(card).join('') : `<div class="empty">${t('noResults')}</div>`;
  if (view === 'map') showMap();
}
function stars(u) { return `⭐ ${u.rating || 'New'} (${u.reviewCount || 0})`; }
function card(u) {
  const photo = u.photo ? `<img class="avatar" alt="" src="${esc(u.photo)}">` : `<div class="avatar">${esc((u.name || '?')[0].toUpperCase())}</div>`;
  const loc = [u.village, u.city].filter(Boolean).join(', ');
  const dist = u.distanceKm != null ? ` · <b>${u.distanceKm} ${t('away')}</b>` : '';
  const strip = u.galleryCount ? `<div class="gstrip" data-act="profile" data-id="${u.id}" title="${t('galWork')}">${u.galleryPreview.map((x, i) => `<img loading="lazy" alt="" src="${esc(x)}">${i === 2 && u.galleryCount > 3 ? `<span class="more">+${u.galleryCount - 3}</span>` : ''}`).join('')}</div>` : '';
  return `<article class="provider">${strip}<div class="phead">${photo}<div><h3>${esc(u.name)} ${u.plan === 'premium' ? `<span class="premiumTag">${t('premium')}</span>` : ''}</h3>
  <div class="service">${esc(u.service)} ${u.verified ? `<span class="verified">✓ ${t('verified')}</span>` : ''}</div></div></div>
  <p class="desc">${esc(u.description || t('descFallback'))}</p>
  <div class="meta">📍 ${esc(loc || '—')}${dist} · ${stars(u)}${u.galleryCount ? ` · 📷 ${u.galleryCount}` : ''}${u.phoneVerified ? ` · <span class="verified">📱 ${t('phoneVerified')}</span>` : ''}</div>
  <div class="rate">₹${Number(u.rate || 0).toLocaleString('en-IN')} <small>${u.rate ? t('rate') : t('rateAsk')}</small></div>
  <div class="actions">${u.phone ? `<a href="tel:${esc(u.phone)}">${t('call')}</a><a class="wa" target="_blank" rel="noopener" href="${esc(waLink(u.phone, `Hello ${u.name}, I found you on Community Connect (${u.service}).`))}">${t('whatsapp')}</a>` : ''}
  <button class="msg" data-act="chat" data-id="${u.id}" data-name="${esc(u.name)}">${t('message')}</button></div>
  <div class="actions"><button data-act="book" data-id="${u.id}" data-name="${esc(u.name)}">${t('book')}</button><button data-act="profile" data-id="${u.id}">${t('viewProfile')}</button><button data-act="fav" data-id="${u.id}">♡</button></div></article>`;
}

/* ---------------------------------------------------------------- map (Google Maps if a key is set, otherwise OpenStreetMap) */
const MapView = { kind: null, map: null, layer: [], ready: null };
function loadGoogle() {
  return new Promise((resolve, reject) => {
    if (window.google && google.maps) return resolve();
    window.__ccGmap = resolve;
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(cfg.googleMapsKey)}&callback=__ccGmap&language=${lang}&loading=async`;
    s.async = true; s.onerror = reject; document.head.appendChild(s);
    setTimeout(() => reject(Error('timeout')), 15000);
  });
}
async function ensureMap(forceOsm) {
  if (MapView.map) return;
  const center = pos || { lat: 19.7515, lng: 75.7139 }; // Maharashtra
  if (cfg.googleMapsKey && !forceOsm) {
    try {
      await loadGoogle();
      MapView.kind = 'google';
      // A wrong / restricted API key still loads the script but draws an error; switch to OpenStreetMap when Google reports it.
      window.gm_authFailure = () => { MapView.map = null; MapView.kind = null; MapView.layer = []; $('#map').innerHTML = ''; ensureMap(true).then(showMap).catch(e => toast(e.message)); };
      MapView.map = new google.maps.Map($('#map'), { center, zoom: pos ? 12 : 7, mapTypeControl: false, streetViewControl: false });
      return;
    } catch (e) { /* fall back to OpenStreetMap below */ }
  }
  if (!window.L) await new Promise(ok => { const x = document.createElement('script'); x.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'; x.onload = x.onerror = ok; document.head.appendChild(x); });
  if (!window.L) throw Error(t('mapFail'));
  MapView.kind = 'osm';
  MapView.map = L.map('map').setView([center.lat, center.lng], pos ? 12 : 7);
  if (cfg.mapTilerKey) L.tileLayer('https://api.maptiler.com/maps/streets-v2/256/{z}/{x}/{y}.png?key=' + encodeURIComponent(cfg.mapTilerKey), { maxZoom: 20, attribution: '© MapTiler © OpenStreetMap contributors' }).addTo(MapView.map);
  else L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, referrerPolicy: 'origin', attribution: '© OpenStreetMap contributors' }).addTo(MapView.map);
}
function popupHtml(u) {
  return `<b>${esc(u.name)}</b><br>${esc(u.service)}${u.distanceKm != null ? ` · ${u.distanceKm} ${t('away')}` : ''}<br>${stars(u)}<br><a href="#" data-act="profile" data-id="${u.id}">${t('viewProfile')}</a>`;
}
async function showMap() {
  try { await ensureMap(); } catch (e) { return toast(e.message); }
  const pts = providers.filter(u => u.lat != null && u.lng != null);
  MapView.layer.forEach(m => (MapView.kind === 'google' ? m.setMap(null) : m.remove()));
  MapView.layer = [];
  const bounds = [];
  if (MapView.kind === 'google') {
    const gb = new google.maps.LatLngBounds(), info = new google.maps.InfoWindow();
    pts.forEach(u => {
      const m = new google.maps.Marker({ position: { lat: u.lat, lng: u.lng }, map: MapView.map, title: u.name, label: u.plan === 'premium' ? '★' : undefined });
      m.addListener('click', () => { info.setContent(`<div class="gpop">${popupHtml(u)}</div>`); info.open(MapView.map, m); });
      MapView.layer.push(m); gb.extend(m.getPosition());
    });
    if (pos) { MapView.layer.push(new google.maps.Marker({ position: pos, map: MapView.map, title: t('you'), icon: { path: google.maps.SymbolPath.CIRCLE, scale: 8, fillColor: '#2563eb', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 } })); gb.extend(pos); }
    google.maps.event.trigger(MapView.map, 'resize');
    if (pts.length || pos) MapView.map.fitBounds(gb, 60); if (pts.length === 1 && !pos) MapView.map.setZoom(14);
  } else {
    MapView.map.invalidateSize();
    pts.forEach(u => {
      const m = L.marker([u.lat, u.lng], { icon: L.divIcon({ className: 'pin' + (u.plan === 'premium' ? ' prem' : ''), html: '<span>' + (u.plan === 'premium' ? '★' : '●') + '</span>', iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(MapView.map).bindPopup(popupHtml(u));
      MapView.layer.push(m); bounds.push([u.lat, u.lng]);
    });
    if (pos) { MapView.layer.push(L.circleMarker([pos.lat, pos.lng], { radius: 8, color: '#fff', weight: 2, fillColor: '#2563eb', fillOpacity: 1 }).addTo(MapView.map)); bounds.push([pos.lat, pos.lng]); }
    if (bounds.length) MapView.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
  }
  if (providers.length && !pts.length) toast(t('mapNoGps'));
}
function setView(v) {
  view = v;
  $('#vList').classList.toggle('active', v === 'list'); $('#vMap').classList.toggle('active', v === 'map');
  $('#mapWrap').classList.toggle('hide', v !== 'map');
  if (v === 'map') showMap();
}

/* ---------------------------------------------------------------- click delegation */
const actions = {
  chip: (id, name) => { $('#q').value = name; search(); },
  chat: (id, name) => chat(id, name),
  book: (id, name) => booking(id, name),
  fav: id => favorite(id),
  profile: id => profileModal(id),
  review: (id, name) => review(id, name),
  bk: (id, name, b) => bookingStatus(id, b.dataset.status),
  openchat: (id, name) => chat(id, name),
  lb: id => lightbox(id)
};
function onAction(e) {
  const b = e.target.closest('[data-act]'); if (!b || !actions[b.dataset.act]) return;
  e.preventDefault();
  actions[b.dataset.act](Number(b.dataset.id), b.dataset.name, b);
}

/* ---------------------------------------------------------------- forms */
const field = (n, l, type = 'text', req = false, extra = '') => `<label class="field">${l}<input name="${n}" type="${type}" ${req ? 'required' : ''} ${n === 'password' ? 'minlength="8" autocomplete="current-password"' : ''} ${extra}></label>`;
const textField = (n, l) => `<label class="field">${l}<textarea name="${n}" maxlength="600"></textarea></label>`;
const selectField = (n, l, arr, val) => `<label class="field">${l}<select name="${n}">${arr.map(x => `<option ${x === val ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></label>`;

// Mobile OTP widget. Returns { isVerified() }.
function otpWidget(form, initialPhone) {
  const phone = form.querySelector('[name=phone]'), box = form.querySelector('.otpbox');
  let verifiedFor = initialPhone ? digits(initialPhone).slice(-10) : null, cooldown = 0, timer = null;
  const status = form.querySelector('.otpstatus'), send = form.querySelector('.otpsend'), code = form.querySelector('[name=otp]'), verify = form.querySelector('.otpverify');
  const ok = () => verifiedFor && digits(phone.value).slice(-10) === verifiedFor;
  const refresh = () => {
    const v = ok();
    box.classList.toggle('hide', v || digits(phone.value).length < 10);
    status.textContent = v ? t('otpVerified') : ''; status.className = 'otpstatus' + (v ? ' good' : '');
  };
  phone.addEventListener('input', refresh);
  send.onclick = async () => {
    send.disabled = true;
    try {
      const d = await post('/api/otp/send', { phone: phone.value, purpose: form.dataset.purpose });
      toast(d.message);
      cooldown = 60; clearInterval(timer);
      timer = setInterval(() => { cooldown--; send.textContent = cooldown > 0 ? `${t('resendIn')} ${cooldown}s` : t('sendOtp'); send.disabled = cooldown > 0; if (cooldown <= 0) clearInterval(timer); }, 1000);
    } catch (e) { fail(e); send.disabled = false; }
  };
  verify.onclick = async () => {
    try { await post('/api/otp/verify', { phone: phone.value, code: code.value }); verifiedFor = digits(phone.value).slice(-10); refresh(); toast(t('otpVerified')); }
    catch (e) { fail(e); }
  };
  refresh();
  return { isVerified: ok };
}
const otpHtml = () => `<div class="otpbox hide"><button type="button" class="light otpsend">${t('sendOtp')}</button><input name="otp" inputmode="numeric" maxlength="6" placeholder="${t('otpCode')}" autocomplete="one-time-code"><button type="button" class="solid otpverify">${t('verifyOtp')}</button></div><div class="otpstatus"></div>`;

// "Use my location" widget for provider profiles. Stores values in hidden inputs lat/lng.
function locWidget(form, lat, lng) {
  const la = form.querySelector('[name=lat]'), ln = form.querySelector('[name=lng]'), st = form.querySelector('.locstatus');
  const show = () => { st.textContent = la.value && ln.value ? `${t('locSaved')} (${Number(la.value).toFixed(3)}, ${Number(ln.value).toFixed(3)})` : ''; };
  la.value = lat ?? ''; ln.value = lng ?? ''; show();
  form.querySelector('.locbtn').onclick = async e => {
    e.target.disabled = true; st.textContent = t('locating');
    try { const p = await getPos(); la.value = p.lat.toFixed(6); ln.value = p.lng.toFixed(6); show(); }
    catch (x) { st.textContent = ''; fail(x); } finally { e.target.disabled = false; }
  };
  form.querySelector('.locclear').onclick = () => { la.value = ln.value = ''; show(); };
}
const locHtml = () => `<div class="field"><div class="row"><button type="button" class="light locbtn">${t('useLocation')}</button><button type="button" class="textbtn locclear">${t('clearLoc')}</button></div><input type="hidden" name="lat"><input type="hidden" name="lng"><div class="locstatus good"></div><small class="hint">${t('locHint')}</small></div>`;

/* ---------------------------------------------------------------- auth */
function authModal() {
  showModal(`<h2>${t('login')}</h2><div class="tabs"><button id="lt" class="active">${t('loginTab')}</button><button id="rt">${t('register')}</button></div><div id="auth"></div>`);
  loginForm();
  $('#lt').onclick = () => { $('#lt').classList.add('active'); $('#rt').classList.remove('active'); loginForm(); };
  $('#rt').onclick = () => { $('#rt').classList.add('active'); $('#lt').classList.remove('active'); registerForm(); };
}
function loginForm() {
  $('#auth').innerHTML = `<form id="login">${field('email', t('email'), 'email', true, 'autocomplete="email"')}${field('password', t('password'), 'password', true)}<button class="solid submit">${t('loginBtn')}</button><p><a href="#" id="forgot">${t('forgotPw')}</a></p></form>`;
  $('#forgot').onclick = e => { e.preventDefault(); resetForm(); };
  $('#login').onsubmit = async e => {
    e.preventDefault();
    try { me = (await post('/api/login', Object.fromEntries(new FormData(e.target)))).user; closeModal(); afterAuth(); toast(t('loginOk')); } catch (x) { fail(x); }
  };
}
function resetForm() {
  $('#auth').innerHTML = `<form id="reset"><p class="hint">${t('resetHint')}</p>${field('phone', t('phone'), 'tel', true, 'inputmode="tel" placeholder="98XXXXXXXX" autocomplete="tel"')}
  <div class="otpbox"><button type="button" class="light" id="rSend">${t('sendOtp')}</button></div>
  ${field('code', t('otpCode'), 'text', true, 'inputmode="numeric" maxlength="6" autocomplete="one-time-code"')}
  ${field('password', t('newPassword'), 'password', true, 'autocomplete="new-password"')}
  <button class="solid submit">${t('resetBtn')}</button><p><a href="#" id="backLogin">${t('backToLogin')}</a></p></form>`;
  const f = $('#reset'), send = $('#rSend'); let cd = 0, timer = null;
  $('#backLogin').onclick = e => { e.preventDefault(); loginForm(); };
  send.onclick = async () => {
    send.disabled = true;
    try {
      toast((await post('/api/otp/send', { phone: f.phone.value, purpose: 'reset' })).message);
      cd = 60; clearInterval(timer);
      timer = setInterval(() => { cd--; send.textContent = cd > 0 ? `${t('resendIn')} ${cd}s` : t('sendOtp'); send.disabled = cd > 0; if (cd <= 0) clearInterval(timer); }, 1000);
    } catch (x) { fail(x); send.disabled = false; }
  };
  f.onsubmit = async e => {
    e.preventDefault();
    try { const d = await post('/api/password/reset', { phone: f.phone.value, code: f.code.value, password: f.password.value }); clearInterval(timer); toast(d.message); loginForm(); } catch (x) { fail(x); }
  };
}
function registerForm() {
  $('#auth').innerHTML = `<form id="register" data-purpose="register"><label class="field">${t('role')}<select name="role" id="role"><option value="customer">${t('customer')}</option><option value="provider">${t('provider')}</option></select></label>
  ${field('name', t('name'), 'text', true)}${field('email', t('email'), 'email', true)}${field('password', t('password'), 'password', true)}
  ${field('phone', t('phone'), 'tel', true, 'inputmode="tel" placeholder="98XXXXXXXX"')}${otpHtml()}
  ${field('city', t('city'))}${field('village', t('village'))}
  <div id="providerFields" class="hide">${selectField('service', t('service'), services)}${field('rate', t('rateField'), 'number', false, 'min="0"')}${textField('description', t('about'))}
  <label class="field">${t('photo')}<input type="file" name="photo" accept="image/png,image/jpeg,image/webp"></label>${locHtml()}</div>
  <button class="solid submit">${t('register')}</button></form>`;
  const form = $('#register'), otp = otpWidget(form, null); locWidget(form, null, null);
  $('#role').onchange = () => $('#providerFields').classList.toggle('hide', $('#role').value !== 'provider');
  form.onsubmit = async e => {
    e.preventDefault();
    if (!otp.isVerified()) return toast(t('otpNeed'));
    const fd = new FormData(form); fd.delete('otp');
    try { const d = await api('/api/register', { method: 'POST', body: fd }); me = d.user; closeModal(); afterAuth(); toast(t('accountCreated')); } catch (x) { fail(x); }
  };
}
function afterAuth() { translate(); connectWs(); refreshUnread(); search(); premiumNotice(); }

/* ---------------------------------------------------------------- account */
function verBlock() {
  if (me.role !== 'provider') return '';
  const label = { none: t('verNone'), pending: t('verPending'), approved: t('verApproved'), rejected: t('verRejected') }[me.verStatus] || t('verNone');
  return `<div class="box"><h3>${t('verifyTitle')} <span class="vs vs-${me.verStatus}">${label}</span></h3>${me.verStatus === 'approved' ? '' : `<p>${t('verHelp')}</p><form id="verForm"><label class="field">${t('uploadId')}<input type="file" name="doc" accept="image/png,image/jpeg,image/webp" required></label><button class="solid submit">${t('submitVerif')}</button></form>`}</div>`;
}
/* ---------------------------------------------------------------- premium expiry (30 days) */
const premDays = () => (me && me.premiumUntil ? Math.ceil((Date.parse(me.premiumUntil) - Date.now()) / 864e5) : null);
function premiumNotice() {
  if (!me || me.role !== 'provider') return;
  const d = premDays();
  if (me.plan === 'premium' && d != null && d <= 7) toast(t('premRemind').replace('{n}', Math.max(d, 1)));
  else if (me.plan !== 'premium' && d != null && d <= 0) toast(t('premExpiredMsg'));
}
function premBlock() {
  if (me.role !== 'provider') return '';
  const d = premDays();
  if (me.plan === 'premium' && d != null) {
    const warn = d <= 7;
    return `<div class="box ${warn ? 'warnbox' : ''}"><h3>★ ${t('premActiveUntil')} ${esc(fmtDate(me.premiumUntil))}</h3><p>${Math.max(d, 1)} ${t('premDaysLeft')}${warn ? ' — ' + t('premRemind').replace('{n}', Math.max(d, 1)) : ''}</p>${warn ? `<button class="solid" id="premRenew">${t('premRenew')}</button>` : ''}</div>`;
  }
  if (me.plan !== 'premium' && d != null && d <= 0) return `<div class="box warnbox"><h3>${t('premExpiredOn')} ${esc(fmtDate(me.premiumUntil))}</h3><p>${t('premExpiredMsg')}</p><button class="solid" id="premRenew">${t('premRenew')}</button></div>`;
  return '';
}

function alertsHtml() {
  const a = me.alertsAvailable || {};
  return `<div class="box"><h3>🔔 ${t('alertsTitle')}</h3><p class="hint">${t('alertsHint')}</p>
  <label class="check"><input type="checkbox" name="notifyEmail" value="1" ${me.notifyEmail ? 'checked' : ''}> ${t('alertEmail')} (${esc(me.email)})${a.email ? '' : ' <small>— ' + t('alertOff') + '</small>'}</label>
  <label class="check"><input type="checkbox" name="notifySms" value="1" ${me.notifySms ? 'checked' : ''}> ${t('alertSms')} (${esc(me.phone || '')})${a.sms ? '' : ' <small>— ' + t('alertOff') + '</small>'}</label></div>`;
}

function accountModal() {
  const p = me.role === 'provider';
  showModal(`<h2>${esc(me.name)}</h2><p>${esc(me.email)} · ${t('role_' + me.role)} · ${esc(me.plan)} ${me.phoneVerified ? '· 📱 ' + t('phoneVerified') : ''}</p>
  <form id="profile" data-purpose="profile">${field('name', t('name'))}${field('phone', t('phone'), 'tel')}${otpHtml()}<small class="hint">${t('phoneChange')}</small>${field('city', t('city'))}${field('village', t('village'))}
  ${p ? selectField('service', t('service'), services, me.service) + field('rate', t('rateField'), 'number', false, 'min="0"') + textField('description', t('about')) + locHtml() : textField('description', t('about'))}
  <label class="field">${t('photo')}<input type="file" name="photo" accept="image/png,image/jpeg,image/webp"></label>${p ? alertsHtml() : ''}<button class="solid submit">${t('save')}</button></form>
  ${premBlock()}
  ${p ? galleryBlock() : ''}
  ${verBlock()}
  <div class="actions"><button id="myBookings">${t('bookings')}</button><button id="myInbox">${t('inbox')}</button>${p && !(me.plan === 'premium' && premDays() > 7) ? `<button id="premiumReq">${t('premiumBtn')}</button>` : `<button id="myFavs">♡</button>`}<button id="logout">${t('logout')}</button></div>`);
  const f = $('#profile');
  f.name.value = me.name; f.phone.value = me.phone || ''; f.city.value = me.city || ''; f.village.value = me.village || ''; f.description.value = me.description || '';
  if (p) f.rate.value = me.rate || '';
  const otp = otpWidget(f, me.phone); if (p) locWidget(f, me.lat, me.lng);
  f.onsubmit = async e => {
    e.preventDefault();
    if (!same(f.phone.value, me.phone) && !otp.isVerified()) return toast(t('otpNeed'));
    const fd = new FormData(f); fd.delete('otp');
    if (p) { fd.set('notifyEmail', f.notifyEmail.checked ? '1' : '0'); fd.set('notifySms', f.notifySms.checked ? '1' : '0'); }
    try { me = (await api('/api/profile', { method: 'PUT', body: fd })).user; closeModal(); translate(); search(); toast(t('saved')); } catch (x) { fail(x); }
  };
  if (p) galleryManager();
  if ($('#verForm')) $('#verForm').onsubmit = async e => {
    e.preventDefault();
    try { const d = await api('/api/provider/verification', { method: 'POST', body: new FormData(e.target) }); me.verStatus = d.verStatus; toast(d.message); accountModal(); } catch (x) { fail(x); }
  };
  $('#logout').onclick = async () => { await post('/api/logout'); me = null; if (ws) ws.close(); ws = null; setUnread(0); closeModal(); translate(); toast(t('loggedOut')); };
  $('#myBookings').onclick = bookings; $('#myInbox').onclick = inboxModal;
  if ($('#premiumReq')) $('#premiumReq').onclick = () => planAction('premium');
  if ($('#premRenew')) $('#premRenew').onclick = () => planAction('premium');
  if ($('#myFavs')) $('#myFavs').onclick = favsModal;
}
async function favsModal() {
  try { const a = await api('/api/favorites'); showModal(`<h2>♡ ${t('favorites')}</h2>${a.length ? a.map(u => `<div class="row item"><b>${esc(u.name)}</b><span>${esc(u.service)}</span><button class="light" data-act="profile" data-id="${u.id}">${t('viewProfile')}</button></div>`).join('') : `<p>${t('noRequests')}</p>`}`); } catch (e) { fail(e); }
}
const loadQr = () => window.QRCode ? Promise.resolve() : new Promise((ok, no) => { const x = document.createElement('script'); x.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js'; x.onload = ok; x.onerror = no; document.head.appendChild(x); });
async function planAction(plan) {
  if (!me) { authModal(); return toast(t('loginMsg')); }
  if (me.role !== 'provider') return toast(t('freeOnly'));
  if (plan === 'free') return;
  try {
    const info = await api('/api/payment-info');
    if (!info.configured) return toast(t('payNotSet'));
    showModal(`<h2>${t('payTitle')}</h2>
      <p>${t('payStep1')} <b>₹${info.amount}</b></p>
      <div class="row item"><span>UPI ID: <b id="upiId">${esc(info.upiId)}</b> (${esc(info.payeeName)})</span><button class="light" id="copyUpi" type="button">${t('copy')}</button></div>
      <p><a class="solid" href="${esc(info.upiLink)}" style="display:inline-block;padding:.6em 1.2em;text-decoration:none">${t('payNow')}</a></p>
      <p><small>${t('payQrNote')}</small></p><div id="upiQr" style="background:#fff;padding:10px;display:inline-block;border-radius:8px"></div>
      <p><small>${t('premValid')}</small></p>
      <p>${t('payStep2')}</p>
      <form id="payForm">
        <label class="field">${t('payUtr')}<input name="utr" inputmode="numeric" pattern="[0-9]{12}" maxlength="12" required placeholder="123456789012"></label>
        <label class="field">${t('payShot')}<input type="file" name="screenshot" accept="image/*"></label>
        <button class="solid submit">${t('paySubmit')}</button>
      </form><p><small>${t('payWait')}</small></p>`);
    loadQr().then(() => { const el = $('#upiQr'); if (el && window.QRCode) new QRCode(el, { text: info.upiLink, width: 180, height: 180 }); else if (el) el.remove(); }).catch(() => { const el = $('#upiQr'); if (el) el.remove(); });
    $('#copyUpi').onclick = () => { try { navigator.clipboard.writeText(info.upiId); toast(t('copied')); } catch (e) { /* ignore */ } };
    $('#payForm').onsubmit = async e => {
      e.preventDefault();
      try { const d = await api('/api/premium/request', { method: 'POST', body: new FormData(e.target) }); closeModal(); toast(d.message || t('premiumRequested')); } catch (x) { fail(x); }
    };
  } catch (e) { fail(e); }
}

/* ---------------------------------------------------------------- photo gallery (portfolio of past work) */
let lbList = [], lbIdx = 0;
function galGrid(list, manage) {
  if (!list.length) return '';
  return `<div class="ggrid">${list.map((g, i) => `<figure class="gitem"><img loading="lazy" alt="${esc(g.caption || t('galPhoto'))}" src="${esc(g.url)}" data-act="lb" data-id="${i}">${g.caption ? `<figcaption>${esc(g.caption)}</figcaption>` : ''}${manage ? `<button type="button" class="gdel" data-gdel="${g.id}" aria-label="${t('galDel')}">×</button>` : ''}</figure>`).join('')}</div>`;
}
// Phone photos are often 4–8 MB; shrink to max 1600 px JPEG in the browser so uploads are fast and fit the 3 MB limit.
async function shrinkImage(file) {
  try {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || !window.createImageBitmap) return file;
    const bmp = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    if (k === 1 && file.size < 900 * 1024) return file;
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.82));
    return blob && blob.size < file.size ? new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
  } catch (e) { return file; }
}
const galleryBlock = () => `<div class="box" id="galBox"><h3>📷 ${t('galTitle')} <small id="galCnt"></small></h3><p>${t('galHelp')}</p><div id="galMgr"></div>
  <form id="galForm"><label class="field">${t('galPick')}<input type="file" name="photos" accept="image/png,image/jpeg,image/webp" multiple required></label>
  <label class="field"><input name="caption" maxlength="120" data-ph="galCaption" placeholder="${esc(t('galCaption'))}"></label><button class="solid submit">${t('galAdd')}</button></form></div>`;
function galleryManager() {
  const draw = (photos, max) => {
    lbList = photos;
    $('#galCnt').textContent = `(${photos.length} ${t('galOf')} ${max})`;
    $('#galMgr').innerHTML = photos.length ? galGrid(photos, true) : `<p>${t('galEmpty')}</p>`;
    document.querySelectorAll('[data-gdel]').forEach(b => (b.onclick = async () => {
      if (!confirm(t('galDelConfirm'))) return;
      try { const d = await api('/api/provider/gallery/' + b.dataset.gdel, { method: 'DELETE' }); draw(d.photos, d.max); search(); } catch (x) { fail(x); }
    }));
  };
  api('/api/provider/gallery').then(d => draw(d.photos, d.max)).catch(fail);
  $('#galForm').onsubmit = async e => {
    e.preventDefault();
    const form = e.target, btn = form.querySelector('.submit'), files = [...form.photos.files].slice(0, 6);
    if (!files.length) return;
    btn.disabled = true; const label = btn.textContent; btn.textContent = t('galUploading');
    try {
      const fd = new FormData(); fd.append('caption', form.caption.value);
      for (const f of files) { const s = await shrinkImage(f); fd.append('photos', s, s.name); }
      const d = await api('/api/provider/gallery', { method: 'POST', body: fd });
      form.reset(); draw(d.photos, d.max); toast(d.message); search();
    } catch (x) { fail(x); } finally { btn.disabled = false; btn.textContent = label; }
  };
}
function lightbox(i) {
  if (!lbList.length) return;
  lbIdx = Math.max(0, Math.min(lbList.length - 1, i));
  let el = $('#lightbox');
  if (!el) {
    el = document.createElement('div'); el.id = 'lightbox'; el.className = 'lightbox';
    el.innerHTML = '<button class="lbx" aria-label="close">×</button><button class="lbn lbp" aria-label="prev">‹</button><figure><img alt=""><figcaption></figcaption></figure><button class="lbn lbq" aria-label="next">›</button>';
    document.body.appendChild(el);
    const go = d => { lbIdx = (lbIdx + d + lbList.length) % lbList.length; paint(); };
    el.onclick = e => { if (e.target === el || e.target.classList.contains('lbx')) closeLb(); else if (e.target.classList.contains('lbp')) go(-1); else if (e.target.classList.contains('lbq')) go(1); };
    document.addEventListener('keydown', e => { if (!$('#lightbox')) return; if (e.key === 'Escape') closeLb(); else if (e.key === 'ArrowLeft') go(-1); else if (e.key === 'ArrowRight') go(1); });
    let x0 = null; el.ontouchstart = e => (x0 = e.touches[0].clientX);
    el.ontouchend = e => { if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1); x0 = null; };
  }
  paint();
  function paint() {
    const g = lbList[lbIdx];
    el.querySelector('img').src = g.url;
    el.querySelector('figcaption').textContent = (g.caption ? g.caption + ' · ' : '') + (lbIdx + 1) + '/' + lbList.length;
    el.querySelectorAll('.lbn').forEach(b => (b.style.display = lbList.length > 1 ? '' : 'none'));
  }
  function closeLb() { el.remove(); }
}

/* ---------------------------------------------------------------- provider profile + reviews */
async function profileModal(id) {
  try {
    const { provider: u, reviews, gallery } = await api('/api/providers/' + id);
    lbList = gallery;
    showModal(`<h2>${esc(u.name)} ${u.verified ? `<span class="verified">✓ ${t('verified')}</span>` : ''}</h2>
    <p>${esc(u.service)} · 📍 ${esc([u.village, u.city].filter(Boolean).join(', ') || '—')} · ${stars(u)}</p><p>${esc(u.description || t('descFallback'))}</p>
    <div class="rate">₹${Number(u.rate || 0).toLocaleString('en-IN')} <small>${u.rate ? t('rate') : t('rateAsk')}</small></div>
    <div class="actions">${u.phone ? `<a href="tel:${esc(u.phone)}">${t('call')}</a><a class="wa" target="_blank" rel="noopener" href="${esc(waLink(u.phone, `Hello ${u.name}`))}">${t('whatsapp')}</a>` : ''}<button class="msg" data-act="chat" data-id="${u.id}" data-name="${esc(u.name)}">${t('message')}</button><button data-act="book" data-id="${u.id}" data-name="${esc(u.name)}">${t('book')}</button></div>
    <h3 class="sub">${t('galWork')} ${gallery.length ? `<small>(${gallery.length})</small>` : ''}</h3>${galGrid(gallery, false) || `<p>${t('galNone')}</p>`}
    <h3 class="sub">${t('rating')}</h3>${reviews.length ? reviews.map(r => `<div class="rv"><b>${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</b> ${esc(r.customer_name)} <small>${fmtDate(r.created_at)}</small><br>${esc(r.comment || '')}</div>`).join('') : `<p>${t('noRequests')}</p>`}`);
  } catch (e) { fail(e); }
}
function review(id, name) {
  showModal(`<h2>${t('review')} · ${esc(name)}</h2><form id="review"><label class="field">${t('pickRating')}<select name="rating">${[5, 4, 3, 2, 1].map(n => `<option value="${n}">${n} ★</option>`).join('')}</select></label>${textField('comment', t('comment'))}<button class="solid submit">${t('submitReview')}</button></form>`);
  $('#review').onsubmit = async e => {
    e.preventDefault(); const f = new FormData(e.target);
    try { await post('/api/reviews', { providerId: id, rating: f.get('rating'), comment: f.get('comment') }); toast(t('reviewDone')); bookings(); search(); } catch (x) { fail(x); }
  };
}
async function favorite(id) {
  if (!me) { authModal(); return toast(t('loginSave')); }
  try { const r = await post('/api/favorites/' + id); toast(r.saved ? t('favSaved') : t('favRemoved')); } catch (e) { fail(e); }
}

/* ---------------------------------------------------------------- bookings */
function booking(id, name) {
  if (!me) { authModal(); return toast(t('loginBook')); }
  if (me.role !== 'customer') return toast(t('custOnly'));
  const today = new Date().toISOString().slice(0, 10);
  showModal(`<h2>${t('bookTitle')} · ${esc(name)}</h2><form id="book">${field('date', t('date'), 'date', true, `min="${today}"`)}${field('time', t('time'), 'time')}${field('address', t('address'))}${textField('details', t('details'))}<button class="solid submit">${t('send')}</button></form>`);
  $('#book').onsubmit = async e => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
    try { await post('/api/bookings', { providerId: id, ...f }); closeModal(); toast(t('bookSent')); } catch (x) { fail(x); }
  };
}
async function bookings() {
  try {
    const a = await api('/api/bookings'), prov = me.role === 'provider';
    const btn = (id, st, label, cls = 'light') => `<button class="${cls}" data-act="bk" data-id="${id}" data-status="${st}">${label}</button>`;
    showModal(`<h2>${t('bookings')}</h2>${a.length ? a.map(b => {
      const who = prov ? b.customer_name : b.provider_name, ph = prov ? b.customer_phone : b.provider_phone;
      let acts = '';
      if (prov && b.status === 'pending') acts = btn(b.id, 'accepted', t('accept'), 'solid') + btn(b.id, 'declined', t('decline'));
      else if (prov && b.status === 'accepted') acts = btn(b.id, 'completed', t('markDone'), 'solid') + btn(b.id, 'cancelled', t('cancelled'));
      else if (!prov && ['pending', 'accepted'].includes(b.status)) acts = btn(b.id, 'cancelled', t('cancel'));
      if (!prov && b.status === 'completed') acts = b.reviewed ? `<span class="verified">${t('reviewed')}</span>` : `<button class="solid" data-act="review" data-id="${b.provider_id}" data-name="${esc(b.provider_name)}">${t('leaveReview')}</button>`;
      if (ph && ['accepted', 'completed', 'pending'].includes(b.status)) acts += `<a class="light wa" target="_blank" rel="noopener" href="${esc(waLink(ph, `Re: Community Connect booking #${b.id}`))}">${t('whatsapp')}</a>`;
      return `<div class="bk"><div class="row"><b>#${b.id} · ${esc(who)}</b><span class="st st-${b.status}">${t('st_' + b.status)}</span></div>
      <small>${t('whenLabel')}: ${esc(fmtDate(b.service_date))}${b.service_time ? ' · ' + esc(b.service_time) : ''}${b.address ? ' · ' + esc(b.address) : ''}</small><p>${esc(b.details || '')}</p><div class="row acts">${acts}</div></div>`;
    }).join('') : `<p>${t('noBookings')}</p>`}`);
  } catch (e) { fail(e); }
}
async function bookingStatus(id, status) {
  try { await api('/api/bookings/' + id, { method: 'PATCH', body: JSON.stringify({ status }) }); bookings(); } catch (e) { fail(e); }
}

/* ---------------------------------------------------------------- real-time: WebSocket + chat */
function connectWs() {
  if (!me || (ws && ws.readyState <= 1)) return;
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.onopen = () => { wsRetry = 0; refreshUnread(); };
  ws.onmessage = ev => { let m; try { m = JSON.parse(ev.data); } catch (e) { return; } onWs(m); };
  ws.onclose = () => { ws = null; if (me) setTimeout(connectWs, Math.min(15000, 1000 * 2 ** wsRetry++)); };
}
async function refreshUnread() { if (!me) return; try { setUnread((await api('/api/unread')).unread); } catch (e) { /* ignore */ } }
function onWs(m) {
  if (m.type === 'message') {
    const msg = m.message, other = msg.sender_id === me.id ? msg.receiver_id : msg.sender_id;
    if (chatWith === other) { addBubble(msg); if (msg.sender_id !== me.id) api('/api/messages/' + other).catch(() => {}); }
    else if (msg.sender_id !== me.id) { setUnread(unread + 1); toast(`${t('unreadMsgs')} ${msg.sender_name}`); }
  } else if (m.type === 'typing' && chatWith === m.from) {
    const el = $('#typing'); if (el) { el.textContent = t('typing'); clearTimeout(typingTimer); typingTimer = setTimeout(() => (el.textContent = ''), 2500); }
  } else if (m.type === 'read' && chatWith === m.by) {
    document.querySelectorAll('.bubble.mine .tick').forEach(x => (x.textContent = '✓✓'));
  } else if (m.type === 'booking') {
    toast(m.status === 'pending' ? `${t('newBooking')} ${m.from}` : `${t('bookingUpdate')}: ${t('st_' + m.status)}`);
  } else if (m.type === 'premium') {
    toast(t(m.status === 'approved' ? 'premApproved' : 'premRejected')); api('/api/me').then(d => { me = d.user; translate(); });
  } else if (m.type === 'premium_reminder' || m.type === 'premium_expired') {
    toast(m.type === 'premium_expired' ? t('premExpiredMsg') : t('premRemind').replace('{n}', Math.max(m.days, 1))); api('/api/me').then(d => { me = d.user; translate(); search(); });
  } else if (m.type === 'verification') {
    toast(t('verUpdate')); api('/api/me').then(d => { me = d.user; translate(); });
  }
}
function bubble(m) {
  const mine = m.sender_id === me.id;
  return `<div class="bubble ${mine ? 'mine' : ''}" data-id="${m.id}">${esc(m.body)}<small>${mine ? t('you') : esc(m.sender_name)} · ${esc(fmtTime(m.created_at))} ${mine ? `<span class="tick">${m.read_at ? '✓✓' : '✓'}</span>` : ''}</small></div>`;
}
function addBubble(m) {
  const box = $('#chatbox'); if (!box || box.querySelector(`[data-id="${m.id}"]`)) return;
  const empty = box.querySelector('.hello'); if (empty) empty.remove();
  box.insertAdjacentHTML('beforeend', bubble(m)); box.scrollTop = box.scrollHeight;
}
async function chat(id, name) {
  if (!me) { authModal(); return toast(t('loginMsg')); }
  if (me.id === id) return toast(t('ownProfile'));
  chatWith = id;
  showModal(`<h2>${t('message')} · ${esc(name)}</h2><div id="chatbox" class="chat">${t('loading')}</div><div id="typing" class="typing"></div><form id="send" class="send"><input name="body" maxlength="2000" autocomplete="off" placeholder="${t('msgPh')}" required><button>${t('send')}</button></form>`);
  try {
    const a = await api('/api/messages/' + id); if (chatWith !== id) return;
    $('#chatbox').innerHTML = a.length ? a.map(bubble).join('') : `<p class="hello">${t('startChat')}</p>`;
    $('#chatbox').scrollTop = $('#chatbox').scrollHeight; refreshUnread();
  } catch (e) { fail(e); }
  let lastTyping = 0;
  $('#send').body.oninput = () => { if (ws && ws.readyState === 1 && Date.now() - lastTyping > 2000) { lastTyping = Date.now(); ws.send(JSON.stringify({ type: 'typing', to: id })); } };
  $('#send').onsubmit = async e => {
    e.preventDefault(); const input = e.target.body, body = input.value.trim(); if (!body) return;
    input.value = '';
    try { const m = await post('/api/messages', { receiverId: id, body }); addBubble(m); } catch (x) { input.value = body; fail(x); }
  };
}
async function inboxModal() {
  if (!me) return authModal();
  try {
    const a = await api('/api/conversations');
    showModal(`<h2>${t('inbox')}</h2>${a.length ? a.map(c => `<div class="conv" data-act="openchat" data-id="${c.id}" data-name="${esc(c.name)}"><div class="avatar sm">${esc(c.name[0].toUpperCase())}</div><div class="grow"><b>${esc(c.name)}</b><small>${esc(c.last_sender === me.id ? t('you') + ': ' : '')}${esc(c.last_body)}</small></div>${c.unread ? `<i class="badge">${c.unread}</i>` : ''}</div>`).join('') : `<p>${t('noMessages')}</p>`}`);
  } catch (e) { fail(e); }
}

/* ---------------------------------------------------------------- admin dashboard */
function adminLogin() {
  showModal(`<h2>${t('adminTitle')}</h2><form id="admin"><label class="field">${t('adminPass')}<input type="password" name="password" required autocomplete="current-password"></label><button class="solid submit">${t('loginBtn')}</button></form>`);
  $('#admin').onsubmit = async e => { e.preventDefault(); try { await post('/api/admin/login', { password: new FormData(e.target).get('password') }); adminDash('ov'); } catch (x) { fail(x); } };
}
const A_TABS = ['ov', 'ver', 'users', 'bk', 'rv', 'gal', 'prem'], A_LABEL = { ov: 'ovTab', ver: 'verTab', users: 'usersTab', bk: 'bkTab', rv: 'rvTab', gal: 'galTab', prem: 'premTab' };
async function adminDash(tab = 'ov') {
  try {
    let body = '';
    if (tab === 'ov') {
      const s = await api('/api/admin/stats');
      body = `<div class="statgrid">${Object.entries(s).map(([k, v]) => `<div class="adminstat"><span>${v}</span><small>${t('a_' + k)}</small></div>`).join('')}</div>`;
    } else if (tab === 'ver') {
      const a = await api('/api/admin/verifications');
      body = a.length ? `<div class="scroll"><table class="table"><tr><th>${t('colName')}</th><th>${t('colService')}</th><th>${t('phone')}</th><th>${t('colStatus')}</th><th>${t('colAction')}</th></tr>${a.map(x => `<tr><td>${esc(x.name)}<br><small>${esc(x.city || '')}</small></td><td>${esc(x.service || '')}</td><td>${esc(x.phone || '')} ${x.phone_verified ? '✓' : ''}</td><td><span class="vs vs-${x.ver_status}">${t(({ pending: 'verPending', approved: 'verApproved', rejected: 'verRejected' })[x.ver_status] || 'verNone')}</span></td><td class="nowrap">${x.has_doc ? `<a target="_blank" rel="noopener" href="/api/admin/doc/${x.id}">${t('viewDoc')}</a> ` : ''}<button data-vf="${x.id}" data-a="approve">${t('approve')}</button><button data-vf="${x.id}" data-a="reject">${t('reject')}</button></td></tr>`).join('')}</table></div>` : `<p>${t('noRequests')}</p>`;
    } else if (tab === 'users') {
      const a = await api('/api/admin/users');
      body = `<div class="scroll"><table class="table"><tr><th>${t('colName')}</th><th>${t('colRole')}</th><th>${t('colCity')}</th><th>${t('phone')}</th><th>${t('colAction')}</th></tr>${a.map(x => `<tr class="${x.suspended ? 'dim' : ''}"><td>${esc(x.name)}<br><small>${esc(x.email)}</small></td><td>${t('role_' + x.role)}${x.verified ? ' ✓' : ''}</td><td>${esc(x.city || '')}</td><td>${esc(x.phone || '')} ${x.phone_verified ? '✓' : ''}</td><td class="nowrap"><button data-su="${x.id}">${x.suspended ? t('unsuspend') : t('suspend')}</button><button data-del="${x.id}">${t('del')}</button></td></tr>`).join('')}</table></div>`;
    } else if (tab === 'bk') {
      const a = await api('/api/admin/bookings');
      body = a.length ? `<div class="scroll"><table class="table"><tr><th>#</th><th>${t('customerLabel')}</th><th>${t('providerLabel')}</th><th>${t('colDate')}</th><th>${t('colStatus')}</th></tr>${a.map(x => `<tr><td>${x.id}</td><td>${esc(x.customer)}</td><td>${esc(x.provider)}<br><small>${esc(x.service || '')}</small></td><td>${esc(fmtDate(x.service_date))}</td><td>${t('st_' + x.status)}</td></tr>`).join('')}</table></div>` : `<p>${t('noRequests')}</p>`;
    } else if (tab === 'rv') {
      const a = await api('/api/admin/reviews');
      body = a.length ? `<div class="scroll"><table class="table"><tr><th>${t('customerLabel')} → ${t('providerLabel')}</th><th>${t('colRating')}</th><th>${t('colComment')}</th><th></th></tr>${a.map(x => `<tr><td>${esc(x.customer)} → ${esc(x.provider)}</td><td>${'★'.repeat(x.rating)}</td><td>${esc(x.comment || '')}</td><td><button data-rvdel="${x.id}">${t('del')}</button></td></tr>`).join('')}</table></div>` : `<p>${t('noRequests')}</p>`;
    } else if (tab === 'gal') {
      const a = await api('/api/admin/gallery');
      body = a.length ? `<div class="ggrid">${a.map(x => `<figure class="gitem"><img loading="lazy" alt="" src="${esc(x.url)}"><figcaption>${esc(x.provider)}${x.caption ? ' · ' + esc(x.caption) : ''}</figcaption><button type="button" class="gdel" data-agdel="${x.id}">×</button></figure>`).join('')}</div>` : `<p>${t('noRequests')}</p>`;
    } else {
      const a = await api('/api/admin/premium');
      body = a.length ? `<div class="scroll"><table class="table"><tr><th>${t('colName')}</th><th>${t('payAmount')}</th><th>UTR</th><th>${t('payShotCol')}</th><th>${t('colStatus')}</th><th>${t('colAction')}</th></tr>${a.map(r => `<tr><td>${esc(r.name)}<br><small>${esc(r.phone || r.email)}</small></td><td>₹${r.amount ?? ''}</td><td><b>${esc(r.utr || '—')}</b></td><td>${r.has_shot ? `<a href="/api/admin/premium/${r.id}/shot" target="_blank" rel="noopener">${t('view')}</a>` : '—'}</td><td><span class="st st-${r.status === 'approved' ? 'accepted' : r.status === 'rejected' ? 'declined' : 'pending'}">${esc(r.status)}</span></td><td class="nowrap">${r.status === 'pending' ? `<button data-pa="${r.id}" data-a="approve">${t('approve')}</button><button data-pa="${r.id}" data-a="reject">${t('reject')}</button>` : ''}</td></tr>`).join('')}</table></div>` : `<p>${t('noRequests')}</p>`;
    }
    showModal(`<h2>${t('adminTitle')}</h2><div class="tabs adm">${A_TABS.map(k => `<button data-tab="${k}" class="${k === tab ? 'active' : ''}">${t(A_LABEL[k])}</button>`).join('')}</div>${body}<div class="row"><button id="alogout" class="textbtn">${t('logoutAdmin')}</button></div>`, true);
    const D = () => adminDash(tab);
    document.querySelectorAll('[data-tab]').forEach(b => (b.onclick = () => adminDash(b.dataset.tab)));
    document.querySelectorAll('[data-vf]').forEach(b => (b.onclick = async () => { await post('/api/admin/verify/' + b.dataset.vf, { action: b.dataset.a }); D(); }));
    document.querySelectorAll('[data-su]').forEach(b => (b.onclick = async () => { await post('/api/admin/users/' + b.dataset.su + '/suspend'); D(); }));
    document.querySelectorAll('[data-del]').forEach(b => (b.onclick = async () => { if (confirm(t('confirmDel'))) { await api('/api/admin/users/' + b.dataset.del, { method: 'DELETE' }); D(); } }));
    document.querySelectorAll('[data-rvdel]').forEach(b => (b.onclick = async () => { await api('/api/admin/reviews/' + b.dataset.rvdel, { method: 'DELETE' }); D(); }));
    document.querySelectorAll('[data-agdel]').forEach(b => (b.onclick = async () => { if (confirm(t('galDelConfirm'))) { await api('/api/admin/gallery/' + b.dataset.agdel, { method: 'DELETE' }); D(); } }));
    document.querySelectorAll('[data-pa]').forEach(b => (b.onclick = async () => { await post('/api/admin/premium/' + b.dataset.pa, { action: b.dataset.a }); D(); }));
    $('#alogout').onclick = async () => { await post('/api/admin/logout'); closeModal(); };
  } catch (e) { fail(e); }
}

init().catch(e => toast(e.message));
