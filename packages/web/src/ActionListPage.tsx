import type { ActionLine, ActionList } from '@unwind/server';
import { useEffect, useState } from 'react';
import { messageOf, type Api } from './api.js';
import { Heading, Icon, Problem, Time } from './parts.js';

const DAY = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });

function dayOf(at: string): string {
  const day = new Date(at).toDateString();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === new Date().toDateString()) {
    return 'Today';
  }
  return day === yesterday.toDateString() ? 'Yesterday' : DAY.format(new Date(at));
}

/** The actions of each day. They are in order already, newest first. */
function byDay(actions: readonly ActionLine[]): { day: string; actions: ActionLine[] }[] {
  const days: { day: string; actions: ActionLine[] }[] = [];
  for (const action of actions) {
    const day = dayOf(action.at);
    const last = days.at(-1);
    if (last?.day === day) {
      last.actions.push(action);
    } else {
      days.push({ day, actions: [action] });
    }
  }
  return days;
}

export function ActionListPage({
  api,
  mayUndo,
  tables,
}: {
  api: Api;
  mayUndo: boolean;
  /** The only tables this person sees, or null for all. */
  tables: string[] | null;
}): React.JSX.Element {
  const [typed, setTyped] = useState('');
  const [actor, setActor] = useState('');
  const [found, setFound] = useState<ActionList>();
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

  async function showOlder({ actions, next }: ActionList): Promise<void> {
    if (next === null) {
      return;
    }
    try {
      const older = await api.listActions({ actor, before: next });
      setProblem(undefined);
      setFound({ ...older, actions: [...actions, ...older.actions] });
    } catch (error) {
      setProblem(messageOf(error));
    }
  }

  const people = new Set(found?.actions.flatMap(({ actor: by }) => by ?? []));
  return (
    <>
      <div className="top">
        <div>
          <Heading>What was done</Heading>
          <p>
            {mayUndo
              ? 'Find the mistake and choose Undo. You see a preview first, and nothing changes yet.'
              : 'Look at an action to see what an undo of it would do.'}
          </p>
          {tables && (
            <p>
              Your account only sees what changed nothing but{' '}
              {tables.map((table) => table.replace(/^public\./, '')).join(', ')}.
            </p>
          )}
        </div>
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
              list="people"
              placeholder="Everyone"
              onChange={(event) => {
                setTyped(event.target.value);
              }}
            />
          </label>
          <datalist id="people">
            {[...people].map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <button type="submit" className="quiet">
            Show
          </button>
          {actor !== '' && (
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setTyped('');
                setActor('');
              }}
            >
              Show everyone
            </button>
          )}
        </form>
      </div>
      {problem !== undefined && <Problem>{problem}</Problem>}
      {!found && problem === undefined && <p role="status">Loading…</p>}
      {found?.actions.length === 0 && (
        <p>
          {found.more
            ? 'Nothing here for your account lately.'
            : actor === ''
              ? 'Nothing has been recorded yet.'
              : `Nothing was done by ${actor}.`}
        </p>
      )}
      {byDay(found?.actions ?? []).map(({ day, actions }) => (
        <section key={day} className="log">
          <h2>{day}</h2>
          <ol className="actions">
            {actions.map((action) => (
              <Action key={action.id} action={action} mayUndo={mayUndo} />
            ))}
          </ol>
        </section>
      ))}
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

function Action({ action, mayUndo }: { action: ActionLine; mayUndo: boolean }): React.JSX.Element {
  const { id, label, actor, at, source, undone } = action;
  const changes = action.changes.split(', ');
  const did = (what: string): boolean => changes.some((change) => change.endsWith(what));
  const kind =
    source === 'unwind' ? 'undo' : did('deleted') ? 'delete' : did('added') ? 'add' : 'change';
  const canUndo = undone === null && mayUndo;
  return (
    <li className={undone === null ? kind : `${kind} undone`}>
      <span className="kind">
        <Icon name={kind} />
      </span>
      <div>
        <strong>{label ?? 'No description'}</strong>
        <p>
          {actor ?? 'Someone unknown'}, <Time at={at} clock />
        </p>
      </div>
      <div className="changes">
        {changes.map((change) => (
          <span key={change} className="tag">
            {change}
          </span>
        ))}
        {undone !== null && <span className="tag good">{undone}</span>}
      </div>
      <a
        className="button"
        href={`#/actions/${id}`}
        aria-label={`${canUndo ? 'Undo' : 'Look at'} action ${id}: ${label ?? 'no description'}`}
      >
        {canUndo ? 'Undo…' : 'Look'}
      </a>
    </li>
  );
}
