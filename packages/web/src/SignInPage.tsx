import { useState } from 'react';
import { messageOf, signIn, type Session } from './api.js';
import { ThemeButton } from './theme.js';

interface Props {
  problem: string | undefined;
  onSignIn: (session: Session) => void;
}

export function SignInPage({ problem: earlier, onSignIn }: Props): React.JSX.Element {
  const [token, setToken] = useState('');
  const [problem, setProblem] = useState(earlier);
  const [busy, setBusy] = useState(false);
  const typed = token.trim();

  async function enter(): Promise<void> {
    setBusy(true);
    try {
      onSignIn(await signIn(typed));
    } catch (error) {
      setProblem(messageOf(error));
      setBusy(false);
    }
  }

  return (
    <main className="welcome">
      <div className="corner">
        <ThemeButton />
      </div>
      <div className="intro">
        <h1>Unwind</h1>
        <p className="for">For PostgreSQL</p>
        <p className="promise">Undo one mistake and keep everything that was done after it.</p>
        <ol className="day" aria-label="Example">
          <li className="mistake">
            <span>10:00</span>
            <span>Every game becomes ten times as expensive</span>
            <em>undone</em>
          </li>
          <li>
            <span>11:00</span>
            <span>A colleague sets one price by hand</span>
            <em>kept</em>
          </li>
          <li>
            <span>12:00</span>
            <span>Customers place orders</span>
            <em>kept, wrong prices found</em>
          </li>
        </ol>
      </div>
      <form
        className="card"
        onSubmit={(event) => {
          event.preventDefault();
          if (typed !== '' && !busy) {
            void enter();
          }
        }}
      >
        <h2>Sign in</h2>
        <label>
          Access token
          <input
            type="password"
            value={token}
            autoComplete="off"
            onChange={(event) => {
              setToken(event.target.value);
            }}
          />
          <small>It is yours alone. Whatever you undo is written down under your name.</small>
        </label>
        {problem !== undefined && (
          <p role="alert" className="problem">
            {problem}
          </p>
        )}
        <button type="submit" disabled={typed === '' || busy}>
          Continue
        </button>
      </form>
    </main>
  );
}
