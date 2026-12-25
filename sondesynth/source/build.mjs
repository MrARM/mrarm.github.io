// Puts the modulators, the decoder runner and the compiled decoders inside page.html, so the instrument is one file that opens anywhere.
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
const u = f => new URL(f, import.meta.url), text = f => readFileSync(u(f), 'utf8');
await import('./decoders/runner.js'); const D = globalThis.SondeDecoder;
const wasm = Object.fromEntries([...new Set(D.ids.map(D.program))].map(id => [id, gzipSync(readFileSync(u(`decoders/wasm/${id}.wasm`)), { level: 9 }).toString('base64')]));
writeFileSync(u('sonde-synth.html'), text('page.html').replace('/*CORE*/', () => text('sonde-core.js') + text('sonde-more.js')).replace('/*RUNNER*/', () => text('decoders/runner.js')).replace('/*WASM*/', () => JSON.stringify(wasm)));
console.log('wrote sonde-synth.html');
