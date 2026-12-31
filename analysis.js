// Motore di analisi. SOGLIE PROVVISORIE: da tarare sul test filmato.
// Campione = 10 valori: t(s) ax ay az(g) gx gy gz(°/s) roll pitch yaw(°)
(function (root) {
  'use strict';
  const COLS = 10, G = 9.80665, GAP = 0.3;
  const DEFAULTS = {
    rate: 100, mount: 'z', cal: null,        // senza calibrazione: z = sterno, -z = fascia dietro, etichetta all'esterno
    acc: 2.0, dec: 2.0, lat: 2.0, minDur: 0.4, // m/s², s
    impact: 3,                             // g
    turnRate: 60, turnAngle: 40,           // °/s, °
    rest: 47.7,                            // mg: MAD su 5 s, sensore al petto, sedentario/cammino (Luckhurst 2024, doi 10.1186/s13102-024-00991-6)
    mad3: 91, mad6: 414,                   // mg: 3 e 6 MET, sensore all'anca, cammino e corsa (Vähä-Ypyä 2015, doi 10.1371/journal.pone.0134813)
    moving: 0.15                           // g: agitazione minima per dire "sta correndo"
  };
  const AXES = { '-z': [0, 0, -1], 'z': [0, 0, 1], 'x': [1, 0, 0], '-x': [-1, 0, 0], 'y': [0, 1, 0], '-y': [0, -1, 0] };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const unit = a => { const n = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };

  // Il pacchetto non contiene l'orario: i pacchetti arrivano a raffiche, qui si ricostruisce un passo regolare.
  function dejitter(d, rate, exact) {
    const n = d.length / COLS, t = new Float64Array(n), segs = [], dt = 1 / rate;
    let s = 0;
    for (let i = 0; i < n; i++) {
      const arr = d[i * COLS];
      if (i === 0) { t[0] = arr; continue; }
      if (arr - d[(i - 1) * COLS] > GAP) { segs.push([s, i]); s = i; t[i] = arr; continue; }
      if (exact) { t[i] = Math.max(t[i - 1] + 1e-4, arr); continue; }   // Movesense: l'orario viene dal sensore
      const p = t[i - 1] + dt;
      t[i] = Math.max(t[i - 1] + dt * 0.2, p + 0.05 * (arr - p));
    }
    if (n) segs.push([s, n]);
    return { t, segs };
  }
  function movingAvg(x, w) {
    const n = x.length, h = w >> 1, y = new Float64Array(n), c = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) c[i + 1] = c[i] + x[i];
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - h), b = Math.min(n, i + h + 1); y[i] = (c[b] - c[a]) / (b - a); }
    return y;
  }
  // Passa-basso a fase zero, taglio fc in Hz
  function lowpass(x, fc, fs) {
    const w = Math.max(1, Math.round(2 * 0.1325 / fc * fs)) | 1;
    return movingAvg(movingAvg(movingAvg(x, w), w), w);
  }
  // Tratti sopra soglia, unendo le interruzioni brevi
  function runs(test, t, join) {
    const out = []; let a = -1;
    for (let i = 0; i <= t.length; i++) {
      const on = i < t.length && test(i);
      if (on && a < 0) a = i;
      if (!on && a >= 0) {
        const p = out[out.length - 1];
        if (p && t[a] - t[p[1]] < join) p[1] = i - 1; else out.push([a, i - 1]);
        a = -1;
      }
    }
    return out;
  }

  // WitMotion cambia da solo il fondo scala da 2 a 16 g: per un attimo lo stesso campione esce moltiplicato x2, x4, x8.
  // Si riconosce perché il vettore resta identico in direzione e cresce di un fattore esatto; il valore vero è l'ultimo diviso 8.
  function clean(d) {
    const n = d.length / COLS, g = []; let fresh = 0, out = d, bad = 0;
    for (let i = 0; i < n; i++) { const q = i * COLS, p = q - COLS; let sa = i > 0, sg = i > 0; for (let j = 1; i && j < 4; j++) { if (d[q + j] !== d[p + j]) sa = false; if (d[q + j + 3] !== d[p + j + 3]) sg = false; } if (!sa || !sg) fresh++; if (sa) g[g.length - 1][1] = i + 1; else g.push([i, i + 1]); }
    const vec = k => { const q = g[k][0] * COLS; return [d[q + 1], d[q + 2], d[q + 3]]; };
    const step = k => { if (k >= g.length || k < 1) return false; const a = vec(k - 1), b = vec(k), A = Math.hypot(...a), B = Math.hypot(...b), r = B / A; return B > 2.5 && A > 0.5 && (Math.abs(r / 2 - 1) < 0.03 || Math.abs(r / 4 - 1) < 0.03 || Math.abs(r / 8 - 1) < 0.03) && dot(a, b) / (A * B) > 0.9995; };
    for (let k = 1; k < g.length; k++) if (step(k)) {
      const a = k - 1; while (step(k + 1)) k++; const v = vec(k); if (Math.hypot(...v) < 7) continue; if (out === d) out = Float32Array.from(d); bad++;
      for (let i = g[a][0]; i < g[k][1]; i++) for (let j = 0; j < 3; j++) out[i * COLS + 1 + j] = v[j] / 8;
    }
    return { d: out, fresh: n ? fresh / n : 0, bad };
  }
  const SECTORS = ['Avanti', 'Avanti-sinistra', 'Sinistra', 'Indietro-sinistra', 'Indietro', 'Indietro-destra', 'Destra', 'Avanti-destra'];
  // Interruzioni: [inizio, fine, motivo]. Si segnano solo quando i giocatori riposano: esclusi sia i minuti sia il carico.
  // Rimesse e rinvii non si segnano: lì si corre, quindi contano. "In campo" (dur) comprende anche le pause brevi.
  const cut = (list, holes) => holes.reduce((L, [x, y]) => L.flatMap(([a, b]) => y <= a || x >= b ? [[a, b]] : [[a, x], [y, b]].filter(([p, q]) => q > p)), list);
  const len = L => L.reduce((s, [a, b]) => s + b - a, 0);
  function timing(shifts, stops, end) {
    const close = L => (L || []).map(([a, b, r]) => [a, b == null ? end : Math.min(b, end), r]).filter(([a, b]) => b > a);
    const S = close(stops), by = (...r) => S.filter(x => r.includes(x[2])), breaks = by('intervallo');
    const period = t => 1 + breaks.filter(x => x[0] <= t).length;
    const pieces = cut(close(shifts && shifts.length ? shifts : [[0, null]]).map(([a, b]) => [a, b]), by('prepartita', 'intervallo')).filter(([a, b]) => b - a > 0.5);
    const turns = pieces.map(p => ({ start: p[0], end: p[1], period: period(p[0]), dur: len(cut([p], by('timeout'))), eff: len(cut([p], S)) }));
    const run = cut([[0, end]], S), now = period(end);
    const periods = Array.from({ length: now }, (_, i) => ({ clock: len(run.filter(x => period(x[0]) === i + 1)), eff: turns.filter(x => x.period === i + 1).reduce((s, x) => s + x.eff, 0) }));
    return { turns, periods, play: cut(pieces, S), field: turns.reduce((s, x) => s + x.dur, 0), eff: turns.reduce((s, x) => s + x.eff, 0), stops: S, period: now, clock: len(run.filter(x => period(x[0]) === now)), match: len(run) };
  }
  function analyze(d, opts) {
    const o = Object.assign({}, DEFAULTS, opts), n = d.length / COLS, events = [];
    if (n < 2) {            // seduta senza sensore di movimento: restano minuti, turni e interruzioni
      const T = o.total || 0, only = o.stops && o.stops.length === 1 && o.stops[0][2] === 'prepartita' && o.stops[0][1] == null, time = timing(o.shifts, only ? [] : o.stops, T);
      return Object.assign(empty(), { time, duration: T, play: time.eff, turns: time.turns.map(x => ({ ...x, acc: 0, dec: 0, lat: 0, cod: 0, rest: 0, move: 0, perMin: 0 })) });
    }
    function empty() { return { fresh: 1, glitches: 0, time: timing([], [], 0), rest: 0, move: 0, zones: [0, 0, 0], still: [], events, impacts: [], load: { total: 0, perMin: 0, perMove: 0, peakMin: 0, bins: [], share: [0, 0, 0] }, sectors: [], duration: 0, play: 0, turns: [], playGaps: [], samples: n, received: 0, gaps: [], realRate: 0 }; }
    const fix = clean(d); d = fix.d;
    const { t, segs } = dejitter(d, o.rate, o.clock === 'sensor'), axis = o.cal ? o.cal.fwd : AXES[o.mount] || AXES.z, bias = o.cal ? o.cal.bias : [0, 0, 0], gaps = [], raw = [], still = [], steps = [], sec = [], sq = [0, 0, 0];
    const last = d[(n - 1) * COLS], end = Math.max(last, o.total || 0);
    // Turni in campo [inizio, fine]; senza turni vale tutta la seduta. La panchina è registrata ma esclusa dai conteggi.
    const only = o.stops && o.stops.length === 1 && o.stops[0][2] === 'prepartita' && o.stops[0][1] == null; // cronometro mai avviato: seduta senza interruzioni
    const time = timing(o.shifts, only ? [] : o.stops, end), shifts = time.play;
    const inPlay = x => shifts.some(([a, b]) => x >= a && x <= b);
    segs.forEach(([a, b], k) => {
      if (k) gaps.push({ t: d[(a - 1) * COLS], dur: d[a * COLS] - d[(a - 1) * COLS] });
      const m = b - a;
      if (m < o.rate) return;                       // meno di 1 s: inutilizzabile
      const fwd = new Float64Array(m), lat = new Float64Array(m), yaw = new Float64Array(m), mag = new Float64Array(m), tt = t.subarray(a, b); let pv = null, hold = -1;
      let u = [0, 0, 0];
      for (let i = 0; i < o.rate; i++) for (let j = 0; j < 3; j++) u[j] += d[(a + i) * COLS + 1 + j];
      u = unit(u);                                  // verticale nel riferimento del sensore
      for (let i = 0; i < m; i++) {
        const q = (a + i) * COLS, acc = [d[q + 1], d[q + 2], d[q + 3]], w = [d[q + 4] - bias[0], d[q + 5] - bias[1], d[q + 6] - bias[2]];
        const dt = i ? tt[i] - tt[i - 1] : 0, r = dt * Math.PI / 180, k = dt / 4;
        u = unit([
          u[0] - (w[1] * u[2] - w[2] * u[1]) * r + k * (acc[0] - u[0]),
          u[1] - (w[2] * u[0] - w[0] * u[2]) * r + k * (acc[1] - u[1]),
          u[2] - (w[0] * u[1] - w[1] * u[0]) * r + k * (acc[2] - u[2])
        ]);
        const p = dot(axis, u), f = unit([axis[0] - p * u[0], axis[1] - p * u[1], axis[2] - p * u[2]]);
        const l = [u[1] * f[2] - u[2] * f[1], u[2] * f[0] - u[0] * f[2], u[0] * f[1] - u[1] * f[0]]; // sinistra = alto × avanti
        const v = [dot(acc, f), dot(acc, l), dot(acc, u)];
        fwd[i] = v[0] * G; lat[i] = v[1] * G;       // assi orizzontali: la gravità non entra
        // Carico inerziale: somma delle variazioni di accelerazione sui 3 assi del corpo, diviso 100
        if (pv && inPlay(tt[i])) { const e = v.map((x, j) => (x - pv[j]) ** 2), b = Math.floor(tt[i]); for (let j = 0; j < 3; j++) sq[j] += e[j]; sec[b] = (sec[b] || 0) + Math.sqrt(e[0] + e[1] + e[2]) / 100; }
        pv = v;
        const R = Math.hypot(acc[0], acc[1], acc[2]);
        if (R >= o.impact) { const z = raw[raw.length - 1]; if (hold >= 0 && tt[i] - hold < 0.2) { if (R > z.peak) { z.peak = R; z.t = tt[i]; } } else raw.push({ t: tt[i], peak: R }); hold = tt[i]; }
        yaw[i] = dot(w, u);                         // + = sinistra (antiorario dall'alto)
        mag[i] = Math.abs(Math.hypot(acc[0], acc[1], acc[2]) - 1);
      }
      const F = lowpass(fwd, 1, o.rate), L = lowpass(lat, 1, o.rate), Y = lowpass(yaw, 2.5, o.rate), M = movingAvg(mag, o.rate | 1);
      // MAD: scarto medio assoluto della risultante dalla sua media, finestra di 5 s ogni 0,25 s.
      // Se una finestra è sotto soglia, tutti i suoi 5 s sono di riposo: le pause più brevi di 5 s non si vedono.
      const W = 5 * o.rate, H = Math.max(1, Math.round(o.rate / 4)), res = new Float64Array(m);
      for (let i = 0; i < m; i++) { const q = (a + i) * COLS; res[i] = Math.hypot(d[q + 1], d[q + 2], d[q + 3]); }
      for (let i = 0; i + W <= m; i += H) {
        let mean = 0, mad = 0; for (let j = i; j < i + W; j++) mean += res[j]; mean /= W;
        for (let j = i; j < i + W; j++) mad += Math.abs(res[j] - mean); mad = mad / W * 1000;
        steps.push([tt[i + (W >> 1)], H / o.rate, mad]);
        if (mad < o.rest) { const z = still[still.length - 1], e = tt[i + W - 1]; if (z && tt[i] <= z.t + z.dur + 0.01) z.dur = e - z.t; else still.push({ t: tt[i], dur: e - tt[i] }); }
      }
      const cand = [];
      const add = (type, X, s, min) => runs(i => s * X[i] > min && M[i] > o.moving, tt, 0.2).forEach(([p, q]) => {
        const dur = tt[q] - tt[p]; if (dur < o.minDur) return;
        let peak = 0, dv = 0, at = p, comp = 0;
        for (let i = p; i <= q; i++) { const h = Math.hypot(F[i], L[i]); if (s * X[i] > comp) comp = s * X[i]; if (h > peak) { peak = h; at = i; } if (i > p) dv += h * (tt[i] - tt[i - 1]); }
        const dir = Math.atan2(L[at], F[at]) * 180 / Math.PI;   // 0 = avanti, + = sinistra, ±180 = indietro
        cand.push({ type, t: tt[p], dur, peak, comp, dv, mean: dv / dur, dir, sector: (Math.round(dir / 45) + 8) % 8 });
      });
      add('acc', F, 1, o.acc); add('dec', F, -1, o.dec); add('lat', L, 1, o.lat); add('lat', L, -1, o.lat);
      // una spinta diagonale supera due soglie: si conta una volta, sull'asse prevalente
      const kept = [];
      cand.sort((x, y) => y.comp - x.comp).forEach(e => { if (!kept.some(k => Math.min(k.t + k.dur, e.t + e.dur) - Math.max(k.t, e.t) > 0.5 * Math.min(k.dur, e.dur))) kept.push(e); });
      events.push(...kept);
      [1, -1].forEach(s => { let done = -1; runs(i => s * Y[i] > o.turnRate && M[i] > o.moving, tt, 0.15).forEach(([p, q]) => {
        if (p <= done) return;   // già compreso nelle code della svolta precedente: è la stessa svolta
        let ang = 0, peak = 0;
        // l'angolo include le code sotto soglia fino a 1/4 della soglia
        while (p > 0 && s * Y[p - 1] > o.turnRate / 4) p--;
        while (q < m - 1 && s * Y[q + 1] > o.turnRate / 4) q++;
        done = q;
        for (let i = p + 1; i <= q; i++) { ang += s * Y[i] * (tt[i] - tt[i - 1]); peak = Math.max(peak, s * Y[i]); }
        if (ang >= o.turnAngle) events.push({ type: 'cod', t: tt[p], dur: tt[q] - tt[p], angle: ang, peak, side: s > 0 ? 'sx' : 'dx' });
      }); });
    });
    const all = events.splice(0); events.push(...all.filter(e => inPlay(e.t + e.dur / 2)).sort((x, y) => x.t - y.t));
    const impacts = raw.filter(e => inPlay(e.t)); if (o.total - last > 1) gaps.push({ t: last, dur: o.total - last });
    const duration = end, active = duration - gaps.reduce((s, g) => s + g.dur, 0);
    events.forEach(e => { if (e.type === 'cod') e.braked = events.some(x => x.type === 'dec' && x.t < e.t + e.dur && x.t + x.dur > e.t - 1); });
    if (o.mass > 0) events.forEach(e => { if (e.type !== 'cod') e.force = o.mass * e.peak; });
    const play = shifts.reduce((s, [a, b]) => s + b - a, 0), over = (g, [a, b]) => Math.max(0, Math.min(b, g.t + g.dur) - Math.max(a, g.t));
    const lostPlay = gaps.reduce((s, g) => s + shifts.reduce((z, h) => z + over(g, h), 0), 0), playGaps = gaps.filter(g => shifts.some(h => over(g, h) > 0));
    let got = 0; for (let i = 0; i < n; i++) if (inPlay(d[i * COLS])) got++;
    const S = Array.from({ length: Math.max(1, Math.ceil(duration)) }, (_, i) => sec[i] || 0), bins = [], total = S.reduce((x, y) => x + y, 0);
    S.forEach((x, i) => { const b = Math.floor(i / 60); bins[b] = (bins[b] || 0) + x; });
    let win = 0, peakMin = 0; S.forEach((x, i) => { win += x - (i >= 60 ? S[i - 60] : 0); peakMin = Math.max(peakMin, win); });
    const tot = sq[0] + sq[1] + sq[2] || 1;
    const load = { total, perMin: total / Math.max((play - lostPlay) / 60, 1 / 60), peakMin, bins, share: sq.map(x => x / tot) };
    const sectors = SECTORS.map((name, i) => { const E = events.filter(e => e.type !== 'cod' && e.sector === i); return { name, n: E.length, dv: E.reduce((s, e) => s + e.dv, 0), mean: E.length ? E.reduce((s, e) => s + e.peak, 0) / E.length : 0, max: E.reduce((s, e) => Math.max(s, e.peak), 0) }; });
    const turns = time.turns.map(x => { const a = x.start, b = x.end, c = t => events.filter(e => e.type === t && e.t + e.dur / 2 >= a && e.t + e.dur / 2 <= b).length;
      const got = 1 - Math.min(0.99, gaps.reduce((s, g) => s + shifts.filter(h => h[0] >= a && h[1] <= b).reduce((z, h) => z + over(g, h), 0), 0) / Math.max(1, x.eff)), valid = Math.max(1, x.eff * got); // minuti attivi con dati
      const rest = still.reduce((s, g) => s + shifts.filter(h => h[0] >= a && h[1] <= b).reduce((z, h) => z + over(g, h), 0), 0), move = Math.max(0, x.eff * got - rest); let l = 0; for (let i = Math.floor(a); i < b; i++) l += S[i] || 0; return { ...x, rest, move, acc: c('acc'), dec: c('dec'), lat: c('lat'), cod: c('cod'), perMin: l / valid * 60 }; });
    const rest = turns.reduce((s, x) => s + x.rest, 0), move = turns.reduce((s, x) => s + x.move, 0);
    // tempi di movimento per intensità, riportati sul totale in movimento
    const zone = [0, 0, 0]; steps.forEach(([x, w, v]) => { if (inPlay(x) && !still.some(g => x >= g.t && x <= g.t + g.dur)) zone[v < o.mad3 ? 0 : v < o.mad6 ? 1 : 2] += w; });
    const zs = zone[0] + zone[1] + zone[2], zones = zone.map(z => zs ? z / zs * move : 0);
    load.perMove = move > 1 ? total / move * 60 : 0;
    return { fresh: fix.fresh, glitches: fix.bad, time, rest, move, zones, still, events, impacts, load, sectors, duration, play, turns, samples: n, gaps, playGaps, received: play ? Math.min(1, got / (play * o.rate)) : 0, realRate: n / Math.max(active, 0.01) };
  }

  // Calibrazione in due pose ferme. up, bent: campioni [ax ay az gx gy gz ...].
  // Piegandosi in avanti la verticale, vista dal sensore, si sposta all'indietro: da qui si ricava "avanti" comunque sia montato.
  function calibrate(up, bent) {
    const pose = (a, name) => {
      if (a.length < 50) throw new Error('Pochi dati ricevuti ' + name + '. Avvicina il telefono e riprova.');
      const m = [0, 0, 0, 0, 0, 0]; a.forEach(r => m.forEach((_, j) => m[j] += r[j] / a.length));
      let va = 0, vg = 0; a.forEach(r => { for (let j = 0; j < 3; j++) { va += (r[j] - m[j]) ** 2 / a.length; vg += (r[j + 3] - m[j + 3]) ** 2 / a.length; } });
      if (Math.sqrt(va) > 0.08 || Math.sqrt(vg) > 12) throw new Error('Troppo movimento ' + name + '. Riprova restando fermo.');
      const g = Math.hypot(m[0], m[1], m[2]); if (g < 0.9 || g > 1.1) throw new Error('Accelerazione a riposo anomala (' + g.toFixed(2) + ' g): ricalibra il sensore nell’app WitMotion.');
      return { u: unit(m), w: m.slice(3) };
    };
    const A = pose(up, 'in piedi'), B = pose(bent, 'da piegato'), c = dot(A.u, B.u), bend = Math.acos(Math.max(-1, Math.min(1, c))) * 180 / Math.PI;
    if (bend < 20) throw new Error('Inclinazione di soli ' + Math.round(bend) + '°. Piegati di più, circa 45°.');
    if (bend > 100) throw new Error('Inclinazione eccessiva. Piegati di circa 45°.');
    if (Math.hypot(...A.w) > 5) throw new Error('Il giroscopio non è a zero da fermo: ricalibra il sensore nell’app WitMotion.');
    return { fwd: unit(A.u.map((x, j) => c * x - B.u[j])), bias: A.w, bend };
  }

  // Seduta finta con eventi noti: serve a provare l'app, NON dimostra che funzioni su un giocatore vero.
  function simulate(minutes, rate, rests) {
    rate = rate || 100;
    const plan = [], T = minutes * 60; let seed = 7, c = 4;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    while (c < T - 12) {
      const a = 3 + rnd() * 1.5, b = 3 + rnd() * 1.5, ang = [45, 90, 180][Math.floor(rnd() * 3)] * (rnd() < .5 ? 1 : -1);
      plan.push({ type: 'acc', t: c, dur: 1.2, v: a }, { type: 'dec', t: c + 2.6, dur: 1.2 * a / b, v: -b }, { type: 'cod', t: c + 4.4, dur: .35 + Math.abs(ang) / 300, v: ang });
      c += 9 + rnd() * 5;
    }
    rests = rests || []; const idle = t => rests.some(([a, b]) => t >= a && t < b);
    for (let i = plan.length - 1; i >= 0; i--) if (rests.some(([a, b]) => plan[i].t < b && plan[i].t + plan[i].dur > a)) plan.splice(i, 1);
    const n = Math.floor(T * rate), d = new Float32Array(n * COLS), ph = 0.35, cp = Math.cos(ph), sp = Math.sin(ph);
    let k = 0;
    for (let i = 0; i < n; i++) {
      const t = i / rate; let f = 0, y = 0, l = 0, hit = 0;
      while (k < plan.length && plan[k].t + plan[k].dur < t) k++;
      const e = plan[k];
      if (e && t >= e.t) { const b = Math.PI / 2 * Math.sin(Math.PI * (t - e.t) / e.dur); if (e.type === 'cod') { y = e.v / e.dur * b; l = Math.sign(e.v) * 3 * b; } else { f = e.v * b; if (e.type === 'dec' && Math.abs(t - e.t - .3) < .011) hit = 4; } }
      const run = t > 3 && !idle(t) ? 1 : 0, st = 2 * Math.PI * 2.8 * t, z = () => (rnd() - .5) * .06;
      const F = f / G + run * .35 * Math.sin(st + 1) + z(), L = l / G + run * .15 * Math.sin(st / 2) + z(), U = 1 + run * .8 * Math.sin(st) + hit + z();
      const Y = y + run * 45 * Math.sin(st / 2) + z() * 20, q = i * COLS;
      // etichetta verso l'esterno: z = indietro; x,y nel piano della schiena, ruotati di ph
      d.set([t, -L * cp + U * sp, L * sp + U * cp, -F, Y * sp, Y * cp, z() * 20, 0, 0, 0], q);
    }
    return { data: d, plan };
  }

  // Battito: aux contiene righe [t, HR, bpm, rr1, rr2, rr3] (rr in ms, 0 = assente)
  const HR = 0x100;
  // FC massima stimata dall'età (Tanaka 2001): errore tipico circa 10 bpm, da sostituire con una misura
  const maxByAge = age => age >= 10 && age <= 90 ? Math.round(208 - 0.7 * age) : 0;
  // Picco sostenuto: il valore tenuto per almeno 5 s, così un battito letto male non conta. serie = [[t, bpm], ...]
  function peakHR(h) {
    let best = 0;
    for (let i = 0, j = 0; i < h.length; i++) { j = Math.max(j, i); while (j + 1 < h.length && h[j][0] - h[i][0] < 5) j++; if (h[j][0] - h[i][0] < 5 || j - i < 4 || h[j][0] - h[i][0] > 8) continue; let m = 999; for (let k = i; k <= j; k++) m = Math.min(m, h[k][1]); best = Math.max(best, m); }
    return best;
  }
  // FC a riposo: la media più bassa su 30 s consecutivi, con almeno 20 letture
  function restHR(h) {
    let best = 0;
    for (let i = 0; i < h.length; i++) { let s = 0, n = 0, k = i; for (; k < h.length && h[k][0] - h[i][0] < 30; k++) { s += h[k][1]; n++; } if (k === h.length && h[k - 1][0] - h[i][0] < 28) break; if (n >= 20 && (!best || s / n < best)) best = s / n; }
    return Math.round(best);
  }
  // Karvonen: FC = riposo + quota x (massima - riposo)
  const karvonen = (max, rest, q) => rest + q * (max - rest);
  function heart(aux, time, max, end, rest) {
    rest = rest > 0 && rest < max ? rest : 0;
    const h = []; for (let i = 0; aux && i < aux.length; i += 6) if (aux[i + 1] === HR && aux[i + 2] >= 30 && aux[i + 2] <= 230) h.push([aux[i], aux[i + 2]]);
    if (h.length < 5) return null;
    const inPlay = t => time.play.some(([a, b]) => t >= a && t <= b), w = h.map((x, i) => Math.min(3, (i + 1 < h.length ? h[i + 1][0] : end) - x[0]));
    const at = t => { const v = h.filter(x => Math.abs(x[0] - t) <= 3).map(x => x[1]).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : null; };
    const stat = f => { let s = 0, ws = 0, pk = 0; h.forEach((x, i) => { if (f(x[0])) { s += x[1] * w[i]; ws += w[i]; pk = Math.max(pk, x[1]); } }); return ws ? { mean: s / ws, peak: pk, secs: ws } : null; };
    const turns = time.turns.map((x, i) => {
      const next = i + 1 < time.turns.length ? time.turns[i + 1].start : end, e = at(x.end), rec = d => { const v = next - x.end >= d ? at(x.end + d) : null; return e != null && v != null ? e - v : null; };
      return { ...stat(t => t >= x.start && t <= x.end && inPlay(t)), rec30: rec(30), rec60: rec(60) };
    });
    // Sotto 50%, poi 50-60 ... 90-100%. zones: % della riserva (Karvonen) se c'è la FC a riposo, altrimenti % della massima. Edwards usa sempre la massima.
    const zones = [0, 0, 0, 0, 0, 0], byMax = [0, 0, 0, 0, 0, 0], put = (Z, q, w) => { Z[Math.max(0, Math.min(5, Math.floor(q * 10 + 1e-9) - 4))] += w; };
    if (max > 0) h.forEach((x, i) => { if (inPlay(x[0])) { put(byMax, x[1] / max, w[i]); put(zones, (x[1] - rest) / (max - rest), w[i]); } });
    const all = stat(inPlay), covered = all && time.eff ? Math.min(1, all.secs / time.eff) : 0;
    return { all, turns, zones, series: h, covered, reserve: rest > 0, trimp: byMax.reduce((s, z, i) => s + z / 60 * i, 0) };
  }
  // Heart Rate Measurement standard (0x2A37): Polar H10, Movesense e quasi tutte le fasce
  function parseHR(v) {
    const f = v.getUint8(0); let i = 1; const bpm = f & 1 ? v.getUint16(i, true) : v.getUint8(i); i += f & 1 ? 2 : 1; if (f & 8) i += 2;
    const rr = []; if (f & 16) for (; i + 1 < v.byteLength; i += 2) rr.push(v.getUint16(i, true) / 1024 * 1000);
    return { bpm, rr };
  }
  // Movesense, GATT SensorData Protocol: [2|3][riferimento][ms uint32][float32...]. La parte 3 è la coda di un pacchetto lungo.
  // Le fonti pubbliche non concordano sull'ordine (prima tutte le accelerazioni, o campioni alternati): si sceglie quello
  // in cui l'accelerazione ha un modulo plausibile. Pacchetti di lunghezza anomala = coda persa: si scartano.
  function movesense(ref, rate) {
    let pend = null, tail = false, size = 0, score = [0, 0], seen = 0;
    const read = (v, n, alt) => Array.from({ length: n }, (_, i) => { const A = 4 + (alt ? i * 24 : i * 12), B = 4 + (alt ? i * 24 + 12 : n * 12 + i * 12); return [0, 4, 8].map(k => v.getFloat32(A + k, true)).concat([0, 4, 8].map(k => v.getFloat32(B + k, true))); });
    const off = S => S.reduce((s, x) => { let m = Math.hypot(x[0], x[1], x[2]); if (m > 200) m *= G / 1000; return s + Math.min(20, Math.abs(m - G)); }, 0) / S.length;
    const flush = () => {
      if (!pend) return []; const b = pend; pend = null; size = Math.max(size, b.length);
      if (b.length !== size || (b.length - 4) % 24 || b.length < 28) return [];
      const v = new DataView(new Uint8Array(b).buffer), n = (b.length - 4) / 24, ms = v.getUint32(0, true);
      if (n > 1 && seen < 200) { seen++; score[0] += off(read(v, n, false)); score[1] += off(read(v, n, true)); }
      return read(v, n, score[1] < score[0]).map((x, i) => { const k = Math.hypot(x[0], x[1], x[2]) > 200 ? 1000 : G; return [ms + i * 1000 / rate, x[0] / k, x[1] / k, x[2] / k, x[3], x[4], x[5], 0, 0, 0]; });
    };
    return { push(v) {
      if (v.byteLength < 3 || v.getUint8(1) !== ref) return []; const c = v.getUint8(0), b = []; for (let i = 2; i < v.byteLength; i++) b.push(v.getUint8(i));
      if (c === 3) { if (pend && !tail) { pend.push(...b); tail = true; } return []; }   // una sola coda per pacchetto: le altre sono orfane
      if (c !== 2) return []; const out = flush(); pend = b; tail = false; return out;
    } };
  }

  // aux: righe [t, registro, v0, v1, v2, v3] dei dati letti a bassa frequenza; nel CSV si ripete l'ultimo valore
  const rrs = (x, i) => [x[i + 3], x[i + 4], x[i + 5]].filter(Boolean).map(r => r.toFixed(0)).join(' ');
  function toCSV(d, aux) {
    const out = ['t_s,AccX_g,AccY_g,AccZ_g,GyrX_dps,GyrY_dps,GyrZ_dps,Roll_deg,Pitch_deg,Yaw_deg,MagX_raw,MagY_raw,MagZ_raw,Q0,Q1,Q2,Q3,Temp_C,HR_bpm,RR_ms\n'];
    if (!d.length) {        // senza sensore di movimento: solo battito
      out[0] = 't_s,HR_bpm,RR_ms\n';
      for (let i = 0; aux && i < aux.length; i += 6) if (aux[i + 1] === HR) out.push(aux[i].toFixed(3) + ',' + aux[i + 2] + ',' + rrs(aux, i) + '\n');
      return out;
    }
    let P = ',,', s = '', k = 0, H = ',,,', Q = ',,,,', T = ',';
    aux = aux || [];
    for (let i = 0; i < d.length; i += COLS) {
      for (; k < aux.length && aux[k] <= d[i]; k += 6) {
        const v = [aux[k + 2], aux[k + 3], aux[k + 4], aux[k + 5]];
        if (aux[k + 1] === 0x3A) H = ',' + v.slice(0, 3).join(',');
        else if (aux[k + 1] === 0x51) Q = ',' + v.map(x => (x / 32768).toFixed(4)).join(',');
        else if (aux[k + 1] === HR) P = ',' + v[0] + ',' + rrs(aux, k);
        else if (aux[k + 1] === 0x40) T = ',' + (v[0] / 100).toFixed(2);
      }
      s += d[i].toFixed(3);
      for (let j = 1; j < COLS; j++) s += ',' + d[i + j].toFixed(j < 4 ? 4 : 2);
      s += H + Q + T + P + '\n'; P = ',,';
      if (s.length > 5e5) { out.push(s); s = ''; }
    }
    out.push(s); return out;
  }
  function parseTime(s) {
    const m = /(\d+):(\d+):(\d+)(?:[.:,](\d+))?/.exec(s);
    return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + (m[4] ? +('0.' + m[4]) : 0) : parseFloat(s);
  }
  // Legge il CSV di questa app e, per quanto possibile, i file dell'app WitMotion (intestazioni AccX, AsX/GyroX...)
  function parseText(txt, rate) {
    const lines = txt.split(/\r?\n/), h = lines.findIndex(l => l[0] !== '#' && /acc?\w*\s*x/i.test(l));
    if (h < 0) throw new Error('Non trovo le colonne di accelerazione (AccX, AccY, AccZ).');
    const sep = lines[h].includes('\t') ? '\t' : lines[h].includes(';') ? ';' : ',';
    const H = lines[h].split(sep).map(x => x.trim()), find = r => H.findIndex(x => r.test(x));
    const ix = [];
    for (const a of ['x', 'y', 'z']) ix.push(find(new RegExp('^a(cc?)\\w*?\\s*' + a + '(\\b|_|\\()', 'i')));
    for (const a of ['x', 'y', 'z']) ix.push(find(new RegExp('^(as|gyr|w|angular\\s*vel)\\w*?\\s*' + a + '(\\b|_|\\()', 'i')));
    if (ix.includes(-1)) throw new Error('Mancano colonne di accelerazione o velocità angolare.');
    let ti = find(/^t_s$/i); if (ti < 0) ti = find(/chip.?time/i); if (ti < 0) ti = find(/time/i);
    const num = s => parseFloat(sep === ',' ? s : String(s).replace(',', '.'));
    const rows = []; let t0 = null, last = 0, day = 0;
    for (let i = h + 1; i < lines.length; i++) {
      const c = lines[i].split(sep); if (c.length < H.length - 1) continue;
      const v = ix.map(j => num(c[j])); if (v.some(isNaN)) continue;
      let t = ti < 0 ? rows.length / rate : parseTime(c[ti]); if (isNaN(t)) continue;
      if (t0 === null) t0 = t;
      if (t + day < last - 43200) day += 86400;
      t += day; last = t;
      rows.push([t - t0, ...v, 0, 0, 0]);
    }
    if (rows.length < 2) throw new Error('Nessun campione leggibile nel file.');
    const d = new Float32Array(rows.length * COLS); rows.forEach((r, i) => d.set(r, i * COLS));
    return d;
  }
  root.IMU = { COLS, DEFAULTS, analyze, timing, calibrate, heart, maxByAge, karvonen, peakHR, restHR, parseHR, movesense, HR, simulate, toCSV, parseText };
})(typeof window !== 'undefined' ? window : globalThis);
