import { describe, expect, it } from 'vitest';
import { Counter, Histogram } from './metrics.js';

// The format: https://prometheus.io/docs/instrumenting/exposition_formats/

describe('Counter', () => {
  it('counts each combination of labels, and lets no label start another line', () => {
    const counter = new Counter<{ who: string }>('visits_total', 'Visits');
    counter.add({ who: 'a' });
    counter.add({ who: 'a' });
    counter.add({ who: 'b"\n\\' });
    expect(counter.read()).toEqual([
      '# HELP visits_total Visits',
      '# TYPE visits_total counter',
      'visits_total{who="a"} 2',
      'visits_total{who="b\\"\\n\\\\"} 1',
    ]);
  });
});

describe('Histogram', () => {
  it('counts a value in its bucket and in every larger one', () => {
    const histogram = new Histogram<{ route: string }>('seconds', 'Time', [0.1, 1]);
    for (const value of [0.1, 0.5, 5]) {
      histogram.add({ route: '/' }, value);
    }
    expect(histogram.read()).toEqual([
      '# HELP seconds Time',
      '# TYPE seconds histogram',
      'seconds_bucket{route="/",le="0.1"} 1',
      'seconds_bucket{route="/",le="1"} 2',
      'seconds_bucket{route="/",le="+Inf"} 3',
      'seconds_sum{route="/"} 5.6',
      'seconds_count{route="/"} 3',
    ]);
  });
});
