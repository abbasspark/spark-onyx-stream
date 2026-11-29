// SPDX-License-Identifier: AGPL-3.0-only
//
// End-to-end test of the playback alerts: figures of the last hour turn poor,
// webhooks are told once, and again when they are fine.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlaybackAlertService } from '../src/quality/playback-alert.service.js';
import { QualityRecorderModule } from '../src/quality/quality.module.js';
import { WebhooksModule } from '../src/webhooks/webhooks.module.js';
import { createTestApp, TEST_DATABASE_URL, type TestApp } from './support/test-app.js';

describe.skipIf(!TEST_DATABASE_URL)('Playback alerts (e2e)', () => {
  let testApp: TestApp;
  let alerts: PlaybackAlertService;

  beforeAll(async () => {
    testApp = await createTestApp([WebhooksModule, QualityRecorderModule]);
    alerts = testApp.app.get(PlaybackAlertService);
  });

  afterAll(async () => {
    await testApp.close();
  });

  beforeEach(async () => {
    await testApp.resetDatabase();
    await testApp.prisma.webhook.create({
      data: {
        name: 'Alerts',
        url: 'https://hooks.example.com/alerts',
        secret: 'not-used',
        events: ['playback.degraded', 'playback.recovered'],
      },
    });
  });

  /** Reported playbacks of the last hour: some that start and play, some that fail to start. */
  async function playbacks(good: number, failedToStart: number) {
    const now = new Date();
    const base = { kind: 'VIDEO' as const, startedAt: now, reportedAt: now, ended: true };
    await testApp.prisma.playbackSession.createMany({
      data: [
        ...Array.from({ length: good }, () => ({ ...base, startupMs: 900, playedSeconds: 600 })),
        ...Array.from({ length: failedToStart }, () => ({ ...base, errorCode: 'network' })),
      ],
    });
  }

  const sent = async () =>
    (await testApp.prisma.webhookDelivery.findMany({ orderBy: { createdAt: 'asc' } })).map(
      (delivery) => ({
        event: delivery.event,
        data: delivery.data as { figure: { figure: string; value?: number } },
      }),
    );

  it('tells webhooks once when a figure turns poor, and again when it recovers', async () => {
    await playbacks(40, 10);
    await alerts.check();
    const first = await sent();
    expect(first.map((entry) => entry.event)).toEqual(['playback.degraded']);
    expect(first[0]?.data.figure).toMatchObject({ figure: 'startFailureRate' });
    expect(first[0]?.data.figure.value).toBeCloseTo(0.2);

    // Still poor at the next look: nothing more is said.
    await alerts.check();
    expect(await sent()).toHaveLength(1);

    // Many good playbacks later the share is below the mark.
    await playbacks(500, 0);
    await alerts.check();
    const all = await sent();
    expect(all.map((entry) => entry.event)).toEqual(['playback.degraded', 'playback.recovered']);
    expect(all[1]?.data.figure).toMatchObject({ figure: 'startFailureRate' });
  });

  it('says nothing about an hour with few playbacks', async () => {
    await playbacks(5, 5);
    await alerts.check();
    expect(await sent()).toEqual([]);
  });

  it('looks only at the last hour', async () => {
    const old = new Date(Date.now() - 3 * 3_600_000);
    await testApp.prisma.playbackSession.createMany({
      data: Array.from({ length: 30 }, () => ({
        kind: 'VIDEO' as const,
        startedAt: old,
        reportedAt: old,
        errorCode: 'network',
      })),
    });
    await alerts.check();
    expect(await sent()).toEqual([]);
  });
});
