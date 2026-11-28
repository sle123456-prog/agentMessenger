#!/usr/bin/env node
// Print the CHANGELOG.md section for one version (default: the version in package.json).
// Used by the release workflow for the GitHub release text, and by the tests to make
// sure a version cannot be published without notes.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);

export function releaseNotes(version, changelog = readFileSync(new URL('CHANGELOG.md', root), 'utf8')) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`## ${version} `) || l.trim() === `## ${version}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## \S/.test(l));
  const body = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  return body || null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = process.argv[2] || JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version;
  const notes = releaseNotes(version.replace(/^v/, ''));
  if (!notes) {
    console.error(`CHANGELOG.md has no section "## ${version.replace(/^v/, '')} - <date>". Write one before releasing.`);
    process.exit(1);
  }
  console.log(notes);
}
