import { useState } from 'react';
import type { Session } from './api.js';

interface Props {
  refused: boolean;
  onSignIn: (session: Session) => void;
}

export function SignInPage({ refused, onSignIn }: Props): React.JSX.Element {
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const ready = name.trim() !== '' && token.trim() !== '';
  return (
    <main className="narrow">
      <h1>Unwind</h1>
      <p>Undo one mistake and keep everything that was done after it.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) {
            onSignIn({ name: name.trim(), token: token.trim() });
          }
        }}
      >
        <label>
          Your name
          <input
            value={name}
            maxLength={100}
            autoComplete="name"
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          <small>It is written down next to everything you undo.</small>
        </label>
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
          <small>Whoever started Unwind has it.</small>
        </label>
        {refused && (
          <p role="alert" className="problem">
            This access token is not right.
          </p>
        )}
        <button type="submit" disabled={!ready}>
          Continue
        </button>
      </form>
    </main>
  );
}
