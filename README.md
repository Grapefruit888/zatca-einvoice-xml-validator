# ZATCA Phase 2 E-Invoice XML Validator — Saudi Fatoora UBL Checker

**[Run on Apify](https://apify.com/marwan2342354/zatca-einvoice-xml-validator)**

**مدقق فواتير زاتكا الإلكترونية (المرحلة الثانية) — Validate Saudi Fatoora Phase 2 invoice XML before you submit it.**

Validate one or more Saudi ZATCA (Fatoora) Phase 2 e-invoices offline. Paste UBL 2.1 XML, send Base64, or point at a URL, and get a clear per-invoice report: valid/invalid, invoice type, standard vs simplified subtype, rule IDs, XPath locations, extracted fields, recomputed totals, QR cross-checks and the invoice hash.

## What it does

- **Well-formed UBL 2.1 XML:** root `Invoice`/`CreditNote`, required namespaces, invoice type codes `388` / `381` / `383` / `386`, and the KSA-2 transaction subtype (`01` standard vs `02` simplified).
- **Mandatory Phase 2 fields:** UUID, ICV counter, PIH previous-invoice hash, issue date/time, seller VAT and CRN/other ID, seller national address, and buyer details where a standard invoice requires them.
- **VAT numbers:** Saudi 15-digit format starting and ending with `3` for seller, and for buyer when present on a non-export invoice.
- **VAT categories and exemptions:** `S` / `Z` / `E` / `O`, Saudi exemption reason codes (`VATEX-SA-*`), and document/line totals arithmetic with a small rounding tolerance.
- **Currency:** invoice currency consistency and SAR tax totals (`TaxCurrencyCode` must be `SAR`).
- **Simplified invoices:** QR AdditionalDocumentReference is required; the TLV is decoded and seller name, VAT number, timestamp, totals and invoice hash are cross-checked against the XML.
- **Invoice hash:** removes `UBLExtensions`, the QR reference and `Signature`, canonicalizes, SHA-256, Base64, then compares with the signature `DigestValue` and QR Tag 6 when those are present.
- **Bulk / batch:** process many invoices in one run via the `invoices` array (one output row per invoice).
- Runs offline on the XML you send. It does not call ZATCA APIs, clear invoices, or use certificates/private keys.

## Who it's for

- ERP and POS developers preparing ZATCA Phase 2 XML before clearance or reporting.
- Integrators who need a structured valid/invalid report with rule IDs instead of a raw Schematron dump.
- Teams testing standard invoices, simplified invoices, credit/debit notes, exports, exemptions and advance-payment invoices.
- AI agents and automation workflows (n8n, Make, Zapier, REST API / MCP) that need machine-readable validation results.

## Input example

The default prefill is the ZATCA SDK simplified sample invoice. You can also send Base64 or a URL:

```json
{
  "invoices": [
    {
      "id": "sdk-simplified",
      "xml": "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Invoice ...>...</Invoice>"
    },
    {
      "id": "from-base64",
      "base64": "PD94bWwgdmVyc2lvbj0iMS4wIi..."
    }
  ]
}
```

A single invoice can also be sent as top-level `xml`, `base64`, or `url`.

## Output example

One dataset row per invoice:

```json
{
  "index": 0,
  "id": "sdk-simplified",
  "valid": true,
  "invoiceType": "tax-invoice",
  "subtype": "simplified",
  "errors": [],
  "warnings": [],
  "extracted": {
    "invoiceNumber": "SME00010",
    "uuid": "8e6000cf-1a98-4174-b3e7-b5d5954bc10d",
    "sellerVat": "399999999900003",
    "icv": "10"
  },
  "totals": {
    "taxExclusiveAmount": 201,
    "taxAmount": 30.15,
    "taxInclusiveAmount": 231.15
  },
  "hash": {
    "computed": "z5F9qsS6oWyDhehD8u8S0DaxV+2CUiUz9Y+UsR61JgQ=",
    "matchesSignature": true,
    "matchesQr": true
  }
}
```

Invalid invoices return `valid: false` with `errors[]` items `{ rule, message, location }` instead of failing the whole run.

## Pricing

Suggested pay-per-event pricing, similar to the sibling ZATCA QR Actor: **$0.001 per Actor start + $0.004 per invoice validated**. For example, 1,000 invoices in one run would cost about **$4.00 + starts**. This is a suggestion only; set the live price in Apify Console. Batching many invoices into one run avoids repeated start fees.

## Limitations

- This is an **offline pre-submission checker**, not the official ZATCA SDK and not a substitute for Fatoora clearance/reporting.
- It does **not** call ZATCA APIs, onboard CSIDs, or handle certificates, private keys or ECDSA signature verification.
- It implements a practical subset of EN16931 BR-* / BR-CO-* / BR-S/Z/E/O-* and BR-KSA-* rules. It does **not** run the official UBL XSD or ZATCA Schematron files, so a `valid: true` result is not a guarantee that Fatoora will accept the invoice.
- Unsigned invoices can be checked. Missing cryptographic stamps are warnings because this Actor is meant to run before signing/submission.
- Standard invoices often receive the QR from ZATCA during clearance; a missing QR on a standard invoice is a warning. Simplified invoices must include the QR.
- Hash checking uses Canonical XML via `xml-crypto`. It matched the signed ZATCA SDK samples used in this repository. Unusual namespace or canonicalization edge cases are still possible; mismatches are reported as errors when a declared hash is present.
- URL download is limited to public `http`/`https` addresses, 2 MB, and a short timeout.

## Related Actors

- [ZATCA QR Code Generator & Validator](https://apify.com/marwan2342354/zatca-qr-validator-encoder) — encode, decode and validate Fatoora TLV QR payloads.
- [Saudi & GCC IBAN, VAT & CR Validator](https://apify.com/marwan2342354/gcc-iban-vat-cr-validator) — check Saudi/GCC IBANs, VAT numbers and CR numbers.

## FAQ

**Does it submit invoices to ZATCA?** No. It only validates XML offline.

**Can I validate unsigned XML?** Yes. Business-rule, totals, QR and hash-presence checks still run. Signature verification is out of scope.

**Are Arabic seller and buyer names supported?** Yes. XML is handled as UTF-8.

**Can I process many invoices at once?** Yes — pass them in the `invoices` array and get one output row per invoice.

---

Keywords: ZATCA, Fatoora, Saudi e-invoice, UBL 2.1, XML validator, Phase 2, BR-KSA, فاتورة إلكترونية, هيئة الزكاة والضريبة, مدقق فاتورة
