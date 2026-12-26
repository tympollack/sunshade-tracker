#!/usr/bin/env node
/**
 * dod:ui — Delegates layout & accessibility audits to @digitalcanopy/ui/audit
 * (sunshade-ui-audit) while preserving tracker env var compatibility:
 *   UI_AUDIT_BASE_URL       Base URL (default http://localhost:3000)
 *   UI_AUDIT_STORAGE_STATE  Optional Playwright storage state JSON for authenticated routes
 *   UI_AUDIT_TENANT_SLUG / UI_AUDIT_PROJECT_SLUG  Authenticated route /[tenant]/[project]
 */
import { existsSync } from 'node:fs';
import { formatAuditReport, runAudit } from '@digitalcanopy/ui/audit';

const BASE_URL = (process.env.UI_AUDIT_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const STORAGE_STATE = process.env.UI_AUDIT_STORAGE_STATE || undefined;
const TENANT = process.env.UI_AUDIT_TENANT_SLUG;
const PROJECT = process.env.UI_AUDIT_PROJECT_SLUG;

const viewports = [
  { name: 'compact', width: 320, height: 568 },
  { name: 'mobile', width: 375, height: 667 },
  { name: 'desktop', width: 1280, height: 800 },
];

const routes = [
  { path: '/', auth: false, assertNoRedirect: true },
  { path: '/login', auth: false, assertNoRedirect: true },
];

if (STORAGE_STATE) {
  if (!existsSync(STORAGE_STATE)) {
    console.error(`UI_AUDIT_STORAGE_STATE not found: ${STORAGE_STATE}`);
    process.exit(1);
  }
  if (TENANT && PROJECT) {
    routes.push({
      path: `/${TENANT}/${PROJECT}`,
      auth: true,
      assertNoRedirect: true,
      waitForSelector: '[data-testid="workspace-shell"]',
    });
  } else {
    console.warn(
      '[dod:ui] storage state set but UI_AUDIT_TENANT_SLUG/PROJECT_SLUG missing; skipping authenticated route'
    );
  }
}

const report = await runAudit({
  url: BASE_URL,
  routes,
  viewports,
  storageState: STORAGE_STATE,
  assertNoRedirect: true,
});

console.log(formatAuditReport(report));
if (!report.passed) {
  process.exit(1);
}
