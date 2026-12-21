/*
 * sim.js - laser chip, XYZ stage, power meter and the automatic alignment sequence.
 * No page code in here: index.html draws it, and Node can run it for tests.
 *
 * Units: position = motor pulses, power = mW, time = ms of (virtual) machine time.
 * The stage moves the TO can (the laser); the lens barrel is fixed.
 * Z+ moves the TO can closer to the barrel, Z- moves it away.
 *
 * The sequence is written as generator functions. Every move and every meter reading is
 * "yielded" with its duration, so the page can animate it and a test can skip the waiting.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- recipe (alignment steps)
  const RECIPE = {
    foundMw: 200e-6,          // light "found" at 200 nW
    acceptFrac: 0.80,         // go on when power >= 80 % of target
    dryRefineFrac: 0.50,      // 50-80 %: one fine search before deciding
    climbGoalFrac: 0.90,      // stop climbing at 90 % of target
    spiralRings: 3,           // spiral reaches 3 x step in X and Y
    climbStepXY: 100, climbStepZ: 300, climbRounds: 8,
    minGainMw: 0.0007,        // a climb step must gain at least this
    roundGainMw: 0.005, roundRise: 1.2,   // a round X, Y, Z made progress: +0.005 mW, or +20 % above 0.002 mW
    stallFrac: 0.10,          // no progress below 10 % of target = weak stray light: spiral again
    zSearchStep: 300, zSearchMax: 1500, searchCycles: 4,
    peakStepXY: 20, peakHalfXY: 40, peakMaxXY: 800,
    peakStepZ: 80, peakHalfZ: 150, peakMaxZ: 600,
    pass2XY: 40, pass2Z: 150, // second Peak pass if the first one moved more than this
    edgeZ: 0.99,              // Z edge level (X/Y level is a setting)
    fineXY: 1, maxXY: 32, fineZ: 8, maxZ: 60,
    centerMaxXY: 800, centerMaxZ: 1500,
    overshoot: 50,            // final approach always from the - side
    travelXY: 2000, travelZ: 3000
  };

  // ---------------------------------------------------------------- settings the user can change
  const DEFAULTS = {
    target: 1.0,        // mW
    noise: 1,           // x measured meter noise
    samples: 1,         // readings averaged per point
    backlash: 7,        // pulses on X (Y and Z scale with it)
    offset: 1200,       // new chip sits within +/- this in X and Y
    spiralStep: 500,    // pulses between spiral points
    edgeXY: 95,         // % of peak power that counts as the edge in X/Y
    fixBacklash: false  // add half the backlash when landing on the center
  };

  const LOTS = [
    ['mixed', 'Mixed lot'],
    ['normal', 'Normal chips'],
    ['focus', 'Far from focus'],
    ['weak', 'Weak laser'],
    ['spot', 'False bright spot'],
    ['tilt', 'Tilted beam'],
    ['drift', 'Power drifting down'],
    ['dead', 'No light']
  ];

  function rng(seed) {
    let a = (seed * 2654435761) >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---------------------------------------------------------------- the laser chip and its beam
  class Chip {
    constructor(no, lot, set) {
      const r = rng(no * 7919 + 13), u = (a, b) => a + (b - a) * r();
      this.no = no;
      let kind = lot;
      if (lot === 'mixed') {
        const k = r();
        kind = k < 0.70 ? 'normal' : k < 0.78 ? 'focus' : k < 0.84 ? 'weak' : k < 0.89 ? 'spot'
             : k < 0.94 ? 'tilt' : k < 0.98 ? 'drift' : 'dead';
      }
      this.kind = kind;
      this.kindName = (LOTS.find(l => l[0] === kind) || ['', ''])[1].replace(' chips', '');
      const off = set.offset;
      do { this.x0 = u(-off, off); this.y0 = u(-off, off); }              // minOffset: start at least this far away
      while (Math.max(Math.abs(this.x0), Math.abs(this.y0)) < (set.minOffset || 0));
      this.z0 = (r() < 0.5 ? -1 : 1) * u(0, 300);
      this.pmax = u(0.87, 0.97);
      // X/Y profile: Gaussian top (radius w) with a sharper outer cut-off (radius t)
      const kx = u(0.93, 1.08), ky = u(0.92, 1.07);
      this.wx = 328 * kx; this.wy = 322 * ky; this.tx = 188 * kx; this.ty = 185 * ky;
      this.zr = 1270 * u(0.92, 1.1);                          // depth of focus
      this.ripple = 0.035; this.ripplePos = -350; this.rippleW = 140;   // small dip on the away side
      this.tiltX = 0; this.tiltY = 0;
      this.halo = 3.3e-4; this.haloW = 880;                   // scattered light around the beam
      this.dark = 5e-6;                                       // meter in the dark: 5 nW
      this.lobe = 0; this.lobeW = 100; this.lobeX = 0; this.lobeY = 0;
      this.drift = 0;                                         // change per minute
      if (kind === 'focus') this.z0 = (r() < 0.5 ? -1 : 1) * u(600, 1400);
      if (kind === 'weak') this.pmax = u(0.35, 0.72);
      if (kind === 'spot') {
        const a = u(0, 2 * Math.PI);
        this.lobe = 450e-6; this.lobeX = this.x0 + 800 * Math.cos(a); this.lobeY = this.y0 + 800 * Math.sin(a);
      }
      if (kind === 'tilt') { this.tiltX = r() < 0.5 ? 0.08 : -0.08; this.tiltY = r() < 0.5 ? 0.05 : -0.05; }
      if (kind === 'drift') this.drift = -0.03;
      if (kind === 'dead') { this.pmax = 0; }
      // the scattered light is not smooth: three random waves
      this.waves = [0, 1, 2].map(() => {
        const a = u(0, Math.PI), k = 2 * Math.PI / u(300, 800);
        return [k * Math.cos(a), k * Math.sin(a), u(0, 2 * Math.PI)];
      });
      this.seed = r;
      this.best = this.findBest();
    }

    // noise-free power through the lens barrel with the TO can at x, y, z
    power(x, y, z) {
      const dz = z - this.z0, zz = dz / this.zr, q = 1 + zz * zz;
      const dx = x - this.x0 - this.tiltX * dz, dy = y - this.y0 - this.tiltY * dz;
      const ax = dx * dx / q, ay = dy * dy / q;
      const g = ax / (this.wx * this.wx) + ay / (this.wy * this.wy);
      const s = ax / (this.tx * this.tx) + ay / (this.ty * this.ty);
      let p = this.dark;
      if (this.pmax > 0) {
        const rz = (dz - this.ripplePos) / this.rippleW;
        p += this.pmax / q * Math.exp(-2 * g - s * s * s) * (1 - this.ripple * Math.exp(-(rz * rz)));
        const w = this.waves;
        const f = (Math.cos(w[0][0] * x + w[0][1] * y + w[0][2]) + Math.cos(w[1][0] * x + w[1][1] * y + w[1][2]) +
                   Math.cos(w[2][0] * x + w[2][1] * y + w[2][2])) / 1.2247;
        p += this.pmax * this.halo / q * Math.exp(-2 * (dx * dx + dy * dy) / (this.haloW * this.haloW) + 0.35 * f);
        if (this.lobe) {
          const lx = x - this.lobeX, ly = y - this.lobeY;
          p += this.lobe / q * Math.exp(-2 * (lx * lx + ly * ly) / (this.lobeW * this.lobeW));
        }
      }
      return p;
    }

    findBest() {
      let b = { p: 0, x: this.x0, y: this.y0, z: this.z0 };
      if (!this.pmax) return b;
      for (let dz = -900; dz <= 900; dz += 5) {
        const x = this.x0 + this.tiltX * dz, y = this.y0 + this.tiltY * dz, z = this.z0 + dz, p = this.power(x, y, z);
        if (p > b.p) b = { p, x, y, z };
      }
      return b;
    }

    // true center along one axis through (x,y,z): middle between the two edges
    centerAlong(axis, pos, frac) {
      const v = [pos[0], pos[1], pos[2]];
      const f = c => { v[axis] = c; return this.power(v[0], v[1], v[2]); };
      const span = axis === 2 ? 900 : 400, st = axis === 2 ? 2 : 0.5;
      let bp = -1, bc = pos[axis];
      for (let c = pos[axis] - span; c <= pos[axis] + span; c += st) { const p = f(c); if (p > bp) { bp = p; bc = c; } }
      let lo = bc, hi = bc;
      while (f(lo - st) >= frac * bp && bc - lo < 3000) lo -= st;
      while (f(hi + st) >= frac * bp && hi - bc < 3000) hi += st;
      return { mid: (lo + hi) / 2, lo, hi };
    }
  }

  // one display count of the meter at this power
  function count(p) {
    return p >= 0.33 ? 1e-3 : p >= 0.1 ? 1e-4 : p >= 0.01 ? 1e-5 : p >= 1e-3 ? 1e-6 : 1e-7;
  }

  // ---------------------------------------------------------------- the machine
  class Machine {
    constructor(chip, set) {
      this.set = set; this.t = 0; this.cmd = [0, 0, 0]; this.mech = [0, 0, 0];
      this.log = []; this.phase = 'manual'; this.nPrev = 0; this.reads = 0; this.travel = 0;
      this.last = 0; this.edges = {}; this.load(chip);
    }
    load(chip) {
      this.chip = chip; this.cmd = [0, 0, 0]; this.mech = [0, 0, 0]; this.t = 0; this.log = []; this.reads = 0;
      this.travel = 0; this.edges = {}; this.rand = rng(chip.no * 31 + 7); this.last = this.now();
    }
    get slack() { const b = this.set.backlash; return [b, b / 7, b * 3 / 7]; }

    // true power now (with laser drift)
    now() { return this.chip.power(this.mech[0], this.mech[1], this.mech[2]) * (1 + this.chip.drift * this.t / 60000); }

    // one meter reading: noise is correlated from reading to reading, then rounded to a display count
    sample() {
      const g = Math.sqrt(-2 * Math.log(1 - this.rand())) * Math.cos(2 * Math.PI * this.rand());
      this.nPrev = 0.57 * this.nPrev + Math.sqrt(1 - 0.57 * 0.57) * g;
      const p = this.now(), sd = Math.max(0.5 * count(p), p * 3e-4) * this.set.noise;
      const v = Math.max(p + sd * this.nPrev, 1e-7), c = count(v);
      return Math.round(v / c) * c;
    }

    // ---- building blocks: move and read
    *rawMove(a, target) {
      const lim = a === 2 ? RECIPE.travelZ : RECIPE.travelXY;
      target = Math.round(Math.max(-lim, Math.min(lim, target)));
      const from = this.cmd[a], d = Math.abs(target - from);
      if (!d) return;
      const vmax = 7000, acc = 20000, dAcc = vmax * vmax / acc;
      const ms = 1000 * (d < dAcc ? 2 * Math.sqrt(d / acc) : d / vmax + vmax / acc);
      const m0 = this.mech[a], b = this.slack[a] / 2;
      const m1 = target - m0 > b ? target - b : target - m0 < -b ? target + b : m0;   // backlash
      yield { k: 'move', a, from, to: target, m0, m1, ms };
      this.cmd[a] = target; this.mech[a] = m1; this.t += ms; this.travel += d;
    }
    // land on a position from the - side, so the backlash is always taken up the same way
    *moveTo(a, target) {
      if (target < this.cmd[a]) yield* this.rawMove(a, target - RECIPE.overshoot);
      yield* this.rawMove(a, target);
    }
    *read(settle) {
      const n = this.set.samples, ms = (settle == null ? 300 : settle) + 270 + 135 * (n - 1);
      yield { k: 'read', ms };
      this.t += ms;
      let s = 0;
      for (let i = 0; i < n; i++) s += this.sample();
      const p = s / n;
      this.reads++; this.last = p;
      const pt = { t: this.t / 1000, x: this.cmd[0], y: this.cmd[1], z: this.cmd[2], p, phase: this.phase };
      this.log.push(pt);
      yield { k: 'point', ms: 0, pt };
      return p;
    }
    *say(step, text) { this.step = step; yield { k: 'say', ms: 0, step, text }; }

    // ---- 1. dark search: square spiral in X/Y, nearest points first
    *spiral(step, rings, stopAt) {
      const cx = this.cmd[0], cy = this.cmd[1], start = this.last;
      const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
      const total = (2 * rings + 1) * (2 * rings + 1);
      yield { k: 'spiral', ms: 0, x: cx, y: cy, step, rings };
      let gx = 0, gy = 0, n = 1, best = { p: start, x: cx, y: cy };
      for (let arm = 0; n < total; arm++) {
        const len = (arm >> 1) + 1, d = dirs[arm % 4];
        for (let i = 0; i < len && n < total; i++) {
          gx += d[0]; gy += d[1]; n++;
          if (d[0]) yield* this.rawMove(0, cx + gx * step); else yield* this.rawMove(1, cy + gy * step);
          yield* this.say('search', 'Spiral search: point ' + n + ' of ' + total);
          const p = yield* this.read(150);
          if (p > best.p) best = { p, x: this.cmd[0], y: this.cmd[1] };
          if (p >= stopAt) {                                           // light found: stop the spiral here
            yield* this.say('search', 'Light found: ' + fmt(p)); yield { k: 'hold', ms: 2200 };
            return true;
          }
        }
      }
      const real = best.p > start * 1.2 + 3e-6;
      yield* this.moveTo(0, real ? best.x : cx); yield* this.moveTo(1, real ? best.y : cy);
      yield* this.read(150);
      return false;
    }
    *zSearch() {
      const R = RECIPE, z0 = this.cmd[2]; let best = { p: this.last, z: z0 };
      for (const dir of [1, -1]) {
        yield* this.moveTo(2, z0);
        for (let d = R.zSearchStep; d <= R.zSearchMax; d += R.zSearchStep) {
          yield* this.say('search', 'Still dark: trying other Z heights');
          yield* this.rawMove(2, z0 + dir * d);
          const p = yield* this.read(300);
          if (p > best.p) best = { p, z: this.cmd[2] };
        }
      }
      yield* this.moveTo(2, best.z); yield* this.read(300);
    }

    // ---- 2. hill climb on one axis: step +, keep stepping while power grows; if + is worse, try -;
    //         always park on the best point seen
    *climbAxis(a, step) {
      const wait = a === 2 ? 300 : 150, start = this.cmd[a], name = 'Hill climb ' + 'XYZ'[a];
      yield* this.say('climb', name);
      let best = yield* this.read(wait), bestPos = start;
      for (const dir of [1, -1]) {
        const way = name + (dir > 0 ? '+' : '\u2212');
        yield* this.moveTo(a, bestPos);
        let before = this.cmd[a];
        yield* this.rawMove(a, before + dir * step);
        if (this.cmd[a] === before) continue;                          // travel limit
        let p = yield* this.read(wait);
        while (p > best + RECIPE.minGainMw) {
          best = p; bestPos = before = this.cmd[a];
          yield* this.say('climb', way + ': more power, keep going');
          yield* this.rawMove(a, before + dir * step);
          if (this.cmd[a] === before) break;
          p = yield* this.read(wait);
        }
        if (dir === 1 && bestPos !== start) break;                     // + improved: no need to try -
        yield* this.say('climb', way + ': less power, ' + (bestPos !== start ? 'back to the best point' : dir === 1 ? 'try the other way' : 'stay here'));
      }
      if (bestPos !== start) yield* this.say('climb', name + ': back to the best point');
      yield* this.moveTo(a, bestPos);
      this.last = best;
    }

    // ---- search + climb rounds until 90 % of target
    *acquire() {
      const R = RECIPE, T = this.set.target, S = this.set.spiralStep;
      let stalls = 0;
      if (this.last < R.foundMw) {
        this.phase = 'search';
        yield* this.say('search', 'Dark: starting the spiral search');
        for (let c = 1; c <= R.searchCycles; c++) {                    // spiral X/Y, then Z, until light is found
          if (yield* this.spiral(S, R.spiralRings, R.foundMw)) break;
          yield* this.zSearch();
          if (this.last >= R.foundMw) break;
        }
        if (this.last < R.foundMw) return 'dark';
      }
      for (let round = 1; round <= R.climbRounds && this.last < R.climbGoalFrac * T; round++) {
        this.phase = 'climb';
        const before = this.last;
        for (const a of [0, 1, 2]) yield* this.climbAxis(a, a === 2 ? R.climbStepZ : R.climbStepXY);   // a full round X, Y, Z
        const p = yield* this.read(150);                               // power after the round
        if (p - before >= R.roundGainMw || p >= 0.002 && p >= before * R.roundRise) continue;          // progress: next round
        if (p >= R.stallFrac * T || stalls >= 2) break;
        // weak light that stops growing = stray light next to the beam: half-step spiral around it, then the wide one
        stalls++; this.phase = 'search';
        const goal = Math.max(R.foundMw, p * 2.5);
        yield* this.say('search', 'Weak light: smaller spiral around it');
        if (!(yield* this.spiral(Math.max(50, S / 2), 2, goal))) yield* this.spiral(S, R.spiralRings, goal);
      }
      return 'ok';
    }

    // ---- 3. Auto Peak: sweep each axis through the top and go to the best reading
    *peakAxis(a, step, half, maxHalf) {
      const c0 = this.cmd[a], stop = a === 2 ? 0.985 : 0.97, pts = [];
      yield* this.moveTo(a, c0 - half);
      let best = 0, below = 0, pos = this.cmd[a];
      for (;;) {
        const p = yield* this.read(a === 2 ? 400 : 250);
        pts.push([pos, p]); if (p > best) best = p;
        below = p < stop * best ? below + 1 : 0;
        if (below >= 1 && pos >= c0 - half + 2 * step || pos - c0 >= maxHalf) break;
        yield* this.rawMove(a, pos + step);
        if (this.cmd[a] === pos) break; pos = this.cmd[a];
      }
      const top = () => pts.reduce((m, q, i) => q[1] > pts[m][1] ? i : m, 0);
      while (top() === 0 && c0 - pts[0][0] < maxHalf) {                 // the top is on the - side: extend
        const first = pts[0][0], n = 4, more = [];
        yield* this.moveTo(a, first - n * step);
        for (let i = n; i > 0; i--) {
          more.push([this.cmd[a], yield* this.read(a === 2 ? 400 : 250)]);
          if (i > 1) yield* this.rawMove(a, first - (i - 1) * step);
        }
        pts.unshift(...more);
      }
      const b = pts[top()];
      yield* this.moveTo(a, b[0]); this.last = b[1];
      return Math.abs(b[0] - c0);
    }
    *autoPeak() {
      const R = RECIPE, moved = [0, 0, 0]; let axes = [0, 1, 2];
      this.phase = 'peak';
      for (let pass = 1; pass <= 2; pass++) {
        for (const a of axes) {
          const s = a === 2 ? R.peakStepZ : R.peakStepXY;
          yield* this.say('peak', 'Pass ' + pass + ': sweeping ' + 'XYZ'[a] + ' in steps of ' + s + ', then going to the best reading.');
          moved[a] = yield* this.peakAxis(a, s, a === 2 ? R.peakHalfZ : R.peakHalfXY, a === 2 ? R.peakMaxZ : R.peakMaxXY);
        }
        const xy = moved[0] > R.pass2XY || moved[1] > R.pass2XY, z = moved[2] > R.pass2Z;
        if (!xy && !z) break;
        axes = xy ? [0, 1, 2] : [0, 1];                                // only Z moved: repeat X and Y only
      }
      return yield* this.read(400);
    }

    // ---- 4. Centering: walk out to both edges, park in the middle
    *walkEdge(a, dir, level) {
      const R = RECIPE, z = a === 2, fine = z ? R.fineZ : R.fineXY, max = z ? R.maxZ : R.maxXY, lim = z ? R.centerMaxZ : R.centerMaxXY;
      const c0 = this.cmd[a]; let lastPos = c0, lastP = this.last, step = max;
      for (let i = 0; i < 120; i++) {
        const pos = lastPos + dir * step;
        if (Math.abs(pos - c0) > lim) return null;
        yield* this.rawMove(a, pos);
        const p = yield* this.read(z ? 500 : 300);
        if (p < level) {
          const gap = Math.abs(pos - lastPos);
          if (gap > 6 * fine) {                                        // jumped over the edge: back, smaller steps
            yield* this.rawMove(a, lastPos - dir * 20); yield* this.rawMove(a, lastPos);
            step = Math.max(fine, Math.round(gap / 4)); continue;
          }
          return lastPos + (pos - lastPos) * Math.max(0, lastP - level) / Math.max(1e-9, Math.max(lastP, level) - p);
        }
        const slope = (lastP - p) / Math.abs(pos - lastPos);
        step = slope > 1e-7 ? Math.round(Math.max(fine, Math.min(max, 0.7 * (p - level) / slope))) : max;
        lastPos = pos; lastP = p;
      }
      return null;
    }
    *centerAxis(a, pTop) {
      const R = RECIPE, n = 'XYZ'[a], frac = a === 2 ? R.edgeZ : this.set.edgeXY / 100;
      this.phase = 'center';
      const c0 = this.cmd[a]; let level = frac * pTop, here = yield* this.read(a === 2 ? 500 : 300);
      if (here < level) level = frac * here;                           // power dropped since Auto Peak: new reference
      yield { k: 'level', ms: 0, a, level };
      yield* this.say('center', n + ': walking out to the + edge, where power falls to ' + Math.round(frac * 100) + '% of the peak.');
      const hi = yield* this.walkEdge(a, 1, level);
      if (hi != null) { this.edges[n + '+'] = hi; yield { k: 'edge', ms: 0, a, dir: 1, pos: hi }; }
      yield* this.rawMove(a, c0); this.last = here;
      yield* this.say('center', n + ': now the - edge.');
      const lo = yield* this.walkEdge(a, -1, level);
      if (lo != null) { this.edges[n + '-'] = lo; yield { k: 'edge', ms: 0, a, dir: -1, pos: lo }; }
      if (hi == null || lo == null) { yield* this.moveTo(a, c0); yield* this.read(300); return; }
      const mid = (hi + lo) / 2 + (this.set.fixBacklash ? this.slack[a] / 2 : 0);
      yield* this.say('center', n + ': parking in the middle of the two edges, ' + Math.round(hi - lo) + ' pulses apart.');
      yield* this.moveTo(a, mid);
      yield { k: 'center', ms: 0, a, pos: Math.round(mid) };
    }

    // ---- the whole sequence
    *auto() {
      const R = RECIPE, T = this.set.target, t0 = this.t, n0 = this.reads;
      this.edges = {}; this.phase = 'check';
      yield* this.say('check', 'Reading the power at the start position.');
      const p0 = yield* this.read(300);
      const done = (ok, text) => this.score({ ok, text, p0, sec: (this.t - t0) / 1000, reads: this.reads - n0 });
      if (p0 < R.acceptFrac * T) {
        const how = yield* this.acquire();
        if (how === 'dark') return done(false, 'No light found anywhere in the search range.');
        this.phase = 'check';
        yield* this.say('climb', 'Checking: is the power at least 80% of target?');
        let g = yield* this.read(300);
        if (g < R.acceptFrac * T && g >= R.dryRefineFrac * T) {
          yield* this.say('climb', Math.round(100 * g / T) + '% of target, below 80%. One fine search before deciding.');
          g = yield* this.autoPeak();
        }
        if (g < R.acceptFrac * T) {
          return done(false, g < 0.02 * T ? 'Main beam not found, only ' + fmt(g) + '.' : 'Peak is only ' + Math.round(100 * g / T) + '% of target, below the 80% limit.');
        }
      }
      const top = yield* this.autoPeak();
      this.peakPos = this.cmd.slice();
      for (const a of [2, 0, 1]) yield* this.centerAxis(a, Math.max(top, this.last));
      this.phase = 'final';
      yield* this.say('done', 'Final reading.');
      yield* this.read(500);
      return done(true, 'Aligned.');
    }

    // compare the end position with the truth, which only the simulator knows
    score(r) {
      const c = this.chip, m = this.mech;
      r.no = c.no; r.kind = c.kindName; r.p = this.last; r.good = c.best.p >= RECIPE.acceptFrac * this.set.target;
      r.ratio = c.best.p ? c.power(m[0], m[1], m[2]) / c.best.p : 0;
      if (r.ok) {
        const f = [this.set.edgeXY / 100, this.set.edgeXY / 100, RECIPE.edgeZ];
        r.err = [0, 1, 2].map(a => m[a] - c.centerAlong(a, m, f[a]).mid);
      }
      r.verdict = r.ok ? (r.ratio >= 0.97 ? 'Aligned' : 'Low power') : r.good ? 'Missed' : 'Rejected';
      return r;
    }

    // run the sequence with nothing to draw
    runFast() {
      const g = this.auto(); let s = g.next(), n = 0;
      while (!s.done && ++n < 20000) s = g.next();
      return s.value;
    }
  }

  function fmt(p) {
    if (p >= 0.1) return p.toFixed(3) + ' mW';
    if (p >= 1e-3) return (p * 1e3).toFixed(p >= 0.01 ? 1 : 2) + ' \u00b5W';
    return (p * 1e6).toFixed(p >= 1e-4 ? 0 : 1) + ' nW';
  }
  const dbm = p => 10 * Math.log10(Math.max(p, 1e-9));

  const api = { RECIPE, DEFAULTS, LOTS, Chip, Machine, fmt, dbm, rng };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.AlignSim = api;
})(typeof self !== 'undefined' ? self : this);
