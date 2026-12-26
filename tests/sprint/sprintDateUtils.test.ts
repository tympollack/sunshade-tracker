import { describe, it, expect } from 'vitest';
import {
  addDaysISO,
  calculateSprintEndDate,
  getDefaultSprintStartDate,
  suggestNextSprintName,
  getConfiguredSprintCadence,
} from '@/lib/utils/sprintDateUtils';
import {
  calculateElapsedRatio,
  validateSprintIntakePure,
} from '@/lib/services/sprintGuardrailService';
import { lintProjectSettings } from '@/lib/project-settings-schema';
import { SprintDefinition } from '@/types/tracker';

describe('FEAT-TRK-SMART-SPRINT-CADENCE-DATES: sprintDateUtils', () => {
  describe('addDaysISO', () => {
    it('adds positive days across month and year boundaries without timezone drift', () => {
      expect(addDaysISO('2026-12-31', 1)).toBe('2027-01-01');
      expect(addDaysISO('2027-02-28', 1)).toBe('2027-03-01');
      expect(addDaysISO('2028-02-28', 1)).toBe('2028-02-29'); // leap year
    });
  });

  describe('calculateSprintEndDate', () => {
    it('computes inclusive 7-day sprint for 1_week (start + 6 days)', () => {
      expect(calculateSprintEndDate('2027-01-04', '1_week')).toBe('2027-01-10');
      expect(calculateSprintEndDate('2027-01-28', '1_week')).toBe('2027-02-03');
    });

    it('computes inclusive 14-day sprint for 2_weeks (start + 13 days)', () => {
      expect(calculateSprintEndDate('2027-01-04', '2_weeks')).toBe('2027-01-17');
      expect(calculateSprintEndDate('2026-12-28', '2_weeks')).toBe('2027-01-10');
    });

    it('computes calendar month end when starting on the 1st and +1 month - 1 day mid-month', () => {
      expect(calculateSprintEndDate('2027-01-01', 'month')).toBe('2027-01-31');
      expect(calculateSprintEndDate('2027-02-01', 'month')).toBe('2027-02-28');
      expect(calculateSprintEndDate('2028-02-01', 'month')).toBe('2028-02-29');
      expect(calculateSprintEndDate('2027-04-01', 'month')).toBe('2027-04-30');
      expect(calculateSprintEndDate('2027-01-15', 'month')).toBe('2027-02-14');
      expect(calculateSprintEndDate('2027-01-31', 'month')).toBe('2027-02-27');
    });

    it('computes exact calendar quarter end when aligned to quarter start or +3 months - 1 day otherwise', () => {
      expect(calculateSprintEndDate('2027-01-01', 'quarter')).toBe('2027-03-31');
      expect(calculateSprintEndDate('2027-04-01', 'quarter')).toBe('2027-06-30');
      expect(calculateSprintEndDate('2027-07-01', 'quarter')).toBe('2027-09-30');
      expect(calculateSprintEndDate('2027-10-01', 'quarter')).toBe('2027-12-31');
      expect(calculateSprintEndDate('2027-01-15', 'quarter')).toBe('2027-04-14');
    });

    it('returns empty string for custom preset or invalid start_date', () => {
      expect(calculateSprintEndDate('2027-01-01', 'custom')).toBe('');
      expect(calculateSprintEndDate('', '2_weeks')).toBe('');
    });
  });

  describe('getDefaultSprintStartDate', () => {
    it('defaults to latestSprint.end_date + 1 day sorted by end_date DESC', () => {
      const sprints: SprintDefinition[] = [
        {
          id: 's1',
          name: 'Sprint 2026-Q3',
          start_date: '2026-07-01',
          end_date: '2026-09-30',
          status: 'completed',
        },
        {
          id: 's2',
          name: 'Sprint 2026-Q4',
          start_date: '2026-10-01',
          end_date: '2026-12-31',
          status: 'active',
        },
        {
          id: 's3',
          name: 'Sprint Unscheduled',
          status: 'unplanned',
        },
      ];

      expect(getDefaultSprintStartDate(sprints, 'quarter', '2026-12-15')).toBe('2027-01-01');
      expect(getDefaultSprintStartDate(sprints, '2_weeks', '2026-12-15')).toBe('2027-01-01');
    });

    it('defaults to today (or start of current quarter for quarter cadence) when no dated sprints exist', () => {
      expect(getDefaultSprintStartDate([], '2_weeks', '2026-11-18')).toBe('2026-11-18');
      expect(getDefaultSprintStartDate([], 'quarter', '2026-11-18')).toBe('2026-10-01');
    });
  });

  describe('suggestNextSprintName', () => {
    it('increments quarter sprint names including year rollover', () => {
      const q1: SprintDefinition[] = [
        { id: '1', name: 'Sprint 2027-Q1', end_date: '2027-03-31', status: 'planned' },
      ];
      expect(suggestNextSprintName(q1)).toBe('Sprint 2027-Q2');

      const q4: SprintDefinition[] = [
        { id: '1', name: 'Sprint 2026-Q4', end_date: '2026-12-31', status: 'active' },
      ];
      expect(suggestNextSprintName(q4)).toBe('Sprint 2027-Q1');
    });

    it('increments short numeric sprint names and avoids collisions', () => {
      const s1: SprintDefinition[] = [{ id: '1', name: 'S1', end_date: '2027-01-14', status: 'active' }];
      expect(suggestNextSprintName(s1)).toBe('S2');

      const padded: SprintDefinition[] = [
        { id: '1', name: 'Sprint 09', end_date: '2027-01-14', status: 'active' },
      ];
      expect(suggestNextSprintName(padded)).toBe('Sprint 10');

      const collision: SprintDefinition[] = [
        { id: '1', name: 'Sprint 2027-Q1', end_date: '2027-03-31', status: 'active' },
        { id: '2', name: 'Sprint 2027-Q2', end_date: '2027-03-01', status: 'planned' },
      ];
      expect(suggestNextSprintName(collision)).toBe('Sprint 2027-Q3');
    });

    it('derives initial sprint name from startDate when no sprints exist', () => {
      expect(suggestNextSprintName([], '2027-04-01')).toBe('Sprint 2027-Q2');
      expect(suggestNextSprintName([])).toBe('Sprint 1');
    });
  });

  describe('getConfiguredSprintCadence & ProjectSettingsSchema', () => {
    it('reads default_sprint_cadence from top-level or sprint_settings without hardcoding defaults', () => {
      expect(getConfiguredSprintCadence({})).toBeNull();
      expect(getConfiguredSprintCadence({ default_sprint_cadence: 'quarter' })).toBe('quarter');
      expect(
        getConfiguredSprintCadence({ sprint_settings: { default_sprint_cadence: '1_week' } })
      ).toBe('1_week');
    });

    it('validates default_sprint_cadence in lintProjectSettings', () => {
      const validRes = lintProjectSettings({
        schema_version: '1.0',
        default_sprint_cadence: 'month',
      });
      expect(validRes.valid).toBe(true);

      const invalidRes = lintProjectSettings({
        schema_version: '1.0',
        default_sprint_cadence: 'yearly',
      });
      expect(invalidRes.valid).toBe(false);
    });
  });

  describe('BUG_0008: Inclusive date-only sprint elapsed ratio consistency', () => {
    it('treats date-only ends_at as inclusive calendar day so a 1-week sprint has full 7-day runway', () => {
      const start = '2027-01-04';
      const end = calculateSprintEndDate(start, '1_week'); // 2027-01-10
      expect(end).toBe('2027-01-10');

      // Day 4 of 7 (Jan 8 00:00Z): 4/7 (~0.5714) <= 60% runway
      const ratio = calculateElapsedRatio(start, end, '2027-01-08T00:00:00Z');
      expect(ratio).toBeCloseTo(4 / 7, 4);
      expect(ratio).toBeLessThanOrEqual(0.6);

      const intake = validateSprintIntakePure({
        sprint: {
          id: 'sp-1w',
          name: '1-Week Sprint',
          status: 'active',
          is_active: true,
          started_at: start,
          ends_at: end,
          committed_points: 50,
        },
        currentSprintItems: [],
        incomingItem: {
          id: 'story-1',
          item_type: 'story',
          title: 'Day 4 Feature',
          metadata: { story_points: 5 },
        },
        options: { now: '2027-01-08T00:00:00Z' },
      });
      expect(intake.valid).toBe(true);
    });
  });
});
