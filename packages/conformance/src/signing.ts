import { createHash, createHmac, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/** An RS256 signing key generated for one run; never trusted outside it. */
export interface SigningKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  /** Public JWK as published in the issuer's key set. */
  readonly publicJwk: Readonly<Record<string, unknown>>;
}

export type JwtClaims = Readonly<Record<string, unknown>>;

/** DER length octets: short form below 0x80, else long form 0x80|n followed by n big-endian bytes. */
function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.of(length);
  const hex = length.toString(16);
  const bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
  return Buffer.concat([Buffer.of(0x80 | bytes.length), bytes]);
}

/** DER type-length-value of one ASN.1 element. */
export function der(tag: number, ...content: readonly Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.of(tag), derLength(body.length), body]);
}

const sequence = (...content: readonly Buffer[]): Buffer => der(0x30, ...content);
/** AlgorithmIdentifier sha256WithRSAEncryption (1.2.840.113549.1.1.11) with NULL parameters. */
const sha256WithRsa = sequence(der(0x06, Buffer.from('2a864886f70d01010b', 'hex')), der(0x05));
/** UTCTime YYMMDDHHMMSSZ. */
const utcTime = (date: Date): Buffer => der(0x17, Buffer.from(`${date.toISOString().slice(2, 19).replace(/[-T:]/g, '')}Z`));

/**
 * A self-signed X.509 certificate (DER) for an RSA key pair, as Keycloak's
 * generated keys carry one in `x5c`: subject and issuer CN=`commonName`,
 * valid for ten years, signed with SHA-256 and RSA.
 */
function selfSignedCertificate(privateKey: KeyObject, publicKey: KeyObject, commonName: string): Buffer {
  const name = sequence(der(0x31, sequence(der(0x06, Buffer.from('550403', 'hex')), der(0x0c, Buffer.from(commonName)))));
  const serial = randomBytes(8);
  serial[0] = serial[0]! & 0x7f | 0x01;
  const notBefore = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  const notAfter = new Date(notBefore.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);
  const tbs = sequence(der(0x02, serial), sha256WithRsa, name, sequence(utcTime(notBefore), utcTime(notAfter)), name,
    publicKey.export({ type: 'spki', format: 'der' }));
  return sequence(tbs, sha256WithRsa, der(0x03, Buffer.of(0), sign('sha256', tbs, privateKey)));
}

/**
 * The public JWK of a generated RSA key as Keycloak publishes one: with a
 * self-signed certificate chain (`x5c`) and its SHA-1 and SHA-256 thumbprints.
 */
function publishedRsaKey(privateKey: KeyObject, publicKey: KeyObject, kid: string, alg: string, use: 'sig' | 'enc'):
  Readonly<Record<string, unknown>> {
  const certificate = selfSignedCertificate(privateKey, publicKey, 'cea-conformance');
  const { n, e } = publicKey.export({ format: 'jwk' });
  return {
    kid, kty: 'RSA', alg, use, x5c: [certificate.toString('base64')],
    x5t: createHash('sha1').update(certificate).digest('base64url'),
    'x5t#S256': createHash('sha256').update(certificate).digest('base64url'),
    n, e,
  };
}

export function generateSigningKey(kid: string = randomUUID()): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, publicJwk: publishedRsaKey(privateKey, publicKey, kid, 'RS256', 'sig') };
}

/**
 * The public JWK of an RSA-OAEP encryption key, as Keycloak's default key
 * providers publish one next to the signing key. The test issuer never
 * decrypts anything; its private key is discarded.
 */
export function generateEncryptionJwk(kid: string = randomUUID()): Readonly<Record<string, unknown>> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publishedRsaKey(privateKey, publicKey, kid, 'RSA-OAEP', 'enc');
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * Signs a compact JWS with RS256. The header names `kid`; `signWith` lets a
 * deliberately foreign key sign under that name (a wrong signature).
 */
export function signJwt(
  claims: JwtClaims,
  key: SigningKey,
  options: { readonly type?: string; readonly signWith?: KeyObject } = {},
): string {
  const header = { alg: 'RS256', typ: options.type ?? 'JWT', kid: key.kid };
  const input = `${encode(header)}.${encode(claims)}`;
  const signature = sign('sha256', Buffer.from(input), options.signWith ?? key.privateKey);
  return `${input}.${signature.toString('base64url')}`;
}

/**
 * A forged compact JWS for the algorithm-confusion checks (contract
 * CEA-TOKEN-01): `unsigned` carries `alg: none` and no signature;
 * `publicKeyHmac` is signed with HS256 using the issuer's public key (SPKI PEM)
 * as the shared secret and names the issuer's key ID. The header `typ` is
 * `JWT` unless given, so that a forged logout token keeps `logout+jwt`.
 */
export function forgeJwt(
  claims: JwtClaims, key: SigningKey, forgery: 'unsigned' | 'publicKeyHmac', type = 'JWT',
): string {
  if (forgery === 'unsigned') return `${encode({ alg: 'none', typ: type })}.${encode(claims)}.`;
  const secret = createPublicKey(key.privateKey).export({ type: 'spki', format: 'pem' });
  const input = `${encode({ alg: 'HS256', typ: type, kid: key.kid })}.${encode(claims)}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}

/** An HS512 key that only its issuer knows, as Keycloak signs its refresh tokens. */
export interface SecretKey {
  readonly kid: string;
  readonly secret: Buffer;
}

/** Signs a compact JWS with HS512, as Keycloak signs refresh tokens; relying parties treat them as opaque. */
export function signSecretJwt(claims: JwtClaims, key: SecretKey): string {
  const input = `${encode({ alg: 'HS512', typ: 'JWT', kid: key.kid })}.${encode(claims)}`;
  return `${input}.${createHmac('sha512', key.secret).update(input).digest('base64url')}`;
}

/** OpenID Connect `at_hash`: left half of the SHA-256 of the access token. */
export function accessTokenHash(accessToken: string): string {
  const digest = createHash('sha256').update(accessToken).digest();
  return digest.subarray(0, digest.length / 2).toString('base64url');
}
