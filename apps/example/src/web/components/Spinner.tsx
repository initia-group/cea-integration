import type { ReactElement } from 'react';

/** Decorative rotating indicator; the surrounding element names what is loading. */
export function Spinner(): ReactElement {
  return <span className='spinner' aria-hidden='true' />;
}

/** A visible loading message that assistive technology announces politely. */
export function Loading({ label }: { readonly label: string }): ReactElement {
  return (
    <p role='status' className='loading'>
      <Spinner />
      {label}
    </p>
  );
}
