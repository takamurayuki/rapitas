/**
 * mobile-assistant-split.test
 *
 * Pins the size limit of the split rapitas-mobile assistant service (task 1814).
 * Not responsible for Dart behaviour; `flutter test` covers that.
 *
 * NOTE: check-large-files.cjs does not look at .dart, so without this the 300-line
 * product limit on these files is enforced by convention only.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SERVICES = path.join(__dirname, '..', 'rapitas-mobile', 'lib', 'services');
const LIMIT = 300; // product-file limit from CLAUDE.md section 3

function lineCount(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
}

test('assistant_service.dart stays within the product line limit', () => {
  const n = lineCount(path.join(SERVICES, 'assistant_service.dart'));
  assert.ok(n <= LIMIT, `assistant_service.dart has ${n} lines`);
});

test('every assistant part file stays within the product line limit', () => {
  const dir = path.join(SERVICES, 'assistant');
  const parts = fs.readdirSync(dir).filter((f) => f.endsWith('.part.dart'));
  assert.ok(parts.length >= 6, `expected 6 part files, found ${parts.length}`);
  for (const f of parts) {
    const n = lineCount(path.join(dir, f));
    assert.ok(n <= LIMIT, `${f} has ${n} lines`);
  }
});

test('assistant_service.dart declares a part for every part file', () => {
  const dir = path.join(SERVICES, 'assistant');
  const src = fs.readFileSync(path.join(SERVICES, 'assistant_service.dart'), 'utf8');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.part.dart'))) {
    assert.ok(src.includes(`part 'assistant/${f}';`), `missing part declaration for ${f}`);
  }
});
