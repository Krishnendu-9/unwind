import { setImmediate as turn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { BusyError, Queue } from './queue.js';

describe('Queue', () => {
  /** Jobs that note when they start, and run until they are told to stop. */
  function start(queue: Queue): {
    started: string[];
    add: (name: string, caller?: string, signal?: AbortSignal) => Promise<string>;
    finish: (name: string) => Promise<void>;
  } {
    const started: string[] = [];
    const ends = new Map<string, () => void>();
    return {
      started,
      add: (name, caller = name, signal = new AbortController().signal) =>
        queue.run(caller, signal, async () => {
          started.push(name);
          await new Promise<void>((resolve) => ends.set(name, resolve));
          return name;
        }),
      finish: async (name) => {
        await turn();
        ends.get(name)?.();
        await turn();
      },
    };
  }

  it('runs a few at a time, the rest in turn, and refuses when too many wait', async () => {
    const { started, add, finish } = start(new Queue(2, 2));
    const jobs = ['a', 'b', 'c', 'd'].map((name) => add(name));
    await expect(add('e')).rejects.toThrow(BusyError);
    expect(started).toEqual(['a', 'b']);
    await finish('b');
    expect(started).toEqual(['a', 'b', 'c']);
    await finish('a');
    await finish('c');
    await finish('d');
    expect(await Promise.all(jobs)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('goes on after a job that failed', async () => {
    const queue = new Queue(1, 1);
    const { signal } = new AbortController();
    const failed = queue.run('a', signal, () => Promise.reject(new Error('no luck')));
    const next = queue.run('b', signal, () => Promise.resolve('fine'));
    await expect(failed).rejects.toThrow('no luck');
    expect(await next).toBe('fine');
    expect(await queue.run('c', signal, () => Promise.resolve('still fine'))).toBe('still fine');
  });

  it('lets someone else go before a caller who already has one running', async () => {
    const { started, add, finish } = start(new Queue(2, 10));
    const jobs = [add('a1', 'a'), add('a2', 'a'), add('a3', 'a'), add('a4', 'a'), add('b1', 'b')];
    await finish('a1');
    expect(started).toEqual(['a1', 'a2', 'b1']);
    // Nobody else is waiting now, so nothing has to stay empty.
    await finish('a2');
    await finish('b1');
    expect(started).toEqual(['a1', 'a2', 'b1', 'a3', 'a4']);
    await finish('a3');
    await finish('a4');
    await Promise.all(jobs);
  });

  it('does not start work for someone who has left', async () => {
    const { started, add, finish } = start(new Queue(1, 1));
    const first = add('a');
    const visitor = new AbortController();
    const left = add('b', 'b', visitor.signal);
    visitor.abort();
    await expect(left).rejects.toThrow('left');
    // The place in the queue is free again.
    const third = add('c');
    await finish('a');
    await finish('c');
    expect(await Promise.all([first, third])).toEqual(['a', 'c']);
    expect(started).toEqual(['a', 'c']);
    await expect(add('d', 'd', AbortSignal.abort())).rejects.toThrow('left');
  });
});
