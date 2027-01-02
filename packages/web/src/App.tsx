import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActionListPage } from './ActionListPage.js';
import { createApi, signIn, signInOptions, signOut as endSession, type Session } from './api.js';
import { Problem, Time } from './parts.js';
import { PreviewPage } from './PreviewPage.js';
import { SignInPage, takeWantedPage } from './SignInPage.js';
import { ThemeButton } from './theme.js';

const KEY = 'unwind-account';
const SIGN_IN_PROBLEMS: Partial<Record<string, string>> = {
  '#/sign-in/unknown':
    'You are signed in with your company, but have no account here. Whoever manages the accounts can add one.',
  '#/sign-in/failed': "Signing in with your company didn't work. Try again.",
};

/** What went wrong on the way back from the company. */
function signInProblem(): string | undefined {
  return SIGN_IN_PROBLEMS[window.location.hash];
}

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
  const [refused, setRefused] = useState(signInProblem);
  /** Undefined until the server has said whether the company's account can be used. */
  const [company, setCompany] = useState<boolean>();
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

  const forget = useCallback((): void => {
    sessionStorage.removeItem(KEY);
    setSession(undefined);
  }, []);
  const enter = useCallback((next: Session): void => {
    sessionStorage.setItem(KEY, JSON.stringify(next));
    setRefused(undefined);
    setSession(next);
  }, []);

  useEffect(() => {
    if (session) {
      return;
    }
    let gone = false;
    void signInOptions()
      .then(async (options) => {
        if (options.signedIn) {
          const next = await signIn(null);
          if (!gone) {
            window.location.hash = takeWantedPage();
            enter(next);
          }
        }
        setCompany(options.company);
      })
      .catch(() => {
        // Then the token is left, and trying that says what is wrong.
        setCompany(false);
      });
    return () => {
      gone = true;
    };
  }, [session, enter]);

  const api = useMemo(
    () =>
      session &&
      createApi(session, (reason) => {
        setRefused(reason);
        forget();
      }),
    [session, forget],
  );

  if (!session || !api) {
    return (
      <SignInPage
        // The problem may come from a request that was answered after this was first shown.
        key={refused}
        problem={refused}
        company={company}
        onSignIn={enter}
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
          <button
            type="button"
            className="quiet"
            onClick={() => {
              // If this fails, the session still ends by itself.
              void endSession(session)
                .catch(() => undefined)
                .finally(forget);
            }}
          >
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
