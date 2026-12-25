/* Runs one rs1729 decoder, compiled to WebAssembly, on live audio.
 * The decoders are command line programs that block while they wait for input. Asyncify unwinds them out of the read
 * when the audio runs dry, and push() winds them back in when more arrives.
 * Works in Node, in a page and in a worker: it only defines globalThis.SondeDecoder.
 */
(function (root) {
'use strict';
const ARGS = {
  rs41: ['-v', '--crc', '--ecc2', '--ptu2', '--json'], dfm17: ['-v', '--ecc', '--ptu', '--auto', '--json'], imet4: ['-v', '--json'],
  lms6: ['-v', '--ptu', '--json'], mk2a: ['-v', '--crc', '--ptu', '--json'],
  rs92: ['-v', '--crc', '--ecc', '--ptu', '--vel2', '-g2', '--iter', '-a', 'almanac.sem', '--gpsepoch', '2', '--json'], m10: ['-vv', '--ptu', '--json'], m20: ['-v', '--ptu', '--json'],
  ims100: ['-v', '--ims100', '--ecc', '--ptu', '--json'], rs11g: ['-v', '--rs11g', '--ecc', '--ptu', '--json'], mrz: ['-v', '--ptu', '--json'], mts01: ['-v', '--json'], imet54: ['-v', '--ecc', '--ptu', '--json'],
  cf06: ['-v', '--ecc', '--json'], ht03g: ['-v', '--json'], wxr301: ['-v', '--json'], c34: ['--ptu', '--json'], c50: ['--ptu', '--json'], imet1ab: ['-v', '-2']
};
const SAME = { ims100: 'meisei', rs11g: 'meisei', ht03g: 'cf06' };   // two sondes, one program
const FILES = { 'almanac.sem': () => root.SondeCore.almanac(SondeDecoder.now()) };   // the RS92 decoder needs to know where the simulated satellites are
/* The iMet-1-AB decoder only prints text, so read its line into the same shape the others report. */
const parse = (id, s) => {
  if (s[0] === '{') { try { return JSON.parse(s); } catch { return null; } }
  const m = id === 'imet1ab' && s.match(/^\[ *(\d+)\] \((\S+)\) +\w\w ([\d:.]+) +lat: (\S+) +lon: (\S+) +alt: (\S+) +vH: (\S+) +D: ([\d.]+)\S* +vV: (\S+)/);
  return m ? { type: 'IMET1AB', frame: +m[1], id: m[2], datetime: m[3] + 'Z', lat: +m[4], lon: +m[5], alt: +m[6], vel_h: +m[7], heading: +m[8], vel_v: +m[9], ref_datetime: 'GPS' } : null;
};
class Exit extends Error {}
class SondeDecoder {
  static async start(module, id, fs, onLine) {   // module: a compiled WebAssembly.Module. onLine gets each line the program prints
    const d = new SondeDecoder(id, fs, onLine); d.x = (await WebAssembly.instantiate(module, d.imports)).exports; d.run(); return d;
  }
  constructor(id, fs, onLine) {
    this.q = []; this.at = 0; this.asleep = false; this.ended = false; this.text = ''; this.onLine = onLine; this.ptr = 0;
    const argv = [id, ...ARGS[id]].map(s => new TextEncoder().encode(s + '\0')), utf = new TextDecoder(), dv = () => new DataView(this.x.memory.buffer), u8 = () => new Uint8Array(this.x.memory.buffer);
    const wasi = {
      args_sizes_get: (n, size) => { dv().setUint32(n, argv.length, true); dv().setUint32(size, argv.reduce((a, b) => a + b.length, 0), true); return 0; },
      args_get: (p, buf) => { for (const a of argv) { dv().setUint32(p, buf, true); u8().set(a, buf); p += 4; buf += a.length; } return 0; },
      fd_fdstat_get: (fd, p) => { u8().fill(fd > 2 ? 255 : 0, p, p + 24); u8()[p] = fd < 3 ? 2 : fd === 3 ? 3 : 4; dv().setUint32(p + 2, 0, true); return 0; },          // a terminal, so output is flushed line by line
      fd_prestat_get: (fd, p) => { if (fd !== 3) return 8; dv().setUint32(p, 0, true); dv().setUint32(p + 4, 1, true); return 0; }, fd_prestat_dir_name: (fd, p) => { u8()[p] = 46; return 0; }, fd_seek: () => 70, fd_close: () => 0,
      path_open: (dir, look, p, n, how, base, inherit, flags, out) => { const f = FILES[utf.decode(u8().slice(p, p + n))]; if (!f) return 44; this.file = new TextEncoder().encode(f()); dv().setUint32(out, 4, true); return 0; },
      fd_fdstat_set_flags: () => 0,
      random_get: (p, n) => { for (let i = 0; i < n; i++) u8()[p + i] = Math.random() * 256; return 0; },
      proc_exit: () => { throw new Exit(); },
      fd_write: (fd, iov, n, done) => {
        let all = 0; for (let i = 0; i < n; i++) { const p = dv().getUint32(iov + 8 * i, true), l = dv().getUint32(iov + 8 * i + 4, true); if (fd === 1) this.text += utf.decode(u8().slice(p, p + l)); all += l; }
        dv().setUint32(done, all, true);
        let k; while ((k = this.text.indexOf('\n')) >= 0) { const line = this.text.slice(0, k).trim(); this.text = this.text.slice(k + 1); if (line) this.onLine(line); }
        return 0;
      },
      fd_read: (fd, iov, n, done) => {
        if (fd === 4) { let all = 0; for (let i = 0; i < n; i++) { const p = dv().getUint32(iov + 8 * i, true), b = this.file.subarray(0, dv().getUint32(iov + 8 * i + 4, true)); u8().set(b, p); all += b.length; this.file = this.file.subarray(b.length); } dv().setUint32(done, all, true); return 0; }
        if (this.x.asyncify_get_state() === 2) this.x.asyncify_stop_rewind();
        if (!this.q.length) {
          if (!this.ptr) { this.ptr = this.x.memory.buffer.byteLength; this.x.memory.grow(4); dv().setUint32(this.ptr, this.ptr + 8, true); dv().setUint32(this.ptr + 4, this.ptr + 4 * 65536, true); }
          this.asleep = true; this.x.asyncify_start_unwind(this.ptr); return 0;
        }
        let all = 0;
        for (let i = 0; i < n; i++) {
          let p = dv().getUint32(iov + 8 * i, true), l = dv().getUint32(iov + 8 * i + 4, true);
          while (l && this.q.length) { const b = this.q[0], k = Math.min(l, b.length - this.at); u8().set(b.subarray(this.at, this.at + k), p); p += k; l -= k; all += k; this.at += k; if (this.at === b.length) { this.q.shift(); this.at = 0; } }
        }
        dv().setUint32(done, all, true); return 0;
      }
    };
    this.imports = { wasi_snapshot_preview1: wasi };
    const h = new DataView(new ArrayBuffer(2048)), w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));  // an endless WAV, with enough silence that memory is set up before the first pause
    w(0, 'RIFF'); h.setUint32(4, 0x7fffffff, true); w(8, 'WAVEfmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
    h.setUint32(24, fs, true); h.setUint32(28, fs * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); w(36, 'data'); h.setUint32(40, 0x7fffffff, true);
    this.q.push(new Uint8Array(h.buffer));
  }
  run() {
    if (this.ended) return;
    try {
      if (this.asleep) { this.asleep = false; this.x.asyncify_start_rewind(this.ptr); }
      this.x._start();
      if (this.x.asyncify_get_state() === 1) this.x.asyncify_stop_unwind(); else this.ended = true;
    } catch (e) { this.ended = true; if (!(e instanceof Exit)) throw e; }
  }
  push(pcm) { this.q.push(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)); this.run(); }   // Int16Array
}
SondeDecoder.ids = Object.keys(ARGS); SondeDecoder.program = id => SAME[id] || id; SondeDecoder.parse = parse; SondeDecoder.now = () => root.SondeCore.flight(0).utc; root.SondeDecoder = SondeDecoder;
})(globalThis);
