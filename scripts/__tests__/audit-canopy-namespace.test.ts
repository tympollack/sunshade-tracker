import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanRepo, scanTargets, formatReport, parseArgs } from '../audit-canopy-namespace.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('audit-canopy-namespace', () => {
  it('detects legacy @sunshade/* references across package.json, package-lock.json, and src/**', () => {
    const repo = makeTempDir('canopy-audit-');
    writeFixture(
      repo,
      'package.json',
      JSON.stringify({
        dependencies: {
          '@sunshade/ui': '^0.1.0',
          '@digitalcanopy/health': '^0.2.1',
        },
      }, null, 2)
    );
    writeFixture(
      repo,
      'package-lock.json',
      JSON.stringify({
        packages: {
          'node_modules/@sunshade/security': { version: '0.1.0' },
        },
      }, null, 2)
    );
    writeFixture(repo, 'src/index.ts', "import { Button } from '@sunshade/ui';\n");
    writeFixture(repo, 'src/nested/util.mjs', "export * from '@sunshade/analytics';\n");

    const findings = scanRepo(repo);
    expect(findings).toHaveLength(4);
    expect(findings.map((f) => ({
      file: f.file,
      legacyPackage: f.legacyPackage,
      suggestedPackage: f.suggestedPackage,
    }))).toEqual([
      {
        file: 'package.json',
        legacyPackage: '@sunshade/ui',
        suggestedPackage: '@digitalcanopy/ui',
      },
      {
        file: 'package-lock.json',
        legacyPackage: '@sunshade/security',
        suggestedPackage: '@digitalcanopy/security',
      },
      {
        file: 'src/index.ts',
        legacyPackage: '@sunshade/ui',
        suggestedPackage: '@digitalcanopy/ui',
      },
      {
        file: 'src/nested/util.mjs',
        legacyPackage: '@sunshade/analytics',
        suggestedPackage: '@digitalcanopy/analytics',
      },
    ]);
  });

  it('ignores node_modules, .next, dist, and non-matching files', () => {
    const repo = makeTempDir('canopy-ignore-');
    writeFixture(repo, 'package.json', JSON.stringify({ dependencies: { '@digitalcanopy/ui': '^0.7.2' } }));
    writeFixture(repo, 'src/clean.tsx', "import { Card } from '@digitalcanopy/ui';\n");
    writeFixture(repo, 'src/node_modules/pkg/index.ts', "import '@sunshade/legacy-nm';\n");
    writeFixture(repo, 'src/.next/build.js', "require('@sunshade/legacy-next');\n");
    writeFixture(repo, 'src/dist/out.mjs', "import '@sunshade/legacy-dist';\n");
    writeFixture(repo, 'README.md', 'Mentions @sunshade/docs-only\n');

    const findings = scanRepo(repo);
    expect(findings).toEqual([]);
  });

  it('scans child repositories when given a workspace root directory', () => {
    const root = makeTempDir('canopy-root-');
    writeFixture(path.join(root, 'repo-a'), 'package.json', '{"name":"repo-a"}');
    writeFixture(path.join(root, 'repo-a'), 'src/a.ts', "import '@sunshade/a';\n");
    writeFixture(path.join(root, 'repo-b'), 'package.json', '{"name":"repo-b","dependencies":{"@digitalcanopy/b":"1.0.0"}}');

    const { scannedRepos, findings } = scanTargets([root]);
    expect(scannedRepos.sort()).toEqual(['repo-a', 'repo-b']);
    expect(findings).toEqual([
      {
        repo: 'repo-a',
        file: 'src/a.ts',
        line: 1,
        legacyPackage: '@sunshade/a',
        suggestedPackage: '@digitalcanopy/a',
      },
    ]);
  });

  it('parses CLI flags and emits JSON with expected exit codes', () => {
    expect(parseArgs(['./a', '--json', '--warn-only'])).toEqual({
      paths: ['./a'],
      json: true,
      warnOnly: true,
    });

    const repo = makeTempDir('canopy-cli-');
    writeFixture(repo, 'package.json', '{"dependencies":{"@sunshade/core":"1.0.0"}}');

    const scriptPath = path.resolve(process.cwd(), 'scripts/audit-canopy-namespace.mjs');
    const failRun = spawnSync(process.execPath, [scriptPath, repo, '--json'], { encoding: 'utf8' });
    expect(failRun.status).toBe(1);
    const parsed = JSON.parse(failRun.stdout);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].suggestedPackage).toBe('@digitalcanopy/core');

    const warnRun = spawnSync(process.execPath, [scriptPath, repo, '--json', '--warn-only'], { encoding: 'utf8' });
    expect(warnRun.status).toBe(0);

    expect(formatReport([], false)).toContain('Clean:');
    expect(formatReport(parsed, true)).toContain('@digitalcanopy/core');
  });
});
