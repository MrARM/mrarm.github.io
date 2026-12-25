/* More radiosondes, for the same engine as sonde-core.js.
 * There is no firmware behind these. The framing, sensor scaling and checksums follow what the open source decoders by Zilog80
 * (github.com/rs1729/RS, GPL-3.0) and their notes expect, and each signal is checked by running it through its decoder.
 * Deviations marked est: are the decoder's modulation index turned back into kHz, or a guess. Unit serial numbers are made up.
 */
(function (root) {
'use strict';
const C = root.SondeCore, { S, streams, OFF, crc16, GF41, hex, clamp, lfsr, ticker, due, steady, gpsTime, bitsLSB, wet, rs41Parity, RAD } = C;

/* ------------------------------------------------------------------ helpers */
const bitsMSB = (bytes, out) => { for (const b of bytes) for (let i = 7; i >= 0; i--) out.push(b >> i & 1 ? 1 : -1); };
const serial = (bytes, out) => { for (const b of bytes) { out.push(-1); for (let i = 0; i < 8; i++) out.push(b >> i & 1 ? 1 : -1); out.push(1); } };   // 8N1
const chips = (bits, one, out) => { for (const b of bits) b > 0 ? out.push(one, -one) : out.push(-one, one); };                                        // Manchester
const crcRev = (b, a, n, poly, init) => { let c = init; for (let i = 0; i < n; i++) { c ^= b[a + i]; for (let k = 0; k < 8; k++) c = c & 1 ? c >> 1 ^ poly : c >> 1; } return c; };
const text = (b, at, s) => { for (let i = 0; i < s.length; i++) b[at + i] = s.charCodeAt(i); };
const wind = F => [F.vh * Math.sin(F.dir * RAD), F.vh * Math.cos(F.dir * RAD), F.vv];     // east, north, up
const date = F => { const d = new Date(F.utc * 1000); return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds() }; };
const nmea = (x, k) => { const a = Math.abs(x), d = Math.floor(a); return Math.round((d * 100 + (a - d) * 60) * k) * (x < 0 ? -1 : 1); };                // DDMM.mmmm times k
const solve = (f, lo, hi, y) => { const up = f(hi) > f(lo); for (let i = 0; i < 50; i++) { const m = (lo + hi) / 2; f(m) < y === up ? lo = m : hi = m; } return (lo + hi) / 2; };
const ecef = (la, lo, h) => { la *= RAD; lo *= RAD; const N = 6378137 / Math.sqrt(1 - .00669437999014 * Math.sin(la) ** 2); return [(N + h) * Math.cos(la) * Math.cos(lo), (N + h) * Math.cos(la) * Math.sin(lo), (N * .99330562000986 + h) * Math.sin(la)]; };
const spin = (F, [e, n, u]) => { const la = F.lat * RAD, lo = F.lon * RAD, out = u * Math.cos(la) - n * Math.sin(la); return [out * Math.cos(lo) - e * Math.sin(lo), out * Math.sin(lo) + e * Math.cos(lo), u * Math.sin(la) + n * Math.cos(la)]; };
/* A signal made of one frame after another. per: symbols until the next frame is due, 0 for no pause. fill: what is sent in between. free: a frame does not last a second */
const framed = (make, { per = 0, step = 1, fill = OFF, free = false } = {}) => o => {
  const tick = ticker(o, step), rest = k => typeof fill === 'function' ? fill(k) : fill; let q = [], i = 0, k = 0, data = 0;
  return () => { if (i >= q.length) { if (!(per ? due(o) : steady(o, free))) { o.rest = true; return rest(k++); } q = []; i = 0; make(tick(), q); data = k = q.length; if (o.gaps !== false && !o.air) while (q.length < per) q.push(rest(q.length)); } o.rest = i >= data; return q[i++]; };
};
/* Two audio tones on an FM carrier, one symbol per timer tick, like the iMet-4 */
const afsk = load => o => {
  const T = o.ticks, tick = ticker(o); o.soft = true; let q = [], i = 0, t = 0, pin = 1, nextBit = 0, nextFlip = T.mark, half = T.mark;
  return () => {
    if (t >= nextBit) { nextBit += T.bit; if (i >= q.length && due(o)) { q = []; i = 0; load(tick(), q, o.gaps !== false && !o.air); } o.rest = i >= (q.data || 0); half = i >= q.length || q[i++] ? T.mark : T.space; }
    if (t >= nextFlip) { pin = -pin; nextFlip += half; } t++; return pin;
  };
};

/* ------------------------------------------------------------------ RS92-SGP */
/* The RS92 does not know where it is: it sends raw satellite ranges and the ground works out the position with an almanac.
 * So this needs satellites. A made-up constellation in the nominal GPS slots, on round orbits with perfect clocks.
 * They repeat every week, the way the decoder reads an almanac: from half a week before its reference time to half a week after. */
const MU = 3.986005e14, SPIN = 7.2921151467e-5, LIGHT = 299792458, SQRTA = 5153.6, TOA = 319488, DRIFT = -8e-9;
const SATS = [[272.8, 268.1, 161.8, 11.7, 41.8], [332.8, 81, 173.3, 310, 204.4], [32.8, 111.9, 11.8, 339.7, 241.6], [92.8, 135.3, 265.4, 35.2, 167.4], [152.8, 197, 302.6, 66.1, 333.7], [212.8, 238.9, 345.2, 105.2, 135.3]]
  .flatMap(([node, ...at]) => at.map(m => ({ node: node * RAD, m: m * RAD })));
const satAt = (s, tow) => {
  const a = SQRTA ** 2, tk = (tow - TOA + 907200) % 604800 - 302400, u = s.m + Math.sqrt(MU / a ** 3) * tk, w = s.node + (DRIFT - SPIN) * tk - SPIN * TOA, i = .305 * Math.PI, x = a * Math.cos(u), y = a * Math.sin(u);
  return [x * Math.cos(w) - y * Math.sin(w) * Math.cos(i), x * Math.sin(w) + y * Math.cos(w) * Math.cos(i), y * Math.sin(i)];
};
const almanac = utc => { const G = gpsTime({ utc }), week = G.week - (G.ms / 1000 < TOA - 302400), p = x => (x / Math.PI).toPrecision(15); return `${SATS.length} SIMULATED\n${week % 1024} ${TOA}\n` + SATS.map((s, i) => `\n${i + 1}\n${i + 1}\n0\n0.0 0.005 ${p(DRIFT)}\n${SQRTA} ${p(s.node)} 0.0\n${p(s.m)} 0.0 0.0\n0\n9\n`).join(''); };
const inView = (F, tow) => {
  const me = ecef(F.lat, F.lon, F.alt), v = spin(F, wind(F)), up = Math.hypot(...me), out = [];
  SATS.forEach((s, i) => {
    const p = satAt(s, tow), a = satAt(s, tow - .5), b = satAt(s, tow + .5); let r = 22e6, q;
    for (let k = 0; k < 4; k++) { const w = SPIN * r / LIGHT; q = [p[0] * Math.cos(w) + p[1] * Math.sin(w), p[1] * Math.cos(w) - p[0] * Math.sin(w), p[2]]; r = Math.hypot(q[0] - me[0], q[1] - me[1], q[2] - me[2]); }   // the earth turns while the signal travels
    const el = Math.asin(((q[0] - me[0]) * me[0] + (q[1] - me[1]) * me[1] + (q[2] - me[2]) * me[2]) / r / up) / RAD, d = [0, 1, 2].map(k => p[k] - me[k]), n = Math.hypot(...d);
    if (el > 7) out.push({ prn: i + 1, el, r, rate: d.reduce((x, y, k) => x + y / n * (b[k] - a[k] - v[k]), 0) });
  });
  return out.sort((a, b) => b.el - a.el).slice(0, 12);
};
const CAL92 = hex('0acfcfb8c30bd79df5410c46e6a2430d3f07c6c20e6c0490410ff0dea5bf118fc2753f147716f9c415541f784516f0fb4fc517cb75a9441b8fc2753f3c005b9b3d3d24afd2bc3eae8084bc3f2ed1513b46126a903947bdddabb948204b6db8492f14c73650a25963b651eda03f365226d84ab41e08dc37c31f2fd9bf422003460dc221a67242412236ccfcbf23f580f93d25bb74573f28100816c5290ce1b2452ad7ed7bc52b163b5d442f8fc2753f6eabcf053f6f1ea7e8bc7045f29539715fc97035724f2cadb0789eb1893f7960e550be7a7c9a133c7b268774b87c21968bb532a6a342c533d9b6d74534e17d92c5354a0c7c44398fc2753f82abcf053f831ea7e8bc8445f29539855fc97035864f2cadb08c9eb1893f8d60e550be8e7c9a133c8f268774b89021968bb597ac649f369892256bb399e15705309afe51f4ab9d3333333fa73333333f');   // sensor coefficients every RS92-SGP shares, as listed in rs92mod.c
const K92 = (() => { const v = new DataView(CAL92.buffer), k = {}; for (let i = 0; i < 330; i += 5) k[CAL92[i]] = v.getFloat32(i + 1, true); return k; })();
const curve92 = (o, y) => u => { const x = 1 / (K92[y] - u); let s = 0; for (let i = 5; i >= 0; i--) s = s * x + (K92[o + i] || 0); return s; };
const T92 = curve92(30, 37), U92 = [curve92(40, 47), curve92(50, 57)], P92 = curve92(10, 17);
const PAGES92 = (() => { const b = new Uint8Array(512), v = new DataView(b.buffer); v.setUint16(2, 350, true); v.setUint16(4, 0xffff, true); b.set(CAL92, 0x40); return b; })();   // 403.50 MHz, no kill timer
function rs92Frame(n, sec, fl) {
  const F = fl(sec), G = gpsTime(F), f = new Uint8Array(240), v = new DataView(f.buffer), rnd = lfsr(n * 977 + 5);
  f.fill(0x2a, 0, 5); f[5] = 0x10;
  const block = (at, id, words, fill) => { f[at] = id; f[at + 1] = words; fill(at + 2); v.setUint16(at + 2 + 2 * words, crc16(f, at + 2, 2 * words, 0xffff), true); };
  block(6, 0x65, 0x10, a => { v.setUint16(a, n, true); text(f, a + 4, 'S1234567'); f[a + 15] = n & 31; f.set(PAGES92.subarray((n & 31) * 16, (n & 31) * 16 + 16), a + 16); });
  block(0x2a, 0x69, 0x0c, a => {                        // eight oscillator counts: temperature, humidity twice, references, pressure
    const r1 = 9e6, r3 = 6e6, r4 = 6.5e6, at = (u, r) => r1 - u * (r1 - r);
    [at(solve(T92, -1, .62, F.temp), r4), at(solve(U92[0], .12, .41, F.rh), r3), at(solve(U92[1], .12, .41, F.rh), r3), r1, r1 - 4e5, at(solve(P92, .1, .7, F.p), r4), r3, r4]
      .forEach((x, i) => { x = Math.round(x + rnd() - .5); f[a + 3 * i] = x; f[a + 3 * i + 1] = x >> 8; f[a + 3 * i + 2] = x >> 16; });
  });
  block(0x46, 0x67, 0x3d, a => {
    v.setUint32(a, G.ms, true); const sats = inView(F, G.ms / 1000);
    for (let k = 0; k < 4; k++) v.setUint16(a + 6 + 2 * k, [0, 1, 2].reduce((x, j) => x | (sats[3 * k + j]?.prn || 0) << 5 * j, 0), true);
    for (let k = 0; k < 12; k++) {
      const s = sats[k], d = s ? Math.round((6000 - s.rate) * 385 * 1023 * 1024 / 299792.458) : 0x555555; f[a + 14 + k] = s ? 0x7f : 0;
      v.setInt32(a + 26 + 8 * k, s ? Math.round((22e6 - s.r) / (299792.458 / 1023 / 1024)) : 0x7fffffff, true); f[a + 30 + 8 * k] = d; f[a + 31 + 8 * k] = d >> 8; f[a + 32 + 8 * k] = d >> 16;
    }
  });
  block(0xc4, 0x68, 5, () => {}); f.set([0xff, 2, 2, 0, 2, 0], 0xd2); f.set(rs41Parity(f.subarray(6, 216)), 216);
  return f;
}
streams.rs92 = framed((c, q) => { const b = []; serial(rs92Frame(c.n, c.sec, c.f), b); chips(b, -1, q); });

/* RS92-AGP: the SGP's blocks without Manchester or start bits, scrambled like the RS41 and sent twice a second. Layout from rs92agp_ecc.c */
function agpFrame(k, F) {
  const g = rs92Frame(k, 0, () => F), f = new Uint8Array(300), v = new DataView(f.buffer); f.set(hex('0bc51ea105eb6640')); f.set(g.subarray(6, 0xc4), 8);
  for (let i = 0; i < 12; i++) { const at = 0x4a + 30 + 8 * i, d = f[at] | f[at + 1] << 8 | f[at + 2] << 16; if (d !== 0x555555) { const h = Math.round(d / 2); f[at] = h; f[at + 1] = h >> 8; f[at + 2] = h >> 16; } }   // range change over half a second
  v.setUint16(0xc4, crc16(f, 0x4a, 0x7a, 0xffff), true); f[0xc6] = 0x68; f[0xc7] = 0x12; v.setUint16(0xec, crc16(f, 0xc8, 36, 0xffff), true); f.set(rs41Parity(f.subarray(8, 238)), 238);
  for (let i = 0; i < 300; i++) f[i] ^= C.RS41_MASK[i & 63]; return f;
}
streams.rs92agp = framed((c, q) => { for (let h = 0; h < 2; h++) { const F = c.f(c.sec + h / 2); F.utc = c.f(c.sec).utc + h / 2; bitsLSB(agpFrame(2 * c.n + h, F), q); } });

/* Analog Vaisala sondes: one oscillator, switched between sensors and references, on a wide FM carrier.
 * The order and the six tones are measured ones (sigidwiki, MW11 manual). How far each moves with the weather is made up.
 * With Loran-C on, the sonde also relays the 100 kHz navigation pulses. At this sample rate they fold down to 4 kHz ticks, which stands in for the crackle people describe. */
const LORAN = [[0, 1, 9], [.0141, .7, 8], [.0287, .45, 8]], GRI = .07499;       // a chain of three stations: delay, strength, pulses
const loran = t => { t %= GRI; let x = 0; for (const [d, a, n] of LORAN) { const u = t - d, k = Math.min(n - 1, Math.floor(u / .001)); if (u < 0 || k < 0) continue; const w = (u - (k === 8 ? .009 : k * .001)) * 1e6; if (w > 0 && w < 400) x += a * 7.4 * (w / 65) ** 2 * Math.exp(-2 * w / 65) * Math.sin(2 * Math.PI * 1e5 * u); } return x; };
const SENSE = { k1: () => 7787, k2: () => 9627, k3: () => 8240, s: F => 8880 + (20 - F.temp) * 2, p: F => 8731 + (1013 - F.p) * .75, t: F => 8709 + (20 - F.temp) * 8, u: F => 9047 + (40 - F.rh) * 10, u2: F => 9020 + (40 - F.rh) * 9.6 };
const analog = (order, gap) => o => {
  const tick = ticker(o, 1); o.soft = true; let k = order.length, n = 0, len = 0, ph = 0, f = 0, T = 0, F = null;
  return () => {
    if (n >= len) { if (++k >= order.length) { k = 0; const c = tick(); F = c.f(c.sec); } len = Math.max(1, Math.round(48 * o.ticks.slot)); n = 0; f = SENSE[order[k]](F); }
    n++; T++; ph += 2 * Math.PI * f / 48000; const quiet = n > len * (1 - gap) ? 0 : 1;
    return .86 * quiet * Math.sin(ph) + (o.ticks.loran ? .5 * loran(T / 48000) : 0);
  };
};
streams.rs80 = analog(['k1', 's', 'p', 'k2', 't', 'u'], 0);
streams.rs92kl = analog(['k1', 't', 'u', 'k3', 'u2', 'p', 'k2', 's'], .06);

/* ------------------------------------------------------------------ Meteomodem M10 and M20 */
const checkM = (b, a, n, c = 0) => {
  for (let i = 0; i < n; i++) {
    let x = b[a + i]; x = x >> 1 | (x & 1) << 7; x ^= x >> 2; const t = c & 63 | ((c ^ c >> 2 ^ c >> 4) & 1) << 6 | ((c >> 1 ^ c >> 3 ^ c >> 5) & 1) << 7;
    let s = c >> 7 & 255; s ^= s >> 2; c = (c & 255) << 8 | (x ^ t ^ s) & 255;
  }
  return c;
};
const HEADM = '10011001100110010100110010011001', biphaseM = (bytes, q) => {               // a change of phase is a 0
  for (let i = 0; i < 6; i++) q.push(1, -1, -1, 1); for (const c of HEADM) q.push(c === '1' ? 1 : -1);
  let m = 0; for (const b of bytes) for (let i = 7; i >= 0; i--) { if (!(b >> i & 1)) m ^= 1; q.push(m ? -1 : 1, m ? 1 : -1); } q.push(1, -1);
};
const ohmM = T => Math.exp(solve(l => 1.07303516e-3 + 2.41296733e-4 * l + 2.26744154e-6 * l * l + 6.52855181e-8 * l ** 3, 0, 20, 1 / (T + 273.15)));
const adcM = T => { const R = ohmM(T), sc = R < 26e3 ? 0 : R < 170e3 ? 1 : 2, x = [12.1e3, 36.5e3, 475e3][sc] / R + [0, 36.5e3 / 330e3, 475e3 / 2e6][sc]; return { sc, adc: Math.round(4095 / (1 + x)) }; };   // three ranges
function m10Frame(n, sec, fl) {
  const F = fl(sec), G = gpsTime(F), b = new Uint8Array(101), v = new DataView(b.buffer), [e, no, u] = wind(F), t = adcM(F.temp), rnd = lfsr(n * 61 + 7);
  b.set([0x64, 0x9f, 0x20]); v.setInt16(4, Math.round(e * 200)); v.setInt16(6, Math.round(no * 200)); v.setInt16(8, Math.round(u * 200));
  v.setUint32(10, G.ms); v.setInt32(14, Math.round(F.lat * 2 ** 30 / 90)); v.setInt32(18, Math.round(F.lon * 2 ** 30 / 90)); v.setInt32(22, Math.round(F.alt * 1000)); b[30] = F.sats; b[31] = 18; v.setUint16(32, G.week);
  const u24 = (a, x) => { x = Math.round(x); b[a] = x; b[a + 1] = x >> 8; b[a + 2] = x >> 16; };
  let rh = F.rh; if (F.temp < -30) rh /= 1 - (30 + F.temp) / 75; if (F.temp < 0) rh += F.temp / 5.5;
  u24(0x32, 3e6); u24(0x35, 3e6 * (.8955 + .002 * rh)); b[0x3e] = t.sc; v.setUint16(0x3f, 0xa000 | t.adc, true);
  for (let i = 0x41; i < 0x45; i++) b[i] = rnd() * 256; v.setUint16(0x45, 0x0a30, true); v.setUint16(0x48, 0x0930, true); v.setUint16(0x59, 0xa000 | 1500, true);
  b.set([1, 0, 0x65, 0x39, 0x30], 0x5d); b[0x62] = n; v.setUint16(0x63, checkM(b, 0, 0x63)); return b;
}
function m20Frame(n, sec, fl) {
  const F = fl(sec), G = gpsTime(F), b = new Uint8Array(70), v = new DataView(b.buffer), [e, no, u] = wind(F), t = adcM(F.temp), TU = F.temp + 2;
  const u24 = (a, x) => { x = Math.round(x); b[a] = x >> 16; b[a + 1] = x >> 8; b[a + 2] = x; }, cal = 1000;
  b.set([0x45, 0x20]); v.setUint16(4, t.sc * 4096 + t.adc, true);
  const tu = Math.round(4095 / (1 + 22.1e3 / (2200 * Math.exp(3650 * (1 / (TU + 273.15) - 1 / 298.15))))), TQ = 1 / (1 / 298.15 + Math.log(22.1e3 * tu / (4095 - tu) / 2200) / 3650) - 273.15; v.setUint16(6, tu, true);
  const x = solve(x => 10.087 * x ** 3 - 211.62 * x * x + 1388.2 * x - 2797, 3.2, 5.2, F.rh); v.setUint16(2, Math.round(4.16e9 / x / (6.4e8 / (cal + 80000)) / (1 - 5.8e-4 * (TQ - 25)) - 80000), true); v.setUint16(0x2f, cal, true);
  u24(8, F.alt * 100); v.setInt16(11, Math.round(e * 100)); v.setInt16(13, Math.round(no * 100)); u24(15, Math.floor(G.ms / 1000)); b.set([67, 0x44, 0x0c], 0x12); b[0x15] = n;
  v.setInt16(0x18, Math.round(u * 100)); v.setUint16(0x1a, G.week); v.setInt32(0x1c, Math.round(F.lat * 1e6)); v.setInt32(0x20, Math.round(F.lon * 1e6)); b[0x26] = 210; b[0x43] = 6;
  const P = Math.round(F.p * 4096); b[0x24] = P >> 8; b[0x25] = P >> 16; v.setUint16(0x16, checkM(b, 2, 0x14, checkM([0x16], 0, 1))); v.setUint16(0x44, checkM(b, 0, 0x44)); return b;
}
streams.m10 = framed((c, q) => biphaseM(m10Frame(c.n, c.sec, c.f), q), { per: 9615 });
streams.m20 = framed((c, q) => biphaseM(m20Frame(c.n, c.sec, c.f), q), { per: 9600 });

/* ------------------------------------------------------------------ Meisei iMS-100 and RS-11G */
const TABLE = [50, 40, 25, 10, 0, -15, -30, -45, -60, -70, -80, -95].map(t => [t, 30 * Math.exp(3000 * (1 / (t + 273.15) - 1 / 298.15))]);   // the resistances a unit reports for its own thermistor
const tableOhm = (T, rows) => { T = clamp(T, rows.at(-1)[0], 46); const i = Math.max(0, rows.findIndex((r, k) => k < rows.length - 1 && T >= rows[k + 1][0])), [a, b] = [rows[i], rows[i + 1]]; return a[1] * (b[1] / a[1]) ** ((a[0] - T) / (a[0] - b[0])); };
const meiseiCfg = (ims, sn) => { const c = new Float32Array(64), n = ims ? 12 : 11; for (const i of [0, 16, 32, 48]) c[i] = sn; c[15] = ims ? 35 : -2; for (let i = 0; i < n; i++) { c[17 + i] = TABLE[i][0]; c[(ims ? 33 : 37) + i] = TABLE[i][1]; } c.set([0, 100, 0, 0], ims ? 53 : 33); c.set([-50, 50, 0, 0], 49); return c; };
const CFG_IMS = meiseiCfg(true, 4100012), CFG_RS11 = meiseiCfg(false, 510023), bitsOf = new DataView(new ArrayBuffer(4));
function meiseiFrame(k, F, ims, q) {                    // one of two frames a second, each two halves of six protected blocks
  const odd = k & 1, D = date(F), ref = 32803, A = new Array(12).fill(0), B = new Array(12).fill(0), swap = x => (x & 255) << 8 | x >> 8 & 255, cfg = ims ? CFG_IMS : CFG_RS11;
  const hi = x => x >>> 16 & 65535, lo = x => x & 65535, tr = Math.round(ref / 4 * (1 + 100 / tableOhm(F.temp, TABLE.slice(0, ims ? 12 : 11)))), hu = Math.round(ref / 4 * (1 + F.rh / 50));
  A[0] = k & 65535; A[1] = (k & 3) === 0 ? ref : 0x516a; A[7] = (odd ? 0x3100 : 0x3000) | (ims ? 0xc1 : 0xa2); A[5] = odd ? 0x7390 : tr; A[6] = odd ? ims && (k & 3) === 3 ? ref : 0xd131 : hu;
  bitsOf.setFloat32(0, cfg[k & 63] * (ims ? 1 : 4)); let w = bitsOf.getUint32(0);
  if (ims) { A[2] = lo(w); A[3] = hi(w); } else { w = (w << 1 & 0xff000000 | w >>> 8 & 0x800000 | w & 0x7fffff) >>> 0; A[2] = swap(lo(w)); A[3] = swap(hi(w)); }
  if (ims) {
    if (!odd) { const la = nmea(F.lat, 1e4), lo2 = nmea(F.lon, 1e4), al = Math.round(F.alt * 100); A[10] = D.s * 1000; A[11] = D.h << 8 | D.m; B[0] = D.d * 1000 + D.mo * 10 + D.y % 10; B[1] = hi(la); B[2] = lo(la); B[3] = hi(lo2); B[4] = lo(lo2); B[5] = al >> 8 & 65535; B[6] = (al & 255) << 8 | F.sats; B[9] = Math.round(F.dir * 100) % 36000; B[10] = Math.round(F.vh * 194.384); }
    else { A[10] = (k >> 1) * 1000 % 1024; B[1] = Math.round(F.vv * 19.4384) & 65535 || 1; for (let i = 2; i < 9; i++) B[i] = 0x3224 + i * 0x101; }
    B[11] = [...A.slice(10), ...B.slice(0, 11)].reduce((a, b) => a + b, 0) & 65535;
  } else if (!odd) { const la = Math.round(F.lat * 1e7), lo2 = Math.round(F.lon * 1e7), al = Math.round(F.alt * 100); [hi(la), lo(la), hi(lo2), lo(lo2), hi(al), lo(al), Math.round(F.vh * 100), Math.round(F.dir * 100) % 36000, Math.round(F.vv * 100) & 65535, D.y, D.mo << 8 | D.d].forEach((x, i) => B[i + 1] = x); }
  else { A[10] = swap(D.s * 1000); A[11] = D.h << 8 | D.m; }
  const bits = [];
  for (const [head, W] of [[0x049dce, A], [0xfb6230, B]]) {
    for (let i = 23; i >= 0; i--) bits.push(head >> i & 1);
    for (let j = 0; j < 12; j += 2) {                   // BCH (63,51), shortened to 46 bits
      const m = []; for (const x of [W[j], W[j + 1]]) { let odd1 = 0; for (let i = 15; i >= 0; i--) { m.push(x >> i & 1); odd1 ^= x >> i & 1; } m.push(odd1 ^ 1); }
      let r = 0; for (const b of m) { const fb = r >> 11 & 1 ^ b; r = r << 1 & 0xfff; if (fb) r ^= 0x539; } bits.push(...m); for (let i = 11; i >= 0; i--) bits.push(r >> i & 1);
    }
  }
  let lv = q.length ? q.at(-1) : -1; for (const b of bits) { lv = -lv; q.push(lv); if (!b) lv = -lv; q.push(lv); }   // biphase-S: always a change at the bit, another in the middle for a 0
}
const meisei = ims => o => { const tick = ticker(o); let q = [], i = 0; return () => { if (i >= q.length) { if (!steady(o)) return OFF; const c = tick(), F = c.f(c.sec), l = q.at(-1); q = l ? [l] : []; meiseiFrame(2 * c.n, F, ims, q); meiseiFrame(2 * c.n + 1, F, ims, q); i = l ? 1 : 0; } return q[i++]; }; };
streams.ims100 = meisei(true); streams.rs11g = meisei(false);

/* ------------------------------------------------------------------ MRZ-N1 */
function mrzFrame(n, sec, fl) {
  const F = fl(sec), D = date(F), b = new Uint8Array(54), v = new DataView(b.buffer), k = n & 15, V = spin(F, wind(F));
  b.set([0xaa, 0xbf, 0x35, 0x80 | k, D.h, D.m, D.s]); ecef(F.lat, F.lon, F.alt).forEach((x, i) => v.setInt32(8 + 4 * i, Math.round(x * 100), true)); V.forEach((x, i) => v.setInt16(20 + 2 * i, Math.round(x * 100), true)); b[26] = F.sats;
  v.setInt16(29, Math.round(F.temp * 100), true); v.setInt16(31, Math.round(F.rh * 100), true); v.setUint16(33, 0xffff, true); v.setUint32(35, 1.4e6 - F.temp * 9000, true); v.setUint32(39, 9e5 + F.rh * 9000, true); b[43] = k + 1;
  const f = { 0: 1.19e-2, 1: 3950, 2: 0, 3: 0, 4: 1, 5: 0, 6: 0, 7: 1, 8: 0 }[k]; f === undefined ? v.setUint32(44, { 12: 26702, 13: 1204, 14: 150326, 15: D.d * 10000 + D.mo * 100 + D.y % 100 }[k] || 0, true) : v.setFloat32(44, f, true);
  v.setUint16(48, crcRev(b, 3, 45, 0xa001, 0xffff), true); return b;
}
streams.mrz = framed((c, q) => { const f = mrzFrame(c.n, c.sec, c.f), b = []; for (let i = 0; i < 6; i++) { f.fill(i < 5 ? 0xaa : 0, 50); bitsMSB(f, b); } chips(b, 1, q); }, { step: 6 * 54 * 16 / 2400, free: true });   // each reading goes out six times

/* ------------------------------------------------------------------ MTS-01, iMet-54 */
streams.mts01 = framed((c, q) => {                       // plain text with commas
  const F = c.f(c.sec), D = date(F), p = x => String(x).padStart(2, '0'), b = new Uint8Array(136), ntc = (15 * Math.exp(3000 * (1 / (F.temp + 273.15) - 1 / 273.15))).toFixed(4);
  b.set([0xaa, 0xaa, 0xaa, 0xb4, 0x2b, 0x80]); const line = `01230045,1,${c.n},${p(D.y % 100)}${p(D.mo)}${p(D.d)}${p(D.h)}${p(D.m)}${p(D.s)},2950,${F.lat.toFixed(6)},${F.lon.toFixed(6)},${F.alt.toFixed(1)},${F.dir.toFixed(1)},${F.vh.toFixed(2)},${F.vv.toFixed(1)},${ntc},${ntc},${F.rh.toFixed(1)}`; text(b, 6, (line + `,${F.sats},${(F.temp + 2).toFixed(2)},${(c.n * 7919 % 100000)},4096,1023,0,1`).slice(0, 127));   // the last fields are unknown
  let k = 0xffff;   // CRC-16 0x8005, written backwards
  for (const x of b.subarray(6, 134)) { k ^= x << 8; for (let i = 0; i < 8; i++) k = k & 0x8000 ? (k << 1 ^ 0x8005) & 0xffff : k << 1 & 0xffff; } let r = 0; for (let i = 0; i < 16; i++) if (k >> 15 - i & 1) r |= 1 << i;
  b[134] = r; b[135] = r >> 8; bitsMSB(b, q);
}, { per: 1200, fill: i => i & 1 ? -1 : 1 });
const crc32 = b => { let c = 0; for (const x of b) { c ^= x << 24; for (let i = 0; i < 8; i++) c = c < 0 ? c << 1 ^ 0x04c11db7 : c << 1; } return (c ^ 0x63d60875) >>> 0; };
streams.imet54 = framed((c, q) => {
  const F = c.f(c.sec), D = date(F), b = new Uint8Array(108), v = new DataView(b.buffer), TH = F.temp + 1.5;
  v.setUint32(0, 55064123); v.setInt32(4, (D.h * 10000 + D.m * 100 + D.s) * 1000); v.setInt32(8, nmea(F.lat, 1e4)); v.setInt32(12, nmea(F.lon, 1e4)); v.setInt32(16, Math.round(F.alt * 10));
  v.setFloat32(0x1c, F.temp); v.setFloat32(0x20, F.rh * wet(F.temp) / wet(TH)); v.setFloat32(0x24, TH); v.setUint16(0x28, 0x6210); v.setUint16(0x2a, 0x3e); b[0x52] = 0xf8; b[0x5e] = c.n;
  const m = b.slice(0, 0x34); for (let i = 0; i < 0x34; i++) m[i] = b[i ^ 3]; v.setUint32(0x34, crc32(m));
  const air = []; for (let i = 0; i < 10; i++) air.push(0, 0x55); air.push(0x24, 0x24, 0x24, 0x24, 0x42);
  for (let i = 0; i < 108; i += 4) { const w = []; for (let j = 0; j < 4; j++) w.push(HAM54[b[i + j] >> 4], HAM54[b[i + j] & 15]); for (let k = 0; k < 8; k++) air.push(w.reduce((x, y, j) => x | (y >> k & 1) << j, 0)); }   // spread each byte over the block
  serial(air, q);
}, { per: 4800 });
const HAM54 = hex('0087991eaa2d33b44bccd255e16678ff');

/* ------------------------------------------------------------------ CF-06 and HT03G */
const rs6 = msg => { const g = [1]; for (let r = 1; r <= 6; r++) { g.push(0); for (let i = g.length - 1; i > 0; i--) g[i] ^= GF41.mul(g[i - 1], GF41.exp[r]); } const p = new Uint8Array(6); for (const m of msg) { const k = m ^ p[0]; for (let i = 0; i < 6; i++) p[i] = (i < 5 ? p[i + 1] : 0) ^ GF41.mul(k, g[i + 1]); } return p; };   // Reed-Solomon, highest power first
const cfHead = [0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0x2d, 0xd4, 0x63, 0x7f, 0xff];
streams.cf06 = framed((c, q) => {
  const F = c.f(c.sec), b = new Uint8Array(109), v = new DataView(b.buffer), O = 5, [e, n, u] = wind(F), rnd = lfsr(c.n * 17 + 3); b.set(cfHead); b[O + 5] = b[O + 6] = 0xaa; b.set([23, 6, 1, 42], O + 7);
  v.setUint32(O + 11, gpsTime(F).ms, true); v.setInt32(O + 15, Math.round(F.lon * 1e7), true); v.setInt32(O + 19, Math.round(F.lat * 1e7), true); v.setInt32(O + 23, Math.round(F.alt * 1000), true);
  [e, n, -u].forEach((x, i) => v.setInt16(O + 27 + 2 * i, Math.round(x * 100), true)); for (let i = 33; i < 45; i++) b[O + i] = rnd() * 256; b[O + 45] = c.n;
  v.setUint16(O + 47, crc16(b, O + 7, 40, 0)); b.set(rs6(b.subarray(O + 7, O + 49)), O + 49); b.fill(0xaa, O + 55, O + 65); for (let i = 65; i < 94; i++) b[O + i] = rnd() * 256; v.setUint16(O + 94, crc16(b, O + 55, 39, 0)); b.set(rs6(b.subarray(O + 55, O + 96)), O + 96); bitsLSB(b, q);
}, { per: 2400 });
streams.ht03g = framed((c, q) => {
  const F = c.f(c.sec), D = date(F), rnd = lfsr(c.n * 19 + 3), b = Uint8Array.from({ length: 109 }, () => rnd() * 256), v = new DataView(b.buffer), O = 5, [e, n, u] = wind(F); b.set(cfHead); b[O + 5] = 0xff; b[O + 6] = 0xee; v.setUint32(O + 7, 0x23061042);
  b[O + 12] = D.h; b[O + 13] = D.m | D.s * 10 >> 8 << 6; b[O + 14] = D.s * 10; v.setFloat32(O + 16, F.lon * RAD, true); v.setFloat32(O + 20, F.lat * RAD, true); v.setInt32(O + 24, Math.round(F.alt * 10), true);
  [n, e, u].forEach((x, i) => v.setInt16(O + 28 + 2 * i, Math.round(x * 100), true)); 
  v.setInt16(O + 84, Math.round(F.temp * 100), true); v.setInt16(O + 88, Math.round(F.rh * 100), true); const P = Math.round(F.p * 100); b[O + 90] = P; b[O + 91] = P >> 8; b[O + 92] = P >> 16; v.setUint16(O + 97, c.n); v.setUint16(O + 100, crcRev(b, O + 3, 97, 0x8408, 0), true); bitsLSB(b, q);
}, { per: 2400 });

/* ------------------------------------------------------------------ WxR-301D */
streams.wxr301 = framed((c, q) => {
  const F = c.f(c.sec), D = date(F), rnd = lfsr(c.n * 23 + 1), put = (b, at, n, x) => { for (let i = 0; i < n; i++) if (Math.floor(x / 2 ** i) & 1) b[at + i >> 3] |= 1 << (at + i & 7); };
  for (const id of [1, 2]) {
    const b = new Uint8Array(55); put(b, 0, 32, 2310042); put(b, 32, 16, c.n & 65535); b[6] = id; for (let i = id === 1 ? 7 : 23; i < 53; i++) b[i] = rnd() * 256;
    if (id === 2) { put(b, 56, 18, D.h * 10000 + D.m * 100 + D.s); put(b, 108, 19, Math.round(F.alt * 10)); put(b, 127, 25, Math.round(Math.abs(F.lat) * 1e5)); put(b, 152, 26, Math.round(Math.abs(F.lon) * 1e5)); }   // nobody has published where the south and west signs go
    let x = 0, s = 0; for (let i = 0; i < 53; i++) { x ^= b[i]; s += b[i]; } b[53] = x; b[54] = s; bitsMSB([0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0x2d, 0xd4, 0, ...b, 0xaa, 0xaa, 0xaa, 0xaa], q);
  }
}, { per: 4800 });

/* ------------------------------------------------------------------ SRS C34 and C50 */
const srsPackets = (F, ids, k) => {                       // number, value, and a Fletcher sum
  const D = date(F), v = new DataView(new ArrayBuffer(4)), rnd = lfsr(F.s * 29 + 1);
  return ids.map(id => {
    if (id === 3) v.setFloat32(0, F.temp); else if (id === 0x10) v.setFloat32(0, F.rh);
    else v.setInt32(0, { 0x14: D.d * 10000 + D.mo * 100 + D.y % 100, 0x15: D.h * 10000 + D.m * 100 + D.s, 0x16: nmea(F.lat, k), 0x17: nmea(F.lon, k), 0x18: Math.round(F.alt * 10), 0x64: 4711 }[id] ?? rnd() * 1e6);
    const b = [id, 0, 1, 2, 3].map((x, i) => i ? v.getUint8(i - 1) : x); let a = 0, s = 0; for (const x of b) { a += x; s += a; } return [0, 255, ...b, a & 255, ~s & 255];
  });
};
const srs = (ids, k, lead, tail) => afsk((c, q, gaps) => { for (const p of srsPackets(c.f(c.sec), ids, k)) for (const b of p) { q.push(...lead, 0); for (let i = 0; i < 8; i++) q.push(b >> i & 1); q.push(...tail); } q.push(1, 1, 1, 1); q.data = q.length; if (gaps) while (q.length < 2400) q.push(1); });
streams.c50 = srs([0x64, 3, 0x10, 1, 2, 5, 0x14, 0x15, 0x16, 0x17, 0x18], 1e5, [], [1]);
streams.c34 = srs([0x64, 3, 1, 2, 0x14, 0x15, 0x16, 0x17, 0x18], 1e4, [1, 1, 1], []);

/* ------------------------------------------------------------------ iMet-1-AB */
const CYCLE = [1, 1, 1, 1, -1, -1, -1, -1];
streams.imet1ab = framed((c, q) => {                      // one slow cycle between bytes, a middle one for 0, two quick ones for 1
  const F = c.f(c.sec), b = new Uint8Array(204), v = new DataView(b.buffer), rnd = lfsr(c.n * 37 + 3), [e, n, u] = wind(F); for (let i = 0; i < 204; i++) { b[i] = rnd() * 240; if (b[i] === 0x10) b[i] = 0x11; }
  b.fill(0x69, 0, 5); b.set([0x10, 0xb9, 1], 5); v.setUint16(8, c.n, true); b.fill(0, 0x12, 0x18); b.fill(0, 0x2c, 0x32); text(b, 0x12, '45120'); text(b, 0x2c, '45120');
  [e, n, u].forEach((x, i) => v.setInt16(0x84 + 2 * i, Math.round(x * 200), true)); v.setUint32(0x8a, gpsTime(F).ms, true); v.setInt32(0x8e, Math.round(F.lat * 0xb60b60), true); v.setInt32(0x92, Math.round(F.lon * 0xb60b60), true); v.setInt32(0x96, Math.round(F.alt * 1000), true);
  b.set([0x10, 3], 0xc0); let x = 0; for (let i = 5; i < 0xc2; i++) if (b[i] !== 0x10) x ^= b[i]; b[0xc2] = x; b.fill(0x96, 0xc3);
  for (let i = 0; i < 6; i++) q.push(...CYCLE);
  b.forEach((y, i) => { for (let k = y === 0x10 && i > 5 && i < 0xc0 ? 2 : 1; k; k--) { for (let j = 0; j < 8; j++) y >> j & 1 ? q.push(1, -1, 1, -1) : q.push(1, 1, -1, -1); q.push(...CYCLE); } });
  for (let i = 0; i < 4; i++) q.push(...CYCLE);
}, { per: 9600, fill: i => CYCLE[i & 7] });

/* ------------------------------------------------------------------ voices */
const plain = (rate, dev, mod = {}) => ({ regs: [{ id: 'baud', a: 'Bd', n: 'Symbol rate', v: rate, max: 65535, dec: true }, { id: 'dev', a: 'Hz', n: 'Deviation', v: dev, max: 60000, dec: true }], radio: r => ({ rate: r.baud, dev: r.dev, bt: mod.bt || 0, mod: 'fsk' }) });
const tones = dev => ({ sym: 20, unit: 'bit', regs: [{ id: 'clk', a: 'Hz', n: 'Tone clock', v: 48000, max: 65535, dec: true }, { id: 'bit', a: 'ticks', n: 'Ticks per bit', v: 20, max: 255, min: 1, dec: true }, { id: 'mark', a: 'ticks', n: 'Half cycle, mark', v: 8, max: 255, min: 1, dec: true }, { id: 'space', a: 'ticks', n: 'Half cycle, space', v: 5, max: 255, min: 1, dec: true }, { id: 'dev', a: 'Hz', n: 'Deviation', v: dev, max: 20000, dec: true }],
  radio: r => ({ rate: r.clk, dev: r.dev, bt: 0, mod: 'fsk' }), ticks: r => ({ bit: r.bit, mark: r.mark, space: r.space }) });
const add = (id, name, maker, blurb, radio, x = {}) => { S[id] = { name, maker, chip: null, unit: 'symbol', sym: 1, blurb, open: true, ...radio, ...x }; };
add('rs92', 'RS92-SGP', 'Vaisala', 'Even, scratchy hum', plain(4800, 2400, { bt: .5 }), { sym: 2, unit: 'chip', note: 'The RS92 sends raw satellite ranges, so there is a small simulated GPS constellation behind it.' });
add('rs92agp', 'RS92-AGP', 'Vaisala', 'Rough hiss, twice a second', plain(4800, 2400, { bt: .5 }), { unit: 'bit', note: 'The same data as the RS92-SGP, without the Manchester coding. The deviation is assumed to match it.' });
const pitch = (slot, on) => ({ sym: 480, unit: 'step', cap: 72000, wide: { os: 4, fm: 15, bw: 7 }, regs: [{ id: 'clk', a: 'Hz', n: 'Oscillator clock', v: 48000, max: 65535, min: 100, dec: true }, { id: 'slot', a: 'ms', n: 'Time on each sensor', v: slot, max: 999, min: 2, dec: true }, { id: 'loran', a: 'relay', n: 'Loran-C', v: on, max: 1, opts: [[0, 'Off'], [1, 'On']] }, { id: 'dev', a: 'Hz', n: 'Deviation', v: 50000, max: 60000, dec: true }],
  radio: r => ({ rate: r.clk, dev: r.dev, bt: 0, mod: 'fsk' }), say: r => `${1000 / r.slot >= 10 ? Math.round(1000 / r.slot) : (1000 / r.slot).toFixed(1)} tones a second, ±${(r.dev / 1000).toFixed(0)} kHz`, opt: r => ({ slot: r.slot, loran: r.loran }) });
add('rs80', 'RS80', 'Vaisala', 'High, stepping whistle', pitch(250, 0), { note: 'Analog: six steady tones, one for each sensor or reference. Turn Loran-C on for an RS80-15L.' });
add('rs92kl', 'RS92-KL', 'Vaisala', 'Quick tones and crackle', pitch(125, 1), { note: 'Analog, with relayed Loran-C pulses. Turn Loran-C off for an RS92-K. Its exact tones are not published, so they are borrowed from the RS80.' });
add('m10', 'M10', 'Meteomodem', 'Short zips', plain(9615, 5500), { sym: 2, unit: 'half-bit' });
add('m20', 'M20', 'Meteomodem', 'Shorter zips', plain(9600, 5500), { sym: 2, unit: 'half-bit', chip: 'ADF7012' });
add('ims100', 'iMS-100', 'Meisei', 'Low steady purr', plain(2400, 3100), { sym: 2, unit: 'half-bit' });
add('rs11g', 'RS-11G', 'Meisei', 'Purr with rests', plain(2400, 3100), { sym: 2, unit: 'half-bit' });
add('mrz', 'MRZ-N1', 'Meteo-Radiy', 'Everything six times', plain(2400, 2400), { sym: 2, unit: 'chip' });
add('mts01', 'MTS-01', 'Meteosis', 'Plain text, slowly', plain(1200, 640));
add('imet54', 'iMet-54', 'InterMet', 'Half-second bursts', plain(4798, 1900, { bt: .5 }), { unit: 'bit' });
add('cf06', 'CF-06', 'Newsky', 'Clicky bursts', plain(2400, 2200), { unit: 'bit' });
add('ht03g', 'HT03G', 'Huayuntianyi', 'Clicky bursts too', plain(2400, 2200), { unit: 'bit' });
add('wxr301', 'WxR-301D', 'Weathex', 'Wide double bursts', plain(4800, 20000), { unit: 'bit', wide: { os: 4, fm: 5, bw: 4 }, note: 'Nobody has published how it marks south and west, so it always reports north and east.' });
add('c34', 'C34', 'Meteolabor', 'Trills on a whistle', tones(3000)); add('c50', 'C50', 'Meteolabor', 'Longer trills', tones(3000));
add('imet1ab', 'iMet-1-AB', 'InterMet', 'Old modem warble', plain(9600, 4000), { sym: 4, unit: 'half-tone' });
Object.assign(C, { almanac, rs92Frame, agpFrame, m10Frame, m20Frame, mrzFrame, satAt, inView });
})(globalThis);
