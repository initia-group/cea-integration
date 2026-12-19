import { useEffect } from 'react';
import type { ReactElement, ReactNode } from 'react';
import '../styles.css';

const productName = 'CEA reference application';

/** Single-column frame of the reference application: product line and the view. */
export function ExampleLayout({ title, children }: { readonly title: string; readonly children: ReactNode }): ReactElement {
  useEffect(() => {
    document.title = `${title} – ${productName}`;
  }, [title]);

  return (
    <div className='app'>
      <div className='app__frame'>
        <header className='app__header'>
          <a className='app__product' href='/'>{productName}</a>
          <span className='app__badge'>Local demonstration</span>
        </header>
        <main className='app__main' aria-label={productName}>
          {children}
        </main>
      </div>
    </div>
  );
}
