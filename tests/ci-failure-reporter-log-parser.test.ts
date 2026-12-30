import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

function runActionLogParser(rawLog: string): string {
  const actionPath = path.resolve(process.cwd(), '.github/actions/ci-failure-reporter/action.yml');
  const yml = fs.readFileSync(actionPath, 'utf8');
  const start = yml.indexOf('if (logFile && fs.existsSync(logFile)) {');
  const end = yml.indexOf('// Redact tokens and credentials');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);

  const snippet = yml.slice(start, end);
  const fn = new Function(
    'fs',
    'logFile',
    `let stackTrace = "No log file provided";\n${snippet}\nreturn stackTrace;`
  ) as (fsMod: { existsSync: () => boolean; readFileSync: () => string }, file: string) => string;

  return fn(
    {
      existsSync: () => true,
      readFileSync: () => rawLog,
    },
    'ci-failure.log'
  );
}

describe('ci-failure-reporter action log parser', () => {
  it('preserves lint diagnostics even when followed by verbose test output', () => {
    const raw = [
      '=== Lint Diagnostics ===',
      'src/example.ts',
      '  12:5  error  Unused variable foo  @typescript-eslint/no-unused-vars',
      '✖ 1 problem (1 error, 0 warnings)',
      '=== Test Suite Output ===',
      ...Array.from({ length: 100 }, (_, i) => `PASS tests/suite-${i}.test.ts`),
    ].join('\n');

    const result = runActionLogParser(raw);
    expect(result).toContain('=== Lint Diagnostics ===');
    expect(result).toContain('12:5  error  Unused variable foo');
    expect(result).toContain('=== Test Suite Output ===');
    expect(result).toContain('PASS tests/suite-99.test.ts');
  });
});
