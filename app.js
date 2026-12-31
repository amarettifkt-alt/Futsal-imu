'use strict';
const VERSION = 25;   // uguale al numero in sw.js
const $ = id => document.getElementById(id), { COLS } = IMU;
const SVC = '0000ffe5-0000-1000-8000-00805f9a34fb', NOTIFY = '0000ffe4-0000-1000-8000-00805f9a34fb', WRITE = '0000ffe9-0000-1000-8000-00805f9a34fb';
const RATE_CODE = { 50: 0x08, 100: 0x09 };
const GSP = n => '3480' + n + '-7185-4d5d-b431-630e7050e8f0', GSP_SVC = GSP('2252'), HRS = 'heart_rate', BATT = 'battery_service';
// Due profili indipendenti: soglie e calibrazione non si mescolano
const POS = { sterno: { name: 'sterno', mount: 'z' }, fascia: { name: 'fascia, dietro', mount: '-z' },
  dorso: { name: 'T1/T2', mount: '-z' } } /* dorso: solo per rileggere vecchie sedute */, CAL_HOURS = 3;
const thr = () => { const { acc, dec, lat, minDur, turnRate, turnAngle, impact, rest } = IMU.DEFAULTS; return { acc, dec, lat, minDur, turnRate, turnAngle, impact, rest }; };
const fresh = () => ({ rate: 100, pos: 'fascia', prof: { sterno: thr(), fascia: thr() }, cal: {} });
let cfg = fresh();
try { const c = JSON.parse(localStorage.getItem('cfg2')); if (c && c.prof) { cfg = c; cfg.prof.fascia = cfg.prof.fascia || thr(); if (cfg.pos === 'dorso') cfg.pos = 'fascia'; } } catch (e) {}
const saveCfg = () => { try { localStorage.setItem('cfg2', JSON.stringify(cfg)); } catch (e) {} };
const posOf = s => s.pos || (s.mount === 'z' ? 'sterno' : 'dorso');
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase(), who = () => $('player').value.trim();
// La calibrazione vale per la persona che indossa il sensore: cambiando giocatore va rifatta
const activeCal = () => { const c = cfg.cal[cfg.pos]; return c && Date.now() - c.at < CAL_HOURS * 3600e3 && (!c.player || same(c.player, who())) ? c : null; };

/* ---------- archivio sul telefono ---------- */
const openDB = new Promise((ok, no) => {
  const r = indexedDB.open('futsal-imu', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('sessions', { keyPath: 'id' }); r.result.createObjectStore('chunks', { keyPath: ['id', 'n'] }); };
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
async function tx(store, mode, fn) {
  const db = await openDB;
  return new Promise((ok, no) => { const t = db.transaction(store, mode), r = fn(t.objectStore(store)); t.oncomplete = () => ok(r && r.result); t.onerror = t.onabort = () => no(t.error); });
}
const range = id => IDBKeyRange.bound([id, 0], [id, Infinity]);
const saveSession = s => tx('sessions', 'readwrite', o => o.put(s));
const saveChunk = (id, n, data, aux) => tx('chunks', 'readwrite', o => o.put({ id, n, data, aux }));
async function loadData(id) {
  const c = await tx('chunks', 'readonly', o => o.getAll(range(id)));
  const join = k => { const a = c.map(x => x[k]).filter(Boolean), d = new Float32Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; a.forEach(x => { d.set(x, p); p += x.length; }); return d; };
  return { d: join('data'), aux: join('aux') };
}

/* ---------- sensore ---------- */
let kind = 'wit', moRate = 100, gsp = null, clockOff = null, acks = {};   // kind: wit | movesense
let device, writer, wantLink = false, linked = false, buf = [], rx = 0, latest = null, lastRx = 0;
const state = (txt, cls) => { $('link').textContent = txt; $('link').className = 'pill ' + (cls || ''); };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function send(b) { const v = new Uint8Array(b); return writer.writeValueWithoutResponse ? writer.writeValueWithoutResponse(v) : writer.writeValue(v); }
// Il flusso principale porta accelerazione, giroscopio e angoli. Il resto va chiesto a parte, a bassa frequenza per non togliere banda.
let slow = 0, asking = false;
setInterval(async () => {
  if (!linked || asking || kind !== 'wit') return;
  const reg = slow % 150 === 0 ? 0x64 : slow % 150 === 1 ? 0x40 : slow % 150 === 2 ? 0x1F : slow % 2 ? 0x51 : 0x3A; slow++;
  asking = true; try { await send([0xFF, 0xAA, 0x27, reg, 0x00]); } catch (e) {} asking = false;
}, 200);
const put = (id, vals, dec, unit) => { $(id).textContent = vals.map(x => x.toFixed(dec).replace('.', ',')).join('  ') + (unit || ''); };
/* ---------- batteria WitMotion ---------- */
// Sotto 3,93 V: soglie del manuale. Sopra, il manuale dice quasi subito 100%: qui la scala prosegue fino a 4,18 V per non illudere.
const BVOLT = [[3.4, 0], [3.5, 5], [3.68, 10], [3.7, 15], [3.73, 20], [3.77, 30], [3.79, 40], [3.82, 50], [3.87, 60], [3.93, 75], [4, 82], [4.1, 92], [4.18, 100]];
const BFULL = 6;   // ore a piena carica finché non c'è una misura propria: 130 mAh / 21 mA, l'assorbimento più alto dichiarato
let bseen = [], bseg = null, bwarn = false;
function battPct(v) { for (let i = 1; i < BVOLT.length; i++) { const [a, p] = BVOLT[i - 1], [b, q] = BVOLT[i]; if (v < b) return v <= a ? p : p + (q - p) * (v - a) / (b - a); } return 100; }
function battLog() { try { const o = JSON.parse(localStorage.getItem('battlog')); if (o && o.h >= 0 && o.d >= 0) return o; } catch (e) {} return { h: 0, d: 0 }; }
function battLife() { const o = battLog(); return o.d >= 20 ? { h: Math.min(14, Math.max(2, o.h / o.d * 100)), own: true } : { h: BFULL, own: false }; }
const hText = h => { const m = Math.floor(h * 4) * 15; return m < 15 ? 'meno di 15 min' : (m >= 60 ? Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + m % 60 : '') : m + ' min'); };
function battery(v) {
  if (!(v > 3 && v < 4.5)) { $('batt').textContent = '–'; $('battnote').hidden = $('autobox').hidden = true; return; }
  bseen.push(v); if (bseen.length > 5) bseen.shift();
  const p = battPct([...bseen].sort((a, b) => a - b)[bseen.length >> 1]), now = Date.now();
  // durata reale: ore collegate e punti persi, sommati tra le sedute; se risale è stata ricaricata
  if (bseen.length === 5) {
    if (!bseg || p > bseg.p + 5) bseg = { t: now, p };
    else if (bseg.p - p >= 5) { const o = battLog(); let h = o.h + (now - bseg.t) / 3.6e6, d = o.d + bseg.p - p; if (d > 200) { h /= 2; d /= 2; } localStorage.setItem('battlog', JSON.stringify({ h, d })); bseg = { t: now, p }; }
  }
  const life = battLife(), left = life.h * p / 100;
  $('batt').textContent = Math.round(p) + '%'; $('autobox').hidden = false; $('auto').textContent = hText(left).replace('meno di', '<');
  $('batt').classList.toggle('low', left < 2); $('battnote').hidden = left >= 2; $('battnote').className = 'warn'; $('battnote').textContent = 'Ricarica il sensore prima di una partita.';
  $('autonote').textContent = 'Autonomia: ' + (life.own ? 'stimata sui consumi del tuo sensore.' : 'stima prudente, 6 ore a piena carica. Si corregge con l’uso.');
  if (rec && left < 0.5 && !bwarn) { bwarn = true; msg('Batteria del sensore quasi scarica: ' + Math.round(p) + '%, ' + hText(left) + '.'); }
  if (left > 1) bwarn = false;
}
let diag = {};
function onSlow(reg, v, now) {
  if (reg === 0x1F) { diag.band = v[0]; return; } if (reg === 0x64) diag.batt = v[0];
  if (reg === 0x64) { battery(v[0] / 100); return; }
  if (reg === 0x3A) put('vmag', v.slice(0, 3), 0); else if (reg === 0x51) put('vq', v.map(x => x / 32768), 2); else if (reg === 0x40) put('vtemp', [v[0] / 100], 1, ' °C'); else return;
  if (rec) rec.aux.push((now - rec.t0) / 1000, reg, ...v);
}
async function link() {
  const gatt = await device.gatt.connect(); bseen = []; bseg = null; $('battnote').hidden = $('autobox').hidden = true;
  if (kind === 'movesense') return linkMovesense(gatt);
  moRate = cfg.rate; const svc = await gatt.getPrimaryService(SVC);
  const n = await svc.getCharacteristic(NOTIFY); writer = await svc.getCharacteristic(WRITE); buf = [];
  n.removeEventListener('characteristicvaluechanged', onData); n.addEventListener('characteristicvaluechanged', onData);
  await n.startNotifications();
  await send([0xFF, 0xAA, 0x69, 0x88, 0xB5]); await wait(150);           // sblocca
  await send([0xFF, 0xAA, 0x1F, 0x01, 0x00]); await wait(150);           // banda 188 Hz: con quella di fabbrica il sensore ripete gli stessi valori
  await send([0xFF, 0xAA, 0x03, RATE_CODE[cfg.rate], 0x00]); await wait(150); // frequenza (non salvata nel sensore: si reinvia a ogni connessione)
  linked = true; slow = 0; state('Collegato', 'ok'); refresh();
}
// Movesense HR2: movimento dal protocollo GSP (firmware 2.3 o successivo), battito dal servizio standard
async function linkMovesense(gatt) {
  let svc; try { svc = await gatt.getPrimaryService(GSP_SVC); } catch (e) { throw new Error('servizio dati non trovato: aggiorna il firmware Movesense alla versione 2.3 o successiva'); }
  const n = await svc.getCharacteristic(GSP('0002')), w = await svc.getCharacteristic(GSP('0001')); moRate = cfg.rate === 50 ? 52 : 104; gsp = IMU.movesense(10, moRate); acks = {};
  n.removeEventListener('characteristicvaluechanged', onGsp); n.addEventListener('characteristicvaluechanged', onGsp); await n.startNotifications();
  const cmd = b => (w.writeValueWithResponse ? w.writeValueWithResponse(b) : w.writeValue(b)), sub = p => cmd(new Uint8Array([1, 10, ...new TextEncoder().encode(p)]));
  try { await cmd(new Uint8Array([2, 10])); await wait(100); } catch (e) {} delete acks[10];
  await sub('/Meas/IMU6/' + moRate); for (let i = 0; i < 30 && acks[10] === undefined; i++) await wait(100);
  if (acks[10] >= 400) throw new Error('il sensore rifiuta i dati di movimento, codice ' + acks[10]);
  try { await subHR(gatt); } catch (e) { msg('Movimento collegato, ma il battito non è disponibile.'); }
  try { const b = await (await gatt.getPrimaryService(BATT)).getCharacteristic('battery_level'); $('batt').textContent = (await b.readValue()).getUint8(0) + '%'; } catch (e) { $('batt').textContent = '–'; }
  linked = true; state('Movesense collegato', 'ok'); refresh();
}
function onGsp(ev) {
  const now = Date.now(), v = ev.target.value; if (v.byteLength >= 4 && v.getUint8(0) === 1) { acks[v.getUint8(1)] = v.getUint16(2, true); return; }
  gsp.push(v).forEach(q => {
    // orario del sensore portato sull'orologio del tablet: vale il ritardo minimo osservato, con lieve rilascio per la deriva
    const o = now - q[0]; clockOff = clockOff === null || Math.abs(o - clockOff) > 5000 ? o : Math.min(o, clockOff + 0.001);
    take(q.slice(1), q[0] + clockOff, now);
  });
}
/* ---------- battito ---------- */
let hrDev = null, wantHr = false, hrOn = false, bpm = 0, lastHr = 0;
async function subHR(gatt) {
  const c = await (await gatt.getPrimaryService(HRS)).getCharacteristic('heart_rate_measurement');
  c.removeEventListener('characteristicvaluechanged', onHR); c.addEventListener('characteristicvaluechanged', onHR); await c.startNotifications(); hrOn = true;
}
function onHR(ev) {
  const x = IMU.parseHR(ev.target.value); bpm = x.bpm; lastHr = Date.now();
  if (rec && bpm > 0) { const t = (lastHr - rec.t0) / 1000; for (let i = 0; i === 0 || i < x.rr.length; i += 3) rec.aux.push(t, IMU.HR, bpm, x.rr[i] || 0, x.rr[i + 1] || 0, x.rr[i + 2] || 0); }
}
async function connectHR() {
  if (wantHr) { if (rec) return; wantHr = hrOn = false; hrDev.gatt.disconnect(); return refresh(); }
  if (!navigator.bluetooth) return msg('Questo browser non supporta il Bluetooth web. Apri l’app in Chrome su Android, da un indirizzo https.');
  try {
    hrDev = await navigator.bluetooth.requestDevice({ filters: [{ services: [HRS] }, { namePrefix: 'Polar' }], optionalServices: [HRS] });
    hrDev.removeEventListener('gattserverdisconnected', hrLost); hrDev.addEventListener('gattserverdisconnected', hrLost);
    await subHR(await hrDev.gatt.connect()); wantHr = true; msg('');
  } catch (e) { wantHr = hrOn = false; if (e.name !== 'NotFoundError') msg('Fascia cardio non collegata: indossala, inumidisci gli elettrodi e riprova. (' + e.message + ')'); }
  refresh();
}
async function hrLost() { hrOn = false; while (wantHr && !hrOn) { await wait(1500); if (!wantHr) break; try { await subHR(await hrDev.gatt.connect()); } catch (e) {} } refresh(); }
async function connect() {
  if (linked) { if (rec) return msg('Ferma prima la registrazione.'); wantLink = false; device.gatt.disconnect(); return; }
  if (!navigator.bluetooth) return msg('Questo browser non supporta il Bluetooth web. Apri l’app in Chrome su Android, da un indirizzo https.');
  try {
    device = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'WT' }, { namePrefix: 'Movesense' }, { services: [SVC] }], optionalServices: [SVC, GSP_SVC, HRS, BATT] });
    kind = /^movesense/i.test(device.name || '') ? 'movesense' : 'wit'; clockOff = null;
    device.removeEventListener('gattserverdisconnected', dropped); device.addEventListener('gattserverdisconnected', dropped);
    wantLink = true; state('Collegamento…'); await link(); msg('');
  } catch (e) {
    wantLink = false; linked = false; state('Non collegato'); refresh();
    if (e.name !== 'NotFoundError') msg('Collegamento non riuscito: chiudi l’app del produttore, che può tenere occupato il sensore, e riprova. (' + e.message + ')');
  }
}
async function dropped() {
  linked = false; refresh();
  if (!wantLink) return state('Non collegato');
  while (wantLink && !linked) { state('Segnale perso, riprovo…', 'bad'); await wait(1000); if (!wantLink) break; try { await link(); } catch (e) {} }
}
function onData(ev) {
  const now = Date.now(), v = ev.target.value;
  for (let i = 0; i < v.byteLength; i++) buf.push(v.getUint8(i));
  while (buf.length >= 20) {
    if (buf[0] !== 0x55 || (buf[1] !== 0x61 && buf[1] !== 0x71)) { buf.shift(); continue; }
    const p = buf.splice(0, 20), s = i => (p[i] | p[i + 1] << 8) << 16 >> 16;
    if (p[1] === 0x71) { onSlow(p[2], [s(4), s(6), s(8), s(10)], now); continue; }
    const q = []; for (let k = 0; k < 9; k++) q.push(s(2 + 2 * k) / 32768 * (k < 3 ? 16 : k < 6 ? 2000 : 180));
    take(q, now, now);
  }
}
let freshN = 0, freshLast = null;
function take(q, t, now) {
  if (!freshLast || q.slice(0, 6).some((x, i) => x !== freshLast[i])) freshN++; freshLast = q;
  rx++; latest = q; lastRx = now;
  if (calBuf) calBuf.push(q);
  if (rec && rec.s.kind !== 'time' && t >= rec.t0) { rec.sec.push(Math.hypot(q[0], q[1], q[2])); rec.buf.push((t - rec.t0) / 1000, ...q); rec.count++; }
}

/* ---------- calibrazione ---------- */
let calBuf = null, calRun = 0;
async function step(run, txt, prep, hold) {
  for (let i = prep; i > 0; i--) { if (run !== calRun) throw 0; $('caltxt').textContent = txt; $('calnum').textContent = i; await wait(1000); }
  if (navigator.vibrate) navigator.vibrate(100);
  calBuf = [];
  for (let i = hold; i > 0; i--) { if (run !== calRun) throw 0; $('caltxt').textContent = 'Fermo così'; $('calnum').textContent = i; await wait(1000); }
  const b = calBuf; calBuf = null; if (navigator.vibrate) navigator.vibrate([100, 80, 100]); return b;
}
async function calibrate() {
  const run = ++calRun, pos = cfg.pos; $('calbox').hidden = false; $('calib').disabled = true; $('rec').disabled = true; msg('');
  try {
    const up = await step(run, 'In piedi, schiena dritta, sguardo avanti', 4, 3), bent = await step(run, 'Piegati in avanti di circa 45°, schiena dritta', 5, 3);
    const c = IMU.calibrate(up, bent), front = c.fwd[2] > 0;
    cfg.cal[pos] = { ...c, at: Date.now(), player: who() }; saveCfg();
    msg(front === (pos === 'sterno') ? 'Calibrazione riuscita (' + Math.round(c.bend) + '° di inclinazione).' : 'Calibrazione salvata, ma il sensore sembra ' + (front ? 'davanti' : 'dietro') + ' o con l’etichetta verso il corpo. Controlla la posizione scelta.');
  } catch (e) { if (e && e.message) msg('Calibrazione non riuscita. ' + e.message); }
  calBuf = null; $('calbox').hidden = true; refresh();
}

/* ---------- registrazione ---------- */
let rec = null, lock = null;
async function keepAwake() { try { lock = await navigator.wakeLock.request('screen'); } catch (e) { if (rec) msg('Non riesco a tenere acceso lo schermo: disattiva lo spegnimento automatico.'); } }
async function flush() {
  if (rec && Date.now() - (rec.s.seen || 0) > 1000) { rec.s.seen = Date.now(); if (rec.s.kind === 'wit') rec.s.diag = { ...diag }; saveSession(rec.s).catch(() => {}); }   // ultimo istante certo, se l'app viene chiusa
  if (!rec || !(rec.buf.length || rec.aux.length)) return;
  const r = rec, data = new Float32Array(r.buf), aux = new Float32Array(r.aux); r.buf = []; r.aux = [];
  try { await saveChunk(r.s.id, r.n++, data, aux); } catch (e) { msg('Errore di salvataggio: spazio esaurito? (' + (e && e.message) + ')'); }
}
// Conferma con un secondo tocco entro 3 secondi, senza finestre che bloccano la ricezione
function sure(b, label, reset) {
  if (b.dataset.sure) { delete b.dataset.sure; return true; }
  b.dataset.sure = 1; b.textContent = label; setTimeout(() => { if (b.dataset.sure) { delete b.dataset.sure; reset(); } }, 3000); return false;
}
async function toggleRec(solo) {
  solo = solo === true;
  if (!rec && !solo && !activeCal() && !sure($('rec'), 'Tocca ancora: non calibrato', refresh)) return msg('Sensore non calibrato in questa posizione: le direzioni saranno meno precise.');
  if (rec) {
    if (!sure($('rec'), 'Tocca ancora: fine partita', refresh)) return;
    const fin = (Date.now() - rec.t0) / 1000;
    if (rec.s.stops.length === 1 && rec.s.stops[0][1] == null) rec.s.stops = [];   // cronometro mai avviato: vale tutta la seduta
    [...rec.s.shifts, ...rec.s.stops].forEach(x => { if (x[1] == null) x[1] = fin; });
    $('rec').disabled = true; await flush(); const r = rec; rec = null;
    r.s.end = Date.now(); r.s.marks = r.marks; await saveSession(r.s);
    if (lock) lock.release().catch(() => {}); clearInterval(r.timer); stopGuard(); refresh();
    return showReport(r.s.id);
  }
  const s = { id: Date.now(), player: $('player').value.trim() || 'Senza nome', mass: parseFloat($('mass').value.replace(',', '.')) || 0, ...hrData(), kind: solo ? 'time' : kind, clock: !solo && kind === 'movesense' ? 'sensor' : '', rate: moRate, pos: cfg.pos, mount: POS[cfg.pos].mount, cal: solo ? null : activeCal(), marks: [], shifts: [[0, null]], stops: [[0, null, 'prepartita']] };
  try { await saveSession(s); } catch (e) { return msg('Non posso salvare sul telefono: ' + e.message); }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  remember();
  rec = { s, buf: [], aux: [], undo: [], n: 0, count: 0, quiet: 0, busy: 0, sec: [], t0: s.id, marks: s.marks, timer: setInterval(flush, 3000) };
  startGuard(); keepAwake(); msg('Registrazione avviata. Tieni comunque lo schermo acceso: da spento il sensore può perdere dati.'); refresh();
}
// Due stati indipendenti: giocatore dentro/fuori (shifts) e gioco attivo/fermo (stops). La registrazione non si ferma mai.
const WHY = { prepartita: 'prepartita', punizione: 'punizione', rigore: 'rigore', terra: 'giocatore a terra', fuori: 'palla fuori' /* solo vecchie sedute */, timeout: 'time-out', intervallo: 'intervallo', pausa: 'pausa lunga' }; // punizione, rigore, terra, fuori: solo vecchie sedute
const onField = () => { const a = rec.s.shifts; return !!a.length && a[a.length - 1][1] == null; };
const stopped = () => { const a = rec.s.stops, l = a[a.length - 1]; return l && l[1] == null ? l : null; };
function change(fn) {
  if (!rec) return; const now = (Date.now() - rec.t0) / 1000;
  rec.undo.push(JSON.stringify([rec.s.shifts, rec.s.stops])); if (rec.undo.length > 20) rec.undo.shift();
  fn(now); committed();
}
function committed() { rec.quiet = rec.busy = 0; saveSession(rec.s).catch(() => {}); if (navigator.vibrate) navigator.vibrate(60); msg(''); drawField(); }
const toggleField = () => change(now => { const a = rec.s.shifts; if (onField()) a[a.length - 1][1] = now; else a.push([now, null]); });
const resume = () => { if (rec && stopped()) change(now => { stopped()[1] = now; }); };
const stopPlay = why => { if (rec && !(stopped() && stopped()[2] === why)) change(now => { const l = stopped(); if (l) l[1] = now; rec.s.stops.push([now, null, why]); }); };
function undo() { if (!rec || !rec.undo.length) return; [rec.s.shifts, rec.s.stops] = JSON.parse(rec.undo.pop()); committed(); }
function drawField() {
  const now = (Date.now() - rec.t0) / 1000, a = rec.s.shifts, l = a[a.length - 1], on = onField(), st = stopped(), t = IMU.timing(a.length ? a : [[0, 0]], rec.s.stops, now), cur = t.turns[t.turns.length - 1];
  $('field').className = on ? 'on' : 'off'; $('fstate').textContent = on ? 'In campo' : 'In panchina'; $('fact').textContent = on ? '⇄  Sostituzione: ESCE' : '⇄  Sostituzione: ENTRA';
  $('time').textContent = clock(on ? (cur && cur.end >= now - 0.01 ? cur.eff : 0) : now - (l ? l[1] : 0));
  $('meff').textContent = clock(t.eff); $('mfield').textContent = t.turns.length; $('mclock').textContent = clock(t.clock); $('mper').textContent = 'Gioco ' + t.period + '° tempo';
  const pre = st && st[2] === 'prepartita';
  $('play').className = st ? 'halt' : ''; $('pstate').textContent = pre ? 'Inizia gioco' : st ? 'Riprendi gioco' : 'Gioco in corso'; $('pwhy').textContent = pre ? 'Tocca al fischio d’inizio' : st ? 'Fermo per ' + WHY[st[2]] + ', ' + clock(now - st[0]) : 'Fermalo solo per le pause qui sotto';
  $('play').disabled = !st; document.querySelectorAll('[data-why]').forEach(b => { b.setAttribute('aria-pressed', !!st && st[2] === b.dataset.why); b.disabled = !!pre; });
  $('undo').disabled = !rec.undo.length;
  $('hint').textContent = st && !pre && on && rec.busy >= 5 ? 'Si sta muovendo molto: tocca Riprendi gioco' : !st && on && rec.quiet >= 20 ? 'Fermo da ' + rec.quiet + ' s: è uscito o il gioco è fermo?' : !st && !on && rec.busy >= 8 ? 'Si sta muovendo molto: è rientrato?' : '';
}
// Eventi: l'istante è quello del primo tocco, il tipo si sceglie dopo. Senza scelta entro 8 secondi resta un segno semplice.
const EVT = { golfatto: 'Gol fatto', golsubito: 'Gol subito', tiro: 'Tiro', colpo: 'Colpo o fastidio' };
const evOf = m => typeof m === 'number' ? { t: m, k: '' } : m;      // le vecchie sedute hanno solo l'orario
let evTimer = 0;
function mark() {
  if (!rec) return; rec.marks.push({ t: (Date.now() - rec.t0) / 1000, k: '' }); saveMarks();
  $('evbox').hidden = false; $('evask').textContent = 'Che cosa è successo?'; clearTimeout(evTimer); evTimer = setTimeout(closeEv, 8000); refresh();
}
function saveMarks() { rec.s.marks = rec.marks; saveSession(rec.s).catch(() => {}); }
function closeEv() { clearTimeout(evTimer); $('evbox').hidden = true; refresh(); }
function choose(k) { if (rec && rec.marks.length) { if (k === 'annulla') rec.marks.pop(); else rec.marks[rec.marks.length - 1].k = k; saveMarks(); if (navigator.vibrate) navigator.vibrate(60); } closeEv(); }
function showMarks(s, r) {
  const L = (s.marks || []).map(evOf), b = $('evrows'); $('evcard').hidden = !L.length; b.replaceChildren();
  L.forEach((m, i) => {
    const t = IMU.timing(s.shifts, s.stops, m.t), n = r.time.turns.findIndex(x => m.t >= x.start && m.t <= x.end), cur = t.turns[t.turns.length - 1], tr = el('tr'), del = el('button', 'del', 'Togli'), td = el('td');
    del.onclick = async () => { if (!sure(del, 'Sicuro?', () => { del.textContent = 'Togli'; })) return; s.marks.splice(i, 1); await saveSession(s); showReport(s.id); }; td.append(del);
    tr.append(el('th', '', EVT[m.k] || 'Segno'), el('td', '', t.period + 'T ' + clock(t.clock)), el('td', '', n >= 0 ? (n + 1) + '°, dopo ' + clock(cur ? cur.eff : 0) : 'in panchina'), td); b.append(tr);
  });
}
document.addEventListener('visibilitychange', () => {
  if (!rec) return; if (document.visibilityState !== 'visible') return flush();
  keepAwake(); if (guard && guard.paused) guard.play().catch(() => {}); drawField();
  const hole = (Date.now() - lastRx) / 1000; if (rec.s.kind !== 'time' && lastRx && hole > 3) msg('Minuti e turni sono salvi, ma il sensore non trasmette da ' + clock(hole) + '.');
});
addEventListener('pagehide', flush);
/* ---------- protezione durante la partita ---------- */
// Un suono non udibile fa considerare l'app "in riproduzione": Android tende a non sospenderla a schermo spento. Non è una garanzia.
let guard = null;
function startGuard() {
  try {
    if (!guard) {
      const n = 8000, v = new DataView(new ArrayBuffer(44 + n * 2)), w = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, n, true); v.setUint32(28, n * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(40 * Math.sin(2 * Math.PI * 40 * i / n)), true);
      guard = new Audio(URL.createObjectURL(new Blob([v], { type: 'audio/wav' }))); guard.loop = true;
    }
    guard.play().catch(() => {});
    if ('mediaSession' in navigator) { navigator.mediaSession.metadata = new MediaMetadata({ title: 'Partita in registrazione', artist: 'Futsal IMU' }); ['pause', 'stop'].forEach(a => { try { navigator.mediaSession.setActionHandler(a, () => { if (rec) guard.play().catch(() => {}); }); } catch (e) {} }); }
  } catch (e) {}
  history.pushState({ rec: 1 }, '');
}
function stopGuard() { if (guard) guard.pause(); }
addEventListener('popstate', () => { if (rec) { history.pushState({ rec: 1 }, ''); msg('Partita in corso: il tasto Indietro è bloccato. Per chiudere usa Fine partita.'); } });
// Seduta rimasta aperta: app chiusa, tablet riavviato, pagina scaricata dalla memoria
async function closeSession(s) {
  const end = Math.max(s.seen || 0, s.id), T = (end - s.id) / 1000; if (s.stops && s.stops.length === 1 && s.stops[0][1] == null) s.stops = [];
  [...(s.shifts || []), ...(s.stops || [])].forEach(x => { if (x[1] == null) x[1] = Math.max(x[0], T); }); s.end = end; await saveSession(s);
}
async function findOpen() {
  const all = (await tx('sessions', 'readonly', o => o.getAll())).filter(s => !s.end && s.shifts); if (!all.length || rec) return;
  const s = all.pop(); for (const o of all) await closeSession(o); if (Date.now() - s.id > 4 * 3600e3) return closeSession(s);
  $('opentxt').textContent = 'Partita ancora aperta: ' + s.player + ', iniziata alle ' + new Date(s.id).toLocaleTimeString('it-IT', { timeStyle: 'short' }) + '.'; $('openbox').hidden = false;
  $('goon').onclick = () => resumeSession(s); $('close').onclick = async () => { $('openbox').hidden = true; await closeSession(s); showReport(s.id); };
}
async function resumeSession(s) {
  if (rec) return; startGuard(); $('openbox').hidden = true; show('live');
  $('player').value = s.player === 'Senza nome' ? '' : s.player; $('mass').value = s.mass || ''; $('born').value = (getP(s.player) || {}).born || '';
  const c = await tx('chunks', 'readonly', o => o.getAll(range(s.id)));
  rec = { s, buf: [], aux: [], undo: [], n: c.length ? c[c.length - 1].n + 1 : 0, count: c.reduce((a, x) => a + x.data.length / COLS, 0), quiet: 0, busy: 0, sec: [], t0: s.id, marks: s.marks || [], timer: setInterval(flush, 3000) };
  keepAwake(); refresh(); msg(s.kind === 'time' ? 'Partita ripresa: i minuti hanno continuato a contare.' : 'Partita ripresa: i minuti hanno continuato a contare. Ora ricollega il sensore.');
}
addEventListener('beforeunload', e => { if (rec) e.preventDefault(); });

/* ---------- giocatori ---------- */
let players = []; try { players = JSON.parse(localStorage.getItem('players')) || []; } catch (e) {}
const num = v => parseFloat(String(v).replace(',', '.')) || 0, getP = n => players.find(p => same(p.name, n));
const savePlayers = () => { players.sort((a, b) => (b.last || 0) - (a.last || 0)); try { localStorage.setItem('players', JSON.stringify(players)); } catch (e) { msg('Non riesco a salvare i giocatori su questo dispositivo.'); } drawChips(); };
// FC massima: vale quella misurata; se manca, la stima dall'anno di nascita, segnalata come tale
const ageMax = y => y > 1900 ? IMU.maxByAge(new Date().getFullYear() - y) : 0;
// Il picco osservato in seduta alza la massima se la supera, e non la abbassa mai: sotto sforzo non massimale resta più basso del vero
function maxOf(p, typed) { const m = typed || p.fcmax || 0, e = ageMax(p.born), k = p.peak || 0, x = m || e; return k > x && (x || k >= 170) ? { v: k, src: 'osservata' } : { v: x, src: m ? 'misurata' : e ? 'stimata' : '' }; }
const homeP = () => { const p = getP(who()) || {}; return { ...p, born: num($('born').value) || p.born || 0 }; };
function hrData() { const p = homeP(), x = maxOf(p); return { fcmax: x.v, fcsrc: x.src, fcest: x.src === 'stimata', fcrest: p.rest || 0 }; }
function learnPeak(s, h) {
  const p = getP(s.player); if (!p || s.demo || s.imported || s.id < (p.peak0 || 0)) return; const k = IMU.peakHR(h.series), e = ageMax(p.born);
  if (!k || k > 225 || (e && k > e + 25)) return;          // fuori scala: quasi certamente un errore di lettura
  if (k > (p.peak || 0)) { p.peak = k; p.peakAt = s.id; savePlayers(); }
  if (k > (s.fcmax || 0) && (s.fcmax || k >= 170)) { s.fcmax = k; s.fcsrc = 'osservata'; s.fcest = false; }
}
let restRun = 0;
async function measureRest() {
  const b = $('restgo'), say = t => { $('restmsg').textContent = t; }; if (restRun) { restRun = 0; return; } if (rec) return say('Prima termina la registrazione.');
  if (!hrOn) await connectHR(); if (!hrOn) return say('Serve una fascia cardio collegata, oppure Movesense.');
  const run = restRun = Date.now(), h = []; let last = 0; b.textContent = 'Annulla misura';
  for (let i = 180; i > 0 && restRun === run; i--) { say('Sdraiato o seduto, fermo e in silenzio: ' + clock(i) + (bpm ? ', ora ' + bpm + ' bpm' : '')); await wait(1000); if (lastHr !== last && bpm >= 30) { last = lastHr; h.push([(lastHr - run) / 1000, bpm]); } }
  b.textContent = 'Misura a riposo, 3 minuti'; if (restRun !== run) return say('Misura annullata.'); restRun = 0;
  const v = IMU.restHR(h); if (h.length < 120 || !v) return say('Troppi battiti persi: inumidisci gli elettrodi e riprova.'); if (v > 110) return say('Valore di ' + v + ' bpm, troppo alto per essere a riposo. Aspetta qualche minuto e riprova.');
  $('prest').value = v; cardZones(); say('Misurata: ' + v + ' bpm. Tocca Salva.');
}
function showEst() { const x = maxOf(homeP()); $('fcnote').textContent = x.v ? 'FC massima ' + x.src + ': ' + x.v + ' bpm' : ''; }
function cardZones() {
  const e = ageMax(num($('pborn').value)), y = maxOf({ ...curP, fcmax: 0, born: num($('pborn').value) }, num($('pfc').value)), x = y.v, r = num($('prest').value), ok = x > 0 && r > 0 && r < x, b = $('pzones'); b.replaceChildren(); $('pzbox').hidden = !ok; $('pfc').placeholder = e ? 'stima ' + e : '';
  $('peakbox').hidden = !(curP && curP.peak); if (curP && curP.peak) $('peaktxt').textContent = 'Picco osservato: ' + curP.peak + ' bpm, il ' + new Date(curP.peakAt).toLocaleDateString('it-IT') + '.';
  if (!ok) return; $('pzinfo').textContent = 'FC massima ' + x + (y.src === 'stimata' ? ' stimata dall’età, può sbagliare di 10 battiti o più' : ', ' + y.src) + ', a riposo ' + r + '.';
  [.9, .8, .7, .6, .5].forEach(q => { const tr = el('tr'); tr.append(el('th', '', Math.round(q * 100) + '–' + Math.round(q * 100 + 10) + '%'), el('td', '', Math.round(IMU.karvonen(x, r, q)) + '–' + Math.round(IMU.karvonen(x, r, q + .1)) + ' bpm')); b.append(tr); });
}
function remember() {      // all'avvio di una registrazione aggiorna la scheda del giocatore
  const n = who(); if (!n) return; let p = getP(n); if (!p) players.push(p = { name: n });
  Object.assign(p, { mass: num($('mass').value) || p.mass || 0, born: num($('born').value) || p.born || 0, pos: cfg.pos, last: Date.now() }); savePlayers();
}
function pick(p) {
  $('player').value = p.name; $('mass').value = p.mass ? String(p.mass).replace('.', ',') : ''; $('born').value = p.born || '';
  if (POS[p.pos] && p.pos !== 'dorso') { cfg.pos = p.pos; $('profile').value = cfg.pos; initSettings(); saveCfg(); } drawChips(); refresh();
}
function drawChips() { showEst(); $('chips').replaceChildren(...players.slice(0, 8).map(p => { const b = el('button', 'chip', p.name); b.setAttribute('aria-pressed', same(p.name, who())); b.onclick = () => pick(p); return b; })); }
const sessionsOf = async n => (await tx('sessions', 'readonly', o => o.getAll())).filter(s => !s.demo && same(s.player, n)).reverse();
async function renderPlayers() {
  const all = await tx('sessions', 'readonly', o => o.getAll()), box = $('plist'); box.replaceChildren(); $('pcard').hidden = true; $('pall').hidden = false;
  if (!players.length) box.append(el('p', 'muted', 'Nessun giocatore. Aggiungine uno, o scrivi il nome quando avvii una registrazione.'));
  players.forEach(p => { const n = all.filter(s => !s.demo && same(s.player, p.name)).length, b = el('button', 'row'); b.append(el('strong', '', p.name), el('span', 'muted', n === 1 ? '1 seduta' : n + ' sedute')); b.onclick = () => openPlayer(p); box.append(b); });
}
let curP = null;
async function openPlayer(p) {
  curP = p; $('pall').hidden = true; $('pcard').hidden = false; $('pmsg').hidden = true; $('ptitle').textContent = p.name || 'Nuovo giocatore'; $('pname').value = p.name; $('pmass').value = p.mass || ''; $('pfc').value = p.fcmax || ''; $('pborn').value = p.born || ''; $('prest').value = p.rest || ''; cardZones(); $('pdel').hidden = $('puse').hidden = !p.name;
  const L = p.name ? await sessionsOf(p.name) : [], tb = $('psess'); tb.replaceChildren(); $('phist').hidden = !L.length;
  L.forEach(s => { const m = s.sum || {}, r = (x, d) => m.min >= 1 && x != null ? n1(x / (d || 1)) : '–', mo = s.kind !== 'time', tr = el('tr'), b = el('button', 'link', new Date(s.id).toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: '2-digit' })); b.onclick = () => showReport(s.id); const th = el('th'); th.append(b);
    tr.append(th, el('td', '', mo ? posOf(s) === 'sterno' ? 'sterno' : posOf(s) === 'fascia' ? 'fascia' : 'T1/T2' : 'solo min.'), el('td', '', m.min != null ? clock(m.min * 60) : '–'), el('td', '', mo ? r(m.acc, m.min) : '–'), el('td', '', mo ? r(m.dec, m.min) : '–'), el('td', '', mo ? r(m.load) : '–'), el('td', '', m.hr ? String(Math.round(m.hr)) : '–')); tb.append(tr); });
}
async function savePlayer() {
  const n = $('pname').value.trim(), old = curP.name, say = t => { $('pmsg').textContent = t; $('pmsg').hidden = false; };
  if (!n) return say('Scrivi un nome.'); const o = getP(n); if (o && o !== curP) return say('Esiste già un giocatore con questo nome.');
  const born = num($('pborn').value), rest = num($('prest').value), mx = num($('pfc').value), Y = new Date().getFullYear();
  if (born && !(born >= Y - 90 && born <= Y - 10)) return say('Controlla l’anno di nascita, per esempio 2004.');
  if (rest && !(rest >= 30 && rest <= 110)) return say('Controlla la FC a riposo: di solito è tra 40 e 80.');
  if (mx && !(mx >= 120 && mx <= 230)) return say('Controlla la FC massima.');
  if (old && old !== n) for (const s of await sessionsOf(old)) { s.player = n; await saveSession(s); }
  if (old && same($('player').value, old)) $('player').value = n;
  Object.assign(curP, { name: n, mass: num($('pmass').value), fcmax: mx, born, rest }); if (!players.includes(curP)) { curP.last = Date.now(); players.push(curP); } savePlayers(); renderPlayers();
}

/* ---------- aggiornamento ---------- */
async function latest_version() { const t = await (await fetch('sw.js?v=' + Date.now(), { cache: 'no-store' })).text(), m = /futsal-imu-(\d+)/.exec(t); return m ? +m[1] : 0; }
// All'apertura e al ritorno in primo piano, al massimo ogni 10 minuti. Senza rete non dice nulla.
let checkedAt = 0;
async function checkUpdate() {
  if (rec || !('serviceWorker' in navigator) || Date.now() - checkedAt < 600e3) return;
  try { const n = await latest_version(); checkedAt = Date.now(); if (n > VERSION && !rec) { $('updtxt').textContent = 'È disponibile la versione ' + n + ' dell’app.'; $('updbox').hidden = false; } } catch (e) {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate(); });
async function updateApp() {
  const say = t => { $('umsg').textContent = t; if (!$('updbox').hidden) $('updtxt').textContent = t; }; if (rec) return say('Prima termina la registrazione.');
  $('update').disabled = true; say('Controllo…');
  try {
    const n = await latest_version(); if (n <= VERSION) { say('Hai già l’ultima versione.'); $('update').disabled = false; return; }
    say('Scarico la versione ' + n + '…'); const reg = await navigator.serviceWorker.getRegistration(); if (!reg) return location.reload();
    const done = new Promise(ok => { navigator.serviceWorker.addEventListener('controllerchange', ok, { once: true }); setTimeout(ok, 20000); });
    await reg.update(); if (reg.installing || reg.waiting) await done;   // se è già scaricata basta ricaricare
    if (rec) { $('update').disabled = false; return say('Versione scaricata: sarà attiva alla prossima apertura, dopo la registrazione.'); }   // mai ricaricare durante una partita
    location.reload();
  } catch (e) { say('Aggiornamento non riuscito: controlla la connessione e riprova.'); $('update').disabled = false; }
}

/* ---------- interfaccia ---------- */
const msg = t => { $('msg').textContent = t; $('msg').hidden = !t; };
const clock = s => { s = Math.max(0, Math.floor(s)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
const n1 = x => x.toFixed(1).replace('.', ',');
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
function refresh() {
  $('connect').textContent = linked ? 'Scollega' : 'Collega sensore'; $('connect').disabled = !!rec;
  $('rec').disabled = !linked && !rec; $('rec').textContent = rec ? 'Fine partita e report' : 'Avvia registrazione'; $('rec').classList.toggle('stop', !!rec);
  document.body.classList.toggle('recording', !!rec); document.body.classList.toggle('nolink', !!rec && rec.s.kind !== 'time' && !linked && !wantLink); if (rec) $('openbox').hidden = $('updbox').hidden = true; $('live-field').hidden = !rec; if (rec) drawField();
  const c = activeCal(); $('calib').disabled = !linked || !!rec;
  $('calstate').textContent = c ? 'Calibrato alle ' + new Date(c.at).toLocaleTimeString('it-IT', { timeStyle: 'short' }) + '. Ripeti se il sensore si sposta.' : 'Da calibrare, a sensore indossato.';
  document.querySelectorAll('[data-pos]').forEach(b => { b.setAttribute('aria-pressed', b.dataset.pos === cfg.pos); b.disabled = !!rec || !$('calbox').hidden; });
  const ask = !!rec && !$('evbox').hidden; if (!rec) $('evbox').hidden = true; $('mark').hidden = !rec || ask; $('rec').hidden = ask || (!rec && !linked);
  $('mark').textContent = 'Segna evento' + (rec && rec.marks.length ? ' (' + rec.marks.length + ')' : ''); $('player').disabled = $('mass').disabled = $('born').disabled = !!rec;
  $('connect').disabled = !!rec && (linked || wantLink); $('solo').hidden = linked || !!rec; $('hrc').hidden = !!rec || (linked && kind === 'movesense'); $('hrc').textContent = wantHr ? 'Scollega fascia cardio' : 'Collega fascia cardio';
  // un solo pulsante pieno alla volta: il prossimo passo
  $('connect').className = linked ? 'quiet' : 'go'; $('calib').className = linked && !c ? 'go' : ''; $('rec').classList.toggle('go', !rec && linked && !!c); $('got').hidden = !rec;
  $('cells').hidden = !linked && !hrOn; $('fcbox').hidden = !hrOn && !wantHr; if (!linked) $('battnote').hidden = true;
  $('next').textContent = !linked ? (wantLink ? 'Tieni il sensore acceso e vicino.' : 'Accendi il sensore e collegalo.') : !c ? 'Fai indossare il sensore, poi calibra.' : 'Pronto. Avvia la registrazione prima del fischio d’inizio.';
}
let lastRx0 = 0, lastCount = 0, lastTick = Date.now();
setInterval(() => {
  const now = Date.now(), hz = (rx - lastCount) / (now - lastTick) * 1000; lastCount = rx; lastTick = now;
  const live = latest && now - lastRx < 1500;
  const real = Math.round(freshN / Math.max(1, rx - lastRx0) * hz); freshN = 0; lastRx0 = rx; const rep = live && real < hz * .7;
  $('hz').textContent = live ? Math.round(hz) + ' Hz' + (rep ? ', solo ' + real + ' reali' : '') : '–'; $('hz').classList.toggle('warn', !!live && (hz < moRate * .9 || rep));
  $('acc').textContent = live ? Math.hypot(latest[0], latest[1], latest[2]).toFixed(2).replace('.', ',') + ' g' : '–';
  $('az').textContent = live ? latest[2].toFixed(2).replace('.', ',') + ' g' : '–';
  if (live) { put('vacc', latest.slice(0, 3), 2, ' g'); put('vgyr', latest.slice(3, 6), 0, ' °/s'); if (kind === 'wit') put('vang', latest.slice(6, 9), 1, '°'); else ['vang', 'vmag', 'vq', 'vtemp'].forEach(i => $(i).textContent = '–'); }
  const beat = hrOn && bpm > 0 && now - lastHr < 5000; $('fc').textContent = beat ? bpm : '–';
  if (rec) {
    const x = rec.sec; rec.sec = [];
    if (x.length > 10) { const m = x.reduce((s, v) => s + v, 0) / x.length, sd = Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / x.length); rec.quiet = sd < 0.08 ? rec.quiet + 1 : 0; rec.busy = sd > 0.35 ? rec.busy + 1 : 0; }
    drawField();
  }
  if (rec) $('got').textContent = (beat ? 'FC ' + bpm + ' bpm. ' : hrOn || wantHr ? 'FC assente. ' : '') + (rec.s.kind === 'time' ? 'Senza sensore di movimento' : 'Dati ricevuti: ' + Math.min(100, Math.round(rec.count / Math.max(1, (now - rec.t0) / 1000 * rec.s.rate) * 100)) + '%'); else $('got').textContent = 'In attesa';
}, 1000);
function show(v) {
  document.querySelectorAll('main>section').forEach(s => s.hidden = s.id !== v);
  document.querySelectorAll('nav button').forEach(b => b.setAttribute('aria-current', b.dataset.v === v || ((v === 'report' || v === 'imp') && b.dataset.v === 'list') ? 'page' : 'false'));
  if (v === 'list') renderList(); if (v === 'players') renderPlayers(); if (v === 'live') drawChips(); scrollTo(0, 0);
}
async function renderList() {
  const all = (await tx('sessions', 'readonly', o => o.getAll())).reverse(), box = $('sessions'); box.replaceChildren();
  if (!all.length) box.append(el('p', 'muted', 'Nessuna seduta. Registrane una, importa un file o crea la seduta demo.'));
  all.forEach(s => {
    const b = el('button', 'row'); b.append(el('strong', '', s.player), el('span', 'muted', new Date(s.id).toLocaleString('it-IT', { dateStyle: 'medium', timeStyle: 'short' })));
    b.onclick = () => showReport(s.id); box.append(b);
  });
}
async function store(player, d, extra) {
  const s = { id: Date.now(), end: Date.now(), player, mass: parseFloat($('mass').value.replace(',', '.')) || 0, rate: cfg.rate, pos: cfg.pos, mount: POS[cfg.pos].mount, marks: [], ...extra };
  await saveSession(s); await saveChunk(s.id, 0, d); showReport(s.id);
}
let cur = null;
async function showReport(id) {
  const s = await tx('sessions', 'readonly', o => o.get(id)), { d, aux } = await loadData(id);
  const r = IMU.analyze(d, { ...thr(), ...cfg.prof[posOf(s)], rate: s.rate, mount: s.mount, cal: s.cal, shifts: s.shifts, stops: s.stops, clock: s.clock, mass: s.mass, total: s.dur || (s.imported && s.kind !== 'time') || s.demo || !s.end ? s.dur || 0 : (s.end - s.id) / 1000 }); cur = { s, d, aux, r }; show('report');
  if (s.end) { const hh = IMU.heart(aux, r.time, 0, r.duration); if (hh) learnPeak(s, hh); s.sum = { min: r.time.eff / 60, acc: r.events.filter(e => e.type === 'acc').length, dec: r.events.filter(e => e.type === 'dec').length, load: r.load.perMin, hr: hh && hh.all ? hh.all.mean : 0 }; saveSession(s).catch(() => {}); }
  const of = t => r.events.filter(e => e.type === t), cod = of('cod'), max = (a, k) => a.length ? Math.max(...a.map(e => e[k])) : 0;
  $('rname').textContent = s.player;
  $('rmeta').textContent = new Date(s.id).toLocaleDateString('it-IT', { dateStyle: 'long' }) + ', durata ' + clock(r.duration) + ' min' + ', ' + (s.kind === 'time' ? 'senza sensore di movimento' : (s.kind === 'movesense' ? 'Movesense, ' : s.kind === 'file' ? 'dati da file, ' : '') + POS[posOf(s)].name + (s.cal ? ', calibrato' : ', non calibrato'));
  $('flip').hidden = !!s.cal || s.kind === 'time'; $('report').classList.toggle('nomotion', s.kind === 'time'); showHeart(s, r, aux); showMarks(s, r);
  $('rdemo').hidden = !s.demo;
  const lost = 100 - r.received * 100, q = $('rquality');
  q.textContent = 'Dati ricevuti ' + n1(r.received * 100) + '% a ' + Math.round(r.realRate) + ' Hz, ' + r.playGaps.length + ' interruzioni in campo.' + (lost > 5 ? ' Troppi dati persi: i conteggi sono sottostimati.' : '') + (s.kind !== 'time' && r.fresh < .7 ? ' Il sensore ripete i valori: solo ' + Math.round(r.fresh * r.realRate) + ' misure nuove al secondo. Conteggi, impatti e carico non sono affidabili.' : '') + (r.glitches ? ' Corretti ' + r.glitches + ' falsi picchi dovuti al cambio di scala del sensore.' : '') + (s.file && s.file.notes ? s.file.notes.map(x => ' ' + x).join('') : '');
  $('unjoin').hidden = !(s.file && s.file.joined);
  q.classList.toggle('warn', lost > 5 || r.fresh < .7);
  const A = of('acc'), D = of('dec');
  $('nacc').textContent = A.length; $('pacc').textContent = A.length ? 'picco ' + n1(max(A, 'peak')) + ' m/s²' : '';
  $('ndec').textContent = D.length; $('pdec').textContent = D.length ? 'picco ' + n1(max(D, 'peak')) + ' m/s²' : '';
  const Lt = of('lat'), left = Lt.filter(e => e.dir > 0).length;
  $('nlat').textContent = Lt.length; $('plat').textContent = left + ' sx, ' + (Lt.length - left) + ' dx';
  const lin = r.events.filter(e => e.type !== 'cod'), rows = (id, data) => { const b = $(id); b.replaceChildren(); data.forEach(([h, ...c]) => { const tr = el('tr'); tr.append(el('th', '', h), ...c.map(x => el('td', '', x))); b.append(tr); }); };
  rows('introws', [['Fino a 3 m/s²', 0, 3], ['3–4 m/s²', 3, 4], ['Oltre 4 m/s²', 4, 1e9]].map(([l, a, b]) => [l, ...[A, D, Lt].map(g => g.filter(e => e.peak >= a && e.peak < b).length)]));
  rows('dirrows', r.sectors.map(x => [x.name, x.n, x.n ? n1(x.mean) : '–', x.n ? n1(x.max) : '–', n1(x.dv)]));
  const ld = r.load, im = (a, b) => r.impacts.filter(e => e.peak >= a && e.peak < b).length, pc = x => Math.round(x * 100) + '%';
  rows('loadrows', [['Carico totale', n1(ld.total) + ' u.a.'], ['Carico al minuto in campo', n1(ld.perMin) + ' u.a./min'], ['Carico al minuto in movimento', n1(ld.perMove) + ' u.a./min'], ['Minuto più intenso', n1(ld.peakMin) + ' u.a./min'], ['Quota verticale', pc(ld.share[2])], ['Quota avanti-indietro', pc(ld.share[0])], ['Quota laterale', pc(ld.share[1])],
    ['Impatti fino a 5 g', im(0, 5) + ' volte'], ['Impatti 5–8 g', im(5, 8) + ' volte'], ['Impatti oltre 8 g', im(8, 1e9) + ' volte'], ['Spinta orizzontale di picco', s.mass > 0 ? Math.round(max(lin, 'force')) + ' N (' + s.mass + ' kg)' : 'manca il peso']]);
  const tm = r.time, N = r.turns.length, avg = N ? tm.eff / N : 0;
  $('rmin').replaceChildren(clock(tm.eff), el('small', '', ' min'));
  rows('minrows', [['In movimento', clock(r.move) + ' min' + (tm.eff > 1 ? ' (' + Math.round(r.move / tm.eff * 100) + '%)' : '')], ...tm.periods.map((p, i) => ['In campo ' + (i + 1) + '° tempo', clock(p.eff) + ' min']), ['Quota di gioco', tm.match > 1 ? Math.round(tm.eff / tm.match * 100) + '%' : '–'], ['Turni', N], ['Turno medio', clock(avg) + ' min'], ['Turno più lungo', clock(max(r.turns, 'eff')) + ' min']]);
  const zp = x => clock(x) + (tm.eff > 1 ? ' (' + Math.round(x / tm.eff * 100) + '%)' : '');
  rows('zonerows', [['Quasi fermo', '< ' + n1(cfg.prof[posOf(s)]?.rest || IMU.DEFAULTS.rest), zp(r.rest)], ['Lieve, cammino lento', '< 91', zp(r.zones[0])], ['Moderato', '91–414', zp(r.zones[1])], ['Intenso', '≥ 414', zp(r.zones[2])]]);
  const groups = Object.keys(WHY).filter(k => k !== 'prepartita').map(k => [k, tm.stops.filter(x => x[2] === k)]).filter(x => x[1].length);
  $('stopbox').hidden = !groups.length; rows('stoprows', groups.map(([k, L]) => [WHY[k][0].toUpperCase() + WHY[k].slice(1), L.length, clock(L.reduce((q, x) => q + x[1] - x[0], 0))]));
  rows('turnrows', r.turns.map((x, i) => [(i + 1) + '° (' + x.period + 'T)', clock(x.eff), clock(x.move), ...(s.kind === 'time' ? ['–', '–', '–', '–'] : [x.acc, x.dec, x.cod, n1(x.perMin)])]));
  if (s.kind === 'time') { document.querySelectorAll('#turnrows tr').forEach(t => { t.children[2].textContent = '–'; }); $('minrows').firstElementChild.remove(); return; }
  drawRose(r); drawLoad(r);
  $('ncod').textContent = cod.length; $('pcod').textContent = cod.filter(e => e.braked).length + ' con frenata';
  const tb = $('codrows'); tb.replaceChildren();
  [['Fino a 60°', 0, 60], ['60–120°', 60, 120], ['Oltre 120°', 120, 1e9]].forEach(([l, a, b]) => {
    const g = cod.filter(e => e.angle >= a && e.angle < b), tr = el('tr'); tr.append(el('th', '', l), el('td', '', g.filter(e => e.side === 'sx').length), el('td', '', g.filter(e => e.side === 'dx').length)); tb.append(tr);
  });
  drawTimeline(r, s);
  const ev = $('events'); ev.replaceChildren();
  r.events.slice(0, 300).forEach(e => {
    const li = el('li', e.type); li.append(el('time', '', clock(e.t)), el('span', '', e.type === 'cod' ? 'Cambio a ' + (e.side === 'sx' ? 'sinistra' : 'destra') : (e.type === 'acc' ? 'Accelerazione' : e.type === 'dec' ? 'Frenata' : 'Laterale') + ', ' + r.sectors[e.sector].name.toLowerCase()), el('b', '', e.type === 'cod' ? Math.round(e.angle) + '°' : n1(e.peak) + ' m/s²')); ev.append(li);
  });
  $('evcount').textContent = 'Elenco eventi (' + r.events.length + (r.events.length > 300 ? ', mostrati i primi 300' : '') + ')';
}
function showHeart(s, r, aux) {
  const h = IMU.heart(aux, r.time, s.fcmax, r.duration, s.fcrest); $('hrbox').hidden = !h; if (!h) return;
  const body = (id, data) => { const b = $(id); b.replaceChildren(); data.forEach(([a, ...c]) => { const tr = el('tr'); tr.append(el('th', '', a), ...c.map(x => el('td', '', x))); b.append(tr); }); }, v = x => x == null ? '–' : Math.round(x), pc = x => s.fcmax ? ' (' + Math.round(x / s.fcmax * 100) + '%)' : '';
  body('hrrows', [['Media in campo', h.all ? v(h.all.mean) + ' bpm' + pc(h.all.mean) : '–'], ['Picco in campo', h.all ? v(h.all.peak) + ' bpm' + pc(h.all.peak) : '–'], ['Tempo in campo coperto', Math.round(h.covered * 100) + '%'], ...(s.fcmax ? [['Carico cardiaco (Edwards)', n1(h.trimp) + ' u.a.'], ['FC massima usata', s.fcmax + ' bpm' + (s.fcsrc ? ', ' + s.fcsrc : '')], ...(h.reserve ? [['FC a riposo', s.fcrest + ' bpm']] : [])] : [])]);
  $('zhead').textContent = h.reserve ? 'Zona, % riserva (Karvonen)' : 'Zona, % FC max';
  body('hrturns', h.turns.map((x, i) => [(i + 1) + '°', v(x.mean), v(x.peak), v(x.rec30), v(x.rec60)]));
  $('zonebox').hidden = !s.fcmax; if (s.fcmax) body('hrzones', ['Sotto 50%', '50–60%', '60–70%', '70–80%', '80–90%', '90% e oltre'].map((n, i) => [n, clock(h.zones[i])]).reverse());
  const { g, w, col } = canvas('hrchart', 150), T = Math.max(r.duration, 1), X = t => 34 + (w - 40) * t / T, lo = Math.floor(Math.min(...h.series.map(x => x[1])) / 10) * 10, hi = Math.ceil(Math.max(...h.series.map(x => x[1])) / 10) * 10 || 1, Y = b => 120 - 110 * (b - lo) / Math.max(10, hi - lo);
  g.fillStyle = col('--line'); let p = 0; [...r.time.play, [T, T]].forEach(([a, b]) => { g.fillRect(X(p), 10, X(a) - X(p), 110); p = b; });
  g.strokeStyle = col('--dec'); g.lineWidth = 2; g.beginPath(); h.series.forEach((x, i) => { const go = i && x[0] - h.series[i - 1][0] < 5 ? 'lineTo' : 'moveTo'; g[go](X(x[0]), Y(x[1])); }); g.stroke();
  g.fillStyle = col('--muted'); g.fillText(hi, 6, 16); g.fillText(lo, 6, 122); g.fillText('bpm', 6, 142); g.fillText('00:00', 34, 142); g.textAlign = 'right'; g.fillText(clock(T), w - 6, 142);
}
function canvas(id, h) {
  const c = $(id), w = c.clientWidth, k = devicePixelRatio || 1; c.width = w * k; c.height = h * k;
  const g = c.getContext('2d'), css = getComputedStyle(document.documentElement); g.scale(k, k); g.font = '12px system-ui';
  return { g, w, col: n => css.getPropertyValue(n).trim() };
}
// Raggio = somma delle variazioni di velocità in quella direzione; avanti è in alto
function drawRose(r) {
  const { g, w, col } = canvas('rose', 270), cx = w / 2, cy = 135, R = 98, top = Math.max(1e-6, ...r.sectors.map(x => x.dv));
  g.strokeStyle = col('--line'); [R / 2, R].forEach(q => { g.beginPath(); g.arc(cx, cy, q, 0, 7); g.stroke(); });
  r.sectors.forEach((x, i) => { const a = -Math.PI / 2 - i * Math.PI / 4, q = R * x.dv / top; g.fillStyle = col([0, 1, 7].includes(i) ? '--acc' : [3, 4, 5].includes(i) ? '--dec' : '--lat'); g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, q, a - .37, a + .37); g.fill(); });
  g.fillStyle = col('--muted'); g.textAlign = 'center'; g.fillText('Avanti', cx, 26); g.fillText('Indietro', cx, 254);
  g.textAlign = 'right'; g.fillText('Sinistra', cx - R - 8, cy + 4); g.textAlign = 'left'; g.fillText('Destra', cx + R + 8, cy + 4);
}
function drawLoad(r) {
  const { g, w, col } = canvas('loadchart', 130), B = r.load.bins, top = Math.max(1e-6, ...B), bw = (w - 12) / B.length;
  g.fillStyle = col('--cod'); B.forEach((x, i) => { const y = 95 * x / top; g.fillRect(6 + i * bw, 105 - y, Math.max(1, Math.min(bw - 2, 40)), y); });
  g.fillStyle = col('--line'); g.fillRect(6, 105, w - 12, 1); g.fillStyle = col('--muted'); g.fillText('1° min', 6, 122); g.textAlign = 'right'; g.fillText(B.length + '° min', w - 6, 122); g.fillText('massimo ' + n1(Math.max(0, ...B)) + ' u.a./min', w - 6, 9);
}
function drawTimeline(r, s) {
  const { g, w, col } = canvas('chart', 170);
  const T = Math.max(r.duration, 1), X = t => 6 + (w - 12) * t / T, mid = 66, top = Math.max(4, ...r.events.filter(e => e.type === 'acc' || e.type === 'dec').map(e => e.peak));
  g.fillStyle = col('--line'); let p = 0; [...r.time.play, [T, T]].forEach(([a, b]) => { g.fillRect(X(p), 0, X(a) - X(p), 146); p = b; });
  g.fillStyle = col('--gap'); r.gaps.forEach(x => g.fillRect(X(x.t), 0, Math.max(1, X(x.t + x.dur) - X(x.t)), 146));
  g.fillStyle = col('--line'); g.fillRect(6, mid, w - 12, 1); g.fillRect(6, 146, w - 12, 1);
  r.events.forEach(e => {
    if (e.type === 'lat') return;
    if (e.type === 'cod') { g.fillStyle = col('--cod'); g.beginPath(); g.arc(X(e.t), 136, 3, 0, 7); g.fill(); return; }
    const y = e.peak / top * 58; g.fillStyle = col(e.type === 'acc' ? '--acc' : '--dec'); g.fillRect(X(e.t) - 1, e.type === 'acc' ? mid - y : mid + 1, 2.5, y);
  });
  g.fillStyle = col('--muted'); r.still.forEach(x => r.time.play.forEach(([a, b]) => { const p = Math.max(a, x.t), q = Math.min(b, x.t + x.dur); if (q > p) g.fillRect(X(p), 142, Math.max(1, X(q) - X(p)), 4); }));
  g.fillStyle = col('--ink'); (s.marks || []).map(evOf).forEach(m => g.fillRect(X(m.t), 0, 1, 146));
  g.fillStyle = col('--muted'); g.fillText('00:00', 6, 163); g.textAlign = 'right'; g.fillText(clock(T) + ' min', w - 6, 163); g.fillText('altezza massima ' + n1(top) + ' m/s²', w - 6, 11);
}
async function exportCSV() {
  const name = 'futsal-imu_' + cur.s.player.replace(/[^\p{L}\d]+/gu, '-') + '_' + cur.s.id, a = el('a');
  const head = '# giocatore=' + cur.s.player + ' Hz=' + cur.s.rate + ' posizione=' + POS[posOf(cur.s)].name + ' sensore=' + (cur.s.kind || 'wit') + ' avanti=' + (cur.s.cal ? cur.s.cal.fwd.map(x => x.toFixed(4)).join(' ') : cur.s.mount) + ' peso_kg=' + (cur.s.mass || '') + ' FCmax=' + (cur.s.fcmax || '') + (cur.s.fcsrc ? '(' + cur.s.fcsrc + ')' : '') + ' FCriposo=' + (cur.s.fcrest || '') + (cur.s.diag ? ' batteria_grezza=' + (cur.s.diag.batt ?? 'nd') + ' banda=' + (cur.s.diag.band ?? 'nd') : '') + ' segni_s=' + (cur.s.marks || []).map(m => evOf(m).t.toFixed(2)).join(' ') + ' eventi=' + (cur.s.marks || []).map(evOf).map(m => (m.k || 'segno') + ':' + m.t.toFixed(2)).join(' ') + ' turni_s=' + (cur.s.shifts || []).map(([a, b]) => a.toFixed(1) + '-' + (b == null ? '' : b.toFixed(1))).join(' ') + ' interruzioni_s=' + (cur.s.stops || []).map(([a, b, r]) => r + ':' + a.toFixed(1) + '-' + (b == null ? '' : b.toFixed(1))).join(' ') + '\n';
  a.href = URL.createObjectURL(new Blob([head, ...IMU.toCSV(cur.d, cur.aux)], { type: 'text/csv' })); a.download = name + '.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function remove() {
  const b = $('delete'); if (!sure(b, 'Tocca ancora per eliminare', () => { b.textContent = 'Elimina'; })) return; b.textContent = 'Elimina';
  await tx('chunks', 'readwrite', o => o.delete(range(cur.s.id))); await tx('sessions', 'readwrite', o => o.delete(cur.s.id)); show('list');
}
function initSettings() {
  document.querySelectorAll('[data-cfg]').forEach(i => {
    const k = i.dataset.cfg, box = () => k === 'rate' ? cfg : cfg.prof[$('profile').value]; i.value = box()[k] ?? IMU.DEFAULTS[k];
    i.onchange = () => { const v = parseFloat(i.value); if (!(v > 0)) { i.value = box()[k]; return; } box()[k] = v; saveCfg(); };
  });
}
$('born').oninput = showEst; $('player').oninput = () => { drawChips(); refresh(); };
$('padd').onclick = () => openPlayer({ name: '' }); $('psave').onclick = savePlayer; $('pback').onclick = () => { restRun = 0; renderPlayers(); }; $('puse').onclick = () => { if (rec) return; pick(curP); show('live'); };
$('pdel').onclick = () => { const b = $('pdel'); if (!sure(b, 'Tocca ancora per togliere', () => { b.textContent = 'Togli dall’elenco'; })) return; b.textContent = 'Togli dall’elenco'; players = players.filter(p => p !== curP); savePlayers(); renderPlayers(); };
$('ver').textContent = VERSION; $('restgo').onclick = measureRest; $('peakclr').onclick = () => { curP.peak = 0; curP.peak0 = Date.now(); if (players.includes(curP)) savePlayers(); cardZones(); };
['pfc', 'pborn', 'prest'].forEach(i => { $(i).oninput = cardZones; });
$('update').onclick = $('updnow').onclick = updateApp; $('updlater').onclick = () => { $('updbox').hidden = true; };
$('connect').onclick = connect; $('rec').onclick = () => toggleRec(); $('mark').onclick = mark; document.querySelectorAll('[data-ev]').forEach(b => b.onclick = () => choose(b.dataset.ev)); $('solo').onclick = () => toggleRec(true); $('hrc').onclick = connectHR; $('field').onclick = toggleField; $('play').onclick = resume; $('undo').onclick = undo; document.querySelectorAll('[data-why]').forEach(b => b.onclick = () => stopPlay(b.dataset.why)); $('export').onclick = exportCSV; $('delete').onclick = remove;
$('flip').onclick = async () => { if (cur.s.kind === 'file') { cur.s.mount = cur.s.mount[0] === '-' ? cur.s.mount.slice(1) : '-' + cur.s.mount; cur.s.pos = posOf(cur.s) === 'sterno' ? 'fascia' : 'sterno'; await saveSession(cur.s); return showReport(cur.s.id); } cur.s.pos = posOf(cur.s) === 'sterno' ? 'fascia' : 'sterno'; cur.s.mount = POS[cur.s.pos].mount; await saveSession(cur.s); showReport(cur.s.id); };
$('demo').onclick = () => store('Demo', IMU.simulate(10, cfg.rate, [[70, 85], [150, 158], [330, 345], [540, 556]]).data, { demo: true, mass: 70, pos: 'fascia', mount: '-z', shifts: [[0, 200], [290, 430], [500, 600]], stops: [[0, 4, 'prepartita'], [240, 300, 'intervallo'], [360, 385, 'timeout'], [395, 430, 'pausa']] });
/* ---------- importazione da altri sensori ---------- */
let imp = null;      // { tabs, map, r, games, touched }
const comma = (x, n) => x.toFixed(n).replace('.', ','), fromComma = v => parseFloat(String(v).replace(',', '.'));
async function freeId(id) { while (await tx('sessions', 'readonly', o => o.get(id))) id++; return id; }
async function importOwn(tab) {
  const { d, aux, id, ...o } = IMUFile.own(tab), old = id && await tx('sessions', 'readonly', x => x.get(id)); if (old) { await showReport(id); return; }
  const s = { ...o, id: id || await freeId(Date.now()), imported: true }; s.end = s.id + Math.round(s.dur * 1000); await saveSession(s); await saveChunk(s.id, 0, d, aux); await showReport(s.id);
}
async function openFiles(files) {
  const box = $('lmsg'); box.hidden = false; box.textContent = 'Lettura del file…'; await wait(30);
  try {
    const tabs = []; for (const f of files) tabs.push(IMUFile.read(await f.text(), f.name));
    const mine = tabs.filter(t => t.own); if (mine.length) { for (const t of mine) await importOwn(t); box.hidden = true; return; }
    const all = await tx('sessions', 'readonly', o => o.getAll());
    imp = { tabs, map: IMUFile.guess(tabs), games: all.filter(s => s.kind === 'time' && s.end).reverse(), touched: false }; box.hidden = true; drawImport(); show('imp'); check(true);
  } catch (e) { box.textContent = e.message; box.hidden = false; }
}
const IMPKEYS = [['t', 'Tempo'], ['ax', 'Accelerazione X'], ['ay', 'Accelerazione Y'], ['az', 'Accelerazione Z'], ['gx', 'Giroscopio X'], ['gy', 'Giroscopio Y'], ['gz', 'Giroscopio Z'], ['hr', 'Battito']];
const fill = (sel, L, v) => { sel.replaceChildren(...L.map(([k, t]) => { const o = el('option', '', t); o.value = k; return o; })); sel.value = v; };
function drawImport() {
  const { tabs, map, games } = imp, L = [['', 'Nessuna'], ...tabs.flatMap((T, k) => T.cols.map((c, i) => [k + ',' + i, (tabs.length > 1 ? (k + 1) + ': ' : '') + (c || 'colonna ' + (i + 1))]))];
  $('ifile').textContent = tabs.map(t => t.name).join(' + ');
  $('iselects').replaceChildren(...IMPKEYS.concat(tabs.length > 1 ? [['tg', 'Tempo del giroscopio']] : []).map(([k, t]) => { const l = el('label', '', t), s = el('select'); fill(s, L, map[k] ? map[k].join() : ''); s.onchange = () => { map[k] = s.value ? s.value.split(',').map(Number) : null; check(); }; l.append(s); return l; }));
  const units = o => [['', 'Automatica'], ...Object.keys(o).map(k => [k, IMUFile.NAMES[k]])]; fill($('iau'), units(IMUFile.A_UNIT), ''); fill($('igu'), units(IMUFile.W_UNIT), '');
  $('irate').value = ''; $('icols').open = !['t', 'ax', 'ay', 'az', 'gx', 'gy', 'gz'].every(k => map[k]);
  $('ipos').value = cfg.pos; $('iaxis').value = POS[cfg.pos].mount; $('iname').value = who();
  fill($('igame'), [['', 'Nessuna: uso solo il file'], ...games.map(s => [String(s.id), new Date(s.id).toLocaleString('it-IT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) + ', ' + s.player])], '');
}
let checking = 0;
function check(first) { const run = ++checking; $('igo').disabled = true; $('ichecks').replaceChildren(line('wait', 'Controllo dei dati in corso…')); setTimeout(() => { if (run !== checking || !imp) return;
  try { imp.r = IMUFile.build(imp.tabs, imp.map, { rate: num($('irate').value) }); } catch (e) { imp.r = { ok: false, checks: [{ level: 'stop', text: e.message }] }; }
  const r = imp.r; imp.jumps = r.d ? IMUFile.jumps(r.d) : []; if (first && r.d) pickGame(); if (!r.ok) $('icols').open = true; align(); }, 30); }
const line = (lv, text) => { const li = el('li', lv); li.append(el('b', '', { ok: 'A posto', warn: 'Attenzione', stop: 'Bloccato', wait: 'Attendi' }[lv]), el('span', '', text)); return li; };
// Inizio del file sull'orologio della partita, in secondi
function clockOff2(s) { const r = imp.r; if (!r.abs) return null; if (r.abs === 'data') return r.start - s.id / 1000; const d = new Date(s.id); d.setHours(0, 0, 0, 0); let o = d / 1000 + r.start - s.id / 1000; if (o > 43200) o -= 86400; if (o < -43200) o += 86400; return o; }
const lenOf = s => (s.end - s.id) / 1000, game = () => imp.games.find(s => String(s.id) === $('igame').value);
// Se il file ha data e ora, propone la partita che si sovrappone
function pickGame() { const s = imp.games.find(g => { const o = clockOff2(g); return o !== null && o < lenOf(g) && o + imp.r.dur > 0; }) || (!imp.r.abs && imp.games.find(g => Date.now() - g.end < 864e5 && imp.r.dur > lenOf(g) * .6)); $('igame').value = s ? String(s.id) : ''; method(); }
function method() { const s = game(); if (!s || !imp.r.d) return; $('ialign').value = clockOff2(s) !== null ? 'clock' : imp.jumps.length && (s.marks || []).length ? 'jump' : 'same'; }
function align() {
  const s = game(), r = imp.r, L = [...r.checks], how = $('ialign').value; let off = 0, note = ''; $('inamebox').hidden = !!s; $('ialignbox').hidden = !s; $('ioff').disabled = how !== 'hand'; imp.cal = null;
  if (s && r.d) {
    const m = (s.marks || []).map(evOf)[0], c = clockOff2(s);
    if (how === 'same') note = 'Vale solo se hai avviato i due dispositivi nello stesso istante.';
    if (how === 'clock') { if (c === null) L.push({ level: 'stop', text: 'Il file non contiene data e ora: scegli un altro allineamento.' }); else { off = c; note = 'Uso l’ora scritta nel file. Se era un altro telefono, può sbagliare di qualche secondo.'; } }
    if (how === 'jump') { if (!imp.jumps.length) L.push({ level: 'stop', text: 'Non trovo i 3 salti nel file: scegli un altro allineamento.' }); else if (!m) L.push({ level: 'stop', text: 'In quella partita non c’è un evento segnato al primo salto: scegli un altro allineamento.' }); else { off = m.t - imp.jumps[0]; note = 'Salti nel file a ' + clock(imp.jumps[0]) + ', primo evento sul tablet a ' + clock(m.t) + '. Precisione: circa 1 secondo.'; } }
    if (how === 'hand') { off = fromComma($('ioff').value); note = 'Secondi tra l’avvio sul tablet e l’inizio del file. Negativo se il sensore è partito prima.'; if (isNaN(off)) { off = 0; L.push({ level: 'stop', text: 'Scrivi un numero di secondi.' }); } } else $('ioff').value = comma(off, 1);
    const T = lenOf(s), play = IMU.timing(s.shifts, s.stops, T).play, tot = play.reduce((q, [a, b]) => q + b - a, 0), cov = play.reduce((q, [a, b]) => q + Math.max(0, Math.min(b, off + r.dur) - Math.max(a, off)), 0), k = tot ? cov / tot : 0;
    L.push({ level: k < .1 ? 'stop' : k < .95 ? 'warn' : 'ok', text: 'Il file copre il ' + Math.round(k * 100) + '% dei minuti in campo.' + (k < .95 ? ' Controlla l’allineamento.' : '') });
  }
  const ax = $('iaxis').value; $('iaxisnote').textContent = 'Serve a distinguere avanti e indietro. Con l’etichetta verso l’esterno di solito è Z, ma dipende dalla marca.';
  if (ax === 'file' && r.d) { const p = IMUFile.poses(r.d, r.rate); if (!p) L.push({ level: 'stop', text: 'Non trovo la calibrazione nel file: servono 3 secondi fermo in piedi, poi 3 secondi fermo piegato di circa 45°.' }); else try { imp.cal = IMU.calibrate(p.up, p.bent); L.push({ level: 'ok', text: 'Calibrazione trovata a ' + clock(p.at) + ', inclinazione ' + Math.round(imp.cal.bend) + '°.' }); } catch (e) { L.push({ level: 'stop', text: e.message }); } }
  imp.off = off; imp.notes = L.filter(x => x.level === 'warn').map(x => x.text); $('ioffnote').textContent = note;
  const order = { stop: 0, warn: 1, ok: 2 }; $('ichecks').replaceChildren(...L.sort((a, b) => order[a.level] - order[b.level]).map(x => line(x.level, x.text)));
  $('igo').disabled = L.some(x => x.level === 'stop'); $('igo').textContent = s ? 'Unisci e crea report' : 'Crea report';
}
async function saveImport() {
  const { r, off } = imp, s = game(), ax = $('iaxis').value, pos = $('ipos').value, info = { kind: 'file', rate: r.rate, pos, mount: imp.cal ? 'z' : ax, cal: imp.cal, clock: r.each ? 'sensor' : '', file: { name: imp.tabs.map(t => t.name).join(' + '), notes: imp.notes, joined: !!s } }; $('igo').disabled = true;
  try {
    if (s) {
      const T = lenOf(s), n = r.d.length / COLS; let a = 0, b = n; while (a < n && r.d[a * COLS] + off < 0) a++; while (b > a && r.d[(b - 1) * COLS] + off > T) b--;
      const d = r.d.slice(a * COLS, b * COLS); for (let i = 0; i < d.length; i += COLS) d[i] += off;
      const has = (await loadData(s.id)).aux.length, aux = []; if (!has) for (let i = 0; i < r.aux.length; i += 6) { const t = r.aux[i] + off; if (t >= 0 && t <= T) aux.push(t, ...r.aux.slice(i + 1, i + 6)); }
      await saveChunk(s.id, 1e6, d, Float32Array.from(aux)); await saveSession({ ...s, ...info }); imp = null; return showReport(s.id);
    }
    const id = await freeId(r.abs === 'data' ? Math.round(r.start * 1000) : Date.now()), p = getP($('iname').value) || {}, x = maxOf(p);
    await saveSession({ id, end: id + Math.round(r.dur * 1000), player: $('iname').value.trim() || 'Senza nome', mass: p.mass || 0, fcmax: x.v, fcsrc: x.src, fcest: x.src === 'stimata', fcrest: p.rest || 0, marks: [], imported: true, ...info });
    await saveChunk(id, 0, r.d, r.aux); imp = null; showReport(id);
  } catch (e) { $('ichecks').prepend(line('stop', 'Salvataggio non riuscito: ' + e.message)); $('igo').disabled = false; }
}
$('file').onchange = async e => { const f = [...e.target.files]; if (f.length) await openFiles(f); e.target.value = ''; };
['iau', 'igu'].forEach(i => { $(i).onchange = () => { imp.map[i === 'iau' ? 'aUnit' : 'gUnit'] = $(i).value; check(); }; }); $('irate').onchange = () => check();
$('ipos').onchange = () => { if (!imp.touched) $('iaxis').value = POS[$('ipos').value].mount; align(); }; $('iaxis').onchange = () => { imp.touched = true; align(); };
$('igame').onchange = () => { method(); align(); }; $('ialign').onchange = () => align(); $('ioff').oninput = () => align(); $('iback').onclick = () => { imp = null; checking++; show('list'); }; $('igo').onclick = saveImport;
$('unjoin').onclick = async () => { const b = $('unjoin'), t = 'Togli i dati del sensore'; if (!sure(b, 'Tocca ancora: restano minuti ed eventi', () => { b.textContent = t; })) return; b.textContent = t; const { file, cal, ...s } = cur.s; await tx('chunks', 'readwrite', o => o.delete([s.id, 1e6])); await saveSession({ ...s, cal: null, kind: 'time', clock: '' }); showReport(s.id); };
$('reset').onclick = () => { cfg.prof[$('profile').value] = thr(); saveCfg(); initSettings(); };
$('profile').value = cfg.pos; $('profile').onchange = initSettings;
$('calib').onclick = calibrate; $('calstop').onclick = () => { calRun++; };
document.querySelectorAll('[data-pos]').forEach(b => b.onclick = () => { cfg.pos = b.dataset.pos; $('profile').value = cfg.pos; initSettings(); saveCfg(); refresh(); });
document.querySelectorAll('nav button').forEach(b => b.onclick = () => show(b.dataset.v));
initSettings(); refresh(); show('live');
(async () => {     // primo avvio: ricava i giocatori dalle sedute già salvate
  if (localStorage.getItem('players') === null) { (await tx('sessions', 'readonly', o => o.getAll())).filter(s => !s.demo && !s.imported && s.player && s.player !== 'Senza nome').forEach(s => { const p = getP(s.player); if (p) Object.assign(p, { mass: s.mass || p.mass, fcmax: s.fcmax || p.fcmax, last: s.id }); else players.push({ name: s.player, mass: s.mass || 0, fcmax: s.fcmax || 0, pos: posOf(s), last: s.id }); }); if (players.length) savePlayers(); }
  await findOpen();
  await checkUpdate();
})().catch(() => {});
let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (cur && !$('report').hidden) { showHeart(cur.s, cur.r, cur.aux); if (cur.s.kind !== 'time') { drawRose(cur.r); drawLoad(cur.r); drawTimeline(cur.r, cur.s); } } }, 150); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
