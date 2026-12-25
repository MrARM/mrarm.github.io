#!/usr/bin/env node
// node render.mjs                      writes one WAV per sonde into ./wav
// node render.mjs rs41 10 speed=0.5 rx=ssb note=48 loop=true keys=tuned reg.fd=12
import { writeFileSync, mkdirSync } from 'node:fs';
import './sonde-core.js'; import './sonde-more.js';
const { S, Voice, PATCH } = globalThis.SondeCore, fs = 48000, dir = new URL('./wav/', import.meta.url);
const [id, sec = '8', ...kv] = process.argv.slice(2);
if (id && !S[id]) { console.error('Pick one of: ' + Object.keys(S).join(', ')); process.exit(1); }
const patch = {}, regs = {}; let note = null, name = '';
for (const a of kv) {
  const [k, v] = a.split('='), val = v === 'true' ? true : v === 'false' ? false : isNaN(v) ? v : Number(v);
  if (k.startsWith('reg.')) regs[k.slice(4)] = val; else if (k === 'note') note = val;
  else if (k in PATCH) patch[k] = val; else { console.error(`Unknown setting ${k}. Settings: note, reg.<id>, ${Object.keys(PATCH).join(', ')}`); process.exit(1); }
  name += `_${k}-${v}`;
}
mkdirSync(dir, { recursive: true });
for (const s of id ? [id] : Object.keys(S)) {
  const v = new Voice(fs, { id: s, ...patch, regs }, note), n = Math.round(sec * fs), out = new Float32Array(n);
  for (let i = 0; i < n; i += 128) v.render(out.subarray(i, Math.min(n, i + 128)), Math.min(128, n - i));
  const b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(fs, 24); b.writeUInt32LE(fs * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  const pk = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0), g = Math.min(1, .95 / pk);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(out[i] * g * 32767), 44 + 2 * i);
  const f = new URL(`${s}${name}.wav`, dir); writeFileSync(f, b); console.log(`${s.padEnd(7)} ${v.r.rate.toFixed(1)} symbols/s, ±${v.r.dev.toFixed(0)} Hz, peak ${pk.toFixed(2)}  ->  wav/${s}${name}.wav`);
}
