import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateInvoiceXml } from './validate.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function loadFixture(name: string): string {
    return readFileSync(join(root, 'fixtures', name), 'utf8');
}

const simplified = validateInvoiceXml(loadFixture('simplified-invoice.xml'), 0, 'smoke-simplified');
assert.equal(simplified.valid, true, `Smoke 1 failed: ${simplified.errors.map((e) => e.rule).join(', ')}`);
assert.equal(simplified.subtype, 'simplified');
assert.equal(simplified.hash.matchesSignature, true);

const standard = validateInvoiceXml(loadFixture('standard-invoice.xml'), 1, 'smoke-standard');
assert.equal(standard.valid, true, `Smoke 2 failed: ${standard.errors.map((e) => e.rule).join(', ')}`);
assert.equal(standard.subtype, 'standard');

const broken = validateInvoiceXml('<Invoice></Invoice>', 2, 'smoke-broken');
assert.equal(broken.valid, false, 'Smoke 3 failed: empty invoice should be invalid');
assert.ok(broken.errors.length > 0);

console.log('SMOKE TEST OK (3/3 samples passed)');
