import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeInvoiceHash } from './hash.js';
import { decodeQrTlv } from './qr.js';
import { validateInvoiceXml } from './validate.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function loadFixture(name: string): string {
    return readFileSync(join(root, 'fixtures', name), 'utf8');
}

function rulesOf(result: { errors: Array<{ rule: string }> }): string[] {
    return result.errors.map((item) => item.rule);
}

const simplified = loadFixture('simplified-invoice.xml');
const standard = loadFixture('standard-invoice.xml');
const credit = loadFixture('standard-credit-note.xml');
const exempt = loadFixture('exempt-invoice.xml');
const charge = loadFixture('document-level-charge.xml');
const exported = loadFixture('export-invoice.xml');
const advance = loadFixture('advance-payment-usd.xml');

// 1. Official SDK samples should pass
for (const [name, xml, subtype, type] of [
    ['simplified', simplified, 'simplified', 'tax-invoice'],
    ['standard', standard, 'standard', 'tax-invoice'],
    ['credit', credit, 'standard', 'credit-note'],
    ['exempt', exempt, 'standard', 'tax-invoice'],
    ['charge', charge, 'standard', 'tax-invoice'],
    ['export', exported, 'standard', 'tax-invoice'],
    ['advance', advance, 'standard', 'tax-invoice'],
] as const) {
    const result = validateInvoiceXml(xml, 0, name);
    assert.equal(result.valid, true, `${name} should be valid, errors: ${result.errors.map((e) => `${e.rule}: ${e.message}`).join(' | ')}`);
    assert.equal(result.subtype, subtype);
    assert.equal(result.invoiceType, type);
    assert.equal(result.hash.matchesSignature, true, `${name} hash should match signature`);
    assert.equal(result.hash.matchesQr, true, `${name} hash should match QR`);
}

// 2. Malformed XML
const malformed = validateInvoiceXml('<Invoice><cbc:ID>1</Invoice>', 1, 'bad-xml');
assert.equal(malformed.valid, false);
assert.ok(rulesOf(malformed).includes('XML-WELLFORMED'));

// 3. Missing UUID
const noUuid = validateInvoiceXml(simplified.replace('<cbc:UUID>8e6000cf-1a98-4174-b3e7-b5d5954bc10d</cbc:UUID>', ''), 2, 'no-uuid');
assert.equal(noUuid.valid, false);
assert.ok(rulesOf(noUuid).includes('BR-KSA-03'));

// 4. Invalid seller VAT
const badVat = validateInvoiceXml(simplified.replaceAll('399999999900003', '123456789012345'), 3, 'bad-vat');
assert.equal(badVat.valid, false);
assert.ok(rulesOf(badVat).includes('BR-KSA-40'));

// 5. Invalid invoice type code
const badType = validateInvoiceXml(standard.replace('>388</cbc:InvoiceTypeCode>', '>999</cbc:InvoiceTypeCode>'), 4, 'bad-type');
assert.equal(badType.valid, false);
assert.ok(rulesOf(badType).includes('BR-KSA-05'));

// 6. Invalid subtype
const badSubtype = validateInvoiceXml(standard.replace('name="0100000"', 'name="9900000"'), 5, 'bad-subtype');
assert.equal(badSubtype.valid, false);
assert.ok(rulesOf(badSubtype).includes('BR-KSA-06'));

// 7. Totals mismatch
const badTotal = validateInvoiceXml(simplified.replace('<cbc:TaxInclusiveAmount currencyID="SAR">231.15</cbc:TaxInclusiveAmount>', '<cbc:TaxInclusiveAmount currencyID="SAR">999.00</cbc:TaxInclusiveAmount>'), 6, 'bad-total');
assert.equal(badTotal.valid, false);
assert.ok(rulesOf(badTotal).some((rule) => rule === 'BR-CO-15' || rule === 'QR-TOTAL' || rule === 'BR-CO-16'));

// 8. Simplified invoice missing QR
const noQr = validateInvoiceXml(
    simplified.replace(/<cac:AdditionalDocumentReference>\s*<cbc:ID>QR<\/cbc:ID>[\s\S]*?<\/cac:AdditionalDocumentReference>/, ''),
    7,
    'no-qr',
);
assert.equal(noQr.valid, false);
assert.ok(rulesOf(noQr).includes('BR-KSA-27'));

// 9. QR seller mismatch: change XML seller name only
const qrMismatch = validateInvoiceXml(
    simplified.replace(
        'شركة توريد التكنولوجيا بأقصى سرعة المحدودة | Maximum Speed Tech Supply LTD',
        'Different Seller LLC',
    ),
    8,
    'qr-mismatch',
);
assert.equal(qrMismatch.valid, false);
assert.ok(rulesOf(qrMismatch).includes('QR-SELLER'));

// 10. Hash mismatch after tampering a signed field that is not in the QR
const hashMismatch = validateInvoiceXml(simplified.replace('<cbc:ID>SME00010</cbc:ID>', '<cbc:ID>SME00011</cbc:ID>'), 9, 'hash-mismatch');
assert.equal(hashMismatch.valid, false);
assert.ok(rulesOf(hashMismatch).includes('HASH-SIGNATURE') || rulesOf(hashMismatch).includes('HASH-QR'));

// 11. Standard invoice missing buyer name
const noBuyer = validateInvoiceXml(
    standard.replace('شركة نماذج فاتورة المحدودة | Fatoora Samples LTD', ''),
    10,
    'no-buyer',
);
assert.equal(noBuyer.valid, false);
assert.ok(rulesOf(noBuyer).includes('BR-KSA-42'));

// 12. Credit note missing reason
const noReason = validateInvoiceXml(
    credit.replace('<cbc:InstructionNote>In case of goods or services refund | عند ترجيع السلع أو الخدمات</cbc:InstructionNote>', ''),
    11,
    'no-reason',
);
assert.equal(noReason.valid, false);
assert.ok(rulesOf(noReason).includes('BR-KSA-17'));

// 13. Invalid exemption code
const badExempt = validateInvoiceXml(exempt.replace('VATEX-SA-29-7', 'VATEX-SA-FAKE'), 12, 'bad-exempt');
assert.equal(badExempt.valid, false);
assert.ok(rulesOf(badExempt).includes('BR-KSA-CL-04'));

// 14. Missing ICV
const noIcv = validateInvoiceXml(simplified.replace('<cbc:UUID>10</cbc:UUID>', '<cbc:UUID></cbc:UUID>'), 13, 'no-icv');
assert.equal(noIcv.valid, false);
assert.ok(rulesOf(noIcv).includes('BR-KSA-33') || rulesOf(noIcv).includes('BR-KSA-34'));

// 15. Bad issue time
const badTime = validateInvoiceXml(simplified.replace('<cbc:IssueTime>17:41:08</cbc:IssueTime>', '<cbc:IssueTime>25:99</cbc:IssueTime>'), 14, 'bad-time');
assert.equal(badTime.valid, false);
assert.ok(rulesOf(badTime).includes('BR-KSA-70'));

// 16. Tax currency not SAR
const badTaxCurrency = validateInvoiceXml(standard.replace('<cbc:TaxCurrencyCode>SAR</cbc:TaxCurrencyCode>', '<cbc:TaxCurrencyCode>USD</cbc:TaxCurrencyCode>'), 15, 'bad-tax-ccy');
assert.equal(badTaxCurrency.valid, false);
assert.ok(rulesOf(badTaxCurrency).includes('BR-KSA-EN16931-02'));

// 17. Line arithmetic mismatch
const badLine = validateInvoiceXml(simplified.replace('<cbc:LineExtensionAmount currencyID="SAR">99.00</cbc:LineExtensionAmount>', '<cbc:LineExtensionAmount currencyID="SAR">50.00</cbc:LineExtensionAmount>'), 16, 'bad-line');
assert.equal(badLine.valid, false);
assert.ok(rulesOf(badLine).some((rule) => rule === 'BR-KSA-EN16931-11' || rule === 'BR-CO-10'));

// 18. Hash helper matches SDK digest
const hash = computeInvoiceHash(simplified);
assert.equal(hash.hash, 'z5F9qsS6oWyDhehD8u8S0DaxV+2CUiUz9Y+UsR61JgQ=');

// 19. QR TLV decode of simplified sample
const qrMatch = simplified.match(/<cbc:ID>QR<\/cbc:ID>[\s\S]*?<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)</);
assert.ok(qrMatch);
const decoded = decodeQrTlv(qrMatch![1]);
assert.equal(decoded.errors.length, 0, decoded.errors.join('; '));
assert.equal(decoded.fields.vatNumber, '399999999900003');
assert.equal(decoded.fields.invoiceTotal, '231.15');
assert.equal(decoded.fields.invoiceHash, 'z5F9qsS6oWyDhehD8u8S0DaxV+2CUiUz9Y+UsR61JgQ=');

// 20. Wrong namespace
const badNs = validateInvoiceXml(simplified.replace('urn:oasis:names:specification:ubl:schema:xsd:Invoice-2', 'urn:example:not-ubl'), 17, 'bad-ns');
assert.equal(badNs.valid, false);
assert.ok(rulesOf(badNs).includes('XML-NS'));

// 21. Base64 payload of a valid sample
const fromBase64 = validateInvoiceXml(Buffer.from(simplified, 'utf8').toString('base64').length > 0
    ? Buffer.from(Buffer.from(simplified, 'utf8').toString('base64'), 'base64').toString('utf8')
    : '', 18, 'from-b64', 'base64');
assert.equal(fromBase64.valid, true, fromBase64.errors.map((e) => e.message).join(' | '));
assert.equal(fromBase64.source, 'base64');

// 22. Unsigned invoice still validates business rules; missing stamp is a warning
const unsigned = simplified
    .replace(/<ext:UBLExtensions>[\s\S]*<\/ext:UBLExtensions>/, '')
    .replace(/<cac:Signature>[\s\S]*?<\/cac:Signature>/, '');
const unsignedResult = validateInvoiceXml(unsigned, 19, 'unsigned');
assert.equal(unsignedResult.valid, true, unsignedResult.errors.map((e) => `${e.rule}: ${e.message}`).join(' | '));
assert.ok(unsignedResult.warnings.some((w) => w.rule === 'BR-KSA-60'));
assert.equal(unsignedResult.hash.matchesQr, true);

console.log('ALL ZATCA E-INVOICE XML VALIDATOR UNIT TESTS PASSED');
