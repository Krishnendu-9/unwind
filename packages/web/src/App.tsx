import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActionListPage } from './ActionListPage.js';
import { createApi, WRONG_TOKEN, type Session } from './api.js';
import { PreviewPage } from './PreviewPage.js';
import { SignInPage } from './SignInPage.js';
import { ThemeButton } from './theme.js';

const KEY = 'unwind-account';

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
  const [refused, setRefused] = useState(false);
  const [actionId, setActionId] = useState(openAction);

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
      createApi(session, () => {
        setRefused(true);
        signOut();
      }),
    [session, signOut],
  );

  if (!session || !api) {
    return (
      <SignInPage
        problem={refused ? WRONG_TOKEN : undefined}
        onSignIn={(next) => {
          sessionStorage.setItem(KEY, JSON.stringify(next));
          setRefused(false);
          setSession(next);
        }}
      />
    );
  }
  const mayUndo = session.role !== 'viewer';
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
        {actionId === undefined ? (
          <ActionListPage api={api} mayUndo={mayUndo} />
        ) : (
          <PreviewPage key={actionId} api={api} id={actionId} mayUndo={mayUndo} />
        )}
      </main>
    </>
  );
}
