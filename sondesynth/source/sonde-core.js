/* Radiosonde modulator core.
 * Runs unchanged in Node, in a page and inside an AudioWorklet: it only defines globalThis.SondeCore.
 * Every constant marked fw: was read out of the firmware dumps; see ../docs/radio-notes.md for addresses.
 * Audio only. Nothing in here drives a transmitter.
 */
(function (root) {
'use strict';
const TAU = Math.PI * 2;
const hex = s => Uint8Array.from(s.replace(/\s+/g, '').match(/../g).map(h => parseInt(h, 16)));
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;

/* ------------------------------------------------------------------ coding */
function crc16(buf, a, n, init) {              // CCITT 0x1021, MSB first
  let c = init;
  for (let i = 0; i < n; i++) {
    c ^= buf[a + i] << 8;
    for (let k = 0; k < 8; k++) c = c & 0x8000 ? (c << 1 ^ 0x1021) & 0xffff : c << 1 & 0xffff;
  }
  return c;
}
function gf(poly) {
  const exp = new Uint8Array(510), log = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    exp[i] = exp[i + 255] = x; log[x] = i;
    x <<= 1; if (x & 256) x ^= poly;
  }
  return { exp, log, mul: (a, b) => a && b ? exp[log[a] + log[b]] : 0 };
}
const GF41 = gf(0x11d), GF6 = gf(0x187);       // fw: RS41 0x0800050C, LMS6 0x9993

// RS41: RS(255,231), roots a^0..a^23; returns generator, low power first
const GEN41 = (() => {
  let g = [1];
  for (let r = 0; r < 24; r++) {
    const n = new Array(g.length + 1).fill(0);
    g.forEach((c, i) => { n[i] ^= GF41.mul(c, GF41.exp[r]); n[i + 1] ^= c; });
    g = n;
  }
  return g;
})();
function rs41Parity(msg) {                     // msg[i] is the coefficient of x^(24+i)
  const p = new Uint8Array(24);
  for (let i = 230; i >= 0; i--) {
    const fb = p[23] ^ (i < msg.length ? msg[i] : 0);
    for (let j = 23; j > 0; j--) p[j] = p[j - 1] ^ GF41.mul(fb, GEN41[j]);
    p[0] = GF41.mul(fb, GEN41[0]);
  }
  return p;
}
const GENLOG6 = hex('f93b42042b7efb611e03d53242aa051805aa4232d5031e61fb7e2b04423bf9'); // fw: LMS6 0x9B94

const bitsLSB = (bytes, out) => { for (const b of bytes) for (let i = 0; i < 8; i++) out.push(b >> i & 1 ? 1 : -1); };

/* --------------------------------------------------------- simulated flight */
/* One flight, worked out in one second steps from launch to landing. Everything a sonde reports comes from here. */
const FLIGHT = {
  lat: 52.21, lon: 14.12, alt: 112, day: 20810, hour: 11,                     // day counts from 1970, hour is UTC
  ascent: 5.1, burst: 30700, after: 'fall', descent: 6,                       // m/s up, m, what happens at the top, m/s at the ground under the parachute
  temp: 15, tropo: 11000, rh: 72, cloud: 2500,                                // ground temperature, tropopause, ground humidity, cloud height (0 = clear)
  wind: 4, jet: 40, dir: 70, veer: 40, rough: .3,                             // ground and jet stream wind, direction it blows towards, turning with height, turbulence
  fade: false                                                                 // weaken the signal with distance from the launch site
};
const RAD = TAU / 360, STEP = 1, EARTH = 6371000;
function makeFlight(cfg) {
  const c = Object.assign({}, FLIGHT, cfg), press = [1013.25];
  const temp = h => h < c.tropo ? c.temp - .0065 * h : c.temp - .0065 * c.tropo + .001 * Math.max(0, h - Math.max(c.tropo, 20000));
  for (let i = 1; i <= 500; i++) press.push(press[i - 1] * Math.exp(-3.41632 / (temp(i * 100 - 50) + 273.15)));   // hydrostatic, 100 m layers
  const p = h => { const x = clamp(h, 0, 49999) / 100, i = x | 0; return press[i] * (press[i + 1] / press[i]) ** (x - i); };
  const thin = h => Math.sqrt(p(c.alt) / (temp(c.alt) + 273.15) / p(h) * (temp(h) + 273.15));                     // air density, as a falling parachute feels it
  const speed = h => Math.max(0, (c.wind + (c.jet - c.wind) * Math.exp(-(((h - c.tropo) / 5000) ** 2))) * (1 + c.rough * .5 * Math.sin(h / 310 + 1) * Math.sin(h / 97)));
  const heading = h => ((c.dir + c.veer * Math.min(1, h / c.tropo) + c.rough * 25 * Math.sin(h / 530)) % 360 + 360) % 360;
  const rh = h => clamp((c.rh - 4) * Math.exp(-h / 5500) + (c.cloud ? (97 - c.rh * Math.exp(-h / 5500)) * Math.exp(-(((h - c.cloud) / 500) ** 2)) : 0) + 4 - 3 * Math.min(1, h / c.tropo), 1, 99);
  const top = Math.max(c.burst, c.alt + 50), A = [c.alt], La = [c.lat], Lo = [c.lon], V = [c.ascent];
  let h = c.alt, la = c.lat, lo = c.lon, popped = 0, down = 0, t = 0;
  while (t < 8 * 3600) {
    let v;
    if (!popped) v = c.ascent * (1 + c.rough * .5 * Math.sin(t / 17) * Math.sin(t / 61 + 1));
    else if (c.after === 'float') v = .4 * Math.sin(t / 90);
    else { const vt = -c.descent * thin(h); v = vt + (c.ascent - vt) * Math.exp((popped - t) / 6); }
    const s = speed(h) * STEP, d = heading(h) * RAD;
    la = clamp(la + s * Math.cos(d) / 111320, -89.9, 89.9); lo += s * Math.sin(d) / (111320 * Math.cos(la * RAD)); lo = ((lo + 540) % 360 + 360) % 360 - 180;
    h += v * STEP; t += STEP; if (!popped && h >= top) { h = top; popped = t; }
    if (popped && h <= c.alt) { h = c.alt; down = t; }
    A.push(h); La.push(la); Lo.push(lo); V.push(down ? 0 : v); if (down) break;
  }
  const last = A.length - 1, f = sec => {
    const s = clamp(sec, 0, t), i = Math.min(last - 1, s / STEP | 0), k = s / STEP - i, mix = (x, y) => x + (y - x) * k, landed = down && sec >= down;
    const alt = mix(A[i], A[i + 1]); let dl = Lo[i + 1] - Lo[i]; if (dl > 180) dl -= 360; else if (dl < -180) dl += 360;
    return {
      s: sec, utc: c.day * 86400 + c.hour * 3600 + sec, alt, lat: mix(La[i], La[i + 1]), lon: ((Lo[i] + dl * k + 540) % 360 + 360) % 360 - 180,
      vv: landed ? 0 : (A[i + 1] - A[i]) / STEP, vh: landed ? 0 : speed(alt), dir: heading(alt), temp: temp(alt), rh: rh(alt), p: p(alt),
      sats: 9 + Math.floor(Math.max(0, sec) / 37) % 4, phase: landed ? 'landed' : popped && sec >= popped ? c.after === 'float' ? 'floating' : 'falling' : 'rising'
    };
  };
  f.loss = sec => {                            // dB below the signal at 10 km, for a receiver at the launch site
    const F = f(sec), a = Math.sin((F.lat - c.lat) * RAD / 2) ** 2 + Math.cos(F.lat * RAD) * Math.cos(c.lat * RAD) * Math.sin((F.lon - c.lon) * RAD / 2) ** 2;
    const d = 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(a))), up = F.alt - c.alt + 10 - d * d / (2.667 * EARTH);   // height over the radio horizon
    f.km = Math.hypot(d, up) / 1000; return Math.max(0, 20 * Math.log10(f.km / 10)) + clamp(-up / 20, 0, 45);
  };
  return Object.assign(f, { cfg: c, end: t, burst: popped, down });
}
const flight = makeFlight();
const gpsTime = F => { const t = F.utc + 18 - 315964800, week = Math.floor(t / 604800); return { week, ms: Math.round((t - week * 604800) * 1000) }; };
/* Frame clock for one transmitter. Inside the engine a frame is stamped with the UTC second it starts on, and carries the flight as it is at that second.
 * Without an engine (test renders and looped slices) it just counts through the flight. */
function ticker(o, step = 1) {                 // step: flight seconds each frame lasts, when counting
  const c = o.clk || { f: flight, t: o.start || 0, warp: 1, epoch: 0 }; let e = null, s = 0, n = 0;
  return (ahead = 0) => {                        // ahead: seconds until this data actually goes out
    if (c.epoch !== e) { e = c.epoch; s = Math.round(c.t); n = s; }
    if (!c.now) { const r = { n: ++n, sec: Math.floor(s), f: c.f }; s += c.warp * step; return r; }
    const U = Math.floor(c.now(o) + EARLY + ahead), sec = c.at(U), f = c.f; return { n: ++n, sec, f: x => { const F = f(x); F.utc = U + x - sec; return F; } };
  };
}
/* The GPS pulse. A balloon with a pause between frames waits for the next one (o.tick changes), like the LMS6 firmware does (fw: 1680 0x8667, 403 0x8669). */
const EARLY = .02;                             // a frame starting this close before a second belongs to it
function due(o) {
  if (!o.air || o.gaps === false) return true;
  if (!o.idle) { o.idle = true; o.used = o.tick; return false; }
  if (o.tick === o.used) return false; o.idle = false; return true;
}
/* A signal with no pause: starts on a pulse, then nudges its symbol clock to stay on it. free: its frames do not last a second, so it only starts on one. */
function steady(o, free) {
  if (!o.air || o.gaps === false) return true;
  if (!o.up || o.idle) { o.trim = 0; return o.up = due(o); }
  if (free || o.off) { o.trim = 0; return true; }
  const t = o.clk.now(o), late = t - Math.round(t); if (Math.abs(late) > EARLY) return o.up = due(o);
  o.trim = clamp(late * .5, -1e-4, 1e-4); return true;
}
function lfsr(seed) { let x = seed | 1; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; }; }

/* ------------------------------------------------------------------ frames */
const RS41_HEAD = hex('10b6ca11229612f8');     // fw: RS41 0x080023FC
const RS41_MASK = hex('96833e51b14908983205590ef944c6262160c2ea795d6da15469470cdce85cf1' +
                      'f776827f0799a22c937c3063f5102e61d0bcb4b606aaf423786e3baebf7b4cc1'); // fw: 0x08000726, rotated by 8
const wet = T => { const K = T + 273.15; return Math.exp(-5800.2206 / K + 1.3914993 + 6.5459673 * Math.log(K) - 4.8640239e-2 * K + 4.1764768e-5 * K * K - 1.4452093e-8 * K ** 3); };  // Hyland and Wexler
const R41 = { co: [-243.911, .187654, 8.2e-6], scale: 1.28, dry: 45.9, gain: 4.93, cf: [0, 47] };
const RS41_CAL = (() => {                      // the 51 calibration pages, one per frame. Made-up unit, typical values, layout as the receivers read it
  const b = new Uint8Array(816), v = new DataView(b.buffer), fl = (o, ...x) => x.forEach((y, i) => v.setFloat32(o + 4 * i, y, true)), tx = (o, s) => [...s].forEach((c, i) => b[o + i] = c.charCodeAt(0)), rnd = lfsr(41);
  for (let i = 0x2e0; i < 0x310; i++) b[i] = rnd() * 256;
  b[2] = 0x80; b[3] = 67; v.setUint16(0x15, 0x4ef6, true); v.setUint16(0x27, 0xffff, true); v.setUint16(0x316, 0x7788, true); v.setUint16(0x320, 0xffff, true);   // 402.70 MHz, firmware 20214, no kill timer
  fl(61, 750, 1100, ...R41.cf, ...R41.co, R41.scale, 0, 0); fl(117, R41.dry, R41.gain); fl(293, ...R41.co, R41.scale, 0, 0);
  fl(125 + 4 * 6, 100); tx(0x218, 'RS41-SG'); tx(0x222, 'RSM412');           // humidity = 100 x normalised capacitance
  v.setUint16(0, crc16(b, 2, 798, 0xffff), true); return b;
})();
function rs41Frame(n, sec, fl = flight) {
  const f = new Uint8Array(320), v = new DataView(f.buffer), F = fl(sec), rnd = lfsr(n * 7919 + 13), G = gpsTime(F);
  f.set(RS41_HEAD); f[56] = 0x0f;
  let o = 57;
  const block = (id, len, fill) => {
    f[o] = id; f[o + 1] = len; fill(o + 2);
    v.setUint16(o + 2 + len, crc16(f, o + 2, len, 0xffff), true); o += len + 4;
  };
  block(0x79, 40, a => {                       // status
    v.setUint16(a, n & 0xffff, true);
    [...'SIM00041'].forEach((c, i) => f[a + 2 + i] = c.charCodeAt(0));
    f[a + 10] = 29; f[a + 13] = F.vv < 0 ? 3 : 1; f[a + 22] = 50; f[a + 23] = n % 51;
    f.set(RS41_CAL.subarray(n % 51 * 16, n % 51 * 16 + 16), a + 24);
  });
  const u24 = (a, x) => { x = Math.round(x); f[a] = x; f[a + 1] = x >> 8; f[a + 2] = x >> 16; };
  block(0x7a, 42, a => {                       // temperature and humidity counts with references
    const TH = F.temp + 3, ohms = T => (-R41.co[1] + Math.sqrt(R41.co[1] ** 2 - 4 * R41.co[2] * (R41.co[0] - T))) / (2 * R41.co[2]) / R41.scale;
    const count = (x, a, b, f1, f2) => f1 + (x - a) / (b - a) * (f2 - f1), cap = R41.dry * (1 + F.rh / 100 * wet(F.temp) / wet(TH) / R41.gain);
    [count(ohms(F.temp), 750, 1100, 132600, 191200), 132600, 191200, count(cap, ...R41.cf, 481000, 554000), 481000, 554000,
     count(ohms(TH), 750, 1100, 132610, 191210), 132610, 191210, 0, 0, 0]
      .forEach((x, i) => u24(a + 3 * i, x && x + rnd() * 6 - 3));
  });
  block(0x7c, 30, a => {                       // gps time and satellites
    v.setUint16(a, G.week, true); v.setUint32(a + 2, G.ms, true);
    for (let i = 0; i < 12; i++) { f[a + 6 + 2 * i] = i < F.sats ? 2 + i * 2 : 0; f[a + 7 + 2 * i] = i < F.sats ? 0xe0 | 20 + rnd() * 12 : 0; }
  });
  block(0x7d, 89, a => { for (let i = 0; i < 89; i++) f[a + i] = rnd() * 256; });  // raw ranges look random
  block(0x7b, 21, a => {                       // ecef position, cm and cm/s
    const la = F.lat * TAU / 360, lo = F.lon * TAU / 360, N = 6378137 / Math.sqrt(1 - .00669438 * Math.sin(la) ** 2);
    [(N + F.alt) * Math.cos(la) * Math.cos(lo), (N + F.alt) * Math.cos(la) * Math.sin(lo), (N * .99330562 + F.alt) * Math.sin(la)]
      .forEach((x, i) => v.setInt32(a + 4 * i, Math.round(x * 100), true));
    const az = F.dir * RAD, vn = F.vh * Math.cos(az), ve = F.vh * Math.sin(az), out = F.vv * Math.cos(la) - vn * Math.sin(la);
    [out * Math.cos(lo) - ve * Math.sin(lo), out * Math.sin(lo) + ve * Math.cos(lo), F.vv * Math.sin(la) + vn * Math.cos(la)].map(x => Math.round(x * 100)).forEach((x, i) => v.setInt16(a + 12 + 2 * i, x, true));
    f[a + 18] = F.sats; f[a + 19] = 7; f[a + 20] = 15;
  });
  block(0x76, 17, () => {});
  for (let k = 0; k < 2; k++) {
    const m = new Uint8Array(132);
    for (let i = 0; i < 132; i++) m[i] = f[56 + 2 * i + k];
    f.set(rs41Parity(m), 8 + 24 * k);
  }
  const plain = f.slice();
  for (let i = 8; i < 320; i++) f[i] ^= RS41_MASK[i & 63];
  return { air: f, plain };
}

const HAMMING = hex('001e2d334b5566788799aab4ccd2e1ff');  // fw: DFM17 0x0800A2CB
const DFM_SERIAL = 22000041;
const dfmFloat = x => { let e = 0; while (e < 15 && x * 2 ** (e + 1) < 1048576) e++; return e * 1048576 + Math.round(x * 2 ** e); };   // fw: 4 bit exponent, 20 bit value
function dfmFrame(k, at) {                     // 280 bits. at(c) is the flight at the c-th set of nine data words
  const cyc = Math.floor(2 * k / 9), C = at(cyc), bits = [];
  for (let i = 15; i >= 0; i--) bits.push(0x45cf >> i & 1);   // fw: 17871 in the SysTick handler
  const nib = (nibs) => { const c = nibs.map(x => HAMMING[x & 15]); for (let b = 7; b >= 0; b--) for (const w of c) bits.push(w >> b & 1); };
  const split = (x, k) => Array.from({ length: k }, (_, i) => Math.floor(x / 16 ** (k - 1 - i)) & 15);
  // fw: 0x080063AC. Twelve channels in turn: oscillator periods, supply, chip temperature, seconds, then the serial number in halves
  const ntc = T => { let a = 0, b = 20; for (let i = 0; i < 40; i++) { const m = (a + b) / 2; 1 / (1.09698417e-3 + 2.39564629e-4 * m + 2.48821437e-6 * m * m + 5.84354921e-8 * m ** 3) - 273.15 > T ? a = m : b = m; } return Math.exp(a); };
  const ch = k % 12, half = Math.floor(k / 12) & 1;
  nib([ch, ...split([() => dfmFloat(20000 + ntc(C.temp)), () => dfmFloat(30000 + C.rh * 90), () => dfmFloat(26000), () => dfmFloat(20000), () => dfmFloat(332000),
    () => 2950 << 4, () => Math.round(27815 + C.temp * 30) << 4, () => (C.s & 0xffff) << 4, () => 120 << 4, () => C.sats << 4, () => 41 << 4,
    () => 0xc00000 + ((half ? DFM_SERIAL & 0xffff : DFM_SERIAL >> 16) << 4) + half][ch](), 6)]);
  const u32 = x => split(x < 0 ? x + 4294967296 : x, 8), u16 = x => split(Math.round(x) & 0xffff, 4);
  const blk = j => {
    const id = j % 9, F = at(Math.floor(j / 9)), D = new Date(F.utc * 1000); let d;
    switch (id) {
      case 0: d = [...split(2, 6), ...split(F.utc & 255, 2), ...split(0, 4)]; break;
      case 1: d = [...u32(0x00000fff), ...u16(D.getUTCSeconds() * 1000)]; break;
      case 2: d = [...u32(Math.round(F.lat * 1e7)), ...u16(F.vh * 100)]; break;
      case 3: d = [...u32(Math.round(F.lon * 1e7)), ...u16(F.dir * 100)]; break;
      case 4: d = [...u32(Math.round(F.alt * 100)), ...u16(F.vv * 100)]; break;
      case 8: d = [...u32(D.getUTCFullYear() * 1048576 + (D.getUTCMonth() + 1 << 16) + (D.getUTCDate() << 11) + (D.getUTCHours() << 6) + D.getUTCMinutes()), ...split(F.sats, 2), 0, 0]; break;
      default: d = split(id * 0x1234567 % 0xffffff, 12);
    }
    return [...d, id];
  };
  nib(blk(2 * k)); nib(blk(2 * k + 1));
  return bits;
}

function imetPackets(n, sec, fl = flight) {                 // fw: 0x08004C98 (gps, 18 bytes) and 0x08004B74 (ptu, 20 bytes)
  const F = fl(sec), u = F.utc % 86400, g = new Uint8Array(18), p = new Uint8Array(20), G = new DataView(g.buffer), P = new DataView(p.buffer);
  g[0] = 1; g[1] = 2; G.setFloat32(2, F.lat, true); G.setFloat32(6, F.lon, true);
  G.setUint16(10, F.alt + 5000, true); g[12] = F.sats; g[13] = u / 3600; g[14] = u / 60 % 60; g[15] = u % 60;
  p[0] = 1; p[1] = 4; P.setUint16(2, n & 0xffff, true);
  const pr = Math.round(F.p * 100); p[4] = pr; p[5] = pr >> 8; p[6] = pr >> 16;
  P.setInt16(7, F.temp * 100, true); P.setInt16(9, F.rh * 100, true); p[11] = 58;
  P.setInt16(12, 2150, true); P.setInt16(14, 2150, true); P.setInt16(16, F.temp * 100 + 40, true);
  for (const b of [g, p]) { const c = crc16(b, 0, b.length - 2, 0x1d0f); b[b.length - 2] = c >> 8; b[b.length - 1] = c; }
  return [g, p];
}
function imetDigital(n, sec, fl = flight) {                 // fw: 0x08004F28, 64 bytes, four per second
  const F = fl(sec), b = new Uint8Array(64), v = new DataView(b.buffer), rnd = lfsr(n * 31 + 5);
  b.set([0x0f, 0x5a, 0x36, 0xc9]); v.setUint16(4, n); v.setUint16(6, F.p * 10); v.setInt16(8, F.temp * 100); v.setInt16(10, F.rh * 100);
  for (let i = 12; i < 32; i++) b[i] = rnd() * 256;
  v.setUint32(36, gpsTime(F).ms); v.setInt32(40, F.lat * 1e7); v.setInt32(44, F.lon * 1e7); v.setInt32(48, F.alt * 1000);
  v.setInt16(52, F.vh * 100); v.setInt16(54, F.vv * 100); v.setInt16(56, F.vh * 40);
  v.setUint16(62, crc16(b, 4, 58, 0xffff) ^ 0xffff);
  return b;
}

const LMS_NTC = { b: 2.55e-4, c: 2.2e-6, d: 7e-8, r: 8200 };                  // thermistor curve of a made-up unit
function lmsSlots(m, at, F, n, rnd) {          // both LMS6 time the same sensor oscillators: 7 bit cycle count, 17 bit ticks
  const slot = (i, period) => { const N = Math.min(62, Math.floor(131071 / period)), x = N * 131072 + Math.round(N * period + rnd() - .5); m[at + 3 * i] = x >> 16; m[at + 1 + 3 * i] = x >> 8; m[at + 2 + 3 * i] = x; };
  const open = 12000, zero = open * .083, res = R => zero + (open - zero) * R / (R + 560e3), q = LMS_NTC;   // oscillator period of a resistor beside the 560k
  const ohm = T => { let x = 0; for (let i = 0; i < 30; i++) x = (1 / (T + 273.15) - 1 / 298.15 - q.c * x * x - q.d * x ** 3) / q.b; return q.r * Math.exp(x); };
  const es = T => 6.112 * Math.exp(17.62 * T / (243.12 + T));
  for (const i of [0, 8, 9, 10, 11]) slot(i, open);
  slot(1, 21000 - F.p * 4); slot(2, res(ohm(F.temp))); slot(3, 28008 + 75.33 * F.rh * es(F.temp) / es(F.temp + .6)); slot(6, zero); slot(7, res(39200));
  if (n % 8 === 0) slot(12, res(ohm(F.temp + .6)));
}
const lmsVel = (g, at, F) => [F.vh * Math.sin(F.dir * RAD), F.vh * Math.cos(F.dir * RAD), F.vv].forEach((x, i) => { x = Math.round(x * 1000); g[at + 3 * i] = x >> 16; g[at + 1 + 3 * i] = x >> 8; g[at + 2 + 3 * i] = x; });
const LMS6_CAL = (() => {                      // seven 8 byte pages, one per frame
  const b = new Uint8Array(56), v = new DataView(b.buffer), q = LMS_NTC; b[0] = 145;
  for (const o of [2, 0x1a]) { v.setFloat32(o, q.b); v.setFloat32(o + 4, q.c); v.setFloat32(o + 8, q.d); }
  for (const o of [0x0e, 0x16]) { v.setUint16(o, q.r); v.setUint16(o + 2, 9984); } v.setUint16(0x12, 21500); v.setUint16(0x14, 1900); return b;
})();
function lmsApp(n, sec, fl = flight) {         // fw: 10 + 31 + 12*11 + 13*3 + 8 + 1 + crc = 223 bytes
  const F = fl(sec), b = new Uint8Array(223), v = new DataView(b.buffer), rnd = lfsr(n * 101 + 3);
  b[0] = 0x24; b[1] = 0x54; v.setUint32(4, 6000001); v.setUint16(8, n);
  v.setUint32(10, gpsTime(F).ms); v.setInt32(18, F.lat / 360 * 4294967296); v.setInt32(22, F.lon / 360 * 4294967296); v.setInt32(26, F.alt * 1000);
  lmsVel(b, 30, F); b[40] = F.sats;
  for (let s = 0; s < 12; s++) if (s < F.sats) for (let i = 0; i < 11; i++) b[41 + 11 * s + i] = i ? rnd() * 256 : s + 3;
  lmsSlots(b, 173, F, n, rnd); b.set(LMS6_CAL.subarray(n % 7 * 8, n % 7 * 8 + 8), 212);
  b[220] = 0x37; v.setUint16(221, crc16(b, 0, 221, 0));
  return b;
}
/* LMS6 1680 MHz: separate sensor and GPS packets, each sent twice a second. fw: builder 0x8555, jump table 0x919C */
const MK2_FILL = 0xca, MK2_SERIAL = 7000001;
const mk2Cal = (() => {                        // 128 byte configuration block, one 16 byte page per second. Made-up unit, typical values.
  const b = new Uint8Array(128), v = new DataView(b.buffer);
  v.setUint16(0, MK2_SERIAL & 0xffff); v.setUint16(2, MK2_SERIAL >> 16); b.set([13, 106, 7, 0x79, 0x13], 5); b.set(hex('715d9acb423860'), 10);
  const rnd = lfsr(1680); for (let i = 0x11; i < 0x48; i++) b[i] = rnd() * 256;                    // probably pressure calibration on a real unit
  v.setUint16(0x58, 21500); v.setUint16(0x5a, 1900); [6, 1000, 30, 0, 27].forEach((x, i) => v.setUint16(0x6e + 2 * i, x));
  for (const [a, r] of [[0x48, 8200], [0x60, 8200]]) { v.setFloat32(a, 2.55e-4); v.setFloat32(a + 4, 2.2e-6); v.setFloat32(a + 8, 7e-8); v.setUint16(a === 0x48 ? 0x54 : 0x5c, r); v.setUint16(a === 0x48 ? 0x56 : 0x5e, 9984); }
  return b;
})();
function mk2Packets(n, sec, fl = flight) {     // ten satellites is the longest packet the rs1729 decoder accepts
  const F0 = fl(sec), F = { ...F0, sats: Math.min(10, F0.sats) }, rnd = lfsr(n * 211 + 9), m = new Uint8Array(69), M = new DataView(m.buffer), k = 13, g = new Uint8Array(42 + 13 * F.sats + 2), G = new DataView(g.buffer);
  for (const [b, v, t] of [[m, M, 0x4d], [g, G, 0x54]]) { b[0] = 0x24; b[1] = 0x52; b[2] = t; v.setUint16(4, MK2_SERIAL & 0xffff); v.setUint16(6, n); v.setUint16(8, b.length - 12); }
  m[10] = k;
  lmsSlots(m, 11, F, n, rnd);
  m.set(mk2Cal.subarray(16 * (n % 8), 16 * (n % 8) + 16), 50);
  G.setUint32(10, gpsTime(F).ms); G.setInt32(18, F.lat / 360 * 4294967296); G.setInt32(22, F.lon / 360 * 4294967296); G.setInt32(26, F.alt * 1000);
  lmsVel(g, 30, F); g[41] = F.sats;
  for (let s = 0; s < F.sats; s++) for (let i = 0; i < 13; i++) g[42 + 13 * s + i] = i === 0 ? s * 2 + 3 : i === 2 ? 30 + rnd() * 20 : rnd() * 256;
  const out = [];
  for (const copy of [0x31, 0x32]) for (const [b, v] of [[m, M], [g, G]]) { b[3] = copy; v.setUint16(b.length - 2, crc16(b, 0, b.length - 2, 0)); out.push(...b); for (let i = 0; i < 10; i++) out.push(MK2_FILL); }
  return out;
}
const LMS_SYNC = [0x00, 0x58, 0xf3, 0x3f, 0xb8];  // fw: 0x998E
const par = x => { x ^= x >> 4; x ^= x >> 2; return (x ^ x >> 1) & 1; };
const CONV = Uint8Array.from({ length: 256 }, (_, r) => par(r & 0x4f) | (par(r & 0x6d) ^ 1) << 1);  // fw: 0x9BB4

/* ---------------------------------------------------------- symbol streams */
/* A stream yields levels: +1 / -1 two FSK states, 0 bare carrier, 2 carrier off. */
const OFF = 2;
const streams = {
  rs41(o) {
    let q = [], i = 0; const tick = ticker(o);
    return () => {
      if (i >= q.length) {
        if (!due(o)) return OFF; q = []; i = 0; const c = tick();
        for (let k = 0; k < 40; k++) bitsLSB([0xaa], q);       // fw: 0x080033E6, 40 bytes of 0xAA
        bitsLSB(rs41Frame(c.n, c.sec, c.f).air, q);
        if (o.gaps !== false && !o.air) while (q.length < 4800) q.push(OFF);  // one frame per second at 4800 baud
      }
      return q[i++];
    };
  },
  dfm17(o) {
    let k = 0, q = [], i = 0, now = []; const tick = ticker(o);               // nine data words fill four and a half frames, 1.008 seconds, so it drifts past the pulse. fw: the pulse only sets the seconds, 0x0800951C
    const at = c => { while (now.length <= c - base) { const t = tick(c & 1 ? .112 : 0); now.push(t.f(t.sec)); } return now[c - base]; }; let base = 0;
    return () => {
      if (i >= q.length) { if (!steady(o, true)) return OFF; q = []; i = 0; const c = Math.floor(2 * k / 9); while (base < c) { now.shift(); base++; } at(c); for (const b of dfmFrame(k, at)) q.push(b ? 1 : -1, b ? -1 : 1); k++; } // bit, then its inverse
      return q[i++];
    };
  },
  imet4(o) {                                   // one symbol is one TIM3 tick, exactly as the interrupt runs
    const T = o.ticks || { bit: 22, mark: 11, space: 6 };
    const tick = ticker(o); o.soft = true; let q = [], qi = 0, data = 0, t = 0, pin = 1, nextBit = 0, nextFlip = T.mark, half = T.mark, bits = 0;
    const load = () => {
      q = []; qi = 0; const c = tick(); for (const p of imetPackets(c.n, c.sec, c.f)) for (const b of p) { q.push(0); for (let k = 0; k < 8; k++) q.push(b >> k & 1); q.push(1); } data = q.length;
      if (o.gaps !== false && !o.air) while (q.length < 1200) q.push(1); // idles on the 1200 Hz mark tone until the next second
    };
    return () => {
      if (t >= nextBit) { nextBit += T.bit; if (qi >= q.length && due(o)) load(); o.rest = qi >= data; half = qi >= q.length || q[qi++] ? T.mark : T.space; }
      if (t >= nextFlip) { pin = -pin; nextFlip += half; }
      t++; return pin;
    };
  },
  imet4d(o) {                                  // biphase: edge at every bit, extra edge mid-bit for a 0
    const tick = ticker(o); let k = 0, c = null, b = null, i = 512, pin = 1, mid = false, bit = 0;
    return () => {
      if (mid) { if (!bit) pin = -pin; }
      else { if (i >= 512) { if (!(k & 3)) { if (!steady(o)) return OFF; c = tick(); } b = imetDigital(c.n * 4 + (k & 3), c.sec + (k & 3) / 4, c.f); k++; i = 0; } bit = b[i >> 3] >> (7 - (i & 7)) & 1; i++; pin = -pin; }
      mid = !mid; return pin;
    };
  },
  lms6(o) {                                    // CCSDS-style blocks: sync, 223 data, 32 parity, K=7 rate 1/2
    const tick = ticker(o); o.soft = true; let app = null, ai = 0, slot = 0, next = 0, pos = 0, sr = 0, cur = 0, bit = 8, half = 0, pair = 0;
    const p = new Uint8Array(32);
    const nextByte = () => {
      let out;
      if (pos < 5) { out = LMS_SYNC[pos]; if (pos === 4) p.fill(0); }
      else if (pos < 228) {
        if (cutIn(o)) app = null;
        if (!app && (waits(o) ? early(o) : o.air || o.gaps === false ? due(o) : slot >= next)) { const c = tick(); app = lmsApp(c.n, c.sec, c.f); ai = 0; next += 300; } // a new frame each second = 300 byte slots
        out = app ? app[ai++] : 0x30; if (app && ai >= 223) app = null;           // fw: idles on 0x30
        const x = p[0] ^ out, lg = GF6.log[x];
        for (let k = 0; k < 31; k++) p[k] = p[k + 1] ^ (x ? GF6.exp[lg + GENLOG6[k]] : 0);
        p[31] = x;
      } else out = p[pos - 228];
      pos = (pos + 1) % 260; slot++; return out;
    };
    return () => {
      if (!half) {
        if (bit > 7) { cur = nextByte(); bit = 0; }
        sr = (sr << 1 | cur >> bit++ & 1) & 255; pair = CONV[sr];
      }
      const s = pair >> half & 1; half ^= 1; return s ? 1 : -1;
    };
  },
  mk2a(o) {                                    // plain serial bytes, 8N1, clocked out by a timer interrupt. fw: 0x8B6A
    const tick = ticker(o); o.soft = true; let q = [], i = 0, sent = 0, next = 0, k = 10, cur = 0;
    return () => {
      if (k > 9) {
        if (i >= q.length || cutIn(o)) { if (waits(o) ? early(o) : o.air || o.gaps === false ? due(o) : sent >= next) { const c = tick(); q = mk2Packets(c.n, c.sec, c.f); i = 0; next += 2e6 / 208 / 10; } }  // a new set each second
        cur = i < q.length ? q[i++] : MK2_FILL; sent++; k = 0;                   // fw: 0x8662, never stops sending
      }
      const b = k === 0 ? 0 : k === 9 ? 1 : cur >> k - 1 & 1; k++; return b ? 1 : -1;
    };
  }
};

/* ------------------------------------------------------- radio chip models */
/* Each takes register values and returns {rate, dev, bt, mod}: symbols/s, Hz peak, gaussian BT (0 = hard edges). */
const S = {
  rs41: {
    name: 'RS41', maker: 'Vaisala', chip: 'Si4032', unit: 'bit', sym: 1, blurb: 'One-second bursts',
    regs: [
      { id: 'txdr', a: '6E/6F', n: 'Data rate', v: 0x2d5e, max: 0xffff }, { id: 'mm1', a: '70', n: 'Rate scale', v: 0x20, max: 255 },
      { id: 'mm2', a: '71', n: 'Modulation', v: 0x63, max: 255, opts: [[0x63, 'Normal (smooth FSK)'], [0x62, 'Hard-edged FSK'], [0x61, 'On-off keying'], [0x73, 'Factory test: noise'], [0x40, 'Factory test: bare carrier']] }, { id: 'fd', a: '72', n: 'Deviation', v: 0x04, max: 255 }],
    radio(r) {
      const x = 26 / 30, src = r.mm2 >> 4 & 3, typ = r.mm2 & 3;
      return { rate: r.txdr * 1e6 * x / 2 ** (r.mm1 & 0x20 ? 21 : 16), dev: r.fd * 625 * x, bt: typ === 3 ? .5 : 0, mod: typ === 0 ? 'cw' : typ === 1 ? 'ook' : 'fsk', pn9: src === 3 };
    }
  },
  dfm17: {
    name: 'DFM-17', maker: 'Graw', chip: 'Si4063', unit: 'chip', sym: 2, blurb: 'Steady buzz',
    regs: [
      { id: 'rvr', a: 'SysTick', n: 'Symbol timer reload', v: 1023, max: 65535 }, { id: 'fdev', a: '20:0A', n: 'Deviation', v: 307, max: 4095 },
      { id: 'mt', a: '20:00', n: 'Modulation', v: 0x6b, max: 255, opts: [[0x6b, 'Normal (FSK)'], [0x69, 'On-off keying'], [0x73, 'Chip noise generator'], [0x68, 'Bare carrier']] }],
    radio(r) {
      const t = r.mt & 7;                      // direct mode: the 100 kb/s gaussian filter never touches 2500 Bd edges
      return { rate: 20.48e6 / 8 / (r.rvr + 1), dev: r.fdev * 2 * 25.6e6 / (10 * 524288), bt: 0, mod: t === 0 ? 'cw' : t === 1 ? 'ook' : 'fsk', pn9: (r.mt >> 3 & 3) === 2 };
    }
  },
  imet4: {
    name: 'iMet-4', maker: 'InterMet', chip: 'CC115L', unit: 'bit', sym: 22, blurb: 'Chirps over a tone',
    regs: [
      { id: 'psc', a: 'TIM3', n: 'Tone timer prescale', v: 1817, max: 65535 }, { id: 'bit', a: 'CCR1', n: 'Ticks per bit', v: 22, max: 255, min: 1 },
      { id: 'mark', a: 'CCR2', n: 'Half cycle, mark', v: 11, max: 255, min: 1 }, { id: 'space', a: 'CCR2', n: 'Half cycle, space', v: 6, max: 255, min: 1 },
      { id: 'dv', a: '15', n: 'Deviation', v: 0x10, max: 127 }],
    radio(r) { return { rate: 48e6 / (r.psc + 1), dev: ccDev(r.dv), bt: 0, mod: 'fsk' }; },
    ticks: r => ({ bit: r.bit, mark: r.mark, space: r.space })
  },
  imet4d: {
    name: 'iMet-4 unused high-speed mode', maker: 'InterMet', chip: 'CC115L', unit: 'half-bit', sym: 2, blurb: 'Fast, steady buzz',
    regs: [{ id: 'arr', a: 'TIM2', n: 'Half-bit timer', v: 11718, max: 65535 }, { id: 'dv', a: '15', n: 'Deviation', v: 0x10, max: 127 }],
    radio(r) { return { rate: 48e6 / (r.arr + 1), dev: ccDev(r.dv), bt: 0, mod: 'fsk' }; }
  },
  lms6: {
    name: 'LMS6', maker: 'Lockheed Martin', chip: 'CC1050', unit: 'symbol', sym: 1, blurb: 'Dense coded hiss',
    regs: [{ id: 'm0', a: '11', n: 'Baud', v: 0x33, max: 127, opts: [[0x03, '600 Bd'], [0x13, '1200 Bd'], [0x23, '2400 Bd'], [0x33, '4800 Bd (normal)'], [0x43, '9600 Bd'], [0x53, '19200 Bd']] }, { id: 'fsep', a: '07/08', n: 'Tone spacing', v: 55, max: 2047 }],
    radio(r) {
      const b = Math.min(r.m0 >> 4 & 7, 5);
      return { rate: 600 * 2 ** b, dev: r.fsep * 1474560 / 16384 / 2, bt: 0, mod: 'fsk' };
    }
  },
  mk2a: {
    name: 'LMS6 1680 (MkIIa)', maker: 'Lockheed Martin', chip: 'PLL synthesizer', unit: 'bit', sym: 1, blurb: 'Packets over a drone',
    note: 'Same signal as the MkIIa. The deviation comes from the circuit, not the firmware.',
    wide: { os: 4, fm: 15, bw: 7 },            // heard on a wideband FM receiver: 75 kHz full scale
    regs: [{ id: 'oc', a: '3E/3F', n: 'Bit timer', v: 0xcb, max: 65535 }, { id: 'cr2', a: '31', n: 'Timer clock', v: 0x90, max: 255, opts: [[0x98, '1 MHz'], [0x90, '2 MHz (normal)'], [0x94, '4 MHz']] }],
    radio(r) { return { rate: 8e6 / [4, 2, 8, 4][r.cr2 >> 2 & 3] / (r.oc + 5), dev: 50000, bt: 0, mod: 'fsk' }; }
  }
};
function ccDev(v) { return 26e6 / 131072 * (8 + (v & 7)) * 2 ** (v >> 4 & 7); }
const defaults = id => Object.fromEntries(S[id].regs.map(r => [r.id, r.v]));

/* ------------------------------------------------------------------ quirks */
/* What a real transmitter adds. Opt-in, and approximate: only the RS80's warm-up was read off a published plot. The iMet hum's pitch was measured on a published iMet-1 spectrum. How it waves is a guess, and it is set louder than it looks there. The LMS6 collision follows a listener's description, the rest are guesses.
 * pull: Hz the carrier starts off by, settle: seconds to come back, noise: Hz of oscillator jitter, hum: [Hz, deviation] of supply ripple,
 * sway: a hum that waves up and down between packets: pitch and depth in Hz, rate in waves a second, level, and under, the share of it left during packets.
 * collide: seconds into the second at which the first packet starts, too late to finish before the next one. All as a share of the usual deviation where below 1 */
/* Before the first pulse is known: true once, partway through a second. Then the next pulse counts as due straight away */
function early(o) {
  if (!o.late || !o.air || o.gaps === false || o.began) return false; const x = o.clk.now(o) % 1;
  if (x < o.late || x > o.late + .1) return false; o.began = true; o.idle = true; o.used = o.tick; return true;
}
const waits = o => o.late && o.air && o.gaps !== false && !o.began, cutIn = o => o.late && o.air && o.gaps !== false && o.idle && o.began && o.tick !== o.used;
const QUIRKS = {
  rs41: { pull: .9, settle: .004, noise: .03, hum: [100, .012], about: 'The carrier chirps as each burst starts.' },
  dfm17: { pull: .3, settle: .05, noise: .04, hum: [1250, .06], about: 'A faint whine under the data.' },
  imet4: { pull: .4, settle: .05, noise: .03, hum: [300, 0], sway: { pitch: 325, depth: 25, rate: .2, level: .08, under: 0 }, about: 'A low hum waves up and down between packets. Tune it by ear below.' },
  imet4d: { pull: .4, settle: .05, noise: .03, hum: [300, .03], about: 'Slight ripple under the data.' },
  lms6: { pull: .5, settle: .08, noise: .06, hum: [120, .04], collide: .5, about: 'The first packet after launch starts late, and the second one cuts it off. Also a low hum.' },
  mk2a: { pull: .7, settle: .3, noise: .06, hum: [60, .05], collide: .65, about: 'The first packets after launch start late, and the next set cuts them off. Also a low hum.' },
  rs92: { pull: .4, settle: .03, noise: .04, hum: [240, .04], about: 'Slight ripple under the data.' },
  rs92agp: { pull: .4, settle: .03, noise: .05, hum: [240, .05], about: 'Slight ripple under the data.' },
  rs80: { pull: .8, settle: .4, noise: .02, hum: [7, .03], about: 'The carrier slides into place at power-on, as in a published recording, then wavers.' },
  rs92kl: { pull: .7, settle: .3, noise: .02, hum: [5, .03], about: 'The carrier slides into place at power-on, then wavers.' },
  m10: { pull: 1.1, settle: .006, noise: .04, hum: [200, .02], about: 'Each burst starts with a sharp chirp.' },
  m20: { pull: .8, settle: .003, noise: .04, hum: [400, .02], about: 'Each burst starts with a short chirp.' },
  ims100: { pull: .3, settle: .05, noise: .05, hum: [50, .05], about: 'A low hum under the data.' }, rs11g: { pull: .5, settle: .04, noise: .06, hum: [75, .06], about: 'A low hum and a rougher carrier.' },
  mrz: { pull: .6, settle: .06, noise: .08, hum: [90, .07], about: 'A rough carrier with a hum.' }, mts01: { pull: .5, settle: .01, noise: .05, hum: [600, .05], about: 'A thin whine and small chirps.' },
  imet54: { pull: .7, settle: .003, noise: .03, hum: [800, .025], about: 'Each burst starts with a chirp.' }, cf06: { pull: 1.2, settle: .008, noise: .05, hum: [150, .03], about: 'Each burst starts with a slow chirp.' },
  ht03g: { pull: 1, settle: .01, noise: .05, hum: [170, .03], about: 'Each burst starts with a slow chirp.' }, wxr301: { pull: .6, settle: .004, noise: .04, hum: [330, .03], about: 'Each burst starts with a chirp.' },
  c34: { pull: .4, settle: .1, noise: .05, hum: [110, .04], sway: { pitch: 105, depth: 35, rate: .5, level: .15, under: 0 }, about: 'A faint, slow hum between packets.' }, c50: { pull: .4, settle: .08, noise: .04, hum: [130, .03], sway: { pitch: 135, depth: 35, rate: 1.1, level: .15, under: 0 }, about: 'A faint hum between packets.' },
  imet1ab: { pull: .6, settle: .12, noise: .07, hum: [300, 0], sway: { pitch: 325, depth: 25, rate: .2, level: .08, under: .35 }, about: 'A low hum waves up and down, strongest between packets. Tune it by ear below.' }
};

/* ------------------------------------------------------------------- voice */
const PATCH = {
  id: 'rs41', regs: null, source: 'telemetry', gaps: true, speed: 1, width: 1, edge: 0,
  loop: false, len: 16, pos: 0, keys: 'clock', rx: 'fm', bfo: 3000, snr: 40, ifbw: 12000, tone: 9000, hiss: .3, quirks: false,
  attack: .005, release: .12, tail: false, glide: 0, spin: 0, spinRate: .4, level: .8
};
function repeats(a, unit) {                     // true if the slice is itself a shorter pattern played twice or more
  const n = a.length / unit;
  for (let d = 1; d < n; d++) if (n % d === 0) { let i = d * unit; while (i < a.length && a[i] === a[i - d * unit]) i++; if (i === a.length) return true; }
  return false;
}
class Voice {
  constructor(fs, patch, note, clk, air = false) {  // air: a balloon, which waits for the pulse. Keys start at once
    this.air = air;
    this.fs = fs; this.clk = clk || { f: flight, t: patch.start || 0, warp: 1, epoch: 0, rev: 0 }; this.loss = 0; this.ph = 0; this.frac = 0; this.x = 0; this.i1 = this.q1 = 0; this.f = new Float64Array(8);
    this.lp = 0; this.hp = 0; this.sq = 1; this.env = 0; this.gate = true; this.done = false; this.lfo = 0; this.age = 0; this.rate = 0;
    this.pn = 511; this.alt = 1; this.seed = 1 + Math.random() * 2 ** 31 | 0; this.note = note; this.kbuf = new Float64Array(256); this.abuf = new Float64Array(256); this.kp = 0;
    this.set(patch, note);
  }
  set(patch, note) {
    const p = this.p = Object.assign({}, PATCH, patch), sd = S[p.id], regs = Object.assign(defaults(p.id), p.regs || {});
    if (note !== undefined) this.note = note;
    const r = this.r = sd.radio(regs), ticks = sd.ticks && sd.ticks(regs), opt = sd.opt && sd.opt(regs); this.qk = p.quirks ? QUIRKS[p.id] : null; this.sw = this.qk && this.qk.sway && { ...this.qk.sway, ...p.sway };
    const key = JSON.stringify([p.id, p.gaps, ticks || opt, p.quirks && QUIRKS[p.id].collide, p.loop, p.loop && this.clk.rev]);
    if (key !== this.key) { this.key = key; this.o = { gaps: p.gaps, ticks: ticks || opt, late: p.quirks && QUIRKS[p.id].collide, air: this.air && !p.loop, s: 0, clk: p.loop ? { f: this.clk.f, t: p.start || 0, warp: 1, epoch: 0 } : this.clk }; this.next = streams[p.id](this.o); this.cap = []; this.cur = undefined; }
    const src = r.mod === 'cw' ? 'carrier' : r.pn9 ? 'pn9' : p.source;
    this.src = src; this.w = sd.wide || null; const fi = this.fs * (this.w ? this.w.os : 1);   // wide signals run the radio path faster than the audio
    const unit = ticks ? ticks.bit : sd.sym, len = Math.max(1, Math.round(p.len)) * unit;
    if (p.loop) {
      const need = (sd.cap || 6000 * (ticks ? 5 : 1)) + len; let guard = 0;
      while (this.cap.length < need && guard++ < Math.max(60000, need)) { const s = this.next(); if (s !== OFF) this.cap.push(s); }
      let at = Math.floor(clamp(p.pos, 0, 1) * (this.cap.length - len) / unit) * unit, hop = 0;
      do { this.ring = this.cap.slice(at, at + len); at += unit; if (at + len > this.cap.length) at = 0; }
      while (repeats(this.ring, unit) && ++hop * unit < this.cap.length);   // a slice like 111 would sound a multiple of the played note
      if (src === 'alternate') this.ring = this.ring.map((_, i) => Math.floor(i / unit) & 1 ? -1 : 1);
      if (src === 'pn9') this.ring = this.ring.map(() => this.pnbit());
      this.ri = (this.ri || 0) % len;
    } else this.ring = null;
    const st = this.note == null ? 0 : this.note - 60;
    const hz = 440 * 2 ** (((this.note == null ? 60 : this.note) - 69) / 12);
    this.target = p.loop && p.keys === 'tuned' && this.note != null ? hz * len * p.speed : r.rate * p.speed * 2 ** (st / 12);
    this.bfo = Math.min(p.bfo * 2 ** (st / 12), this.fs * .45);   // on sideband the keys also retune the receiver
    if (!this.rate) this.rate = this.target;
    this.o.off = Math.abs(this.target / sd.radio(defaults(p.id)).rate - 1) > .002;   // a bent clock cannot stay on the pulse
    // shaping kernel: the chip's gaussian, or extra smoothing from the edge knob
    const sigma = Math.hypot(r.bt ? .1325 / r.bt : 0, p.edge * 1.2) * fi * (ticks ? ticks.bit / 4 : 1) / this.target;
    const h = clamp(Math.ceil(sigma * 3), 0, 127); let sum = 0; this.k = new Float64Array(h * 2 + 1);
    for (let i = -h; i <= h; i++) sum += this.k[i + h] = sigma > .05 ? Math.exp(-.5 * (i / sigma) ** 2) : +(i === 0);
    for (let i = 0; i < this.k.length; i++) this.k[i] /= sum;
  }
  pnbit() { const b = (this.pn ^ this.pn >> 4) & 1; this.pn = this.pn >> 1 | b << 8; return b ? 1 : -1; }
  symbol() {
    if (this.src === 'carrier') return 0;
    if (this.ring) { const s = this.ring[this.ri]; this.ri = (this.ri + 1) % this.ring.length; return s; }
    if (this.src === 'pn9') return this.pnbit();
    if (this.src === 'alternate') { const u = S[this.p.id].sym; this.an = ((this.an | 0) + 1) % (2 * u); return this.an < u ? 1 : -1; }
    return this.next();
  }
  rnd() { let x = this.seed; x ^= x << 13; x ^= x >>> 17; x ^= x << 5; this.seed = x; return x / 2147483648; }
  release() { this.gate = false; }
  pulse(U) { const o = this.o; o.tick = U; o.s = 0; if (o.air && o.idle && !o.soft && !this.ring && this.src === 'telemetry') { this.frac = 0; this.cur = this.symbol(); } }   // soft: keeps its bit clock running and starts at the next bit or byte
  render(out, n, gain = 1, tap = null) {      // tap gets what the receiver hears, before the low cut, level and envelope
    const { p, r, fs, k, kbuf, f, w, qk } = this, nk = k.length, off = r.mod === 'ook', ssb = p.rx === 'ssb', os = w ? w.os : 1, fi = fs * os, full = 5000 * (w ? w.fm : 1);
    const tune = w && ssb && this.src !== 'carrier' ? r.dev * p.width : 0;   // a wide signal does not fit on sideband, so tune to its upper tone
    const sig = 10 ** ((this.loss - p.snr) / 20) * .55, cut = Math.min(p.ifbw * (w && !ssb ? w.bw : 1), fi * .45), a = 1 - Math.exp(-TAU * cut / fi);
    const lpA = 1 - Math.exp(-TAU * Math.min(p.tone, fs * .45) / fs), hpA = TAU * 25 / fs;
    const att = 1 / Math.max(1, p.attack * fs), rel = 1 / Math.max(1, p.release * fs);
    const gl = p.glide > .001 ? 1 - Math.exp(-1 / (p.glide * fs / 3)) : 1;
    if (this.cur === undefined) this.cur = this.symbol();
    for (let s = 0; s < n; s++) {
      this.env = this.gate ? Math.min(1, this.env + att) : Math.max(0, this.env - rel);
      if (!this.gate && this.env === 0) { this.done = true; return; }
      this.rate += (this.target - this.rate) * gl;
      let au = 0;
      for (let u = 0; u < os; u++) {
        // exact average of the symbol waveform across this sample
        let left = this.rate * (1 + (this.o.trim || 0)) / fi, tot = left, acc = 0, amp = 0;
        while (left > 0) {
          const step = Math.min(left, 1 - this.frac), v = this.cur;
          if (v !== OFF) { acc += v * step; amp += step * (off ? v > 0 ? 1 : 0 : 1); }
          this.frac += step; left -= step;
          if (this.frac >= 1 - 1e-12) { this.frac = 0; this.o.s = s; this.cur = this.symbol(); }
        }
        kbuf[this.kp] = off ? 0 : acc / tot; this.abuf[this.kp] = amp / tot; let y = 0;
        const on = this.abuf[this.kp - (nk >> 1) & 255]; this.sq += ((on > .5 || off ? 1 : p.hiss) - this.sq) * .02 / os;   // the carrier drops only after the shaping filter has flushed
        for (let i = 0, j = this.kp; i < nk; i++, j = j - 1 & 255) y += k[i] * kbuf[j];
        this.kp = this.kp + 1 & 255;
        this.lfo += TAU * p.spinRate / fi;
        const fade = 1 - p.spin * .92 * (.5 + .5 * Math.sin(this.lfo * 1.37)), wob = p.spin * 900 * Math.sin(this.lfo);
        this.ph += TAU * (y * r.dev * p.width - tune + wob) / fi; if (this.ph > Math.PI) this.ph -= TAU; else if (this.ph < -Math.PI) this.ph += TAU;
        if (qk) {
          if (on > .5 && !this.was) this.qt = 0; this.was = on > .5; this.qt = (this.qt || 0) + 1 / fi; this.qn = (this.qn || 0) + (this.rnd() - (this.qn || 0)) * .15; this.qh = ((this.qh || 0) + TAU * qk.hum[0] / fi) % TAU;
          let d = qk.pull * Math.exp(-this.qt / qk.settle) + qk.noise * 3 * this.qn + qk.hum[1] * Math.sin(this.qh);
          if (qk.sway) { const h = this.sw; this.qs = ((this.qs || 0) + h.rate / fi) % 1; const up = -Math.cos(TAU * this.qs); this.qw = ((this.qw || 0) + TAU * Math.max(20, h.pitch + h.depth * up) / fi) % TAU; this.qr = (this.qr || 0) + ((this.o.rest ? 1 : h.under) - (this.qr || 0)) * 100 / fi; d += h.level * (.75 + .25 * up) * this.qr * Math.sin(this.qw); }
          this.ph += TAU * d * r.dev / fi;
        }
        const A = on * fade * (p.tail ? this.env : 1);
        let I = A * Math.cos(this.ph) + sig * this.rnd(), Q = A * Math.sin(this.ph) + sig * this.rnd();
        for (let j = 0; j < 4; j += 2) { I = f[j] += (I - f[j]) * a; Q = f[j + 1] += (Q - f[j + 1]) * a; }   // receiver IF filter
        if (ssb) { this.bp = (this.bp || 0) + TAU * this.bfo / fi; if (this.bp > TAU) this.bp -= TAU; au += (I * Math.cos(this.bp) - Q * Math.sin(this.bp)) * .8; }
        else { au += Math.atan2(Q * this.i1 - I * this.q1, I * this.i1 + Q * this.q1) * fi / TAU / full; this.i1 = I; this.q1 = Q; }
      }
      au /= os;
      this.hp += (au - this.hp) * hpA; this.lp += (clamp(au - this.hp, -2.5, 2.5) - this.lp) * lpA;
      if (tap) { this.tp = (this.tp || 0) + (clamp(au, -2.5, 2.5) - (this.tp || 0)) * lpA; tap[s] = this.tp * this.sq; }   // straight off the discriminator: a speaker's low cut would bend long runs of one bit
      out[s] += this.lp * this.sq * p.level * gain * (p.tail ? this.gate || this.env > .02 ? 1 : this.env * 50 : this.env);
    }
  }
}

/* ------------------------------------------------------------------ engine */
class Engine {                                 // keys and free-running balloons, mixed to mono
  constructor(fs, max = 8) { this.fs = fs; this.max = max; this.v = new Map(); this.patches = {}; this.last = {}; this.held = []; this.arp = { mode: 'off', bpm: 120 }; this.clock = 0; this.step = 0; this.tail = []; this.utc = flight(0).utc - .25; this.lag = 0; this.log = [];   // UTC at the next sample, and what is left to correct
    const c = this.clk = { f: flight, t: 0, warp: 1, epoch: 0, rev: 0, sec: 0, tick: 0, next: null, run: false, now: o => this.utc + o.s / fs, at: U => !c.run ? Math.round(c.t) : U <= c.tick ? c.sec : c.next ?? Math.min(c.f.end, c.sec + c.warp) }; this.taps = new Map(); this.fill = 0; this.onTap = null; }
  start(key, id, note) {
    const old = this.v.get(key); if (old) { old.release(); this.tail.push(old); }
    const p = Object.assign({}, this.patches[id], { id }), v = new Voice(this.fs, p, note, this.clk, String(key).startsWith('air:'));
    if (note != null && p.glide > .001 && this.last[id]) v.rate = this.last[id];
    if (note != null) this.last[id] = v.target;
    this.v.set(key, v);
    const keys = [...this.v.keys()].filter(k => !String(k).startsWith('air:'));
    if (keys.length > this.max) this.stop(keys[0]);
    while (this.tail.length > 8) this.tail.shift();
  }
  stop(key) { const v = this.v.get(key); if (v) { v.release(); this.tail.push(v); this.v.delete(key); } }
  msg(m) {
    if (m.t === 'patch') { this.patches[m.id] = m.patch; for (const v of [...this.v.values(), ...this.tail]) if (v.p.id === m.id) v.set(m.patch); }
    else if (m.t === 'air') m.on ? this.start('air:' + m.id, m.id, null) : this.stop('air:' + m.id);
    else if (m.t === 'on') { this.held = this.held.filter(h => h.note !== m.note).concat({ note: m.note, id: m.id }); if (this.arp.mode === 'off') this.start('n' + m.note, m.id, m.note); else if (this.held.length === 1) { this.clock = 0; this.step = 0; } }
    else if (m.t === 'off') { this.held = this.held.filter(h => h.note !== m.note); if (this.arp.mode === 'off') this.stop('n' + m.note); }
    else if (m.t === 'arp') { if (m.arp.mode !== this.arp.mode) for (const k of [...this.v.keys()]) if (!k.startsWith('air:')) this.stop(k); this.arp = m.arp; }
    else if (m.t === 'fly') {                   // new weather or balloon, a jump in time, or a faster clock
      const c = this.clk; if (m.cfg) { c.f = makeFlight(m.cfg); c.rev++; for (const v of this.v.values()) if (v.p.loop) v.set(v.p); }
      if (m.warp) c.warp = m.warp; if (m.at != null) { c.t = c.next = Math.round(clamp(m.at, 0, c.f.end)); c.epoch++; }
    }
    else if (m.t === 'sync') { const e = m.utc - this.utc; if (Math.abs(e) > .015) { this.utc = m.utc; this.lag = 0; } else this.lag = e; }   // small errors are eased out, half a millisecond a second
    else if (m.t === 'panic') { this.held = []; for (const k of [...this.v.keys()]) this.stop(k); }
  }
  second(U) {                                   // the pulse, at the exact sample where a UTC second begins
    const c = this.clk, air = [...this.v].filter(([k]) => k.startsWith('air:')); if (!air.length) return;
    c.sec = c.next ?? (c.run ? Math.min(c.f.end, c.sec + c.warp) : Math.round(c.t)); c.next = null; c.run = true; c.tick = U; this.log.push([U, c.sec]);
    for (const [, v] of air) v.pulse(U);
  }
  render(out) {                                 // in two parts when a second begins inside this block
    out.fill(0); const n = out.length; let i = 0;
    while (i < n) { const U = Math.floor(this.utc + 1e-7) + 1, k = Math.min(n - i, Math.max(1, Math.ceil((U - this.utc) * this.fs - 1e-3))), ease = clamp(this.lag, -5e-4 * k / this.fs, 5e-4 * k / this.fs); this.part(out.subarray(i, i + k)); i += k; this.utc += k / this.fs + ease; this.lag -= ease; if (this.utc >= U - 1e-7) this.second(U); }
  }
  part(out) {
    const n = out.length;
    if (this.arp.mode !== 'off') {
      this.clock -= n;
      if (this.clock <= 0) {
        this.clock += this.fs * 15 / this.arp.bpm; this.stop('arp');       // sixteenth notes
        if (this.held.length) {
          const h = this.held.slice().sort((a, b) => a.note - b.note), k = h.length, i = this.step++, m = this.arp.mode;
          const at = m === 'up' ? i % k : m === 'down' ? k - 1 - i % k : Math.floor(Math.random() * k), oct = m === 'random' ? Math.floor(Math.random() * 2) : Math.floor(i / k) % 2;
          this.start('arp', h[at].id, h[at].note + 12 * (m === 'down' ? 1 - oct : oct));
        }
      }
    }
    let up = 0;
    for (const [k, v] of this.v) {
      if (!k.startsWith('air:')) { v.render(out, n, .5); continue; }
      up++; let t = this.taps.get(k); if (this.onTap && (!t || t.v !== v)) this.taps.set(k, t = { v, pcm: new Float32Array(2048) });
      v.render(out, n, .5, t ? t.pcm.subarray(this.fill, this.fill + n) : null);
    }
    if (up) {
      const c = this.clk; if (c.run && c.next == null) c.t = Math.min(c.f.end, c.sec + c.warp * clamp(this.utc + n / this.fs - c.tick, 0, 1)); this.fill += n;
      if (this.fill >= 2048) {                  // hand each balloon's own signal to its decoder
        this.fill = 0; const all = [], loss = c.f.cfg.fade ? c.f.loss(c.t) : 0;
        for (const [k, t] of this.taps) { if (this.v.get(k) !== t.v) { this.taps.delete(k); continue; } t.v.loss = loss; all.push({ id: k.slice(4), pcm: Int16Array.from(t.pcm, x => clamp(x, -2.4, 2.4) * 13000) }); }
        if (this.onTap) this.onTap({ t: c.t, log: this.log.splice(0), taps: all });   // log: which flight second went out on which UTC second
      }
    } else this.clk.run = false;
    for (const v of this.tail) v.render(out, n, .5);
    this.tail = this.tail.filter(v => !v.done);
  }
}
root.SondeCore = { S, PATCH, QUIRKS, Voice, Engine, repeats, streams, defaults, OFF, FLIGHT, flight, makeFlight, crc16, GF41, GF6, GEN41, GENLOG6, CONV, HAMMING, RS41_HEAD, RS41_MASK, LMS_SYNC, rs41Frame, dfmFrame, imetPackets, imetDigital, lmsApp, mk2Packets, MK2_FILL, ccDev, gf, hex, clamp, lfsr, ticker, due, steady, gpsTime, bitsLSB, wet, rs41Parity, RAD };
})(globalThis);
