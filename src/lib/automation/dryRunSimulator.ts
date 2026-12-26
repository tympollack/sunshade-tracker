import type {
  AutomationAction,
  AutomationRule,
  AutomationTrigger,
  ProjectSettings,
  ProjectTemplateItem,
  TransitionGuard,
} from '@/types/tracker';
import {
  evaluateGuardWhenClause,
  evaluateTransitionGuards,
  mergeItemStateForGuard,
  resolveGuardTargetStatus,
} from './guardEvaluator';
import { matchesCondition } from './predicateEvaluator';
import { isAllowedChildType, resolveDefaultChildType } from './hierarchyRules';

export interface DryRunMockEvent {
  eventType: string;
  fromStatus?: string;
  toStatus?: string;
  itemType?: string;
  title?: string;
  externalRefId?: string;
  assignee?: string;
  metadata?: Record<string, any>;
  eventPayload?: Record<string, any>;
  now?: Date;
}

export interface DryRunMetadataDiffEntry {
  key: string;
  kind: 'added' | 'changed';
  before: any;
  after: any;
}

export interface DryRunGuardCheckResult {
  guardId: string;
  guardName: string;
  targetStatus: string;
  applicable: boolean;
  passed: boolean;
  violations: string[];
}

export interface DryRunConditionResult {
  field: string;
  operator: string;
  value?: any;
  logic?: 'AND' | 'OR';
  passed: boolean;
}

export interface DryRunActionPreview {
  type: string;
  summary: string;
  details?: Record<string, any>;
}

export interface DryRunRuleResult {
  ruleId: string;
  ruleName: string;
  status: 'matched' | 'skipped' | 'disabled';
  skipReason?: string;
  conditionResults: DryRunConditionResult[];
  actionPreviews: DryRunActionPreview[];
}

export interface DryRunCreatedItemPreview {
  external_ref_id?: string | null;
  item_type: string;
  status: string;
  title: string;
  description?: string | null;
  metadata?: Record<string, any>;
  sourceRuleId: string;
}

export interface DryRunWebhookPreview {
  url: string;
  event: string;
  payload: Record<string, any>;
  dryRunNote: string;
  sourceRuleId: string;
}

export interface DryRunCrossProjectEventPreview {
  targetProjectSlug: string;
  event: string;
  payload: Record<string, any>;
  sourceRuleId: string;
}

export interface DryRunCommentPreview {
  content: string;
  sourceRuleId: string;
}

export interface DryRunSimulationResult {
  executedAt: string;
  eventType: string;
  guardChecks: DryRunGuardCheckResult[];
  guardsAllowed: boolean;
  ruleResults: DryRunRuleResult[];
  matchedCount: number;
  skippedCount: number;
  disabledCount: number;
  initialStatus: string;
  proposedStatus: string;
  metadataDiff: DryRunMetadataDiffEntry[];
  finalMetadata: Record<string, any>;
  createdItemsPreview: DryRunCreatedItemPreview[];
  webhooksPreview: DryRunWebhookPreview[];
  crossProjectEventsPreview: DryRunCrossProjectEventPreview[];
  commentsPreview: DryRunCommentPreview[];
}

function getByDotPath(obj: Record<string, any> | null | undefined, path: string): any {
  if (!obj || typeof obj !== 'object' || !path) return undefined;
  const parts = path.split('.');
  let current: any = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

/**
 * Pure client-safe trigger matcher mirroring `automation-engine.ts` semantics.
 */
export function matchesTriggerPure(
  trigger: AutomationTrigger | null | undefined,
  item: Record<string, any>,
  eventType: string
): boolean {
  if (!trigger || !item) return false;

  const expectedEvent = trigger.event || trigger.type;
  if (expectedEvent && expectedEvent !== eventType) {
    if (!(expectedEvent === 'item_updated' && eventType === 'status_transition')) {
      return false;
    }
  }

  const reservedKeys = new Set([
    'id',
    'event',
    'type',
    'name',
    'description',
    'enabled',
    'actions',
    'action',
    'conditions',
  ]);

  for (const [key, expectedValue] of Object.entries(trigger)) {
    if (reservedKeys.has(key)) continue;
    if (expectedValue === undefined || expectedValue === null) continue;

    if (key === 'metadata' && typeof expectedValue === 'object') {
      const itemMeta = item.metadata || {};
      for (const [metaKey, metaVal] of Object.entries(expectedValue)) {
        if (itemMeta[metaKey] !== metaVal) return false;
      }
      continue;
    }

    if (key.startsWith('metadata.')) {
      const metaKey = key.slice('metadata.'.length);
      if (String(item.metadata?.[metaKey]) !== String(expectedValue)) return false;
      continue;
    }

    const actualTopVal = item[key];
    if (actualTopVal !== undefined) {
      if (String(actualTopVal) !== String(expectedValue)) return false;
    } else if (item.metadata?.[key] !== undefined) {
      if (String(item.metadata[key]) !== String(expectedValue)) return false;
    } else {
      return false;
    }
  }

  return true;
}

/**
 * Pure client-safe template interpolation mirroring `automation-engine.ts`.
 */
export function interpolatePure(
  templateString: string,
  contextItem: Record<string, any>,
  now: Date = new Date()
): string {
  if (!templateString) return '';
  if (!contextItem) return templateString;

  return templateString.replace(/{{\s*([\w().]+)\s*}}/g, (_match, rawPath: string) => {
    const path = rawPath.trim();
    if (path === 'NOW()' || path === 'NOW') return now.toISOString();
    if (path === 'TODAY()' || path === 'TODAY') return now.toISOString().split('T')[0];

    let lookupPath = path;
    if (lookupPath.startsWith('item.')) {
      lookupPath = lookupPath.slice(5);
    }

    let resolved: any;
    if (lookupPath.startsWith('metadata.')) {
      resolved = getByDotPath(contextItem.metadata, lookupPath.slice('metadata.'.length));
    } else if (lookupPath.startsWith('settings.')) {
      resolved = getByDotPath(contextItem.settings, lookupPath.slice('settings.'.length));
    } else if (lookupPath.includes('.')) {
      resolved = getByDotPath(contextItem, lookupPath);
      if (resolved === undefined && contextItem.metadata) {
        resolved = getByDotPath(contextItem.metadata, lookupPath);
      }
    } else {
      resolved = contextItem[lookupPath];
      if (resolved === undefined && contextItem.metadata) {
        resolved = contextItem.metadata[lookupPath];
      }
    }

    if (resolved === undefined || resolved === null) return '';
    return String(resolved).trim();
  });
}

function deepInterpolatePure(
  value: any,
  contextItem: Record<string, any>,
  now: Date
): any {
  if (typeof value === 'string') return interpolatePure(value, contextItem, now);
  if (Array.isArray(value)) return value.map((v) => deepInterpolatePure(v, contextItem, now));
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepInterpolatePure(v, contextItem, now);
    }
    return out;
  }
  return value;
}

function computeNextCalendarSlotPure(action: Record<string, any>, now: Date): string {
  const cadenceDays = Math.max(1, Number(action.cadence_days) || 7);
  const targetWeekday = String(action.weekday || 'Monday');
  const targetUtcTime = String(action.utc_time || '14:00');
  const weekdayMap: Record<string, number> = {
    sunday: 0,
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6,
  };
  const targetDayNum = weekdayMap[targetWeekday.toLowerCase()] ?? 1;
  const [hours, minutes] = targetUtcTime.split(':').map((s) => parseInt(s, 10) || 0);

  const candidateDate = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hours, minutes, 0, 0)
  );
  let daysToAdd = (targetDayNum - candidateDate.getUTCDay() + 7) % 7;
  if (daysToAdd === 0 && candidateDate.getTime() <= now.getTime()) {
    daysToAdd = Math.max(cadenceDays, 7);
  }
  candidateDate.setUTCDate(candidateDate.getUTCDate() + daysToAdd);

  while (candidateDate.getTime() <= now.getTime()) {
    candidateDate.setUTCDate(candidateDate.getUTCDate() + Math.max(cadenceDays, 7));
  }
  return candidateDate.toISOString();
}

function resolveTemplateItems(
  settings: ProjectSettings,
  templateId: string
): ProjectTemplateItem[] {
  if (!settings?.templates || !templateId) return [];
  if (Array.isArray(settings.templates)) {
    const found = settings.templates.find(
      (t: any) => t?.id === templateId || t?.name === templateId
    );
    return Array.isArray(found?.items)
      ? found.items
      : Array.isArray(found?.actions)
      ? found.actions
      : [];
  }
  if (typeof settings.templates === 'object') {
    const direct = settings.templates[templateId];
    return Array.isArray(direct) ? direct : [];
  }
  return [];
}

/**
 * Pure in-memory simulator for project schema transition guards and automation pipelines.
 * Performs ZERO network calls and ZERO database mutations.
 */
export function evaluateAutomationsDryRun(
  schemaDraft: ProjectSettings,
  mockEvent: DryRunMockEvent
): DryRunSimulationResult {
  if (!schemaDraft || typeof schemaDraft !== 'object' || Array.isArray(schemaDraft)) {
    throw new Error('Schema draft must be a valid JSON object before running simulation.');
  }

  const now = mockEvent.now ? new Date(mockEvent.now) : new Date();
  const eventType = mockEvent.eventType || 'status_transition';
  const defaultStatus = schemaDraft.statuses?.[0]?.id || 'not_started';
  const defaultType = schemaDraft.hierarchy?.[0]?.type || 'task';

  const initialStatus =
    eventType === 'status_transition'
      ? mockEvent.toStatus || mockEvent.fromStatus || defaultStatus
      : mockEvent.fromStatus || mockEvent.toStatus || defaultStatus;

  const initialMetadata: Record<string, any> =
    mockEvent.metadata && typeof mockEvent.metadata === 'object'
      ? JSON.parse(JSON.stringify(mockEvent.metadata))
      : {};

  const workingMetadata: Record<string, any> = JSON.parse(JSON.stringify(initialMetadata));
  let proposedStatus = initialStatus;

  const baseMockItem: Record<string, any> = {
    id: 'dry-run-mock-item',
    external_ref_id: mockEvent.externalRefId || 'MOCK-ITEM-1',
    item_type: mockEvent.itemType || defaultType,
    title: mockEvent.title || 'Mock Work Item',
    assignee: mockEvent.assignee || null,
    status: initialStatus,
    metadata: initialMetadata,
  };

  // 1. Evaluate Transition Guards (when simulating a status transition)
  const guardChecks: DryRunGuardCheckResult[] = [];
  let guardsAllowed = true;
  if (eventType === 'status_transition' && mockEvent.toStatus) {
    const guards: TransitionGuard[] = Array.isArray(schemaDraft.transition_guards)
      ? schemaDraft.transition_guards
      : [];
    const candidateForGuards = mergeItemStateForGuard(baseMockItem, mockEvent.toStatus);

    for (const guard of guards) {
      if (!guard || guard.enabled === false) continue;
      const resolvedTarget = resolveGuardTargetStatus(guard.target_status, schemaDraft);
      if (resolvedTarget !== mockEvent.toStatus) continue;

      const applicable = evaluateGuardWhenClause(guard, candidateForGuards);
      if (!applicable) {
        guardChecks.push({
          guardId: guard.id || `guard-${resolvedTarget}`,
          guardName: guard.name || `Guard for ${resolvedTarget}`,
          targetStatus: resolvedTarget,
          applicable: false,
          passed: true,
          violations: [],
        });
        continue;
      }

      const evalRes = evaluateTransitionGuards(
        baseMockItem,
        mockEvent.toStatus,
        { ...schemaDraft, transition_guards: [guard] }
      );
      if (!evalRes.allowed) {
        guardsAllowed = false;
      }
      guardChecks.push({
        guardId: guard.id || `guard-${resolvedTarget}`,
        guardName: guard.name || `Guard for ${resolvedTarget}`,
        targetStatus: resolvedTarget,
        applicable: true,
        passed: evalRes.allowed,
        violations: evalRes.violations,
      });
    }
  }

  // 2. Evaluate Automation Rules
  const rules: AutomationRule[] = Array.isArray(schemaDraft.automations)
    ? schemaDraft.automations
    : [];

  const ruleResults: DryRunRuleResult[] = [];
  const createdItemsPreview: DryRunCreatedItemPreview[] = [];
  const webhooksPreview: DryRunWebhookPreview[] = [];
  const crossProjectEventsPreview: DryRunCrossProjectEventPreview[] = [];
  const commentsPreview: DryRunCommentPreview[] = [];

  // Build ONE immutable evaluation context matching production executeProjectAutomations semantics.
  // Proposed state changes (workingMetadata / proposedStatus) are tracked separately.
  const evaluationContext: Record<string, any> = {
    ...(mockEvent.eventPayload || {}),
    ...baseMockItem,
    status: initialStatus,
    previous_status: mockEvent.fromStatus,
    prior_status: mockEvent.fromStatus,
    settings: schemaDraft,
    metadata: {
      ...(mockEvent.eventPayload?.metadata || {}),
      ...JSON.parse(JSON.stringify(initialMetadata)),
    },
  };

  for (let idx = 0; idx < rules.length; idx++) {
    const rule = rules[idx];
    const ruleId = rule?.id || `rule-${idx + 1}`;
    const ruleName = rule?.name || `Rule #${idx + 1}`;

    if (rule?.enabled === false) {
      ruleResults.push({
        ruleId,
        ruleName,
        status: 'disabled',
        skipReason: 'Rule is disabled',
        conditionResults: [],
        actionPreviews: [],
      });
      continue;
    }

    if (!matchesTriggerPure(rule?.trigger, evaluationContext, eventType)) {
      const expectedEv = rule?.trigger?.event || rule?.trigger?.type || 'any';
      ruleResults.push({
        ruleId,
        ruleName,
        status: 'skipped',
        skipReason:
          expectedEv !== eventType
            ? `Trigger expects event "${expectedEv}" (simulated "${eventType}")`
            : 'Trigger field criteria did not match mock item',
        conditionResults: [],
        actionPreviews: [],
      });
      continue;
    }

    const conditionResults: DryRunConditionResult[] = [];
    let conditionsPassed = true;
    const rawConditions = Array.isArray(rule?.conditions) ? rule.conditions : [];
    for (let cIdx = 0; cIdx < rawConditions.length; cIdx++) {
      const cond = rawConditions[cIdx];
      const passed = matchesCondition(evaluationContext, cond);
      conditionResults.push({
        field: cond.field,
        operator: cond.operator,
        value: cond.value,
        logic: cond.logic,
        passed,
      });
      if (cIdx === 0) {
        conditionsPassed = passed;
      } else if (cond.logic === 'OR') {
        conditionsPassed = conditionsPassed || passed;
      } else {
        conditionsPassed = conditionsPassed && passed;
      }
    }

    if (!conditionsPassed) {
      ruleResults.push({
        ruleId,
        ruleName,
        status: 'skipped',
        skipReason: 'One or more filter conditions evaluated to false',
        conditionResults,
        actionPreviews: [],
      });
      continue;
    }

    const actionsList: AutomationAction[] = Array.isArray(rule?.actions)
      ? rule.actions
      : rule?.action
      ? [rule.action]
      : [];

    const actionPreviews: DryRunActionPreview[] = [];

    for (const action of actionsList) {
      const actionType = action?.type;
      if (actionType === 'patch_metadata' || actionType === 'patch_item') {
        const metaSource = (action as any).metadata || (action as any).fields || {};
        const patched: Record<string, any> = {};
        for (const [k, v] of Object.entries(metaSource)) {
          const resolved = typeof v === 'string' ? interpolatePure(v, evaluationContext, now) : v;
          patched[k] = resolved;
          workingMetadata[k] = resolved;
        }
        actionPreviews.push({
          type: actionType,
          summary: `Patch metadata keys: ${Object.keys(patched).join(', ') || '(none)'}`,
          details: patched,
        });
      } else if (actionType === 'calculate_calendar_slot' || actionType === 'calculate_cadence') {
        const scheduledDate = computeNextCalendarSlotPure(action as Record<string, any>, now);
        const weekday = String((action as any).weekday || 'Monday');
        const utcTime = String((action as any).utc_time || '14:00');
        workingMetadata.scheduled_slot_date = scheduledDate;
        workingMetadata.scheduled_publish_at = scheduledDate;
        workingMetadata.scheduled_weekday = weekday;
        workingMetadata.scheduled_utc_time = utcTime;
        actionPreviews.push({
          type: actionType,
          summary: `Slot scheduled for ${weekday} ${utcTime} UTC (${scheduledDate})`,
          details: { scheduled_slot_date: scheduledDate, scheduled_weekday: weekday },
        });
      } else if (actionType === 'transition_status') {
        const nextStatus = interpolatePure(String((action as any).status || ''), evaluationContext, now).trim();
        if (nextStatus) {
          proposedStatus = nextStatus;
          actionPreviews.push({
            type: actionType,
            summary: `Transition status -> ${nextStatus}`,
            details: { status: nextStatus },
          });
        }
      } else if (
        actionType === 'expand_children_template' ||
        actionType === 'apply_template' ||
        actionType === 'template' ||
        actionType === 'execute_template'
      ) {
        const templateId = String((action as any).template_id || (action as any).target || '');
        const tmplItems = resolveTemplateItems(schemaDraft, templateId);
        const parentRef = baseMockItem.external_ref_id;
        const defaultChildType = resolveDefaultChildType(baseMockItem, schemaDraft);
        let eligibleCount = 0;
        let skippedCountForHierarchy = 0;
        for (let tIdx = 0; tIdx < tmplItems.length; tIdx++) {
          const tmpl = tmplItems[tIdx];
          const targetType = tmpl.item_type || defaultChildType;
          if (!targetType || !isAllowedChildType(baseMockItem.item_type, targetType, schemaDraft)) {
            skippedCountForHierarchy += 1;
            continue;
          }
          eligibleCount += 1;
          const suffix = tmpl.external_ref_id
            ? interpolatePure(tmpl.external_ref_id, evaluationContext, now)
            : `SUB-${tIdx + 1}`;
          createdItemsPreview.push({
            external_ref_id: `${parentRef}${suffix.startsWith('-') ? suffix : `-${suffix}`}`,
            item_type: targetType,
            status: tmpl.status || defaultStatus,
            title: interpolatePure(tmpl.title || 'Template Child', evaluationContext, now),
            description: tmpl.description
              ? interpolatePure(tmpl.description, evaluationContext, now)
              : null,
            sourceRuleId: ruleId,
          });
        }
        actionPreviews.push({
          type: actionType,
          summary:
            skippedCountForHierarchy > 0
              ? `Expand template "${templateId}" (${eligibleCount} eligible child item${eligibleCount === 1 ? '' : 's'}, ${skippedCountForHierarchy} skipped by hierarchy)`
              : `Expand template "${templateId}" (${eligibleCount} child item${eligibleCount === 1 ? '' : 's'})`,
        });
      } else if (
        actionType === 'create_item' ||
        actionType === 'create_bug' ||
        actionType === 'create_defect'
      ) {
        const createdTitle = interpolatePure(
          String((action as any).title || 'Automated Item'),
          evaluationContext,
          now
        );
        const createdType = String((action as any).item_type || 'bug');
        const createdStatus = String((action as any).status || defaultStatus);
        createdItemsPreview.push({
          external_ref_id: (action as any).external_ref_id
            ? interpolatePure(String((action as any).external_ref_id), evaluationContext, now)
            : null,
          item_type: createdType,
          status: createdStatus,
          title: createdTitle,
          description: (action as any).description
            ? interpolatePure(String((action as any).description), evaluationContext, now)
            : null,
          sourceRuleId: ruleId,
        });
        actionPreviews.push({
          type: actionType,
          summary: `Create ${createdType}: "${createdTitle}"`,
        });
      } else if (actionType === 'dispatch_webhook') {
        const url = String((action as any).url || (action as any).target || '');
        const webhookPayload = {
          event: rule?.trigger?.event || eventType,
          item: { ...baseMockItem, status: proposedStatus, metadata: { ...workingMetadata } },
          timestamp: now.toISOString(),
        };
        webhooksPreview.push({
          url,
          event: rule?.trigger?.event || eventType,
          payload: webhookPayload,
          dryRunNote: 'Not dispatched in dry-run sandbox',
          sourceRuleId: ruleId,
        });
        actionPreviews.push({
          type: actionType,
          summary: `Preview webhook POST -> ${url || '(missing URL)'} (not sent)`,
        });
      } else if (actionType === 'emit_cross_project_event') {
        const targetSlug = String((action as any).target_project_slug || '');
        const emittedEv = String((action as any).event || '');
        const payload = deepInterpolatePure((action as any).payload || {}, evaluationContext, now);
        crossProjectEventsPreview.push({
          targetProjectSlug: targetSlug,
          event: emittedEv,
          payload,
          sourceRuleId: ruleId,
        });
        actionPreviews.push({
          type: actionType,
          summary: `Emit "${emittedEv}" -> project "${targetSlug}" (simulated)`,
        });
      } else if (actionType === 'add_comment') {
        const content = interpolatePure(String((action as any).content || ''), evaluationContext, now);
        commentsPreview.push({ content, sourceRuleId: ruleId });
        actionPreviews.push({
          type: actionType,
          summary: `Add comment: "${content}"`,
        });
      } else {
        actionPreviews.push({
          type: String(actionType || 'unknown'),
          summary: `Execute custom action "${actionType}"`,
        });
      }
    }

    ruleResults.push({
      ruleId,
      ruleName,
      status: 'matched',
      conditionResults,
      actionPreviews,
    });
  }

  // 3. Compute Metadata Diff
  const metadataDiff: DryRunMetadataDiffEntry[] = [];
  for (const [k, afterVal] of Object.entries(workingMetadata)) {
    const existed = Object.prototype.hasOwnProperty.call(initialMetadata, k);
    if (!existed) {
      metadataDiff.push({ key: k, kind: 'added', before: undefined, after: afterVal });
    } else if (JSON.stringify(initialMetadata[k]) !== JSON.stringify(afterVal)) {
      metadataDiff.push({
        key: k,
        kind: 'changed',
        before: initialMetadata[k],
        after: afterVal,
      });
    }
  }

  const matchedCount = ruleResults.filter((r) => r.status === 'matched').length;
  const skippedCount = ruleResults.filter((r) => r.status === 'skipped').length;
  const disabledCount = ruleResults.filter((r) => r.status === 'disabled').length;

  return {
    executedAt: now.toISOString(),
    eventType,
    guardChecks,
    guardsAllowed,
    ruleResults,
    matchedCount,
    skippedCount,
    disabledCount,
    initialStatus,
    proposedStatus,
    metadataDiff,
    finalMetadata: workingMetadata,
    createdItemsPreview,
    webhooksPreview,
    crossProjectEventsPreview,
    commentsPreview,
  };
}
