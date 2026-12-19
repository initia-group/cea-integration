/** An authorization response of the response mode `form_post`: the form's target and its fields. */
export interface FormPost {
  readonly action: URL;
  readonly parameters: URLSearchParams;
}

const attribute = (tag: string, name: string): string | undefined => {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return match === null ? undefined : decodeEntities(match[1] ?? match[2] ?? match[3] ?? '');
};

/** A numeric character reference as browsers read it: U+FFFD for a surrogate or a code point beyond Unicode. */
const character = (codePoint: number): string =>
  codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff) ? '\uFFFD' : String.fromCodePoint(codePoint);

const decodeEntities = (value: string): string => value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
  const lower = entity.toLowerCase();
  if (lower.startsWith('#x')) return character(Number.parseInt(lower.slice(2), 16));
  if (lower.startsWith('#')) return character(Number(lower.slice(1)));
  return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[lower]!;
});

/**
 * Reads the page an issuer answers with in the response mode `form_post`
 * (OAuth 2.0 Form Post Response Mode): its first form posting to a URL, with
 * the hidden fields a browser would submit on load. Undefined for any other page.
 */
export function formPostResponse(html: string, base: string): FormPost | undefined {
  const form = /<form\b[^>]*>[\s\S]*?<\/form>/i.exec(html)?.[0];
  if (form === undefined) return undefined;
  const opening = /<form\b[^>]*>/i.exec(form)![0];
  const action = attribute(opening, 'action');
  if (attribute(opening, 'method')?.toLowerCase() !== 'post' || action === undefined) return undefined;
  const parameters = new URLSearchParams();
  for (const input of form.match(/<input\b[^>]*>/gi) ?? []) {
    const name = attribute(input, 'name');
    if (attribute(input, 'type')?.toLowerCase() === 'hidden' && name !== undefined) parameters.append(name, attribute(input, 'value') ?? '');
  }
  return { action: new URL(action, base), parameters };
}
