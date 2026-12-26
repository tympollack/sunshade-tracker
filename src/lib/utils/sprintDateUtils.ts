import { SprintCadencePreset, SprintDefinition } from '@/types/tracker';
import { getSprintDateRangeValues } from '@/lib/sprint-utils';
import {
  formatISODate,
  getQuarterRange,
  normalizeDateString,
  parseISODate,
} from '@/lib/utils/dateRanges';

export type { SprintCadencePreset };

export const SPRINT_CADENCE_OPTIONS: Array<{
  value: SprintCadencePreset;
  label: string;
  shortLabel: string;
}> = [
  { value: '1_week', label: '1 Week', shortLabel: '1W' },
  { value: '2_weeks', label: '2 Weeks', shortLabel: '2W' },
  { value: 'month', label: 'Month', shortLabel: 'Month' },
  { value: 'quarter', label: 'Quarter', shortLabel: 'Quarter' },
  { value: 'custom', label: 'Custom', shortLabel: 'Custom' },
];

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDateOnly(val: string | null | undefined): val is string {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim().slice(0, 10);
  if (!ISO_DATE_ONLY_RE.test(trimmed)) return false;
  const [y, m, d] = trimmed.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Adds a signed integer number of calendar days to a YYYY-MM-DD string in UTC.
 */
export function addDaysISO(dateStr: string, days: number): string {
  const base = parseISODate(dateStr);
  base.setUTCDate(base.getUTCDate() + days);
  return formatISODate(base);
}

/**
 * Adds `months` calendar months (clamping to end-of-month when needed) and subtracts 1 day
 * to produce an inclusive period end date.
 */
function addMonthsMinusOneDayISO(dateStr: string, months: number): string {
  const base = parseISODate(dateStr);
  const startYear = base.getUTCFullYear();
  const startMonth = base.getUTCMonth();
  const startDay = base.getUTCDate();

  // Quarter-aligned starts (Jan 1, Apr 1, Jul 1, Oct 1) or month starts (day === 1)
  // naturally resolve to the exact calendar month/quarter end via day=0 of target month.
  const targetTotalMonths = startMonth + months;
  const targetYear = startYear + Math.floor(targetTotalMonths / 12);
  const targetMonth = ((targetTotalMonths % 12) + 12) % 12;

  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(startDay, daysInTargetMonth);
  const targetDate = new Date(Date.UTC(targetYear, targetMonth, clampedDay));
  targetDate.setUTCDate(targetDate.getUTCDate() - 1);
  return formatISODate(targetDate);
}

/**
 * Calculates sprint end_date (YYYY-MM-DD) from a start_date and cadence preset.
 * - '1_week': start_date + 6 days (inclusive 7-day sprint)
 * - '2_weeks': start_date + 13 days (inclusive 14-day sprint)
 * - 'month': calendar month end when starting on the 1st, or +1 month - 1 day
 * - 'quarter': exact calendar quarter end when aligned to quarter start, or +3 months - 1 day
 * - 'custom': returns '' (caller retains manual end_date)
 */
export function calculateSprintEndDate(
  startDate: string | null | undefined,
  cadence: SprintCadencePreset
): string {
  if (!isValidIsoDateOnly(startDate) || cadence === 'custom') {
    return '';
  }

  const normalized = startDate.trim().slice(0, 10);

  switch (cadence) {
    case '1_week':
      return addDaysISO(normalized, 6);
    case '2_weeks':
      return addDaysISO(normalized, 13);
    case 'month':
      return addMonthsMinusOneDayISO(normalized, 1);
    case 'quarter': {
      const base = parseISODate(normalized);
      const isQuarterStart = base.getUTCDate() === 1 && base.getUTCMonth() % 3 === 0;
      if (isQuarterStart) {
        return getQuarterRange(normalized, 0).endDate;
      }
      return addMonthsMinusOneDayISO(normalized, 3);
    }
    default:
      return '';
  }
}

/**
 * Finds the latest sprint sorted by end_date DESC (falling back to start_date DESC)
 * and returns latestSprint.end_date + 1 day, or today (or start of current quarter
 * when cadence === 'quarter' and no dated sprints exist).
 */
export function getDefaultSprintStartDate(
  sprints: SprintDefinition[] = [],
  cadence: SprintCadencePreset = '2_weeks',
  today: Date | string = new Date()
): string {
  const datedSprints = sprints
    .map((s) => {
      const { startDate, endDate } = getSprintDateRangeValues(s);
      const normEnd = endDate ? String(endDate).slice(0, 10) : null;
      const normStart = startDate ? String(startDate).slice(0, 10) : null;
      return {
        sprint: s,
        endDate: isValidIsoDateOnly(normEnd) ? normEnd : null,
        startDate: isValidIsoDateOnly(normStart) ? normStart : null,
      };
    })
    .filter((entry) => entry.endDate !== null);

  if (datedSprints.length > 0) {
    datedSprints.sort((a, b) => b.endDate!.localeCompare(a.endDate!));
    return addDaysISO(datedSprints[0].endDate!, 1);
  }

  const todayIso = normalizeDateString(today);
  if (cadence === 'quarter') {
    return getQuarterRange(todayIso, 0).startDate;
  }
  return todayIso;
}

/**
 * Computes a sequential sprint name suggestion from existing sprints
 * (e.g. "Sprint 2027-Q1" -> "Sprint 2027-Q2", "Sprint 2026-Q4" -> "Sprint 2027-Q1",
 * "S1" -> "S2"), guaranteeing no collision with existing sprint names.
 */
export function suggestNextSprintName(
  sprints: SprintDefinition[] = [],
  startDate?: string | null
): string {
  const existingNames = new Set(
    sprints
      .map((s) => (typeof s?.name === 'string' ? s.name.trim().toLowerCase() : ''))
      .filter(Boolean)
  );

  // Pick the latest sprint by end_date DESC, then start_date DESC, then last element
  let referenceName = '';
  if (sprints.length > 0) {
    const sorted = [...sprints].sort((a, b) => {
      const da = getSprintDateRangeValues(a);
      const db = getSprintDateRangeValues(b);
      const endA = da.endDate ? String(da.endDate).slice(0, 10) : '';
      const endB = db.endDate ? String(db.endDate).slice(0, 10) : '';
      if (endA !== endB) return endB.localeCompare(endA);
      const startA = da.startDate ? String(da.startDate).slice(0, 10) : '';
      const startB = db.startDate ? String(db.startDate).slice(0, 10) : '';
      if (startA !== startB) return startB.localeCompare(startA);
      return 0;
    });
    referenceName = sorted[0]?.name?.trim() || sprints[sprints.length - 1]?.name?.trim() || '';
  }

  const incrementOnce = (name: string): string | null => {
    // 1. Quarter format: e.g. "Sprint 2027-Q1", "2026 Q4", "FY2026-Q4"
    const quarterMatch = name.match(/^(.*?)(20\d{2})([-_\s]*)Q([1-4])(\b.*)$/i);
    if (quarterMatch) {
      const [, prefix, yearStr, sep, qStr, suffix] = quarterMatch;
      let year = parseInt(yearStr, 10);
      let q = parseInt(qStr, 10) + 1;
      if (q > 4) {
        q = 1;
        year += 1;
      }
      return `${prefix}${year}${sep}Q${q}${suffix}`;
    }

    // 2. Trailing / embedded numeric token: e.g. "S1" -> "S2", "Sprint 10" -> "Sprint 11", "Sprint 01" -> "Sprint 02"
    const numMatch = name.match(/^(.*?)(\d+)([^\d]*)$/);
    if (numMatch) {
      const [, prefix, digits, suffix] = numMatch;
      const nextNum = parseInt(digits, 10) + 1;
      const padded =
        digits.length > 1 && digits.startsWith('0')
          ? String(nextNum).padStart(digits.length, '0')
          : String(nextNum);
      return `${prefix}${padded}${suffix}`;
    }

    return null;
  };

  let candidate: string;
  if (referenceName) {
    candidate = incrementOnce(referenceName) || `${referenceName} 2`;
  } else if (isValidIsoDateOnly(startDate)) {
    const parsed = parseISODate(startDate);
    const q = Math.floor(parsed.getUTCMonth() / 3) + 1;
    candidate = `Sprint ${parsed.getUTCFullYear()}-Q${q}`;
  } else {
    candidate = 'Sprint 1';
  }

  let guard = 0;
  while (existingNames.has(candidate.toLowerCase()) && guard < 100) {
    candidate = incrementOnce(candidate) || `${candidate} (${guard + 2})`;
    guard += 1;
  }

  return candidate;
}

/**
 * Resolves the configured default sprint cadence from project settings without hardcoding
 * project-specific defaults. Returns null if not explicitly configured.
 */
export function getConfiguredSprintCadence(
  settings?: { default_sprint_cadence?: SprintCadencePreset | null; sprint_settings?: { default_sprint_cadence?: SprintCadencePreset | null } | null } | null
): SprintCadencePreset | null {
  const raw =
    settings?.default_sprint_cadence ?? settings?.sprint_settings?.default_sprint_cadence ?? null;
  if (
    raw === '1_week' ||
    raw === '2_weeks' ||
    raw === 'month' ||
    raw === 'quarter' ||
    raw === 'custom'
  ) {
    return raw;
  }
  return null;
}
