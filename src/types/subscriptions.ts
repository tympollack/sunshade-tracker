export type SubscriptionScope = 'ITEM' | 'SPATIAL_H3' | 'PROJECT';

export type SubscriptionUrgency =
  | 'TIER_1_INSTANT'
  | 'TIER_2_DIGEST'
  | 'TIER_3_SILENT';

export type SubscriptionEventType =
  | 'STAGE_TRANSITION'
  | 'DECREE_SERVED'
  | 'REMEDIATION_VERIFIED'
  | 'VOTARY_CONSENSUS';

export const ALL_SUBSCRIPTION_EVENTS: ReadonlyArray<{
  key: SubscriptionEventType;
  label: string;
  description: string;
}> = [
  {
    key: 'STAGE_TRANSITION',
    label: 'Stage Transitions',
    description: 'Status or workflow column changes',
  },
  {
    key: 'DECREE_SERVED',
    label: 'Decree Served',
    description: 'Sovereign citizen decree sealed or issued',
  },
  {
    key: 'REMEDIATION_VERIFIED',
    label: 'Remediation Verified',
    description: 'Compliance audit or field fix verified',
  },
  {
    key: 'VOTARY_CONSENSUS',
    label: 'Votary Consensus Changes',
    description: 'Community stance shift or supermajority reached',
  },
];

export const DEFAULT_SUBSCRIPTION_EVENTS: SubscriptionEventType[] = [
  'STAGE_TRANSITION',
  'DECREE_SERVED',
  'REMEDIATION_VERIFIED',
  'VOTARY_CONSENSUS',
];

export const SUBSCRIPTION_URGENCY_OPTIONS: ReadonlyArray<{
  value: SubscriptionUrgency;
  label: string;
  description: string;
}> = [
  {
    value: 'TIER_1_INSTANT',
    label: 'Instant Alert (Tier 1)',
    description: 'Immediate bell alert on matching events',
  },
  {
    value: 'TIER_2_DIGEST',
    label: 'Daily Digest Card (Tier 2)',
    description: 'Batched into daily summary updates',
  },
  {
    value: 'TIER_3_SILENT',
    label: 'Silent Activity Log (Tier 3)',
    description: 'Recorded in activity log without alerts',
  },
];

export interface EntitySubscriptionState {
  subscribed: boolean;
  subscriptionId: string | null;
  followerCount: number;
  urgencyPreference: SubscriptionUrgency;
  subscribedEvents: SubscriptionEventType[];
  canSubscribe: boolean;
}
