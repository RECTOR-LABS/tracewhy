#!/usr/bin/env node
// CI/local secret scan: fail on secret-shaped strings in tracked (and
// untracked-but-not-ignored) files. Never prints matched content.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { KEY_LIKE_PATTERN, keyLikeLabel, sha256Hex } from '../gate/lib.mjs';

// Fingerprints (sha256 of the exact matched substring) of known non-secret
// placeholder fixtures in docs of record; only these exact substrings are
// exempt. Any other key-shaped content still fails the scan.
const ALLOWED_MATCH_FINGERPRINTS = new Set([
  // implementation plan, Task 2 Step 1: redactUrl fixture placeholder (api_key=k + 16 digits)
  'b2d62e3f5d225e6916a76b599d9a766e4474e96866547f13b991f3e9118a895d',
]);
const globalKeyLikePattern = new RegExp(
  KEY_LIKE_PATTERN.source,
  `${KEY_LIKE_PATTERN.flags}g`,
);

const root = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim();
const files = execSync('git ls-files --cached --others --exclude-standard -z', {
  cwd: root,
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean);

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
    let disallowed = false;
    let allowed = false;
    for (const match of lines[index].matchAll(globalKeyLikePattern)) {
      if (ALLOWED_MATCH_FINGERPRINTS.has(sha256Hex(new TextEncoder().encode(match[0])))) {
        allowed = true;
      } else {
        disallowed = true;
      }
    }
    if (disallowed) {
      findings.push({ file: relative, line: index + 1, pattern: keyLikeLabel(lines[index]) });
    } else if (allowed) {
      console.log(`${relative}:${index + 1}: allowlisted fixture [REDACTED]`);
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
