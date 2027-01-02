#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const IGNORED_DIRS = new Set(['node_modules', '.next', 'dist', '.git']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs']);
const ROOT_SCAN_FILES = new Set(['package.json', 'package-lock.json']);
const LEGACY_PACKAGE_REGEX = /@sunshade\/([A-Za-z0-9._-]+)/g;

/**
 * Parse CLI arguments for audit-canopy-namespace.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const paths = [];
  let json = false;
  let warnOnly = false;

  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg === '--warn-only') {
      warnOnly = true;
    } else if (!arg.startsWith('--')) {
      paths.push(arg);
    }
  }

  return {
    paths: paths.length > 0 ? paths : ['.'],
    json,
    warnOnly,
  };
}

/**
 * Scan a single file for legacy `@sunshade/*` package specifiers.
 * @param {string} filePath
 * @param {string} repoRoot
 * @param {string} repoName
 */
export function scanFile(filePath, repoRoot, repoName) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const relFile = path.relative(repoRoot, filePath).replace(/\\/g, '/');
  const findings = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    LEGACY_PACKAGE_REGEX.lastIndex = 0;
    let match;
    while ((match = LEGACY_PACKAGE_REGEX.exec(line)) !== null) {
      const pkgName = match[1];
      findings.push({
        repo: repoName,
        file: relFile,
        line: i + 1,
        legacyPackage: `@sunshade/${pkgName}`,
        suggestedPackage: `@digitalcanopy/${pkgName}`,
      });
    }
  }

  return findings;
}

/**
 * Recursively collect files matching allowed extensions inside a directory.
 * @param {string} dir
 * @param {string[]} out
 */
function collectCodeFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCodeFiles(fullPath, out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(fullPath);
    }
  }
  return out;
}

/**
 * Scan a single repository directory for residual `@sunshade/*` package references.
 * @param {string} repoPath
 */
export function scanRepo(repoPath) {
  const resolved = path.resolve(repoPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return [];
  }

  const repoName = path.basename(resolved);
  const candidateFiles = [];

  for (const rootFile of ROOT_SCAN_FILES) {
    const full = path.join(resolved, rootFile);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      candidateFiles.push(full);
    }
  }

  const srcDir = path.join(resolved, 'src');
  collectCodeFiles(srcDir, candidateFiles);

  const findings = [];
  for (const file of candidateFiles) {
    findings.push(...scanFile(file, resolved, repoName));
  }

  return findings;
}

/**
 * Scan one or more target paths. If a path is a workspace root containing child
 * repository folders (with package.json / src) rather than being a repo itself,
 * scan each immediate child directory.
 * @param {string[]} targetPaths
 */
export function scanTargets(targetPaths) {
  const findings = [];
  const scannedRepos = [];

  for (const rawPath of targetPaths) {
    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      continue;
    }

    const isRepo =
      fs.existsSync(path.join(resolved, 'package.json')) ||
      fs.existsSync(path.join(resolved, 'src'));

    if (isRepo) {
      scannedRepos.push(path.basename(resolved));
      findings.push(...scanRepo(resolved));
    } else {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
        const child = path.join(resolved, entry.name);
        if (
          fs.existsSync(path.join(child, 'package.json')) ||
          fs.existsSync(path.join(child, 'src'))
        ) {
          scannedRepos.push(entry.name);
          findings.push(...scanRepo(child));
        }
      }
    }
  }

  findings.sort((a, b) => {
    if (a.repo !== b.repo) return a.repo.localeCompare(b.repo);
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    return a.line - b.line;
  });

  return { scannedRepos, findings };
}

/**
 * Format findings as either JSON or a human-readable summary.
 * @param {Array<{repo: string, file: string, line: number, legacyPackage: string, suggestedPackage: string}>} findings
 * @param {boolean} json
 */
export function formatReport(findings, json) {
  if (json) {
    return JSON.stringify(findings, null, 2);
  }
  if (findings.length === 0) {
    return 'Clean: 0 legacy @sunshade/* package references found.';
  }
  const lines = [
    `Found ${findings.length} legacy @sunshade/* package reference(s):`,
    ...findings.map(
      (f) => `  - [${f.repo}] ${f.file}:${f.line} ${f.legacyPackage} -> ${f.suggestedPackage}`
    ),
  ];
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2)) {
  const { paths, json, warnOnly } = parseArgs(argv);
  const { findings } = scanTargets(paths);
  console.log(formatReport(findings, json));
  if (findings.length > 0 && !warnOnly) {
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
