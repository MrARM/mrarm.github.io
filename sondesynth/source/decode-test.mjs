// Streams each balloon through the rs1729 decoders and compares every value they report with the simulated flight.
import { readFileSync } from 'node:fs';
import './sonde-core.js'; import './sonde-more.js'; import './decoders/runner.js';
const C = globalThis.SondeCore, D = globalThis.SondeDecoder, fs = 48000;
export async function fly(id, { cfg = {}, at = 0, warp = 1, sec = 20, patch = {}, utc = C.flight(0).utc + 3000.4 } = {}) {   // utc: the clock when the balloon goes up
  D.now = () => utc; const log = new Map(), e = new C.Engine(fs), lines = [], f = C.makeFlight(cfg), d = await D.start(await WebAssembly.compile(readFileSync(new URL(`decoders/wasm/${D.program(id)}.wasm`, import.meta.url))), id, fs, l => lines.push(l));
  e.onTap = m => { for (const [U, s] of m.log) log.set(U % 86400, s); for (const t of m.taps) d.push(t.pcm); }; e.msg({ t: 'sync', utc }); e.msg({ t: 'fly', cfg, at, warp }); e.msg({ t: 'patch', id, patch: { ...C.PATCH, id, ...patch } }); e.msg({ t: 'air', id, on: true });
  const o = new Float32Array(128); for (let i = 0; i < sec * fs; i += 128) e.render(o);
  return { f, log, lines, got: lines.map(l => D.parse(id, l)).filter(Boolean) };
}
const tol = { lat: 2e-5, lon: 2e-5, alt: 1.1, vel_v: .06, vel_h: .06, heading: .2, temp: .6, humidity: 4, pressure: .02 };
const key = { lat: 'lat', lon: 'lon', alt: 'alt', vel_v: 'vv', vel_h: 'vh', heading: 'dir', temp: 'temp', humidity: 'rh', pressure: 'p' };
export function compare({ f, log, got }, id) {      // match on the clock the sonde sent, so a wrong clock fails too
  const worst = {}; let bad = 0;
  for (const g of got) {
    const [h, m, s] = g.datetime.replace(/^.*T/, '').replace('Z', '').split(':').map(Number), sod = h * 3600 + m * 60 + s - (g.ref_datetime === 'GPS' && id !== 'imet4' ? 18 : 0), at = log.get(Math.round((sod + 86400) % 86400)); if (at == null) { bad++; continue; } const T = f(at);
    for (const k in tol) if (k in g) { const G = id === 'wxr301' ? Math.abs(T[key[k]]) : T[key[k]], e = Math.abs(k === 'heading' ? (g[k] - T[key[k]] + 540) % 360 - 180 : g[k] - G); worst[k] = Math.max(worst[k] || 0, e); if (e > (id === 'm20' && k === 'pressure' ? .07 : tol[k])) bad++; }
  }
  return { worst, bad };
}
if (process.argv[1]?.endsWith('decode-test.mjs')) for (const [name, o] of [['climb', { at: 1500, sec: 56 }], ['fall, southwest', { cfg: { lat: -33.44, lon: -70.65, alt: 520, hour: 23 }, at: 6100, sec: 56, warp: 1 }], ['ten times speed', { at: 100, warp: 10, sec: 56 }]])
  await Promise.all(D.ids.filter(id => !process.argv[2] || process.argv[2].split(',').includes(id)).map(async id => { const R = await fly(id, o), c = compare(R, id); console.log(name.padEnd(16), id.padEnd(6), String(R.got.length).padStart(3), 'reports', c.bad ? c.bad + ' WRONG' : 'ok', Object.entries(c.worst).map(([k, v]) => k + ' ' + v.toPrecision(2)).join(', ')); if (o.at === 1500) console.log('   ', JSON.stringify(R.got.at(-1) || R.lines.slice(-2)).slice(0, 420)); }));
