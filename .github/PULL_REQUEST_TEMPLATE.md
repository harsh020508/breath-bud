## Summary
<!-- What does this PR change and why? -->

## Subsystem
- [ ] Rust Core / WASM / FFI (`crates/`)
- [ ] Web PWA (`web/`)
- [ ] Native Android & Oboe (`android/`)
- [ ] Cloudflare Worker / Supabase (`cloudflare-worker/`, `supabase/`)
- [ ] Python / HeAR / Validation (`hear-service/`, `ml-offline/`, `bench/`)
- [ ] CI / Docs

## Verification Checklist
- [ ] Zero heap allocations added to hot DSP paths (`zero_alloc` tests pass), `OboeEngine::onAudioReady`, or `breathbud-worklet.js::process()`
- [ ] **0 bytes of raw audio persisted** (`localStorage`, `IndexedDB`, `SharedPreferences`, Room, files, or logs) and `evaluate_suite.py` privacy audit passes
- [ ] Relevant test suites pass (`cargo test --workspace --release`, `web` / `worker` `tsc` + `vitest`, `pytest`, Android `:app:lintDebug` + `:app:testDebugUnitTest`)
- [ ] No secrets, keystores, `.env`, or `.dev.vars` files included
