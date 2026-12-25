// When does each balloon start its frames? Prints how far from the UTC second they begin, with a sound card clock that runs off speed.
import './sonde-core.js'; import './sonde-more.js';
const C = globalThis.SondeCore, fs = 48000;
export function starts(id, { sec = 40, ppm = 60, patch = {} } = {}) {   // ppm: how much faster true time runs than the sound card
  const e = new C.Engine(fs), o = new Float32Array(128), at = [], T0 = C.flight(0).utc + 100.3, now = e.clk.now; let seen = 0, wrap = null;
  e.msg({ t: 'sync', utc: T0 }); e.msg({ t: 'patch', id, patch: { ...C.PATCH, id, ...patch } }); e.msg({ t: 'air', id, on: true });
  const v = e.v.get('air:' + id), stream = v.next; e.clk.at = (at0 => U => { at.push([now(v.o), U]); return at0(U); })(e.clk.at);   // the engine asks for the flight once per frame
  for (let i = 0; i < sec * fs; i += 128) { if (i % (fs * 2) < 128) e.msg({ t: 'sync', utc: T0 + i / fs * (1 + ppm * 1e-6) }); e.render(o); }
  const ms = at.map(([t, U]) => (t - Math.round(t)) * 1000); return { n: at.length, worst: ms.reduce((a, x) => Math.abs(x) > Math.abs(a) ? x : a, 0), stamps: at.map(a => a[1]), ms };
}
if (process.argv[1]?.endsWith('timing-test.mjs')) for (const id of Object.keys(C.S)) { const r = starts(id, { ppm: +process.argv[2] || 60 }); const d = r.stamps.slice(1).map((x, i) => x - r.stamps[i]); console.log(id.padEnd(8), String(r.n).padStart(3), 'frames, worst', r.worst.toFixed(2).padStart(8), 'ms from the second, steps', [...new Set(d)].join('/')); }
