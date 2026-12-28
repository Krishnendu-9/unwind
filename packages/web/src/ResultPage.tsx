import type { ResultView } from '@unwind/core';
import { Heading } from './parts.js';

const TITLES: Record<ResultView['status'], string> = {
  applied: 'Done. The mistake was undone.',
  unchanged: 'Nothing was changed',
  stale: 'The undo did not happen',
  already_undone: 'This was already undone',
  failed: 'The undo did not happen',
};

export function ResultPage({ result }: { result: ResultView }): React.JSX.Element {
  const { status, message, undoActionId, done, left, info } = result;
  return (
    <>
      <Heading>{TITLES[status]}</Heading>
      <p>{message}</p>
      <Part title="What changed" lines={done} />
      <Part title="What you left as it was" lines={left} />
      <Part title={status === 'applied' ? 'Please check' : 'Why'} lines={info} />
      <div className="decide">
        <a className="button" href="#/">
          Back to the list
        </a>
        {undoActionId !== null && <a href={`#/actions/${undoActionId}`}>Undo this undo</a>}
      </div>
    </>
  );
}

function Part({
  title,
  lines,
}: {
  title: string;
  lines: readonly string[];
}): React.JSX.Element | null {
  return lines.length === 0 ? null : (
    <section>
      <h2>{title}</h2>
      <ul className="lines">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  );
}
