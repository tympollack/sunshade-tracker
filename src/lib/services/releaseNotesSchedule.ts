import type { ReleaseNotesConfig } from '@/types/release-notes';

export interface SprintScheduleEntry {
  id: string;
  name?: string;
  status?: string | null;
  started_at?: string | null;
  ends_at?: string | null;
  completed_at?: string | null;
}

export interface ReleaseScheduleEvaluation {
  due: boolean;
  reason?: string;
  periodKey?: string;
  windowStart?: string;
  windowEnd?: string;
}

const WEEKDAY_MAP: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

function parseUtcTime(raw?: string): { hour: number; minute: number } {
  const [hStr, mStr] = String(raw || '17:00').split(':');
  const hour = Math.max(0, Math.min(23, Number.parseInt(hStr || '17', 10) || 0));
  const minute = Math.max(0, Math.min(59, Number.parseInt(mStr || '0', 10) || 0));
  return { hour, minute };
}

function toUtcDateKey(date: Date): string {
  return date.toISOString().split('T')[0];
}

function isSprintCompleted(sprint: SprintScheduleEntry): boolean {
  const status = String(sprint.status || '').trim().toLowerCase();
  if (sprint.completed_at) return true;
  return ['completed', 'complete', 'closed', 'done'].includes(status);
}

/**
 * Pure schedule evaluator for automated release notes digests.
 * Enforces configured `daily`, `weekly` (UTC weekday + time), and `sprint_close`
 * windows along with `last_dispatched_period` idempotency.
 */
export function evaluateReleaseScheduleDue(
  config: ReleaseNotesConfig,
  now: Date = new Date(),
  completedSprints: SprintScheduleEntry[] = [],
  force: boolean = false
): ReleaseScheduleEvaluation {
  if (!config?.enabled && !force) {
    return { due: false, reason: 'disabled' };
  }

  const { hour, minute } = parseUtcTime(config.utc_time);
  const nowMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const targetMinutes = hour * 60 + minute;

  if (config.cadence === 'daily') {
    const periodKey = `daily:${toUtcDateKey(now)}`;
    const windowStart = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const windowEnd = now.toISOString();

    if (!force && nowMinutes < targetMinutes) {
      return { due: false, reason: 'before_scheduled_time', periodKey, windowStart, windowEnd };
    }
    if (!force && config.last_dispatched_period === periodKey) {
      return { due: false, reason: 'already_dispatched', periodKey, windowStart, windowEnd };
    }
    return { due: true, periodKey, windowStart, windowEnd };
  }

  if (config.cadence === 'sprint_close') {
    const closed = (completedSprints || [])
      .filter((s) => s?.id && isSprintCompleted(s))
      .map((s) => {
        const endIso = s.completed_at || s.ends_at || '';
        const endMs = endIso ? new Date(endIso).getTime() : NaN;
        return { sprint: s, endIso, endMs };
      })
      .filter((entry) => !Number.isNaN(entry.endMs) && entry.endMs <= now.getTime())
      .sort((a, b) => b.endMs - a.endMs);

    if (closed.length === 0) {
      if (force) {
        return {
          due: true,
          periodKey: `sprint_forced:${toUtcDateKey(now)}`,
          windowStart: new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString(),
          windowEnd: now.toISOString(),
        };
      }
      return { due: false, reason: 'no_completed_sprint' };
    }

    const latest = closed[0];
    const periodKey = `sprint:${latest.sprint.id}`;
    const windowEnd = new Date(latest.endMs).toISOString();
    const startMs = latest.sprint.started_at
      ? new Date(latest.sprint.started_at).getTime()
      : latest.endMs - 14 * 24 * 60 * 60 * 1000;
    const windowStart = new Date(
      Number.isNaN(startMs) ? latest.endMs - 14 * 24 * 60 * 60 * 1000 : startMs
    ).toISOString();

    if (!force && config.last_dispatched_period === periodKey) {
      return { due: false, reason: 'already_dispatched', periodKey, windowStart, windowEnd };
    }
    return { due: true, periodKey, windowStart, windowEnd };
  }

  // Default: weekly
  // Because the automated cron runs once daily at 17:00 UTC, calculate the latest
  // due weekly occurrence so evening times (after 17:00 UTC) dispatch on the next
  // daily tick within a 24-hour catch-up window.
  const targetDay = WEEKDAY_MAP[String(config.weekday || 'Friday').trim().toLowerCase()] ?? 5;
  const candidateToday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0, 0)
  );
  const daysSinceTarget = (now.getUTCDay() - targetDay + 7) % 7;
  const latestOccurrence = new Date(candidateToday.getTime());
  latestOccurrence.setUTCDate(latestOccurrence.getUTCDate() - daysSinceTarget);

  const isBeforeTodaysScheduledTime =
    daysSinceTarget === 0 && latestOccurrence.getTime() > now.getTime();
  if (isBeforeTodaysScheduledTime) {
    latestOccurrence.setUTCDate(latestOccurrence.getUTCDate() - 7);
  }

  if (force) {
    // On-demand forced weekly digests always harvest the rolling 7 days ending at `now`
    // and use a distinct periodKey so they never suppress the scheduled occurrence.
    return {
      due: true,
      periodKey: `weekly_forced:${toUtcDateKey(now)}`,
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
      windowEnd: now.toISOString(),
    };
  }

  const periodKey = `weekly:${toUtcDateKey(latestOccurrence)}`;
  let windowStartDate = new Date(latestOccurrence.getTime() - 7 * 24 * 60 * 60 * 1000);
  if (config.last_dispatched_window_end) {
    const prevEndMs = new Date(config.last_dispatched_window_end).getTime();
    if (!Number.isNaN(prevEndMs) && prevEndMs < latestOccurrence.getTime()) {
      windowStartDate = new Date(prevEndMs);
    }
  }
  const windowStart = windowStartDate.toISOString();
  const windowEnd = latestOccurrence.toISOString();

  if (isBeforeTodaysScheduledTime) {
    return { due: false, reason: 'before_scheduled_time', periodKey, windowStart, windowEnd };
  }

  const elapsedMs = now.getTime() - latestOccurrence.getTime();
  const CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;
  if (elapsedMs > CATCH_UP_WINDOW_MS) {
    return { due: false, reason: 'not_scheduled_weekday', periodKey, windowStart, windowEnd };
  }
  if (config.last_dispatched_period === periodKey) {
    return { due: false, reason: 'already_dispatched', periodKey, windowStart, windowEnd };
  }
  return { due: true, periodKey, windowStart, windowEnd };
}
