import type { Answer, LineView, PreviewView, QuestionView, ResultView } from '@unwind/core';
import { useEffect, useRef, useState } from 'react';
import { messageOf, UnknownOutcomeError, type Api } from './api.js';
import { Heading, Problem, Rows, Time } from './parts.js';
import { ResultPage } from './ResultPage.js';

/** A question with this many rows or fewer shows them without being asked. */
const FEW = 5;

type Answers = Readonly<Record<string, Answer>>;

interface PreviewProps {
  api: Api;
  id: number;
  mayUndo: boolean;
}

export function PreviewPage({ api, id, mayUndo }: PreviewProps): React.JSX.Element {
  const [preview, setPreview] = useState<PreviewView>();
  const [answers, setAnswers] = useState<Answers>({});
  const [outdated, setOutdated] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [unknown, setUnknown] = useState(false);
  const [result, setResult] = useState<ResultView>();

  useEffect(() => {
    let current = true;
    api.preview(id).then(
      (view) => {
        if (current) {
          setPreview(view);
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
  }, [api, id]);

  async function undo(approved: PreviewView): Promise<void> {
    setBusy(true);
    setProblem(undefined);
    try {
      const { result: outcome, preview: next } = await api.apply(id, {
        fingerprint: approved.fingerprint,
        items: approved.questions.flatMap(({ itemIds }) => itemIds),
        answers,
      });
      if (next) {
        // The old answers were about the old preview.
        setPreview(next);
        setAnswers({});
        setOutdated(true);
        window.scrollTo(0, 0);
      } else {
        setResult(outcome);
        window.scrollTo(0, 0);
      }
    } catch (error) {
      if (error instanceof UnknownOutcomeError) {
        setUnknown(true);
        window.scrollTo(0, 0);
      } else {
        setProblem(messageOf(error));
      }
    }
    setBusy(false);
    setConfirming(false);
  }

  if (unknown) {
    return <UnknownOutcome />;
  }
  if (result) {
    return <ResultPage result={result} />;
  }
  if (!preview) {
    return problem === undefined ? (
      <p role="status">Working out what an undo would do…</p>
    ) : (
      <>
        <Heading>No preview</Heading>
        <Problem>{problem}</Problem>
        <a href="#/">Back to the list</a>
      </>
    );
  }

  const { action, changes, kept, notes, warnings, alreadyUndone } = preview;
  const questions = preview.questions.filter(({ options }) => options.length > 1);
  const impossible = preview.questions.filter(({ options }) => options.length < 2);
  const open = questions.filter((question) => !answers[question.id]).length;
  const possible = changes.length > 0 || questions.length > 0;
  return (
    <>
      <a href="#/">← All actions</a>
      <Heading>Undo: {action.label ?? 'no description'}</Heading>
      <p>
        Made by {action.actor ?? 'someone unknown'}, <Time at={action.at} />.{' '}
        {!alreadyUndone && <strong>Nothing has been changed yet.</strong>}
      </p>
      {outdated && (
        <Problem>
          Something changed after you opened the preview, so the undo did not happen. This is the
          new preview. Please decide again.
        </Problem>
      )}

      {changes.length > 0 && (
        <section>
          <h2>What the undo will do</h2>
          <Lines lines={changes} />
        </section>
      )}
      {(kept.length > 0 || notes.length > 0 || impossible.length > 0) && (
        <section>
          <h2>What stays as it is</h2>
          <Lines lines={kept} />
          {impossible.length > 0 && (
            <ul className="lines">
              {impossible.map((question) => (
                <li key={question.id}>
                  {question.title}
                  <p>{question.explanation}</p>
                  <Rows {...question} undoneTitle="Before" />
                </li>
              ))}
            </ul>
          )}
          <Sentences lines={notes} />
        </section>
      )}
      {warnings.length > 0 && (
        <section>
          <h2>Good to know</h2>
          <Sentences lines={warnings} />
        </section>
      )}
      {questions.length > 0 && (
        <section>
          <h2>
            {!mayUndo
              ? 'What someone has to decide'
              : questions.length === 1
                ? 'You decide'
                : `You decide: ${questions.length} questions`}
          </h2>
          {questions.map((question) => (
            <Question
              key={question.id}
              question={question}
              answer={answers[question.id]}
              mayAnswer={mayUndo}
              onAnswer={(answer) => {
                setAnswers((given) => ({ ...given, [question.id]: answer }));
              }}
            />
          ))}
        </section>
      )}

      {problem !== undefined && <Problem>{problem} Nothing was changed.</Problem>}
      {!mayUndo ? (
        <p>Your account may only look. Someone who may undo sees the same preview.</p>
      ) : possible ? (
        <div className="decide">
          <button
            type="button"
            disabled={open > 0}
            aria-describedby="open-questions"
            onClick={() => {
              setConfirming(true);
            }}
          >
            Undo this…
          </button>
          <span id="open-questions" role="status">
            {open > 0 &&
              `Answer ${open === 1 ? 'one more question' : `${open} more questions`} first.`}
          </span>
        </div>
      ) : (
        !alreadyUndone && <p>There is nothing to undo.</p>
      )}
      {confirming && (
        <Confirm
          changes={changes}
          questions={questions}
          answers={answers}
          busy={busy}
          onYes={() => {
            void undo(preview);
          }}
          onNo={() => {
            setConfirming(false);
          }}
        />
      )}
    </>
  );
}

function Lines({ lines }: { lines: readonly LineView[] }): React.JSX.Element | null {
  return lines.length === 0 ? null : (
    <ul className="lines">
      {lines.map(({ text, at, total, rows }) => (
        <li key={text}>
          {text}
          {at !== null && (
            <>
              {' '}
              (<Time at={at} />)
            </>
          )}
          {rows.length > 0 && <Rows rows={rows} total={total} undoneTitle="After the undo" />}
        </li>
      ))}
    </ul>
  );
}

function Sentences({ lines }: { lines: readonly string[] }): React.JSX.Element | null {
  return lines.length === 0 ? null : (
    <ul className="lines">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

interface QuestionProps {
  question: QuestionView;
  answer: Answer | undefined;
  mayAnswer: boolean;
  onAnswer: (answer: Answer) => void;
}

/** No answer is chosen in advance, so that every one of them is somebody's decision. */
function Question({ question, answer, mayAnswer, onAnswer }: QuestionProps): React.JSX.Element {
  const { id, title, explanation, options, total } = question;
  return (
    <fieldset>
      <legend>{title}</legend>
      <p>{explanation}</p>
      <Rows {...question} undoneTitle="If put back" open={total <= FEW} />
      {(mayAnswer ? options : []).map(({ value, label }) => (
        <label key={value} className="choice">
          <input
            type="radio"
            name={id}
            checked={answer === value}
            onChange={() => {
              onAnswer(value);
            }}
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

interface ConfirmProps {
  changes: readonly LineView[];
  questions: readonly QuestionView[];
  answers: Answers;
  busy: boolean;
  onYes: () => void;
  onNo: () => void;
}

function Confirm(props: ConfirmProps): React.JSX.Element {
  const { changes, questions, answers, busy, onYes, onNo } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="confirm-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) {
          onNo();
        }
      }}
    >
      <h2 id="confirm-title">Undo this now?</h2>
      <ul className="lines">
        {changes.map(({ text }) => (
          <li key={text}>{text}</li>
        ))}
        {questions.map(({ id, title, options }) => (
          <li key={id}>
            {title}
            <br />
            <strong>{options.find(({ value }) => value === answers[id])?.label}</strong>
          </li>
        ))}
      </ul>
      <p>Either all of this happens or none of it. You can undo the undo later.</p>
      <div className="decide">
        <button type="button" disabled={busy} onClick={onYes}>
          {busy ? 'Undoing…' : 'Yes, undo it now'}
        </button>
        <button type="button" className="quiet" disabled={busy} onClick={onNo}>
          Go back
        </button>
      </div>
    </dialog>
  );
}

function UnknownOutcome(): React.JSX.Element {
  return (
    <>
      <Heading>We don’t know whether the undo happened</Heading>
      <Problem>
        The connection was lost before the answer came. Either everything was undone or nothing was.
        Look for the undo at the top of the list. If it isn’t there, you can safely try again.
      </Problem>
      <a className="button" href="#/">
        See the list
      </a>
    </>
  );
}
