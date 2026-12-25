# Sonde synth

This is the source of https://mrarm.github.io/sondesynth/. Run `node build.mjs` to make `sonde-synth.html`, then open it in a browser. Tap a balloon to let it transmit, or pick a voice and play the keys.

- **Computer keys:** A to ; play notes, Z and X shift the octave.
- **MIDI:** works when the page is opened locally in a browser that supports it.
- **Presets** are starting points. **Surprise me** makes a random one, and **Undo** goes back.
- **Loop a slice of the data** turns a few bits of telemetry into a note that plays in tune.
- **Radio registers** take hex values, starting from what the firmware uses. The sondes without firmware here have **Radio settings** in plain decimal instead.

Six balloons are up at a time: RS41, DFM-17, iMet-4, RS92-SGP, LMS6 and LMS6 1680 to begin with. The half circle below them pulls down a drawer with the other seventeen: tap one, then the balloon it should replace. If the old one was transmitting, the new one takes over. The keys can play any of the twenty-three.

RS41, DFM-17, iMet-4 (and its unused high-speed mode) and both LMS6 were rebuilt from their firmware. The rest were rebuilt from published descriptions: RS80, RS92-SGP, RS92-AGP, RS92-KL, M10, M20, iMS-100, RS-11G, MRZ-N1, MTS-01, iMet-54, CF-06, HT03G, WxR-301D, C34, C50 and iMet-1-AB.

## Fly it

- **Flight** sets the launch site, climb, burst and weather. Every balloon flies the same flight and sends it in its own format.
- Drag the chart or the **Time into flight** slider to move the balloons. **Flight speed** makes each packet cover more flight time without changing the sound.
- **Signal fades with distance** weakens the signal as the balloon drifts away and drops below the horizon.
- **Ground station** shows what a real decoder makes of each balloon's sound. Bend the clock, deviation or registers far enough and it loses the signal. Echo and reverb come after the decoder's tap, so they don't affect it.

## The time

Packets carry the real UTC time and start on the second, like a sonde listening to its GPS receiver's pulse.

- **Where the time comes from:** browsers cannot speak NTP, so the page does the same sum over HTTPS with [Akamai's time service](https://time.akamai.com/), or time.now if that fails. It asks six times, keeps the quickest answer, and asks again every ten minutes. The header shows how close it got. With no server in reach it uses the computer's clock.
- **What lines up:** the sound as it leaves the speakers, as far as the browser reports its output delay. Sondes with a pause wait for the second. Sondes with no pause nudge their bit clock by up to 0.01% to stay on it.
- **What doesn't:** the DFM-17 and MRZ-N1 start on a second and then run freely, because their data takes 1.008 and 2.16 seconds to send. The LMS6 can start up to 0.12 s late, because it finishes sending error correction bytes first. The RS80 and RS92-KL are analog, so they step through their tones without waiting for the second. If you bend the **Clock speed** of a sonde with no pause, it runs freely too.
- **Keys** start as soon as you press them.
- **Flight speed** moves the balloon further between packets. The timestamps stay real.

## Render WAVs from the command line

```bash
node render.mjs
```

That writes one file per sonde into `wav/`. To bend one:

```bash
node render.mjs rs41 10 speed=0.5 rx=ssb note=48
```

## Change it

`sonde-core.js` holds the engine, the flight and the sondes with firmware. `sonde-more.js` adds the others, and `page.html` is the instrument. After editing any of them, rebuild:

```bash
node build.mjs
```

`node timing-test.mjs` prints how far from the second each sonde starts its frames.

`node decode-test.mjs` prints how closely each decoder's readings match the flight.

## The decoders

`decoders/src/` holds seventeen decoders covering nineteen voices, from [rs1729/RS](https://github.com/rs1729/RS) at commit `a69621005be4ffc174ca7ae172c9183661097f2a`, except `weathex301d.c`, which is the copy in [radiosonde_auto_rx](https://github.com/projecthorus/radiosonde_auto_rx). The two LMS6 ones are patched to add temperature and humidity. `decoders/build.sh` compiles them to WebAssembly and lists the two tools it needs. `decoders/runner.js` feeds them live audio.

They are under the GNU GPL version 3 (`decoders/src/LICENSE`). `sonde-synth.html` contains them, so if you share that file, share it under the GPL with its source. The public copy at https://mrarm.github.io/sondesynth/ links to its source in `sondesynth/source/` of that site's repo, so update both together.
