// SPDX-License-Identifier: AGPL-3.0-only
import type { QualityFigures } from './quality.service.js';

/** The figures an alert can be about. The same four the panel grades. */
export type AlertFigure =
  'startupMs' | 'rebufferRatio' | 'startFailureRate' | 'playbackFailureRate';

export interface PoorFigure {
  figure: AlertFigure;
  label: string;
  /** What was measured. Milliseconds for the time to start, otherwise a share from 0 to 1. */
  value: number;
  /** The mark it went above, in the same unit. */
  threshold: number;
}

/**
 * The marks above which a figure is poor. They are the "Poor above" column of
 * the playback quality page, and the panel grades by the same numbers.
 */
export const POOR_ABOVE: Record<AlertFigure, { label: string; mark: number }> = {
  startupMs: { label: 'Time to start', mark: 4000 },
  rebufferRatio: { label: 'Waiting', mark: 0.02 },
  startFailureRate: { label: 'Failed to start', mark: 0.03 },
  playbackFailureRate: { label: 'Broke while playing', mark: 0.03 },
};

/** The stretch of time an alert looks at, in minutes. */
export const ALERT_WINDOW_MINUTES = 60;
/**
 * Playbacks the window needs before anything is called poor. An hour with a
 * handful of playbacks says nothing about the service.
 */
export const ALERT_MIN_ATTEMPTS = 20;
/** Failures a share needs, so that one failed playback of twenty is not an outage. */
export const ALERT_MIN_FAILURES = 2;

/** Which figures are poor in one set of figures. Empty when there are too few playbacks. */
export function poorFigures(figures: QualityFigures): PoorFigure[] {
  if (figures.attempts < ALERT_MIN_ATTEMPTS) {
    return [];
  }
  const poor: PoorFigure[] = [];
  const add = (figure: AlertFigure, value: number) =>
    poor.push({
      figure,
      label: POOR_ABOVE[figure].label,
      value,
      threshold: POOR_ABOVE[figure].mark,
    });

  if (figures.startupP50Ms !== null && figures.startupP50Ms > POOR_ABOVE.startupMs.mark) {
    add('startupMs', figures.startupP50Ms);
  }
  if (figures.rebufferRatio > POOR_ABOVE.rebufferRatio.mark) {
    add('rebufferRatio', figures.rebufferRatio);
  }
  const startFailureRate = figures.startFailures / figures.attempts;
  if (
    figures.startFailures >= ALERT_MIN_FAILURES &&
    startFailureRate > POOR_ABOVE.startFailureRate.mark
  ) {
    add('startFailureRate', startFailureRate);
  }
  const playbackFailureRate = figures.started > 0 ? figures.playbackFailures / figures.started : 0;
  if (
    figures.playbackFailures >= ALERT_MIN_FAILURES &&
    playbackFailureRate > POOR_ABOVE.playbackFailureRate.mark
  ) {
    add('playbackFailureRate', playbackFailureRate);
  }
  return poor;
}

/** What changed since the last look: figures that turned poor, and ones that no longer are. */
export function changes(
  before: readonly AlertFigure[],
  now: readonly PoorFigure[],
): { degraded: PoorFigure[]; recovered: AlertFigure[] } {
  const was = new Set(before);
  const is = new Set(now.map((poor) => poor.figure));
  return {
    degraded: now.filter((poor) => !was.has(poor.figure)),
    recovered: before.filter((figure) => !is.has(figure)),
  };
}
