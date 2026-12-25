#!/bin/sh
# Compiles the decoders in src/ to WebAssembly. Needs zig (for its WASI C library) and wasm-opt from binaryen.
#   pip install ziglang==0.13.0      npm install binaryen
#   ZIG="python -m ziglang" WASM_OPT=node_modules/binaryen/bin/wasm-opt ./build.sh
set -e
cd "$(dirname "$0")"; mkdir -p wasm
ZIG=${ZIG:-zig}; WASM_OPT=${WASM_OPT:-wasm-opt}
one() { out=$1; shift
  $ZIG cc -target wasm32-wasi -O2 -s -w -D_WASI_EMULATED_SIGNAL "$@" -lm -o "wasm/$out.tmp"
  # asyncify lets the program stop inside a read until more audio arrives
  $WASM_OPT "wasm/$out.tmp" -O2 --strip-debug --strip-producers --asyncify --pass-arg=asyncify-imports@wasi_snapshot_preview1.fd_read -o "wasm/$out.wasm"
  rm "wasm/$out.tmp"; }
one rs41 src/rs41mod.c src/demod_mod.c src/bch_ecc_mod.c &
one dfm17 src/dfm09mod.c src/demod_mod.c &
one lms6 src/lms6Xmod.c src/demod_mod.c src/bch_ecc_mod.c &
one mk2a src/mk2a1680mod.c &
one imet4 src/imet1rs_dft.c &
wait
one rs92 src/rs92mod.c src/demod_mod.c src/bch_ecc_mod.c &
one m10 src/m10mod.c src/demod_mod.c &
one m20 src/mXXmod.c src/demod_mod.c &
one meisei src/meisei100mod.c src/demod_mod.c src/bch_ecc_mod.c &
one mrz src/mp3h1mod.c src/demod_mod.c &
wait
one mts01 src/mts01mod.c src/demod_mod.c &
one imet54 src/imet54mod.c src/demod_mod.c &
one cf06 src/cf06ht03mod.c src/demod_mod.c src/bch_ecc_mod.c &
one wxr301 src/weathex301d.c &
one c50 src/c50dft.c &
one c34 src/c34dft.c &
one imet1ab src/imet1ab.c &
wait; ls -l wasm
