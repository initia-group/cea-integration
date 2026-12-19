import { describe, expect, it } from 'vitest';
import { formPostResponse } from './form-post.js';

describe('the form_post response reader', () => {
  const page = (value: string): string =>
    `<html><body onload="document.forms[0].submit()"><form method="post" action="https://app.example/auth/callback?tenant=a">` +
    `<input type="hidden" name="code" value="c-1"><input type="hidden" name="state" value="${value}"></form></body></html>`;

  it('reads the form\'s target and hidden fields with their character references decoded', () => {
    const form = formPostResponse(page('a&amp;b&#x41;&#66;'), 'https://issuer.example')!;

    expect(form.action.href).toBe('https://app.example/auth/callback?tenant=a');
    expect(Object.fromEntries(form.parameters)).toEqual({ code: 'c-1', state: 'a&bAB' });
  });

  it('reads a character reference to an invalid code point as U+FFFD instead of throwing, as browsers do', () => {
    const form = formPostResponse(page('&#x110000;&#99999999999999999999;&#xD800;'), 'https://issuer.example')!;

    expect(form.parameters.get('state')).toBe('���');
  });
});
