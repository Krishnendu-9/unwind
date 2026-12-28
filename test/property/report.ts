import { STRATEGIES, type Strategy } from './strategies.js';
import type { Tally } from './tally.js';

const NAMES: Record<Strategy, string> = {
  unwind: 'Unwind',
  'row-conflict': 'Row conflict',
  naive: 'Naive',
};

const number = (n: number): string => n.toLocaleString('en-US');

function share(part: number, whole: number): string {
  return whole === 0 ? number(part) : `${number(part)} (${((100 * part) / whole).toFixed(1)}%)`;
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

function comparison(tally: Tally, outcome: 'same' | 'diverged'): string {
  const row = (
    title: string,
    show: (totals: ReturnType<Tally['totals']>) => string,
  ): readonly string[] => [
    title,
    ...STRATEGIES.map((strategy) => show(tally.totals(strategy, outcome))),
  ];
  return table(
    ['', ...STRATEGIES.map((strategy) => NAMES[strategy])],
    [
      row('Histories with a hidden error', (t) => share(t.withHidden, t.histories)),
      row('Histories put right without a question', (t) =>
        share(t.rightWithoutAsking, t.histories),
      ),
      row('Questions asked', (t) => number(t.questions)),
      row('Questions that were not needed', (t) => share(t.unneeded, t.questions)),
    ],
  );
}

/** Writes a run as the Markdown that goes into docs/results.md. */
export function report(tally: Tally, seed: number): string {
  const same = tally.totals('unwind', 'same');
  const diverged = tally.totals('unwind', 'diverged');
  const used = same.histories + diverged.histories;
  return `Random histories: ${number(tally.tried)}, from seed ${seed}. In ${number(tally.noMistake)} of them the
operation picked as the mistake was refused or changed nothing, so there was nothing to undo. That
leaves **${number(used)}**, of which ${number(tally.distinct)} are different from each other.

### Later actions had the same outcome: ${number(same.histories)} histories

${comparison(tally, 'same')}

### The mistake decided whether a later action succeeded: ${number(diverged.histories)} histories

${comparison(tally, 'diverged')}

### Unwind's warning about refused attempts

The made-up shop reports each refusal. The preview then warns if one involves the mistake's rows.

${table(
  ['', 'Same outcome', 'Different outcome'],
  [
    [
      'Warned, out of all histories',
      share(tally.warned.same.all, same.histories),
      share(tally.warned.diverged.all, diverged.histories),
    ],
    [
      'Warned, out of those with a hidden error',
      share(tally.warned.same.withHidden, same.withHidden),
      share(tally.warned.diverged.withHidden, diverged.withHidden),
    ],
  ],
)}

### By kind of mistake

${table(
  ['Mistake', 'Same outcome', 'Different outcome'],
  [...tally.byMistake]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, counts]) => [`\`${kind}\``, number(counts.same), number(counts.diverged)]),
)}
`;
}
