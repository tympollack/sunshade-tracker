export type LedgerMode = 'personal_organizer' | 'standard_workspace' | 'audited_production';

export interface EfficiencyBreakdownStats {
  verifiedArtifactCount: number;
  personalExcludedCount: number;
  unverifiedExcludedCount: number;
  totalConsideredCount: number;
}

export interface ItemVerificationProof {
  hasArtifactProof: boolean;
  proofType?: 'commit_sha' | 'pr_url' | 'zkp_attestation_id' | 'ai_usage_logs';
  proofRef?: string;
}

export interface ProjectSettingsWithLedger {
  ledger_mode?: LedgerMode;
  process_efficiency_factor?: number | null;
  [key: string]: any;
}

export interface WorkItemWithProjectMode {
  id: string;
  project_id: string;
  project_ledger_mode?: LedgerMode;
  project_process_efficiency_factor?: number | null;
  status: string;
  metadata?: Record<string, any>;
  assignee?: string | null;
  item_type?: string;
  [key: string]: any;
}

export interface EfficiencyMintAttestationRecord {
  id: string;
  work_item_id: string;
  tenant_id?: string;
  project_id?: string;
  assignee?: string;
  recipient_user_id?: string;
  upkeep_hours: number;
  upkeep_tokens_minted: number;
  bounty_hours: number;
  bounty_tokens_minted: number;
  neglect_multiplier: number;
  artifact_type?: string;
  artifact_ref?: string;
  metadata?: Record<string, any>;
  attested_at: string;
}

export interface DualStreamMintResult {
  upkeepHours: number;
  upkeepTokens: number;
  bountyHours: number;
  bountyTokens: number;
  neglectMultiplier: number;
  hasArtifactProof: boolean;
  proofType?: string;
  proofRef?: string;
  isEligibleForUpkeep: boolean;
  isEligibleForBounty: boolean;
  reason?: string;
}

export interface EfficiencyMintSummary {
  totalUpkeepTokens: number;
  totalBountyTokens: number;
  totalMintedTokens: number;
  ecosystemPoolAddress: string;
  eligibleItemsCount: number;
}

export type MintOutboxStatus = 'pending' | 'attested' | 'failed';

export interface BountyAttestationPayload {
  work_item_id: string;
  tenant_id: string | null;
  project_id: string | null;
  assignee: string | null;
  recipient_user_id: string | null;
  story_points: number | null;
  complexity: number | null;
  item_type: string | null;
  artifact_ref: string | null;
  artifact_type: string | null;
  external_ref_id?: string | null;
  project_ledger_mode?: LedgerMode;
  created_at?: string | null;
  updated_at?: string | null;
  completed_at?: string | null;
  metadata?: Record<string, any>;
}

export interface MintAttestationOutboxRecord {
  id: string;
  work_item_id: string;
  tenant_id?: string | null;
  project_id?: string | null;
  payload: BountyAttestationPayload | Record<string, any>;
  status: MintOutboxStatus;
  attempts: number;
  last_error?: string | null;
  next_retry_at?: string | null;
  attested_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface AttestMintParams {
  workItemId: string;
  tenantId?: string;
  projectId?: string;
  assignee?: string;
  recipientUserId?: string;
  metadata?: Record<string, any>;
  projectSettings?: Record<string, any> | null;
  bountyEngineUrl?: string;
  serviceToken?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}
