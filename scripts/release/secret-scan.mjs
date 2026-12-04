#!/usr/bin/env node
// CI/local secret scan: fail on secret-shaped strings in tracked (and
// untracked-but-not-ignored) files. Never prints matched content.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ALTERNATIVES = ['api[_-]?key', 'eyJ', 'sk-', 'Bearer ', 'bot[0-9]{6,}:'];
const KEY_LIKE_PATTERN = new RegExp(`(${ALTERNATIVES.join('|')})[A-Za-z0-9_-]{16,}`, 'i');

const root = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim();
const files = execSync('git ls-files --cached --others --exclude-standard -z', {
  cwd: root,
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean);

function matchedAlternative(line) {
  for (const alternative of ALTERNATIVES) {
    if (new RegExp(`(${alternative})[A-Za-z0-9_-]{16,}`, 'i').test(line)) return alternative;
  }
  return 'unknown';
}

const findings = [];
for (const relative of files) {
  let text;
  try {
    text = readFileSync(path.join(root, relative), 'utf8');
  } catch {
    continue;
  }
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    if (KEY_LIKE_PATTERN.test(lines[index])) {
      findings.push({ file: relative, line: index + 1, pattern: matchedAlternative(lines[index]) });
    }
  }
}

if (findings.length > 0) {
  for (const finding of findings) {
    console.log(`${finding.file}:${finding.line}: secret-like pattern "${finding.pattern}" [REDACTED]`);
  }
  console.error(`secret-scan: ${findings.length} finding(s) — remove the secret-shaped content.`);
  process.exit(1);
}
console.log(`secret-scan: ${files.length} files scanned, no secret-shaped strings.`);
