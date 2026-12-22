import { canonicalJson, type Json } from './json.ts';
import { bytesToHex, hexToBytes, sha256 } from './sha256.ts';

export function commitmentHash(saltHex: string, value: Json): string {
  const salt = hexToBytes(saltHex);
  const text = new TextEncoder().encode(canonicalJson(value));
  const all = new Uint8Array(salt.length + text.length);
  all.set(salt);
  all.set(text, salt.length);
  return bytesToHex(sha256(all));
}

// What a client runs on a Reveal against the Commitment it received earlier.
export function verifyReveal(hashHex: string, saltHex: string, value: Json): boolean {
  return commitmentHash(saltHex, value) === hashHex;
}
