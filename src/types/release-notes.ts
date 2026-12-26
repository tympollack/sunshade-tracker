export type ReleaseNotesCadence = 'daily' | 'weekly' | 'sprint_close';

export type ReleaseNotesTone = 'peplink_plain' | 'technical_spec' | 'executive_value';

export type ReleaseNotesDestination =
  | {
      type: 'github_commit';
      file_path: string;
      branch?: string;
      commit_message?: string;
    }
  | {
      type: 'webhook';
      url: string;
    };

export interface ReleaseNotesConfig {
  enabled: boolean;
  cadence: ReleaseNotesCadence;
  weekday?: string;
  utc_time?: string;
  tracked_statuses: string[];
  categories: string[];
  tone: ReleaseNotesTone;
  destinations: ReleaseNotesDestination[];
  last_dispatched_period?: string;
  last_dispatched_at?: string;
  last_dispatched_window_end?: string;
}

export interface HarvestedWorkItem {
  id: string;
  external_ref_id?: string | null;
  parent_id?: string | null;
  item_type: string;
  status: string;
  title: string;
  description?: string | null;
  completed_at: string;
  pr_url?: string | null;
  docs_url?: string | null;
  category?: string | null;
  metadata: Record<string, any>;
  children: HarvestedWorkItem[];
}

export interface ReleaseScopeHarvest {
  window: {
    start: string;
    end: string;
  };
  project: {
    id: string;
    name: string;
    slug: string;
    github_repo?: string | null;
  };
  config: ReleaseNotesConfig;
  items: HarvestedWorkItem[];
  totalItems: number;
}

export interface ToneCheckResult {
  valid: boolean;
  issues: string[];
}

export interface FormattedReleaseDigest {
  markdown: string;
  html: string;
  categories: Record<string, HarvestedWorkItem[]>;
  itemsCount: number;
  releaseDate: string;
  tone: ReleaseNotesTone;
  toneCheck: ToneCheckResult;
  usedAi: boolean;
}

export interface ReleaseDispatchResult {
  type: 'github_commit' | 'webhook';
  target: string;
  status: 'dispatched' | 'skipped' | 'failed';
  commitSha?: string;
  httpStatus?: number;
  error?: string;
}

export const DEFAULT_RELEASE_NOTES_CATEGORIES = [
  'New Capabilities',
  'Refinements',
  'Bug Fixes',
];
