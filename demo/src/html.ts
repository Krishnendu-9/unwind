/** Text that is already HTML. Anything else is escaped. */
class Html {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

type Value = string | number | Html | readonly Html[];

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Builds HTML from a template, and escapes every value in it. */
export function html(parts: TemplateStringsArray, ...values: readonly Value[]): Html {
  const texts = values.map((value) =>
    value instanceof Html
      ? value.text
      : typeof value === 'object'
        ? value.map(({ text }) => text).join('')
        : String(value).replace(/[&<>"']/g, (letter) => ENTITIES[letter] ?? ''),
  );
  return new Html(parts.map((part, n) => part + (texts[n] ?? '')).join(''));
}

export type { Html };
