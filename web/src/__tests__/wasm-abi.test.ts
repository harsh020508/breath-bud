import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ABI_VERSION, FRAME_N, TELEM_LEN } from '../wasm/abi';
import { assertWasmAbi, AudioSetupError } from '../audio/WorkletBridge';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const rust = (relative: string) => readFileSync(join(repoRoot, relative), 'utf8');

describe('WASM ABI guard', () => {
  it('accepts the binary this build produces', () => {
    expect(() => assertWasmAbi(ABI_VERSION, FRAME_N)).not.toThrow();
  });

  it('rejects a stale binary before it can decode garbage', () => {
    // A mismatched layout used to be accepted, and every telemetry field then
    // read at the wrong offset, so the UI sat on zeros with no error.
    expect(() => assertWasmAbi(ABI_VERSION + 1, FRAME_N)).toThrow(AudioSetupError);
    expect(() => assertWasmAbi(ABI_VERSION, FRAME_N / 2)).toThrow(AudioSetupError);
    // Older binaries never reported a frame size; the version check still runs.
    expect(() => assertWasmAbi(ABI_VERSION, undefined)).not.toThrow();
  });

  it('matches the crate the binary is compiled from', () => {
    const src = rust('crates/breathbud-wasm/src/lib.rs');
    expect(src).toContain(`pub const ABI_VERSION: u32 = ${ABI_VERSION};`);
    expect(src).toContain(`pub const TELEM_LEN: usize = ${TELEM_LEN};`);
  });
});
