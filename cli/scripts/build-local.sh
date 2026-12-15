#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
desktop="${CLIPY_DESKTOP_SOURCE:-../desktop}"
crate="$desktop/src-tauri/crates/clipy-local-stt"
target="${CARGO_TARGET_DIR:-$crate/target}"
node_modules/.bin/tsc --noEmit --strict --module NodeNext --target ES2022 --skipLibCheck --allowJs src/index.ts
"$desktop/node_modules/.bin/esbuild" src/index.ts --bundle --platform=node --format=esm --target=node22 --outfile=dist/index.js
cargo build --locked --manifest-path "$crate/Cargo.toml" --release --no-default-features --bin clipy-plan-asr --target-dir "$target"
install -m 755 "$target/release/clipy-plan-asr" dist/clipy-plan-asr
chmod 755 dist/index.js
