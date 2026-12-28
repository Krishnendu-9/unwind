import type { RowView } from '@unwind/core';
import { useEffect, useRef } from 'react';

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function Time({ at }: { at: string }): React.JSX.Element {
  return <time dateTime={at}>{DATE.format(new Date(at))}</time>;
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
  open?: boolean;
}

/** The rows behind one line, closed at first unless there are only a few to decide about. */
export function Rows({ rows, total, undoneTitle, open = false }: RowsProps): React.JSX.Element {
  const values = rows.some(({ now }) => now !== null);
  const people = rows.some(({ by }) => by !== null);
  return (
    <details open={open}>
      <summary>{total === 1 ? 'The row' : `The ${total} rows`}</summary>
      <table>
        <thead>
          <tr>
            <th scope="col">Which</th>
            {values && <th scope="col">Now</th>}
            {values && <th scope="col">{undoneTitle}</th>}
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
              {values && <td>{now}</td>}
              {values && <td>{undone}</td>}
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
      {total > rows.length && <p>Only the first {rows.length} are shown here.</p>}
    </details>
  );
}
