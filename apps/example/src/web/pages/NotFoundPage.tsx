import type { ReactElement } from 'react';
import { ExampleLayout } from '../templates/ExampleLayout';

export function NotFoundPage(): ReactElement {
  return (
    <ExampleLayout title='Page not found'>
      <div className='intro'>
        <h1>Page not found</h1>
        <p className='muted'>This reference application has a public page and an identity page.</p>
      </div>
      <div className='actions'>
        <a className='button button--secondary' href='/'>Go to the public page</a>
      </div>
    </ExampleLayout>
  );
}
