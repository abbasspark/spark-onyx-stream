// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { changes, poorFigures } from './playback-alert-rules.js';
import { toFigures } from './quality.service.js';

/** Figures for a set of playbacks that went well, with some changed. */
function figures(over: Partial<ReturnType<typeof toFigures>> = {}) {
  return {
    ...toFigures(undefined),
    attempts: 100,
    started: 100,
    startupP50Ms: 1200,
    rebufferRatio: 0.002,
    ...over,
  };
}

describe('poor figures', () => {
  it('finds nothing in a healthy hour', () => {
    expect(poorFigures(figures())).toEqual([]);
  });

  it('says nothing with too few playbacks to judge', () => {
    expect(
      poorFigures(figures({ attempts: 19, started: 10, startFailures: 9, startupP50Ms: 9000 })),
    ).toEqual([]);
  });

  it('names each figure that is above its mark, and no other', () => {
    const poor = poorFigures(
      figures({ startupP50Ms: 4001, rebufferRatio: 0.021, startFailures: 4, playbackFailures: 4 }),
    );
    expect(poor.map((entry) => entry.figure)).toEqual([
      'startupMs',
      'rebufferRatio',
      'startFailureRate',
      'playbackFailureRate',
    ]);
    expect(poor[0]).toMatchObject({ label: 'Time to start', value: 4001, threshold: 4000 });
  });

  it('keeps a figure at its mark out', () => {
    expect(
      poorFigures(figures({ startupP50Ms: 4000, rebufferRatio: 0.02, startFailures: 3 })),
    ).toEqual([]);
  });

  it('does not take one failed playback for an outage', () => {
    // 1 of 20 is 5 %, over the mark, but a single failure.
    expect(poorFigures(figures({ attempts: 20, started: 19, startFailures: 1 }))).toEqual([]);
    expect(
      poorFigures(figures({ attempts: 20, started: 18, startFailures: 2 })).map((p) => p.figure),
    ).toEqual(['startFailureRate']);
  });
});

describe('what changed since the last look', () => {
  const poor = poorFigures(figures({ startupP50Ms: 5000, rebufferRatio: 0.05 }));

  it('reports a figure once, when it turns poor', () => {
    expect(changes([], poor).degraded.map((p) => p.figure)).toEqual(['startupMs', 'rebufferRatio']);
    expect(changes(['startupMs', 'rebufferRatio'], poor)).toEqual({ degraded: [], recovered: [] });
  });

  it('reports a figure that is fine again', () => {
    expect(changes(['startupMs', 'rebufferRatio'], [])).toEqual({
      degraded: [],
      recovered: ['startupMs', 'rebufferRatio'],
    });
  });
});
