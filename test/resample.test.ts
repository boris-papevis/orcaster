import { describe, expect, it } from 'vitest';
import { Resampler24To16 } from '../src/voice/resample.js';

describe('Resampler24To16', () => {
  it('downsamples 24 kHz to 16 kHz across arbitrary odd-byte chunks and preserves length ratio', () => {
    const r = new Resampler24To16();
    const totalSamples = 24_000; // 1 second
    const input = Buffer.alloc(totalSamples * 2);
    for (let i = 0; i < totalSamples; i++) {
      const sample = Math.round(Math.sin((2 * Math.PI * 1000 * i) / 24_000) * 16_000);
      input.writeInt16LE(sample, i * 2);
    }

    const outChunks: Buffer[] = [];
    for (let offset = 0; offset < input.length; offset += 97) {
      const out = r.process(input.subarray(offset, offset + 97));
      expect(out.byteLength % 2).toBe(0);
      outChunks.push(Buffer.from(out));
    }
    const merged = Buffer.concat(outChunks);
    const outSamples = merged.byteLength / 2;
    expect(outSamples).toBeGreaterThanOrEqual(15_995);
    expect(outSamples).toBeLessThanOrEqual(16_005);

    // Output signal should still be a strong non-zero sine wave.
    let peak = 0;
    for (let i = 0; i < outSamples; i++) peak = Math.max(peak, Math.abs(merged.readInt16LE(i * 2)));
    expect(peak).toBeGreaterThan(10_000);

    r.reset();
    expect(r.process(new Uint8Array([1])).byteLength).toBe(0);
  });
});
