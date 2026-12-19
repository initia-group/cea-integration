// The shape of what an issuer answers, for comparing the test issuer with the
// real Keycloak: claim and header names, their presence and JSON types, and
// the values that identify a token's kind (header `alg` and `typ`, payload
// `typ`). Values that differ per issuer, user or moment (keys, IDs, times,
// URLs) are reduced to their type.

/** A JSON type name, a fixed value, or the shapes of an object's members. */
export type Shape = string | { readonly [name: string]: Shape };

const fixed = (value: unknown): string => `= ${JSON.stringify(value)}`;

/** The shape of a JSON value: objects member by member, everything else by type. */
export function valueShape(value: unknown): Shape {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, member]) => [name, valueShape(member)]));
  }
  return typeof value;
}

function decodePart(part: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** The shape of a compact JWS: header and claims, with the values naming its kind kept; `opaque` for anything else. */
export function jwtShape(token: string): Shape {
  const parts = token.split('.');
  const header = decodePart(parts[0]);
  const claims = decodePart(parts[1]);
  if (parts.length !== 3 || header === undefined || claims === undefined) return 'opaque';
  const keep = (shape: Shape, source: Record<string, unknown>, names: readonly string[]): Shape => typeof shape === 'string'
    ? shape
    : { ...shape, ...Object.fromEntries(names.filter((name) => name in source).map((name) => [name, fixed(source[name])])) };
  return { header: keep(valueShape(header), header, ['alg', 'typ']), claims: keep(valueShape(claims), claims, ['typ']) };
}

const tokenFields = new Set(['access_token', 'id_token', 'refresh_token']);

/** The shape of a token endpoint answer: its status, its fields, the shapes of its tokens and the fixed `token_type`. */
export function tokenAnswerShape(answer: { readonly status: number; readonly body: Record<string, unknown> }): Shape {
  return {
    status: fixed(answer.status),
    ...Object.fromEntries(Object.entries(answer.body).map(([name, value]) => {
      if (tokenFields.has(name) && typeof value === 'string') return [name, jwtShape(value)];
      if (name === 'token_type' || name === 'error' || name === 'error_description') return [name, fixed(value)];
      return [name, valueShape(value)];
    })),
  };
}

function describe(shape: Shape | undefined): string {
  return typeof shape === 'string' ? shape : shape === undefined ? 'nothing' : `{ ${Object.keys(shape).join(', ')} }`;
}

/** Every place where the candidate's shape differs from the reference shape, as readable lines; empty when they agree. */
export function shapeDifferences(reference: Shape, candidate: Shape, path = ''): string[] {
  if (typeof reference === 'string' || typeof candidate === 'string') {
    return reference === candidate ? [] : [`${path || '(root)'}: expected ${describe(reference)}, got ${describe(candidate)}`];
  }
  const at = (name: string): string => (path === '' ? name : `${path}.${name}`);
  const differences: string[] = [];
  for (const name of Object.keys(reference)) {
    differences.push(...(name in candidate
      ? shapeDifferences(reference[name]!, candidate[name]!, at(name))
      : [`${at(name)}: expected ${describe(reference[name])}, got nothing`]));
  }
  for (const name of Object.keys(candidate)) {
    if (!(name in reference)) differences.push(`${at(name)}: expected nothing, got ${describe(candidate[name])}`);
  }
  return differences;
}
