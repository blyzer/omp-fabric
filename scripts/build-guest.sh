#!/bin/sh
# Rebuild src/runtime/fabric-guest.wasm from guest/fabric-guest.
# bun test and bun run check use the committed wasm; they do not invoke cargo.
set -eu
cd "$(dirname "$0")/.."
cargo build --manifest-path guest/fabric-guest/Cargo.toml --target wasm32-unknown-unknown --release
cp guest/fabric-guest/target/wasm32-unknown-unknown/release/fabric_guest.wasm src/runtime/fabric-guest.wasm
