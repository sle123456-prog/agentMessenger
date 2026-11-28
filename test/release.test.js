// A version cannot be published without release notes: the workflow takes the GitHub
// release text from CHANGELOG.md, and this keeps the two from drifting apart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { releaseNotes } from '../scripts/release-notes.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the current version has a changelog section with real content', () => {
  const notes = releaseNotes(pkg.version);
  assert.ok(notes, `CHANGELOG.md needs a "## ${pkg.version} - <date>" section before this version can be released`);
  assert.ok(notes.length > 80, 'release notes are too short to be useful');
  assert.match(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'), new RegExp(`^## ${pkg.version.replaceAll('.', '\\.')} - \\d{4}-\\d{2}-\\d{2}$`, 'm'));
});

test('a section is cut out exactly, and a missing version yields nothing', () => {
  const log = '# Log\n\nintro\n\n## 1.1.0 - 2027-01-02\n\n- new thing\n\n### Sub\n\n- detail\n\n## 1.0.0 - 2026-11-28\n\n- first\n';
  assert.equal(releaseNotes('1.1.0', log), '- new thing\n\n### Sub\n\n- detail');
  assert.equal(releaseNotes('1.0.0', log), '- first');
  assert.equal(releaseNotes('1.0', log), null); // no prefix matches
  assert.equal(releaseNotes('2.0.0', log), null);
  assert.equal(releaseNotes('3.0.0', '## 3.0.0 - 2027-01-01\n\n## 2.0.0 - 2026-12-01\n\n- x\n'), null); // empty section
});
