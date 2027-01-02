import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActionListPage } from './ActionListPage.js';
import { createApi, type Session } from './api.js';
import { Problem, Time } from './parts.js';
import { PreviewPage } from './PreviewPage.js';
import { SignInPage } from './SignInPage.js';
import { ThemeButton } from './theme.js';

const KEY = 'unwind-account';
const WEEK = 7 * 24 * 60 * 60 * 1000;

function savedSession(): Session | undefined {
  const saved = sessionStorage.getItem(KEY);
  return saved === null ? undefined : (JSON.parse(saved) as Session);
}

/** The number in `#/actions/12`. Anything else is the list. */
function openAction(): number | undefined {
  const match = /^#\/actions\/([1-9]\d*)$/.exec(window.location.hash);
  return match ? Number(match[1]) : undefined;
}

export function App(): React.JSX.Element {
  const [session, setSession] = useState(savedSession);
  const [refused, setRefused] = useState<string>();
  const [actionId, setActionId] = useState(openAction);
  const [openedAt] = useState(Date.now);

  useEffect(() => {
    const follow = (): void => {
      setActionId(openAction());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', follow);
    return () => {
      window.removeEventListener('hashchange', follow);
    };
  }, []);

  const signOut = useCallback((): void => {
    sessionStorage.removeItem(KEY);
    setSession(undefined);
  }, []);

  const api = useMemo(
    () =>
      session &&
      createApi(session, (reason) => {
        setRefused(reason);
        signOut();
      }),
    [session, signOut],
  );

  if (!session || !api) {
    return (
      <SignInPage
        problem={refused}
        onSignIn={(next) => {
          sessionStorage.setItem(KEY, JSON.stringify(next));
          setRefused(undefined);
          setSession(next);
        }}
      />
    );
  }
  const mayUndo = session.role !== 'viewer';
  const { expiresAt } = session;
  return (
    <>
      <header>
        <a href="#/" className="brand">
          Unwind
        </a>
        <span className="account">
          <span>
            <span className="wide">Signed in as </span>
            <strong>{session.name}</strong> ({session.role})
          </span>
          <ThemeButton />
          <button type="button" className="quiet" onClick={signOut}>
            Sign out
          </button>
        </span>
      </header>
      <main>
        {expiresAt !== null && Date.parse(expiresAt) - openedAt < WEEK && (
          <Problem>
            Your access token runs out on <Time at={expiresAt} />. Whoever manages the accounts can
            renew it.
          </Problem>
        )}
        {actionId === undefined ? (
          <ActionListPage api={api} mayUndo={mayUndo} tables={session.tables} />
        ) : (
          <PreviewPage key={actionId} api={api} id={actionId} mayUndo={mayUndo} />
        )}
      </main>
    </>
  );
}
