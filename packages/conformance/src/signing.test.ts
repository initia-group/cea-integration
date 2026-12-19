import { describe, expect, it } from 'vitest';
import { der } from './signing.js';

describe('der', () => {
  it.each([
    [0x7f, '7f'],
    [0x80, '8180'],
    [0xff, '81ff'],
    [0x100, '820100'],
    [0xffff, '82ffff'],
    [0x10000, '83010000'],
    [0xfffff, '830fffff'],
    [0x1000000, '8401000000'],
  ])('encodes a body of %i bytes with the DER length %s', (size, expectedLength) => {
    const encoded = der(0x04, Buffer.alloc(size));
    const header = Buffer.concat([Buffer.of(0x04), Buffer.from(expectedLength, 'hex')]);
    expect(encoded.subarray(0, header.length).toString('hex')).toBe(header.toString('hex'));
    expect(encoded.length).toBe(header.length + size);
  });
});
