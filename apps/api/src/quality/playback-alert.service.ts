// SPDX-License-Identifier: AGPL-3.0-only
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@onyx/database';
import type { Redis } from 'ioredis';
import { AppConfig } from '../config/app-config.js';
import { REDIS_CLIENT } from '../redis/redis.module.js';
import { WebhookDeliveryService } from '../webhooks/webhook-delivery.service.js';
import {
  ALERT_WINDOW_MINUTES,
  type AlertFigure,
  changes,
  poorFigures,
  POOR_ABOVE,
} from './playback-alert-rules.js';
import { FIGURES, type FigureRow, toFigures } from './quality.service.js';

/** How often the figures are looked at. */
const CHECK_EVERY_SECONDS = 5 * 60;
const CHECK_KEY = 'onyx:quality:alert:checked';
const STATE_KEY = 'onyx:quality:alert:poor';

/**
 * Watches how playbacks went in the last hour and tells webhooks when a
 * figure turns poor, and when it is fine again. Each change is told once: a
 * figure that stays poor does not repeat itself. Run by the scheduler.
 */
@Injectable()
export class PlaybackAlertService {
  private readonly logger = new Logger(PlaybackAlertService.name);

  constructor(
    @Inject(PrismaClient) private readonly prisma: PrismaClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(AppConfig) private readonly config: AppConfig,
    @Inject(WebhookDeliveryService) private readonly webhooks: WebhookDeliveryService,
  ) {}

  /** Looks at the figures when it is time to. Never fails. */
  async checkIfDue(now = new Date()): Promise<void> {
    if (!this.config.playbackReports) {
      return;
    }
    try {
      const due = await this.redis.set(CHECK_KEY, '1', 'EX', CHECK_EVERY_SECONDS - 5, 'NX');
      if (due !== 'OK') {
        return;
      }
      await this.check(now);
    } catch (error) {
      this.logger.warn(`Could not check playback figures: ${String(error)}`);
    }
  }

  async check(now = new Date()): Promise<void> {
    const since = new Date(now.getTime() - ALERT_WINDOW_MINUTES * 60_000);
    const rows = await this.prisma.$queryRaw<FigureRow[]>`
      SELECT ${FIGURES}
      FROM playback_sessions s
      WHERE s."reportedAt" IS NOT NULL AND s."startedAt" >= ${since}`;
    const figures = toFigures(rows[0]);
    const poor = poorFigures(figures);
    const before = parseState(await this.redis.get(STATE_KEY));
    const { degraded, recovered } = changes(before, poor);

    await this.redis.set(STATE_KEY, JSON.stringify(poor.map((entry) => entry.figure)));
    const window = { minutes: ALERT_WINDOW_MINUTES, attempts: figures.attempts };
    for (const entry of degraded) {
      await this.webhooks.emit('playback.degraded', { figure: entry, window });
    }
    for (const figure of recovered) {
      await this.webhooks.emit('playback.recovered', {
        figure: { figure, label: POOR_ABOVE[figure].label, threshold: POOR_ABOVE[figure].mark },
        window,
      });
    }
  }
}

function parseState(text: string | null): AlertFigure[] {
  try {
    const value: unknown = JSON.parse(text ?? '[]');
    return Array.isArray(value)
      ? value.filter(
          (entry): entry is AlertFigure => typeof entry === 'string' && entry in POOR_ABOVE,
        )
      : [];
  } catch {
    return [];
  }
}
