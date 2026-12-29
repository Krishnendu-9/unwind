import type { ActionLine } from '@unwind/server';
import { useEffect, useState } from 'react';
import { messageOf, type Api } from './api.js';
import { Heading, Problem, Time } from './parts.js';

interface Found {
  actions: ActionLine[];
  more: boolean;
}

export function ActionListPage({
  api,
  mayUndo,
}: {
  api: Api;
  mayUndo: boolean;
}): React.JSX.Element {
  const [typed, setTyped] = useState('');
  const [actor, setActor] = useState('');
  const [found, setFound] = useState<Found>();
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    let current = true;
    api.listActions({ actor }).then(
      (list) => {
        if (current) {
          setProblem(undefined);
          setFound(list);
        }
      },
      (error: unknown) => {
        if (current) {
          setProblem(messageOf(error));
        }
      },
    );
    return () => {
      current = false;
    };
  }, [api, actor]);

  async function showOlder({ actions }: Found): Promise<void> {
    const last = actions.at(-1);
    if (!last) {
      return;
    }
    try {
      const older = await api.listActions({ actor, before: last.id });
      setProblem(undefined);
      setFound({ actions: [...actions, ...older.actions], more: older.more });
    } catch (error) {
      setProblem(messageOf(error));
    }
  }

  return (
    <>
      <Heading>What was done</Heading>
      <p>
        {mayUndo
          ? 'Find the mistake and choose Undo. You see a preview first, and nothing changes yet.'
          : 'Look at an action to see what an undo of it would do.'}
      </p>
      <form
        className="inline"
        onSubmit={(event) => {
          event.preventDefault();
          setActor(typed.trim());
        }}
      >
        <label>
          Only what this person did
          <input
            value={typed}
            placeholder="Everyone"
            onChange={(event) => {
              setTyped(event.target.value);
            }}
          />
        </label>
        <button type="submit" className="quiet">
          Show
        </button>
      </form>
      {problem !== undefined && <Problem>{problem}</Problem>}
      {!found && problem === undefined && <p role="status">Loading…</p>}
      {found?.actions.length === 0 && (
        <p>{actor === '' ? 'Nothing has been recorded yet.' : `Nothing was done by ${actor}.`}</p>
      )}
      <ol className="actions">
        {found?.actions.map(({ id, label, actor: by, at, changes, undone }) => (
          <li key={id} className={undone === null ? '' : 'undone'}>
            <div>
              <strong>{label ?? 'No description'}</strong>
              <p>
                {by ?? 'Someone unknown'}, <Time at={at} />
                <br />
                {changes}
              </p>
              {undone !== null && <p>{undone}</p>}
            </div>
            <a
              className="button"
              href={`#/actions/${id}`}
              aria-label={`${undone === null && mayUndo ? 'Undo' : 'Look at'} action ${id}: ${label ?? 'no description'}`}
            >
              {undone === null && mayUndo ? 'Undo…' : 'Look'}
            </a>
          </li>
        ))}
      </ol>
      {found?.more && (
        <button
          type="button"
          className="quiet"
          onClick={() => {
            void showOlder(found);
          }}
        >
          Show older
        </button>
      )}
    </>
  );
}
