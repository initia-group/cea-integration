import type { Structured } from './tool-result.js';

export const redacted = '[redacted]';

/** `application/x-www-form-urlencoded`, as RFC 6749 encodes client credentials before Basic authentication. */
function formEncoded(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

/**
 * The forms in which an application may print a client secret: as is,
 * URL-encoded, form-encoded, JSON-escaped and as the base64 credentials of a
 * Basic authorization header with each client ID, longest first so that no
 * part of a longer form survives the replacement of a shorter one.
 */
export function secretForms(secrets: Iterable<string>, clientIds: Iterable<string>): string[] {
  const ids = [...new Set(clientIds)];
  const forms = new Set<string>();
  for (const secret of new Set(secrets)) {
    if (secret === '') continue;
    forms.add(secret).add(encodeURIComponent(secret)).add(formEncoded(secret)).add(JSON.stringify(secret).slice(1, -1));
    for (const id of ids) {
      forms.add(Buffer.from(`${id}:${secret}`).toString('base64'));
      forms.add(Buffer.from(`${formEncoded(id)}:${formEncoded(secret)}`).toString('base64'));
    }
  }
  return [...forms].sort((left, right) => right.length - left.length);
}

/**
 * The result as JSON data with every form replaced inside its strings; keys,
 * numbers and the structure stay as they are, so a short secret or one equal
 * to a key never breaks the result.
 */
export function withoutSecrets(result: Structured, forms: readonly string[]): Structured {
  return scrub(JSON.parse(JSON.stringify(result)), forms) as Structured;
}

function scrub(value: unknown, forms: readonly string[]): unknown {
  if (typeof value === 'string') return forms.reduce((text, form) => text.replaceAll(form, redacted), value);
  if (Array.isArray(value)) return value.map((entry) => scrub(entry, forms));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrub(entry, forms)]));
  }
  return value;
}
