import type { RowView } from '@unwind/core';
import { useEffect, useRef } from 'react';

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const CLOCK = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

interface TimeProps {
  at: string;
  /** Leaves out the day, where a heading says it already. */
  clock?: boolean;
}

export function Time({ at, clock = false }: TimeProps): React.JSX.Element {
  return <time dateTime={at}>{(clock ? CLOCK : DATE).format(new Date(at))}</time>;
}

const ICONS = {
  back: 'M19 12H5M11 6l-6 6 6 6',
  undo: 'M9 7 4 12l5 5M4 12h11a5 5 0 0 1 0 10h-3',
  check: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M8 12.5l2.7 2.7L16 9.5',
  add: 'M12 5v14M5 12h14',
  change: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  delete: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 11v5M12 8v.01',
  question:
    'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .8-1 1.7M12 16.5v.01',
  shield: 'M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.5 7-10V6z',
  light:
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6 19 19M5 19l1.4-1.4M17.6 6.4 19 5',
  dark: 'M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z',
};

/** A small drawing next to words that say the same. */
export function Icon({ name }: { name: keyof typeof ICONS }): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

/** The heading of a screen. It takes the focus, so that a screen reader says what is new. */
export function Heading({ children }: { children: React.ReactNode }): React.JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <h1 ref={heading} tabIndex={-1}>
      {children}
    </h1>
  );
}

export function Problem({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div role="alert" className="problem">
      {children}
    </div>
  );
}

interface RowsProps {
  rows: readonly RowView[];
  total: number;
  /** The heading above the values that the undo would write. */
  undoneTitle: string;
}

/** With this many rows or fewer, they are shown without being asked for. */
const FEW = 5;
const NUMBER = /^-?\d+(\.\d+)?$/;

/** The rows behind one line. A long list is closed at first. */
export function Rows({ rows, total, undoneTitle }: RowsProps): React.JSX.Element {
  const table = <Table rows={rows} undoneTitle={undoneTitle} />;
  return total <= FEW ? (
    table
  ) : (
    <details>
      <summary>The {total} rows</summary>
      {table}
      {total > rows.length && <p>Only the first {rows.length} are shown here.</p>}
    </details>
  );
}

function Table({ rows, undoneTitle }: Omit<RowsProps, 'total'>): React.JSX.Element {
  const values = rows.some(({ now }) => now !== null);
  const people = rows.some(({ by }) => by !== null);
  const numbers = rows.every(
    ({ now, undone }) => NUMBER.test(now ?? '') && NUMBER.test(undone ?? ''),
  );
  const look = numbers ? 'number' : undefined;
  return (
    <div className="table">
      <table>
        <thead>
          <tr>
            <th scope="col">Which</th>
            {values && (
              <th scope="col" className={look}>
                Now
              </th>
            )}
            {values && (
              <th scope="col" className={look}>
                {undoneTitle}
              </th>
            )}
            {people && <th scope="col">Changed later by</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, name, now, undone, by, at }) => (
            <tr key={key}>
              <th scope="row">
                {name === null ? (
                  key
                ) : (
                  <>
                    {name} <small>({key})</small>
                  </>
                )}
              </th>
              {values && <td className={look}>{now}</td>}
              {values && <td className={look}>{undone}</td>}
              {people && (
                <td>
                  {by}
                  {at !== null && (
                    <>
                      , <Time at={at} />
                    </>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
