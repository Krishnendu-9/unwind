import type { Answer, LineView, QuestionView, ResultView } from '@unwind/core';
import type { PreviewResponse } from '@unwind/server';
import { useEffect, useRef, useState } from 'react';
import { messageOf, UnknownOutcomeError, type Api } from './api.js';
import { Heading, Icon, Problem, Rows, Time } from './parts.js';
import { ResultPage } from './ResultPage.js';

type Answers = Readonly<Record<string, Answer>>;

interface PreviewProps {
  api: Api;
  id: number;
  mayUndo: boolean;
}

export function PreviewPage({ api, id, mayUndo }: PreviewProps): React.JSX.Element {
  const [preview, setPreview] = useState<PreviewResponse>();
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
          setAnswers(answersShown(view));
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

  async function undo(approved: PreviewResponse): Promise<void> {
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

  const { action, changes, kept, notes, warnings, alreadyUndone, request } = preview;
  const waiting = request?.own === true;
  const questions = preview.questions.filter(({ options }) => options.length > 1);
  const impossible = preview.questions.filter(({ options }) => options.length < 2);
  const open = questions.filter((question) => !answers[question.id]).length;
  const possible = changes.length > 0 || questions.length > 0;
  return (
    <>
      <div className="top">
        <div>
          <a className="back" href="#/">
            <Icon name="back" /> Back to what was done
          </a>
          <Heading>Undo: {action.label ?? 'no description'}</Heading>
          <p>
            Made by {action.actor ?? 'someone unknown'}, <Time at={action.at} />.
          </p>
        </div>
        {!alreadyUndone && (
          <div className="state">
            <span className="pill">
              <Icon name="shield" /> Nothing has been changed yet.
            </span>
            {mayUndo && questions.length > 0 && (
              <span className={open > 0 ? 'pill' : 'pill good'}>
                <Icon name={open > 0 ? 'question' : 'check'} />
                {questions.length - open} of {questions.length} answered
              </span>
            )}
          </div>
        )}
      </div>
      {outdated && (
        <Problem>
          Something changed after you opened the preview, so the undo did not happen. This is the
          new preview. Please decide again.
        </Problem>
      )}

      {request && <Request {...request} questions={preview.questions} />}

      <div className="columns">
        <div className="facts">
          {changes.length > 0 && (
            <section>
              <h2>
                <Icon name="undo" /> What the undo will do
              </h2>
              <Lines lines={changes} />
            </section>
          )}
          {(kept.length > 0 || notes.length > 0 || impossible.length > 0) && (
            <section>
              <h2 className="good">
                <Icon name="check" /> What stays as it is
              </h2>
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
          <section className="low">
            <h2>
              <Icon name="info" /> Good to know
            </h2>
            <Sentences lines={warnings} />
            <p>
              Unwind never silently overwrites later work. It can’t see actions that never happened
              because of the mistake, such as customers who left without ordering.
            </p>
          </section>
        </div>
        <div className="questions">
          {questions.length > 0 && (
            <section>
              <h2>
                <Icon name="question" />
                {!mayUndo
                  ? 'What someone has to decide'
                  : questions.length === 1
                    ? 'You decide'
                    : `You decide: ${questions.length} questions`}
              </h2>
              {questions.map((question, index) => (
                <Question
                  key={question.id}
                  number={questions.length > 1 ? index + 1 : undefined}
                  question={question}
                  answer={answers[question.id]}
                  mayAnswer={mayUndo && !waiting}
                  onAnswer={(answer) => {
                    setAnswers((given) => ({ ...given, [question.id]: answer }));
                  }}
                />
              ))}
            </section>
          )}
        </div>
      </div>

      {problem !== undefined && <Problem>{problem} Nothing was changed.</Problem>}
      {!mayUndo ? (
        <p className="bar">
          Your account may only look. Someone who may undo sees the same preview.
        </p>
      ) : waiting ? (
        <p className="bar">Nothing has been changed yet. Somebody else has to confirm this undo.</p>
      ) : possible ? (
        <div className="bar">
          <span>
            <strong id="open-questions" role="status">
              {open > 0
                ? `Answer ${open === 1 ? 'one more question' : `${open} more questions`} first.`
                : questions.length > 0 && 'Every question is answered.'}
            </strong>{' '}
            <small className="wide">Nothing has been changed yet.</small>
          </span>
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

/**
 * What the first person answered. Through the API, single rows can have an answer too. This page
 * doesn't show those, so they are left out, and then it counts as a different undo.
 */
function answersShown({ questions, request }: PreviewResponse): Answers {
  return Object.fromEntries(
    questions.flatMap(({ id }) => {
      const answer = request?.answers[id];
      return answer ? [[id, answer]] : [];
    }),
  );
}

/** A large undo that waits for somebody else. */
function Request({
  by,
  at,
  own,
  answers,
  questions,
}: NonNullable<PreviewResponse['request']> &
  Pick<PreviewResponse, 'questions'>): React.JSX.Element {
  const forRows = Object.keys(answers).some((id) => questions.every((one) => one.id !== id));
  return (
    <Problem>
      {own ? (
        <>
          You asked for this undo, <Time at={at} />. It changes many rows, so somebody else who may
          undo has to open this page and confirm it within a day.
        </>
      ) : (
        <>
          {by} asked for this undo, <Time at={at} />. It changes many rows, so somebody else has to
          confirm it. The answers below are the ones {by} gave. If you change one, it counts as a
          new request, and somebody else has to confirm that.
          {forRows && (
            <>
              {' '}
              {by} also answered for single rows, which this page can’t show. If you go on without
              them, that can be a new request too.
            </>
          )}
        </>
      )}
    </Problem>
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
  /** Undefined if it is the only one. */
  number: number | undefined;
  question: QuestionView;
  answer: Answer | undefined;
  mayAnswer: boolean;
  onAnswer: (answer: Answer) => void;
}

/** No answer is chosen in advance, so that every one of them is somebody's decision. */
function Question(props: QuestionProps): React.JSX.Element {
  const { number, question, answer, mayAnswer, onAnswer } = props;
  const { id, title, explanation, options } = question;
  return (
    <fieldset>
      <legend>
        {number !== undefined && <span className="tag">Question {number}</span>}
        {title}
      </legend>
      <p>{explanation}</p>
      <Rows {...question} undoneTitle="If put back" />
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
