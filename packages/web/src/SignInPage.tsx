import { useState } from 'react';
import { messageOf, signIn, type Session } from './api.js';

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
    <main className="narrow">
      <h1>Unwind</h1>
      <p>Undo one mistake and keep everything that was done after it.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (typed !== '' && !busy) {
            void enter();
          }
        }}
      >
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
