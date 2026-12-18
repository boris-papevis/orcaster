/**
 * Stateful streaming 24 kHz -> 16 kHz mono PCM16 LE downsampler (ratio 3:2).
 * Applies a lightweight symmetric low-pass filter [0.25, 0.5, 0.25] before
 * linear interpolation to suppress aliasing above 8 kHz while keeping state
 * continuous across arbitrary chunk boundaries (including odd byte counts).
 */
export class Resampler24To16 {
  private strayByte: number | null = null;
  private prev = 0;
  private curr = 0;
  private hasCurr = false;
  private phase = 0; // fractional input sample position relative to `curr`
  private readonly step = 1.5;

  reset(): void {
    this.strayByte = null;
    this.prev = 0;
    this.curr = 0;
    this.hasCurr = false;
    this.phase = 0;
  }

  process(chunk: Uint8Array): Uint8Array {
    let bytes = chunk;
    if (this.strayByte !== null) {
      const merged = new Uint8Array(chunk.byteLength + 1);
      merged[0] = this.strayByte;
      merged.set(chunk, 1);
      this.strayByte = null;
      bytes = merged;
    }
    if (bytes.byteLength % 2 === 1) {
      this.strayByte = bytes[bytes.byteLength - 1]!;
      bytes = bytes.subarray(0, bytes.byteLength - 1);
    }
    const sampleCount = bytes.byteLength / 2;
    if (sampleCount === 0) return new Uint8Array(0);

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = new Int16Array(Math.ceil((sampleCount + 2) / this.step));
    let outIdx = 0;

    for (let i = 0; i < sampleCount; i++) {
      const raw = view.getInt16(i * 2, true);
      const next = i + 1 < sampleCount ? view.getInt16((i + 1) * 2, true) : raw;
      const filtered = 0.25 * this.prev + 0.5 * raw + 0.25 * next;
      this.prev = raw;

      if (!this.hasCurr) {
        this.curr = filtered;
        this.hasCurr = true;
        continue;
      }

      while (this.phase < 1.0) {
        const val = this.curr + (filtered - this.curr) * this.phase;
        out[outIdx++] = Math.max(-32768, Math.min(32767, Math.round(val)));
        this.phase += this.step;
      }
      this.phase -= 1.0;
      this.curr = filtered;
    }

    return new Uint8Array(out.buffer, out.byteOffset, outIdx * 2);
  }
}
