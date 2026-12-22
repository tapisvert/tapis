import { hexToBytes, sha256 } from './sha256.ts';

// SHA-256 in counter mode: word n of the stream is a word of
// SHA-256(seed || block number). Cards that have been seen say nothing about
// the ones that have not, which a small statistical generator would not
// promise. The state is plain JSON, so the store carries it.
export interface RngState {
  seed: string; // 128 bits, hex
  used: number; // 32-bit words drawn so far
}

export function seedState(seedHex: string): RngState {
  if (!/^[0-9a-f]{32}$/.test(seedHex)) throw new Error('seed must be 32 hex digits');
  return { seed: seedHex, used: 0 };
}

export class Rng {
  #seed: string;
  #used: number;
  #block: DataView = new DataView(new ArrayBuffer(32));
  #blockNumber = -1;

  constructor(state: RngState) {
    this.#seed = state.seed;
    this.#used = state.used;
  }

  state(): RngState {
    return { seed: this.#seed, used: this.#used };
  }

  next32(): number {
    const block = Math.floor(this.#used / 8);
    if (block !== this.#blockNumber) {
      const input = new Uint8Array(24);
      input.set(hexToBytes(this.#seed));
      const view = new DataView(input.buffer);
      view.setUint32(16, Math.floor(block / 0x100000000));
      view.setUint32(20, block >>> 0);
      this.#block = new DataView(sha256(input).buffer);
      this.#blockNumber = block;
    }
    return this.#block.getUint32((this.#used++ % 8) * 4);
  }

  // Uniform integer in [0, n), by rejection so every value is equally likely.
  int(n: number): number {
    if (!Number.isInteger(n) || n < 1 || n > 0x100000000) throw new RangeError('int(n) needs 1 <= n <= 2^32');
    const limit = 0x100000000 - (0x100000000 % n);
    for (;;) {
      const x = this.next32();
      if (x < limit) return x % n;
    }
  }

  // Fisher-Yates, in place.
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }
}
