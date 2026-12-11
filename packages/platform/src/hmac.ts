import * as EffectString from 'effect/String';
import * as Effect from 'effect';
export function hmacSha256Hex(keyHex: string, message: string): string {
  if (!/^[0-9a-f]{64}$/u.test(keyHex)) throw new Error('HMAC key must be a 256-bit lowercase hex value.');
  return new Bun.CryptoHasher('sha256', fromHex(keyHex)).update(message).digest('hex');
}

/**
 * The lowercase hex HMAC-SHA256 of a message with a text key, as GitHub signs a webhook body with its webhook secret.
 * The message is hashed as bytes; a string is UTF-8 encoded.
 */
export function hmacSha256HexWithTextKey(key: string, message: string | Uint8Array): string {
  if (key.length === 0) throw new Error('HMAC key must not be empty.');
  return new Bun.CryptoHasher('sha256', key).update(message).digest('hex');
}

export function constantTimeHexEqual(left: string, right: string): boolean {
  if (!/^[0-9a-f]{64}$/u.test(left) || !/^[0-9a-f]{64}$/u.test(right)) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1)
    difference |=
      Effect.pipe(
        left,
        EffectString.charCodeAt(index),
        Effect.Option.getOrElse(() => NaN),
      ) ^
      Effect.pipe(
        right,
        EffectString.charCodeAt(index),
        Effect.Option.getOrElse(() => NaN),
      );
  return difference === 0;
}

function fromHex(value: string): Uint8Array {
  return Uint8Array.from({length: value.length / 2}, (_, index) =>
    Number.parseInt(Effect.pipe(value, EffectString.slice(index * 2, index * 2 + 2)), 16),
  );
}
