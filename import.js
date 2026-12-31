/* Lettura di file da sensori diversi. Modulo senza interfaccia: si può riusare in un'altra app.
   IMUFile.read(testo, nome) -> tabella;  IMUFile.guess(tabelle) -> colonne riconosciute;
   IMUFile.build(tabelle, colonne) -> { d, rate, aux, start, checks, ok }
   d: Float32Array con COLS valori per riga: t_s, acc xyz (g), gyr xyz (°/s), tre zeri. */
(function (root) {
  'use strict';
  const COLS = 10, HR = 0x100, G = 9.80665, AX = ['x', 'y', 'z'];
  const A_UNIT = { g: 1, ms2: 1 / G, mg: 1e-3, r2: 1 / 16384, r4: 1 / 8192, r8: 1 / 4096, r16: 1 / 2048 }, W_UNIT = { dps: 1, rads: 180 / Math.PI, mdps: 1e-3 }, T_UNIT = { s: 1, ms: 1e-3, us: 1e-6, ns: 1e-9 };
  const NAMES = { g: 'g', ms2: 'm/s²', mg: 'mg', r2: 'grezzo, ±2 g', r4: 'grezzo, ±4 g', r8: 'grezzo, ±8 g', r16: 'grezzo, ±16 g', dps: '°/s', rads: 'rad/s', mdps: 'millesimi di °/s' };
  const KEYS = ['ax', 'ay', 'az', 'gx', 'gy', 'gz'];
  const median = a => { const b = Array.from(a).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : NaN; };

  /* ---------- lettura ---------- */
  const plain = h => h.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[([{].*$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/ (m s2|m s 2|ms2|g|mg|dps|deg s|degs|rad s|rads|raw|cal|calibrated)$/, '');
  const accAxis = h => { const m = /^(?:user )?(?:(?:a|acc|accel|acceleration|accelerometer|accelerometro|accelerazione|gf|g force|imu acc) ?([xyz])|([xyz]) (?:acc|accel|acceleration))$/.exec(plain(h)); return m && !/^user/.test(plain(h)) ? m[1] || m[2] : ''; };
  const gyrAxis = h => { const m = /^(?:(?:g|w|as|gyr|gyro|gyroscope|giroscopio|omega|imu gyro?|angular velocity|angular rate|rotation rate|velocita angolare) ?([xyz])|([xyz]) (?:gyr|gyro|gyroscope))$/.exec(plain(h)); return m ? m[1] || m[2] : ''; };
  const unitOf = h => { const u = h.toLowerCase().replace(/\s/g, ''); return /m\/s(\^?2|²)|ms-?2|_ms2|m_s2/.test(u) ? 'ms2' : /mdps/.test(u) ? 'mdps' : /rad/.test(u) ? 'rads' : /dps|deg|°\/s|º\/s/.test(u) ? 'dps' : /[([_]mg[)\]]?$/.test(u) ? 'mg' : /[([_]g[)\]]?$/.test(u) ? 'g' : ''; };

  function split(line, sep) {
    if (!line.includes('"')) return line.split(sep);
    const out = []; let c = '', q = false; for (const ch of line) { if (ch === '"') q = !q; else if (ch === sep && !q) { out.push(c); c = ''; } else c += ch; } out.push(c); return out;
  }
  function read(text, name) {
    text = text.replace(/^\uFEFF/, ''); name = name || '';
    if (/^\s*[[{]/.test(text)) return readJSON(text, name);
    const lines = text.split(/\r?\n/), sepOf = l => ['\t', ';', ','].map(s => [l.split(s).length, s]).sort((a, b) => b[0] - a[0])[0];
    if (/^# giocatore=/.test(lines[0])) return { own: true, text, name, head: lines[0] };
    const isNum = c => /^\s*"?[-+]?\d/.test(c || '');
    let h = -1, sep = ',';     // intestazione: la riga di testo subito prima dei numeri (può esserci anche una riga di unità)
    for (let i = 0; i < Math.min(lines.length, 200); i++) {
      const [k, s] = sepOf(lines[i]); if (k < 3 || lines[i][0] === '#') continue; const c = split(lines[i], s);
      if (c.some(x => accAxis(x) || gyrAxis(x)) || (c.filter(x => /[a-z]/i.test(x) && !isNum(x)).length > c.length / 2)) { h = i; sep = s; break; }
    }
    if (h < 0) throw new Error('Non trovo la riga con i nomi delle colonne. Il file deve essere un CSV con intestazione.');
    const cols = split(lines[h], sep).map(x => x.trim()), kind = /acc/i.test(name) ? 'acc' : /gyr|giro/i.test(name) ? 'gyr' : '';
    let start = h + 1; const u = split(lines[start] || '', sep); let units = [];
    if (u.length === cols.length && !u.some(isNum)) { units = u.map(x => x.trim()); start++; }
    const comma = sep !== ',';
    const cell = s => { if (s === undefined) return NaN; s = s.trim().replace(/^"|"$/g, ''); if (comma && !s.includes('.')) s = s.replace(',', '.'); return s === '' ? NaN : Number(s); };
    const T = { name, cols, units, n: 0, at: () => [], col: null }; const rows = [];
    for (let i = start; i < lines.length; i++) if (lines[i] && lines[i][0] !== '#') rows.push(lines[i]);
    T.n = rows.length; T.kind = kind;
    // legge in un solo passaggio le colonne chieste; la colonna del tempo può essere una data
    T.pick = (ix, ti) => { const out = ix.map(() => new Float64Array(rows.length)), t = ti >= 0 ? new Float64Array(rows.length) : null, st = { abs: '' };
      rows.forEach((r, i) => { const c = split(r, sep); ix.forEach((j, k) => { out[k][i] = cell(c[j]); }); if (t) t[i] = stamp(c[ti], cell, st); }); return { v: out, t, abs: st.abs }; };
    return T;
  }
  function stamp(s, cell, st) {
    s = String(s || '').trim().replace(/^"|"$/g, ''); const h = /(\d{1,2}):(\d{2}):(\d{2})(?:[.:,](\d+))?/.exec(s); if (!h) return cell(s);
    const sec = +h[1] * 3600 + +h[2] * 60 + +h[3] + (h[4] ? +('0.' + h[4]) : 0), a = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s), b = a ? null : /(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/.exec(s), D = a ? [a[1], a[2], a[3]] : b ? [b[3], b[2], b[1]] : null;
    if (!D) { st.abs = 'ora'; return sec; }
    st.abs = 'data'; const z = /(?:Z|([+-])(\d{2}):?(\d{2}))$/.exec(s);
    return z ? Date.UTC(D[0], D[1] - 1, D[2]) / 1000 + sec - (z[1] ? (z[1] + '1') * (z[2] * 3600 + z[3] * 60) : 0) : new Date(D[0], D[1] - 1, D[2]).getTime() / 1000 + sec;
  }
  // JSON a blocchi, come i campioni Movesense: { data: [ { imu: { Timestamp, ArrayAcc:[{x,y,z}], ArrayGyro:[…] } } ] }
  function readJSON(text, name) {
    let J; try { J = JSON.parse(text); } catch (e) { throw new Error('Il file JSON è incompleto o danneggiato.'); }
    const list = (Array.isArray(J) ? J : J.data || []).map(x => x && (x.ArrayAcc || x.ArrayGyro ? x : Object.values(x).find(y => y && (y.ArrayAcc || y.ArrayGyro)))).filter(Boolean);
    if (!list.length) throw new Error('Questo JSON non ha un formato che so leggere. Esporta i dati in CSV.');
    const kA = !!list[0].ArrayAcc, kG = !!list[0].ArrayGyro, cols = ['Timestamp (ms)', ...(kA ? AX.map(a => 'Acc ' + a) : []), ...(kG ? AX.map(a => 'Gyro ' + a) : [])], rows = [], step = median(list.slice(1).map((p, i) => (p.Timestamp - list[i].Timestamp) / (list[i].ArrayAcc || list[i].ArrayGyro).length));
    list.forEach(p => { const A = p.ArrayAcc, W = p.ArrayGyro; (A || W).forEach((_, i) => rows.push([p.Timestamp + i * step, ...(kA ? AX.map(a => A[i][a]) : []), ...(kG ? AX.map(a => W[i] ? W[i][a] : NaN) : [])])); });
    return { name, cols, units: [], n: rows.length, kind: '', pick: (ix, ti) => ({ v: ix.map(j => Float64Array.from(rows, r => r[j])), t: ti >= 0 ? Float64Array.from(rows, r => r[ti]) : null, abs: '' }) };
  }

  /* ---------- riconoscimento delle colonne ---------- */
  // Una colonna si indica con [tabella, indice]; accelerometro e giroscopio possono stare in due file
  function guess(tabs) {
    const m = { t: null, tg: null, hr: null, aUnit: '', gUnit: '' };
    tabs.forEach((T, k) => {
      T.cols.forEach((h, i) => {
        const bare = plain(h), ax = accAxis(h) || (T.kind === 'acc' && AX.includes(bare) ? bare : ''), gx = gyrAxis(h) || (T.kind === 'gyr' && AX.includes(bare) ? bare : ''), u = unitOf(h) || unitOf('(' + (T.units[i] || '') + ')');
        if (ax && !m['a' + ax]) { m['a' + ax] = [k, i]; m.aHint = m.aHint || (['g', 'ms2', 'mg'].includes(u) ? u : ''); }
        else if (gx && !m['g' + gx]) { m['g' + gx] = [k, i]; m.gHint = m.gHint || (['dps', 'rads', 'mdps'].includes(u) ? u : ''); }
        if (!m.hr && /^(hr|hr bpm|heart rate|heartrate|bpm|fc|frequenza cardiaca)$/.test(bare)) m.hr = [k, i];
      });
      const f = r => T.cols.findIndex(h => r.test(plain(h))), t = [/^t s$/, /^(seconds elapsed|elapsed|tempo trascorso)/, /chip ?time/, /^(unix|epoch)/, /timestamp/, /^(time|tempo|t|ora|data ora|datetime|date time)\b/, /time/].map(f).find(i => i >= 0);
      if (t !== undefined) { if (m.ax && m.ax[0] === k && !m.t) m.t = [k, t]; if (m.gx && m.gx[0] === k && !m.tg) m.tg = [k, t]; }
    });
    return m;
  }

  /* ---------- costruzione e controlli ---------- */
  // Porta il tempo in secondi; i valori ripetuti (dati arrivati a gruppi) vengono distribuiti tra un orario e il successivo
  function clockOf(raw, n, rate, abs) {
    if (!raw) { if (!(rate > 0)) throw new Error('Nel file non c’è una colonna del tempo: scrivi quante misure al secondo fa il sensore.'); return { t: Float64Array.from({ length: n }, (_, i) => i / rate), start: 0, abs: '', back: 0, each: true }; }
    let first = 0; while (first < n && isNaN(raw[first])) first++;
    let span = 0, steps = 0; for (let i = first + 1, p = raw[first]; i < n; i++) { const x = raw[i] - p; if (x > 0) { span += x; steps++; } if (!isNaN(raw[i])) p = raw[i]; }
    if (!steps) throw new Error('La colonna del tempo non avanza: scegline un’altra.');
    const mean = span / n, unit = abs ? 's' : mean < 0.2 ? 's' : mean < 200 ? 'ms' : mean < 2e5 ? 'us' : 'ns', k = T_UNIT[unit], t = new Float64Array(n), base = raw[first]; let last = -Infinity, back = 0, day = 0, i0 = 0, same = 0;
    for (let i = 0; i < n; i++) { let x = (raw[i] - base) * k + day; if (abs === 'ora' && x < last - 43200) { day += 86400; x += 86400; } if (!(x >= last)) { t[i] = NaN; back++; continue; } t[i] = x; last = x; }
    for (let i = 1; i <= n; i++) if (i === n || t[i] !== t[i0]) { const g = i - i0; if (g > 1 && !isNaN(t[i0])) { same += g; const next = i < n && t[i] - t[i0] < 0.5 ? t[i] : t[i0] + g * mean * k; for (let j = 0, a = t[i0]; j < g; j++) t[i0 + j] = a + (next - a) * j / g; } i0 = i; }
    const s0 = base * k; return { t, start: abs === 'ora' ? s0 : abs || s0 > 1e9 ? s0 : 0, abs: abs === 'ora' ? 'ora' : abs || s0 > 1e9 ? 'data' : '', back, each: same < n * 0.2 };
  }
  // Tratti più fermi: lì il modulo dell'accelerazione deve essere 1 g
  function restNorm(A, rate) {
    const w = Math.max(5, Math.round(rate)), L = [];
    for (let i = 0; i + w <= A[0].length; i += w) { let s = 0, q = 0; for (let j = i; j < i + w; j++) { const m = Math.hypot(A[0][j], A[1][j], A[2][j]); s += m; q += m * m; } s /= w; L.push([Math.sqrt(Math.max(0, q / w - s * s)) / (s || 1), s]); }
    L.sort((a, b) => a[0] - b[0]); return { norm: median(L.slice(0, 5).map(x => x[1])), still: L.length ? L[Math.min(2, L.length - 1)][0] : 1 };
  }
  // La gravità, vista dal sensore, ruota come dice il giroscopio: il confronto rivela unità, segni e assi scambiati
  // Si prova anche ogni altro abbinamento di assi e segni: si blocca solo se uno sbagliato spiega i dati molto meglio di quello dichiarato.
  const COMBOS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].flatMap(p => [0, 1, 2, 3, 4, 5, 6, 7].map(b => ({ p, s: [b & 1 ? -1 : 1, b & 2 ? -1 : 1, b & 4 ? -1 : 1] })));
  function smooth(x, w) { const n = x.length, c = new Float64Array(n + 1), y = new Float64Array(n), h = w >> 1; for (let i = 0; i < n; i++) c[i + 1] = c[i] + x[i]; for (let i = 0; i < n; i++) { const a = Math.max(0, i - h), b = Math.min(n, i + h + 1); y[i] = (c[b] - c[a]) / (b - a); } return y; }
  function gyroFit(A, W, t, rate) {
    const n = t.length, w = Math.max(3, Math.round(rate * 0.4)), a = A.map(x => smooth(smooth(x, w), w)), g = W.map(x => smooth(smooth(x, w), w)), st = Math.max(1, Math.floor(n / 20000)), L = [], span = 2 * w;
    for (let i = span; i < n - span; i += st) {
      const N = Math.hypot(a[0][i], a[1][i], a[2][i]); if (Math.abs(N - 1) > 0.08 || t[i + 1] - t[i - 1] > 0.2) continue;
      const u = q => { const m = Math.hypot(a[0][q], a[1][q], a[2][q]); return [a[0][q] / m, a[1][q] / m, a[2][q] / m]; }, p = u(i - 1), r = u(i + 1), c = u(i), dt = 2 / rate;   // passo costante: gli orari di arrivo via Bluetooth oscillano
      L.push([c, [(r[0] - p[0]) / dt, (r[1] - p[1]) / dt, (r[2] - p[2]) / dt], [g[0][i], g[1][i], g[2][i]]]);
    }
    const score = ({ p, s }) => { let xy = 0, xx = 0, yy = 0; for (const [u, d, w0] of L) { const x = s[0] * w0[p[0]], y = s[1] * w0[p[1]], z = s[2] * w0[p[2]], e0 = -(y * u[2] - z * u[1]), e1 = -(z * u[0] - x * u[2]), e2 = -(x * u[1] - y * u[0]); xy += d[0] * e0 + d[1] * e1 + d[2] * e2; xx += e0 * e0 + e1 * e1 + e2 * e2; yy += d[0] * d[0] + d[1] * d[1] + d[2] * d[2]; } return { r: xx && yy ? xy / Math.sqrt(xx * yy) : 0, k: xx ? xy / xx : 0, yy }; };
    if (L.length < 100) return { r: 0, k: 0, best: 0, move: 0 };
    const me = score(COMBOS[0]), best = Math.max(...COMBOS.slice(1).map(c => score(c).r)); return { r: me.r, k: me.k, best, move: Math.sqrt(me.yy / L.length) };
  }
  function build(tabs, map, opts) {
    opts = opts || {}; const checks = [], add = (level, text) => checks.push({ level, text });
    if (['ax', 'ay', 'az'].some(k => !map[k])) return { ok: false, checks: [{ level: 'stop', text: 'Indica le tre colonne dell’accelerometro.' }] };
    if (['gx', 'gy', 'gz'].some(k => !map[k])) return { ok: false, checks: [{ level: 'stop', text: 'Manca il giroscopio: senza, i cambi di direzione non si possono riconoscere.' }] };
    if (new Set(KEYS.map(k => map[k].join())).size < 6) return { ok: false, checks: [{ level: 'stop', text: 'La stessa colonna è usata due volte.' }] };
    const pick = (keys, time) => { const k = map[keys[0]][0]; if (keys.some(x => map[x][0] !== k)) throw new Error('Le tre colonne di uno stesso sensore devono stare nello stesso file.'); const T = tabs[k], p = T.pick(keys.map(x => map[x][1]), time && time[0] === k ? time[1] : -1); return { ...p, n: T.n }; };
    const one = map.ax[0] === map.gx[0], P = one ? pick(KEYS, map.t) : pick(KEYS.slice(0, 3), map.t), Q = one ? null : pick(KEYS.slice(3), map.tg);
    let ck = clockOf(P.t, P.n, opts.rate, P.abs), A = P.v.slice(0, 3), W = one ? P.v.slice(3) : null, t = ck.t;
    if (!one) {           // due file: il giroscopio viene portato sugli orari dell'accelerometro
      const cg = clockOf(Q.t, Q.n, opts.rate, Q.abs); if (!!ck.abs !== !!cg.abs) throw new Error('I due file usano orologi diversi: non posso unirli.');
      const off = P.t && Q.t ? (ck.abs ? cg.start - ck.start : (Q.t[0] - P.t[0]) * (T_UNIT[unitGuess(P.t)] || 1)) : 0, ok = Q.v[0].reduce((L, x, i) => { if (!isNaN(cg.t[i]) && !Q.v.some(v => isNaN(v[i]))) L.push(i); return L; }, []); let j = 0;
      W = [0, 1, 2].map(() => new Float64Array(P.n).fill(NaN));
      for (let i = 0; i < P.n; i++) { while (j < ok.length - 2 && cg.t[ok[j + 1]] + off < t[i]) j++; const a = ok[j], b = ok[j + 1], ta = cg.t[a] + off, tb = cg.t[b] + off; if (!(t[i] >= ta - 0.02 && t[i] <= tb + 0.02) || tb - ta > 0.25) continue; const f = Math.max(0, Math.min(1, (t[i] - ta) / (tb - ta || 1))); for (let q = 0; q < 3; q++) W[q][i] = Q.v[q][a] + f * (Q.v[q][b] - Q.v[q][a]); }
    }
    const keep = []; for (let i = 0; i < P.n; i++) if (!isNaN(t[i]) && !A.some(x => isNaN(x[i])) && !W.some(x => isNaN(x[i]))) keep.push(i);
    if (keep.length < 200) return { ok: false, checks: [{ level: 'stop', text: 'Troppo poche righe leggibili (' + keep.length + ' su ' + P.n + '). Controlla le colonne scelte.' }] };
    const t0 = t[keep[0]], sel = x => Float64Array.from(keep, i => x[i]); t = Float64Array.from(keep, i => t[i] - t0); A = A.map(sel); W = W.map(sel); let n = keep.length;
    if (P.n - n > P.n * 0.01) add('warn', (P.n - n) + ' righe scartate su ' + P.n + ': vuote o con orario che torna indietro.');
    let gap = 0, holes = 0; for (let i = 1; i < n; i++) if (t[i] - t[i - 1] > 0.25) { gap += t[i] - t[i - 1]; holes++; }
    let rate = (n - 1) / Math.max(0.01, t[n - 1] - gap), same = 0; for (let i = 1; i < n; i++) if (A[0][i] === A[0][i - 1] && A[1][i] === A[1][i - 1] && A[2][i] === A[2][i - 1]) same++;
    const real = rate * (1 - same / n);
    if (real < 40) add('stop', 'Solo ' + Math.round(real) + ' misure vere al secondo' + (same > n * 0.3 ? ': il sensore ripete gli stessi valori' : '') + '. Ne servono almeno 40.');
    else if (real < 80) add('warn', Math.round(real) + ' misure al secondo: scatti e svolte si leggono, ma gli impatti sono sottostimati e il carico non è confrontabile con sedute a 100.');
    else add('ok', Math.round(real) + ' misure al secondo.');
    if (holes) add('warn', holes + (holes === 1 ? ' interruzione' : ' interruzioni') + ' nei dati, ' + gap.toFixed(1).replace('.', ',') + ' s in tutto.');
    // accelerometro
    const rn = restNorm(A, rate); let au = map.aUnit, best = Object.keys(A_UNIT).map(u => [Math.abs(Math.log(rn.norm * A_UNIT[u])), u]).sort((a, b) => a[0] - b[0])[0];
    if (!au) au = best[0] < (rn.still < 0.04 ? 0.15 : 0.35) ? best[1] : map.aHint || 'g'; const g = rn.norm * A_UNIT[au];
    if (g < 0.5) add('stop', 'Da fermo il sensore segna quasi zero invece di 1 g: è probabile che la gravità sia già stata tolta. Esporta l’accelerazione completa, non quella "lineare" o "utente".');
    else if (rn.still < 0.04 ? g < 0.88 || g > 1.12 : g < 0.7 || g > 1.4) add('stop', 'Da fermo il sensore segna ' + g.toFixed(2).replace('.', ',') + ' g invece di 1: unità o colonne sbagliate.');
    else { if (rn.still < 0.04) add('ok', 'Accelerometro in ' + NAMES[au] + ': da fermo segna ' + g.toFixed(2).replace('.', ',') + ' g.'); else add('warn', 'Accelerometro in ' + NAMES[au] + '. Nel file non c’è un momento fermo: non posso controllare che segni 1 g.'); if (!map.aUnit && map.aHint && map.aHint !== au) add('warn', 'Il file dichiara ' + NAMES[map.aHint] + ', ma i valori sono in ' + NAMES[au] + '. Uso quelli misurati.'); }
    A = A.map(x => x.map(v => v * A_UNIT[au]));
    // giroscopio
    const fit = gyroFit(A, W, t, rate); let gu = map.gUnit; const mags = Float64Array.from({ length: Math.min(n, 50000) }, (_, i) => { const j = Math.floor(i * n / Math.min(n, 50000)); return Math.hypot(W[0][j], W[1][j], W[2][j]); }).sort(), top = mags[Math.floor(mags.length * 0.995)], size = top > 60 && top < 5000 ? 'dps' : top < 30 && fit.move > 0.05 ? 'rads' : top > 5000 ? 'mdps' : '';
    const other = () => { if (!map.gUnit && map.gHint && map.gHint !== gu) add('warn', 'Il file dichiara ' + NAMES[map.gHint] + ', ma i valori sono in ' + NAMES[gu] + '. Uso quelli misurati.'); };
    if (fit.r > 0.65) {
      const gapU = u => Math.abs(Math.log(fit.k / (W_UNIT[u] * Math.PI / 180))); if (!gu) gu = Object.keys(W_UNIT).sort((a, b) => gapU(a) - gapU(b))[0]; const e = gapU(gu);
      if (e > 0.7) add('stop', 'Il giroscopio in ' + NAMES[gu] + ' non concorda con l’accelerometro: unità sbagliata.'); else { add('ok', 'Giroscopio in ' + NAMES[gu] + ', concorde con l’accelerometro.'); other(); if (e > 0.25) add('warn', 'Scala del giroscopio imprecisa: gli angoli delle svolte possono essere sbagliati di oltre il 20%.'); }
    } else if (fit.r < -0.65) add('stop', 'Il giroscopio gira al contrario rispetto all’accelerometro: destra e sinistra sarebbero invertite. Controlla le colonne.');
    else if (fit.best > 0.7 && fit.r < 0.5) add('stop', 'Accelerometro e giroscopio non concordano: colonne o assi scambiati.');
    else { gu = gu || size || map.gHint; if (!gu) add('stop', 'Non riesco a capire l’unità del giroscopio: sceglila tu.'); else { add('warn', 'Giroscopio in ' + NAMES[gu] + ', dedotto dai valori. Con questi movimenti non posso verificare versi e assi: controlla nel report che destra e sinistra siano giuste.'); other(); } }
    W = W.map(x => x.map(v => v * (W_UNIT[gu] || 1)));
    // scala saturata: molti valori fermi sul massimo
    let clip = 0, lim = 0; A.forEach(x => { let mx = 0; for (let i = 0; i < n; i++) mx = Math.max(mx, Math.abs(x[i])); let c = 0; for (let i = 1; i < n; i++) if (Math.abs(x[i]) > mx * 0.999 && Math.abs(x[i - 1]) > mx * 0.999) c++; const F = [2, 4, 8, 16].find(f => Math.abs(mx / f - 1) < 0.03); if (c >= 3 && F) { clip += c; lim = F; } });
    if (clip && same < n * 0.3) add('warn', 'Il sensore si ferma a ' + lim + ' g: gli impatti più forti sono tagliati.');
    // oltre 120 Hz si riporta a 100: il carico dipende dalla frequenza e non sarebbe confrontabile
    if (rate > 120) {
      const T = [], X = Array.from({ length: 6 }, () => []), src = [...A, ...W]; let i = 0;
      while (i < n) { const b = Math.floor(t[i] * 100); let j = i, s = [0, 0, 0, 0, 0, 0], tt = 0; while (j < n && Math.floor(t[j] * 100) === b) { for (let q = 0; q < 6; q++) s[q] += src[q][j]; tt += t[j]; j++; } T.push(tt / (j - i)); s.forEach((v, q) => X[q].push(v / (j - i))); i = j; }
      t = Float64Array.from(T); A = X.slice(0, 3); W = X.slice(3); n = t.length; add('ok', 'Riportato da ' + Math.round(rate) + ' a 100 misure al secondo, per confrontare il carico.'); rate = 100;
    }
    const d = new Float32Array(n * COLS); for (let i = 0; i < n; i++) d.set([t[i], A[0][i], A[1][i], A[2][i], W[0][i], W[1][i], W[2][i]], i * COLS);
    const aux = []; if (map.hr && map.hr[0] === map.ax[0]) { const h = tabs[map.hr[0]].pick([map.hr[1]], -1).v[0]; let last = -9, v0 = 0; keep.forEach(i => { const x = h[i], q = ck.t[i] - t0; if (x > 25 && x < 240 && (x !== v0 || q - last >= 1)) { aux.push(q, HR, x, 0, 0, 0); last = q; v0 = x; } }); if (aux.length) add('ok', 'Battito presente nel file.'); }
    return { ok: !checks.some(c => c.level === 'stop'), checks, d, aux: Float32Array.from(aux), rate: Math.round(rate), each: ck.each, dur: t[n - 1], start: ck.abs ? ck.start + t0 : 0, abs: ck.abs, aUnit: au, gUnit: gu || '' };
  }
  const unitGuess = raw => { const m = (raw[raw.length - 1] - raw[0]) / raw.length; return m < 0.2 ? 's' : m < 200 ? 'ms' : m < 2e5 ? 'us' : 'ns'; };

  /* ---------- allineamento e calibrazione dal file ---------- */
  // Tre salti: tre fasi di volo (peso quasi nullo per almeno 0,2 s) entro 10 secondi
  function jumps(d) {
    const n = d.length / COLS, F = []; let a = -1;
    for (let i = 0; i < n; i++) { const q = i * COLS, low = Math.hypot(d[q + 1], d[q + 2], d[q + 3]) < 0.45; if (low && a < 0) a = i; if (!low && a >= 0) { const T = d[q] - d[a * COLS]; if (T >= 0.2 && T < 0.9) F.push(d[a * COLS]); a = -1; } }
    const out = []; for (let i = 0; i + 2 < F.length; i++) if (F[i + 2] - F[i] < 10) { out.push(F[i]); while (i + 1 < F.length && F[i + 1] - F[i] < 10) i++; }
    return out;
  }
  // Due posizioni ferme: in piedi, poi piegato in avanti di circa 45°, entro un minuto
  function poses(d, rate) {
    const n = d.length / COLS, w = Math.round(rate * 2), B = [], row = i => Array.from(d.subarray(i * COLS + 1, i * COLS + 7));
    for (let i = 0; i + w <= n && d[i * COLS] < 900; i += w >> 1) { const m = [0, 0, 0], q = [0, 0, 0]; for (let j = i; j < i + w; j++) for (let k = 0; k < 3; k++) { const x = d[j * COLS + 1 + k]; m[k] += x / w; q[k] += x * x / w; } const sd = Math.sqrt(q.reduce((s, x, k) => s + Math.max(0, x - m[k] * m[k]), 0)), N = Math.hypot(...m); if (sd < 0.04 && Math.abs(N - 1) < 0.1) B.push({ i, t: d[i * COLS], u: m.map(x => x / N) }); }
    for (let a = 0; a < B.length; a++) for (let b = a + 1; b < B.length && B[b].t - B[a].t < 60; b++) { const c = B[a].u.reduce((s, x, k) => s + x * B[b].u[k], 0), e = Math.acos(Math.min(1, c)) * 180 / Math.PI; if (e > 25 && e < 75) { let A = a; while (A + 1 < b && B[A + 1].u.reduce((s, x, k) => s + x * B[a].u[k], 0) > 0.985) A++; const get = p => Array.from({ length: w }, (_, j) => row(p.i + j)); return { up: get(B[A]), bent: get(B[b]), at: B[A].t }; } }
    return null;
  }
  // CSV di questa app: turni, eventi, calibrazione e battito tornano com'erano
  function own(tab) {
    const h = tab.head, get = k => { const m = new RegExp(k + '=(.*?)(?= [A-Za-z_]+=|$)').exec(h); return m ? m[1].trim() : ''; }, list = s => s.split(' ').filter(Boolean), N = s => s === '' ? null : +s;
    const L = tab.text.split(/\r?\n/).filter(l => l && l[0] !== '#'), H = L[0].split(','), ix = k => H.indexOf(k), motion = ix('AccX_g') > 0, C = ['t_s', 'AccX_g', 'AccY_g', 'AccZ_g', 'GyrX_dps', 'GyrY_dps', 'GyrZ_dps', 'Roll_deg', 'Pitch_deg', 'Yaw_deg'].map(ix), hr = ix('HR_bpm'), rr = ix('RR_ms'), d = [], aux = []; let last = -9, prev = '';
    for (let i = 1; i < L.length; i++) { const c = L[i].split(','), t = +c[0]; if (isNaN(t)) continue; if (motion) C.forEach(j => d.push(+c[j])); const v = +c[hr], key = c[hr] + '|' + c[rr]; if (hr > 0 && v > 0 && (!motion || key !== prev || t - last >= 1)) { aux.push(t, HR, v, ...((c[rr] || '').split(' ').map(Number).concat(0, 0, 0).slice(0, 3))); last = t; prev = key; } }
    const f = get('avanti').split(' ').map(Number), cal = f.length === 3 && !f.some(isNaN) ? { fwd: f, bias: [0, 0, 0] } : null, shifts = list(get('turni_s')).map(x => { const m = /^(.*\d)-(.*)$/.exec(x) || [0, x.replace('-', ''), '']; return [+m[1], N(m[2])]; }), stops = [...get('interruzioni_s').matchAll(/([a-z]+):([\d.]+)-([\d.]*)/g)].map(m => [+m[2], N(m[3]), m[1]]), fc = /^([\d.]+)(?:\((.*)\))?/.exec(get('FCmax'));
    const T = Math.max(motion && d.length ? d[d.length - COLS] : 0, aux.length ? aux[aux.length - 6] : 0, ...shifts.map(x => x[1] || x[0]), ...stops.map(x => x[1] || x[0])), marks = list(get('eventi')).map(x => { const [k, t] = x.split(':'); return { t: +t, k: k === 'segno' ? '' : k }; }), id = /_(\d{13})\b/.exec(tab.name), kind = get('sensore');
    return { player: get('giocatore') || 'Senza nome', mass: +get('peso_kg') || 0, rate: +get('Hz') || 100, pos: /sterno/.test(get('posizione')) ? 'sterno' : /T1/.test(get('posizione')) ? 'dorso' : 'fascia', mount: cal ? 'z' : get('avanti') || '-z', cal, kind: motion ? (['wit', 'movesense', 'file'].includes(kind) ? kind : 'wit') : 'time', shifts, stops, marks: marks.length ? marks : list(get('segni_s')).map(t => ({ t: +t, k: '' })), fcmax: fc ? +fc[1] : 0, fcsrc: fc && fc[2] || '', fcrest: +get('FCriposo') || 0, dur: T, id: id ? +id[1] : 0, d: Float32Array.from(d), aux: Float32Array.from(aux) };
  }
  root.IMUFile = { gyroFit, read, guess, build, jumps, poses, own, A_UNIT, W_UNIT, NAMES };
})(typeof window !== 'undefined' ? window : globalThis);
