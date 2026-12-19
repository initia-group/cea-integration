import type { ReactElement, ReactNode } from 'react';

export type NoticeTone = 'warning' | 'error';

/* Drawn on a 20px grid: a triangle with an exclamation mark, a circle with a cross. */
const icons: Readonly<Record<NoticeTone, ReactElement>> = {
  warning: (
    <path d='M10 2.5 18 17H2L10 2.5Zm0 5v4.5m0 2.25v.25' fill='none' stroke='currentColor' strokeWidth='1.75'
      strokeLinecap='round' strokeLinejoin='round' />
  ),
  error: (
    <path d='M10 2.5a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15ZM7.25 7.25l5.5 5.5m0-5.5-5.5 5.5' fill='none'
      stroke='currentColor' strokeWidth='1.75' strokeLinecap='round' />
  ),
};

/**
 * A message with a title. With `announce`, assistive technology reads it when
 * it appears: errors assertively (role alert), warnings politely (role status).
 */
export function Notice({ tone, title, announce = false, children }: {
  readonly tone: NoticeTone;
  readonly title: string;
  readonly announce?: boolean;
  readonly children: ReactNode;
}): ReactElement {
  const role = announce ? (tone === 'error' ? 'alert' : 'status') : undefined;
  return (
    <div role={role} className={`notice notice--${tone}`}>
      <svg className='notice__icon' viewBox='0 0 20 20' aria-hidden='true' focusable='false'>{icons[tone]}</svg>
      <div>
        <p className='notice__title'>{title}</p>
        <p>{children}</p>
      </div>
    </div>
  );
}
