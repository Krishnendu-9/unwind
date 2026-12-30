/** Every value in the app's tables, by `cell(table, id, column)`. */
export type State = ReadonlyMap<string, string>;

/** Something a tool asked a person about: one value, or a whole row if there is no column. */
export interface Question {
  table: string;
  /** The values of the primary key, with a slash between them. */
  id: string;
  column?: string;
}

export interface Judgement {
  /** Values that are wrong although nobody was asked about them. */
  hidden: string[];
  /** Values that are wrong, and that a person was asked about. */
  asked: string[];
  questions: number;
  /** Questions about values that are right anyway. */
  unneeded: number;
}

export function cell(table: string, id: string, column: string): string {
  return `${table} ${id} ${column}`;
}

/** Compares the data after an undo with the data from the world without the mistake. */
export function judge(undone: State, ideal: State, questions: readonly Question[]): Judgement {
  const wrong = [...new Set([...undone.keys(), ...ideal.keys()])]
    .filter((key) => undone.get(key) !== ideal.get(key))
    .sort();
  const covers = ({ table, id, column }: Question, key: string): boolean =>
    column === undefined ? key.startsWith(`${table} ${id} `) : key === cell(table, id, column);
  const isAsked = (key: string): boolean => questions.some((question) => covers(question, key));
  return {
    hidden: wrong.filter((key) => !isAsked(key)),
    asked: wrong.filter(isAsked),
    questions: questions.length,
    unneeded: questions.filter((question) => !wrong.some((key) => covers(question, key))).length,
  };
}
