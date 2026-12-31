import { computeInvoiceHash, declaredSignatureHash, FIRST_INVOICE_PIH, hashesEqual, isSha256Base64 } from './hash.js';
import {
    AMOUNT_TOLERANCE,
    amountsEqual,
    decimalPlaces,
    parseNumber,
    roundHalfUp,
} from './money.js';
import { decodeQrTlv, timestampsMatch } from './qr.js';
import type {
    ComputedTotals,
    ExtractedInvoice,
    Finding,
    HashCheck,
    InvoiceValidationResult,
    QrCheck,
} from './types.js';
import { HASH_METHOD } from './types.js';
import {
    attr,
    childrenNamed,
    descend,
    descendantsNamed,
    embeddedDocument,
    findAdditionalDocumentReference,
    firstNamed,
    localName,
    xmlnsDeclarations,
    parseXml,
    textOf,
    type XmlNode,
} from './xml.js';

const INVOICE_NS = 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2';
const CREDIT_NOTE_NS = 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2';
const CAC_NS = 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2';
const CBC_NS = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';

const VALID_TYPE_CODES = new Set(['388', '381', '383', '386']);
const SELLER_SCHEMES = new Set(['CRN', 'MOM', 'MLS', '700', 'SAG', 'OTH']);
const BUYER_SCHEMES = new Set(['TIN', 'CRN', 'MOM', 'MLS', '700', 'SAG', 'NAT', 'GCC', 'IQA', 'PAS', 'OTH']);
const VAT_CATEGORIES = new Set(['S', 'Z', 'E', 'O']);
const EXEMPTION_CODES: Record<string, Set<string>> = {
    E: new Set(['VATEX-SA-29', 'VATEX-SA-29-7', 'VATEX-SA-30']),
    Z: new Set([
        'VATEX-SA-32',
        'VATEX-SA-33',
        'VATEX-SA-34-1',
        'VATEX-SA-34-2',
        'VATEX-SA-34-3',
        'VATEX-SA-34-4',
        'VATEX-SA-34-5',
        'VATEX-SA-35',
        'VATEX-SA-36',
        'VATEX-SA-EDU',
        'VATEX-SA-HEA',
        'VATEX-SA-MLTRY',
    ]),
    O: new Set(['VATEX-SA-OOS']),
};
const PAYMENT_MEANS = new Set([
    '1', '10', '20', '30', '42', '48', '49', '57', '58', '59', '97',
]);
const ISO_CURRENCIES = new Set([
    'SAR', 'USD', 'EUR', 'GBP', 'AED', 'BHD', 'KWD', 'OMR', 'QAR', 'EGP', 'JOD',
    'CNY', 'JPY', 'INR', 'PKR', 'TRY', 'CHF', 'CAD', 'AUD', 'SGD', 'MYR',
]);
const SAUDI_VAT = /^3\d{13}3$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\dZ?$/;
const UUID_RE = /^[A-Za-z0-9-]+$/;
const SUBTYPE_RE = /^(01|02)[01]{5}$/;

class Collector {
    errors: Finding[] = [];
    warnings: Finding[] = [];

    error(rule: string, message: string, location: string): void {
        this.errors.push({ rule, message, location });
    }

    warn(rule: string, message: string, location: string): void {
        this.warnings.push({ rule, message, location });
    }
}

interface AllowanceCharge {
    node: XmlNode;
    charge: boolean;
    amount: number | null;
    category: string;
    percent: number | null;
    location: string;
}

interface InvoiceLine {
    node: XmlNode;
    index: number;
    id: string;
    quantity: number | null;
    lineNet: number | null;
    price: number | null;
    baseQuantity: number | null;
    category: string;
    percent: number | null;
    lineVat: number | null;
    lineWithVat: number | null;
    allowances: AllowanceCharge[];
    charges: AllowanceCharge[];
    isPrepayment: boolean;
    location: string;
}

function emptyExtracted(): ExtractedInvoice {
    return {
        invoiceNumber: null,
        uuid: null,
        issueDate: null,
        issueTime: null,
        invoiceTypeCode: null,
        invoiceTypeName: null,
        profileId: null,
        documentCurrency: null,
        taxCurrency: null,
        icv: null,
        pih: null,
        sellerName: null,
        sellerVat: null,
        sellerId: null,
        sellerIdScheme: null,
        buyerName: null,
        buyerVat: null,
        supplyDate: null,
        lineCount: 0,
    };
}

function emptyTotals(): ComputedTotals {
    return {
        lineExtensionAmount: null,
        allowanceTotalAmount: null,
        chargeTotalAmount: null,
        taxExclusiveAmount: null,
        taxAmount: null,
        taxAmountSar: null,
        taxInclusiveAmount: null,
        prepaidAmount: null,
        payableRoundingAmount: null,
        payableAmount: null,
        sumOfLineNetAmounts: null,
        sumOfDocumentAllowances: null,
        sumOfDocumentCharges: null,
    };
}

function emptyQr(): QrCheck {
    return { present: false, decoded: false, fields: {}, matches: {} };
}

function emptyHash(): HashCheck {
    return {
        computed: null,
        declaredInSignature: null,
        declaredInQr: null,
        matchesSignature: null,
        matchesQr: null,
        method: HASH_METHOD,
        reliable: true,
        note: 'Hash is computed with the ZATCA transform: remove UBLExtensions, QR and Signature, canonicalize, SHA-256, Base64.',
    };
}

function todayInRiyadh(): string {
    const riyadh = new Date(Date.now() + 3 * 60 * 60 * 1000);
    return riyadh.toISOString().slice(0, 10);
}

function isValidDate(value: string): boolean {
    if (!DATE_RE.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function chargeIndicator(node: XmlNode): boolean | null {
    const raw = textOf(firstNamed(node, 'ChargeIndicator')).toLowerCase();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return null;
}

function taxCategoryOf(node: XmlNode | null): { id: string; percent: number | null; exemptionCode: string; exemptionReason: string } {
    const category = firstNamed(node, 'TaxCategory') ?? firstNamed(node, 'ClassifiedTaxCategory');
    return {
        id: textOf(firstNamed(category, 'ID')),
        percent: parseNumber(textOf(firstNamed(category, 'Percent'))),
        exemptionCode: textOf(firstNamed(category, 'TaxExemptionReasonCode')),
        exemptionReason: textOf(firstNamed(category, 'TaxExemptionReason')),
    };
}

function parseAllowance(node: XmlNode, location: string): AllowanceCharge {
    const indicator = chargeIndicator(node);
    const tax = taxCategoryOf(node);
    return {
        node,
        charge: indicator === true,
        amount: parseNumber(textOf(firstNamed(node, 'Amount'))),
        category: tax.id,
        percent: tax.percent,
        location,
    };
}

function invoiceLines(root: XmlNode): XmlNode[] {
    const lines = childrenNamed(root, 'InvoiceLine');
    return lines.length > 0 ? lines : childrenNamed(root, 'CreditNoteLine');
}

function documentTaxTotals(root: XmlNode): XmlNode[] {
    return childrenNamed(root, 'TaxTotal');
}

function amountOf(node: XmlNode | null, child: string): number | null {
    return parseNumber(textOf(firstNamed(node, child)));
}

function checkDecimals(collector: Collector, rule: string, value: string, location: string, max = 2): void {
    if (!value) return;
    if (parseNumber(value) == null) {
        collector.error(rule, `Value '${value}' is not a valid number.`, location);
        return;
    }
    if (decimalPlaces(value) > max) {
        collector.error(rule, `Value '${value}' has more than ${max} decimal places.`, location);
    }
}

function requireText(collector: Collector, rule: string, value: string, message: string, location: string): boolean {
    if (!value) {
        collector.error(rule, message, location);
        return false;
    }
    return true;
}

function invoiceTypeLabel(code: string | null): string | null {
    if (code === '388') return 'tax-invoice';
    if (code === '381') return 'credit-note';
    if (code === '383') return 'debit-note';
    if (code === '386') return 'prepayment-invoice';
    return code;
}

function subtypeLabel(name: string | null): string | null {
    if (!name || name.length < 2) return null;
    if (name.startsWith('01')) return 'standard';
    if (name.startsWith('02')) return 'simplified';
    return null;
}

export function validateInvoiceXml(
    xml: string,
    index = 0,
    id: string | null = null,
    source: InvoiceValidationResult['source'] = 'xml',
): InvoiceValidationResult {
    const collector = new Collector();
    const extracted = emptyExtracted();
    const totals = emptyTotals();
    const qr: QrCheck = emptyQr();
    const hash: HashCheck = emptyHash();

    const trimmed = xml.replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
        collector.error('XML-EMPTY', 'Invoice XML is empty.', '/');
        return finish(index, id, source, collector, extracted, totals, qr, hash, null, null);
    }

    const parsed = parseXml(trimmed);
    if (!parsed.wellFormed || !parsed.root) {
        const detail = parsed.parseErrors[0] || 'XML is not well-formed.';
        collector.error('XML-WELLFORMED', `Invoice XML is not well-formed: ${detail}`, '/');
        return finish(index, id, source, collector, extracted, totals, qr, hash, null, null);
    }

    const root = parsed.root;
    const rootName = localName(root);
    if (rootName !== 'Invoice' && rootName !== 'CreditNote') {
        collector.error('XML-ROOT', `Root element must be Invoice or CreditNote, found '${rootName}'.`, `/${rootName}`);
        return finish(index, id, source, collector, extracted, totals, qr, hash, null, null);
    }

    const ns = xmlnsDeclarations(root);
    const expectedRootNs = rootName === 'CreditNote' ? CREDIT_NOTE_NS : INVOICE_NS;
    if ((root.namespaceURI || ns['']) !== expectedRootNs) {
        collector.error(
            'XML-NS',
            `Root namespace must be ${expectedRootNs}.`,
            `/${rootName}`,
        );
    }
    if (ns.cac !== CAC_NS) {
        collector.error('XML-NS-CAC', `Missing or incorrect cac namespace (${CAC_NS}).`, `/${rootName}`);
    }
    if (ns.cbc !== CBC_NS) {
        collector.error('XML-NS-CBC', `Missing or incorrect cbc namespace (${CBC_NS}).`, `/${rootName}`);
    }

    const loc = (path: string) => `/${rootName}${path}`;

    extracted.profileId = textOf(firstNamed(root, 'ProfileID')) || null;
    extracted.invoiceNumber = textOf(firstNamed(root, 'ID')) || null;
    extracted.uuid = textOf(firstNamed(root, 'UUID')) || null;
    extracted.issueDate = textOf(firstNamed(root, 'IssueDate')) || null;
    extracted.issueTime = textOf(firstNamed(root, 'IssueTime')) || null;
    const typeNode = firstNamed(root, rootName === 'CreditNote' ? 'CreditNoteTypeCode' : 'InvoiceTypeCode')
        ?? firstNamed(root, 'InvoiceTypeCode');
    extracted.invoiceTypeCode = textOf(typeNode) || null;
    extracted.invoiceTypeName = attr(typeNode, 'name') || null;
    extracted.documentCurrency = textOf(firstNamed(root, 'DocumentCurrencyCode')) || null;
    extracted.taxCurrency = textOf(firstNamed(root, 'TaxCurrencyCode')) || null;

    const icvRef = findAdditionalDocumentReference(root, 'ICV');
    const pihRef = findAdditionalDocumentReference(root, 'PIH');
    const qrRef = findAdditionalDocumentReference(root, 'QR');
    extracted.icv = textOf(firstNamed(icvRef, 'UUID')) || null;
    extracted.pih = embeddedDocument(pihRef) || null;

    const supplierParty = descend(root, ['AccountingSupplierParty', 'Party']);
    const customerParty = descend(root, ['AccountingCustomerParty', 'Party']);
    extracted.sellerName = textOf(descend(supplierParty, ['PartyLegalEntity', 'RegistrationName'])) || null;
    extracted.sellerVat = textOf(descend(supplierParty, ['PartyTaxScheme', 'CompanyID'])) || null;
    const sellerIdNode = descend(supplierParty, ['PartyIdentification', 'ID']);
    extracted.sellerId = textOf(sellerIdNode) || null;
    extracted.sellerIdScheme = attr(sellerIdNode, 'schemeID') || null;
    extracted.buyerName = textOf(descend(customerParty, ['PartyLegalEntity', 'RegistrationName'])) || null;
    extracted.buyerVat = textOf(descend(customerParty, ['PartyTaxScheme', 'CompanyID'])) || null;
    extracted.supplyDate = textOf(descend(root, ['Delivery', 'ActualDeliveryDate'])) || null;

    const subtype = subtypeLabel(extracted.invoiceTypeName);
    const isSimplified = subtype === 'simplified';
    const isStandard = subtype === 'standard';
    const typeCode = extracted.invoiceTypeCode;
    const isCreditOrDebit = typeCode === '381' || typeCode === '383';
    const flags = extracted.invoiceTypeName ?? '';
    const isExport = flags.length >= 5 && flags[4] === '1';
    const isSummary = flags.length >= 6 && flags[5] === '1';
    const isSelfBilled = flags.length >= 7 && flags[6] === '1';

    // Header / integrity
    requireText(collector, 'BR-02', extracted.invoiceNumber ?? '', 'An Invoice shall have an Invoice number (BT-1).', loc('/cbc:ID'));
    requireText(collector, 'BR-03', extracted.issueDate ?? '', 'An Invoice shall have an Invoice issue date (BT-2).', loc('/cbc:IssueDate'));
    requireText(collector, 'BR-04', typeCode ?? '', 'An Invoice shall have an Invoice type code (BT-3).', loc('/cbc:InvoiceTypeCode'));
    requireText(collector, 'BR-05', extracted.documentCurrency ?? '', 'An Invoice shall have an Invoice currency code (BT-5).', loc('/cbc:DocumentCurrencyCode'));
    requireText(collector, 'BR-06', extracted.sellerName ?? '', 'An Invoice shall contain the Seller name (BT-27).', loc('/cac:AccountingSupplierParty/cac:Party/cac:PartyLegalEntity/cbc:RegistrationName'));

    if (!firstNamed(root, 'AccountingSupplierParty') || !descend(supplierParty, ['PostalAddress'])) {
        collector.error('BR-08', 'An Invoice shall contain the Seller postal address (BG-5).', loc('/cac:AccountingSupplierParty/cac:Party/cac:PostalAddress'));
    }
    const sellerCountry = textOf(descend(supplierParty, ['PostalAddress', 'Country', 'IdentificationCode']));
    requireText(collector, 'BR-09', sellerCountry, 'The Seller postal address shall contain a Seller country code (BT-40).', loc('/cac:AccountingSupplierParty/cac:Party/cac:PostalAddress/cac:Country/cbc:IdentificationCode'));

    if (extracted.profileId && extracted.profileId !== 'reporting:1.0') {
        collector.error('BR-KSA-EN16931-01', 'Business process (BT-23) must be "reporting:1.0".', loc('/cbc:ProfileID'));
    } else if (!extracted.profileId) {
        collector.error('BR-KSA-EN16931-01', 'Business process (BT-23) must be "reporting:1.0".', loc('/cbc:ProfileID'));
    }

    if (!extracted.uuid) {
        collector.error('BR-KSA-03', 'The invoice must contain a unique identifier (UUID) (KSA-1).', loc('/cbc:UUID'));
    } else if (!UUID_RE.test(extracted.uuid)) {
        collector.error('BR-KSA-03', 'UUID must contain only letters, digits, and dashes.', loc('/cbc:UUID'));
    }

    if (extracted.issueDate) {
        if (!isValidDate(extracted.issueDate)) {
            collector.error('BR-KSA-F-01', 'Issue date must be formatted YYYY-MM-DD.', loc('/cbc:IssueDate'));
        } else if (extracted.issueDate > todayInRiyadh()) {
            collector.error('BR-KSA-04', 'The document issue date (BT-2) must be less than or equal to the current date.', loc('/cbc:IssueDate'));
        }
    }

    if (!extracted.issueTime) {
        collector.error('BR-KSA-70', 'The invoice must contain an Invoice issue time (KSA-25).', loc('/cbc:IssueTime'));
    } else if (!TIME_RE.test(extracted.issueTime)) {
        collector.error('BR-KSA-70', 'Issue time must be hh:mm:ss or hh:mm:ssZ.', loc('/cbc:IssueTime'));
    }

    if (typeCode && !VALID_TYPE_CODES.has(typeCode)) {
        collector.error('BR-KSA-05', `Invoice type code '${typeCode}' is not a KSA electronic invoice code (388, 381, 383, 386).`, loc('/cbc:InvoiceTypeCode'));
    }

    if (!extracted.invoiceTypeName) {
        collector.error('BR-KSA-06', 'The invoice transaction code (KSA-2) must exist on InvoiceTypeCode/@name.', loc('/cbc:InvoiceTypeCode/@name'));
    } else if (!SUBTYPE_RE.test(extracted.invoiceTypeName)) {
        collector.error('BR-KSA-06', `Invoice transaction code '${extracted.invoiceTypeName}' must match NNPNESB (01/02 followed by five 0/1 flags).`, loc('/cbc:InvoiceTypeCode/@name'));
    }

    if (isExport && isSelfBilled) {
        collector.error('BR-KSA-07', 'Self-billing is not allowed for export invoices.', loc('/cbc:InvoiceTypeCode/@name'));
    }
    if (isSimplified && flags.length === 7) {
        if (flags[4] === '1' || flags[6] === '1') {
            collector.error('BR-KSA-31', 'Simplified invoices may only use third-party, nominal, or summary flags.', loc('/cbc:InvoiceTypeCode/@name'));
        }
    }

    if (!extracted.taxCurrency) {
        collector.error('BR-KSA-68', 'Tax currency code (BT-6) must exist in an invoice.', loc('/cbc:TaxCurrencyCode'));
    } else if (extracted.taxCurrency !== 'SAR') {
        collector.error('BR-KSA-EN16931-02', 'VAT accounting currency code (BT-6) must be SAR.', loc('/cbc:TaxCurrencyCode'));
    }

    if (extracted.documentCurrency && !ISO_CURRENCIES.has(extracted.documentCurrency)) {
        collector.warn('BR-CL-04', `Document currency '${extracted.documentCurrency}' is not in the Actor's ISO 4217 subset.`, loc('/cbc:DocumentCurrencyCode'));
    }

    // Seller identity and address
    if (!extracted.sellerId) {
        collector.error('BR-KSA-08', 'Seller identification (BT-29) must exist with a scheme ID (CRN, MOM, MLS, 700, SAG, OTH).', loc('/cac:AccountingSupplierParty/cac:Party/cac:PartyIdentification/cbc:ID'));
    } else {
        if (!extracted.sellerIdScheme || !SELLER_SCHEMES.has(extracted.sellerIdScheme)) {
            collector.error('BR-KSA-08', `Seller identification scheme '${extracted.sellerIdScheme ?? ''}' is not allowed.`, loc('/cac:AccountingSupplierParty/cac:Party/cac:PartyIdentification/cbc:ID/@schemeID'));
        }
        if (!/^[A-Za-z0-9]+$/.test(extracted.sellerId)) {
            collector.error('BR-KSA-08', 'Seller identification must contain only alphanumeric characters.', loc('/cac:AccountingSupplierParty/cac:Party/cac:PartyIdentification/cbc:ID'));
        }
    }

    const sellerAddress = descend(supplierParty, ['PostalAddress']);
    const sellerStreet = textOf(firstNamed(sellerAddress, 'StreetName'));
    const sellerBuilding = textOf(firstNamed(sellerAddress, 'BuildingNumber'));
    const sellerCity = textOf(firstNamed(sellerAddress, 'CityName'));
    const sellerDistrict = textOf(firstNamed(sellerAddress, 'CitySubdivisionName'));
    const sellerPostal = textOf(firstNamed(sellerAddress, 'PostalZone'));
    if (!sellerStreet || !sellerBuilding || !sellerPostal || !sellerCity || !sellerDistrict || !sellerCountry) {
        collector.error('BR-KSA-09', 'Seller address must contain street, building number, postal code, city, district and country.', loc('/cac:AccountingSupplierParty/cac:Party/cac:PostalAddress'));
    }
    if (sellerBuilding && !/^\d{4}$/.test(sellerBuilding)) {
        collector.error('BR-KSA-37', 'Seller address building number must contain 4 digits.', loc('/cac:AccountingSupplierParty/cac:Party/cac:PostalAddress/cbc:BuildingNumber'));
    }
    if (sellerPostal && !/^\d{5}$/.test(sellerPostal)) {
        collector.error('BR-KSA-66', 'Seller postal code must be 5 digits.', loc('/cac:AccountingSupplierParty/cac:Party/cac:PostalAddress/cbc:PostalZone'));
    }

    if (!extracted.sellerVat) {
        collector.error('BR-KSA-39', 'The invoice must contain the seller VAT registration number (BT-31).', loc('/cac:AccountingSupplierParty/cac:Party/cac:PartyTaxScheme/cbc:CompanyID'));
    } else if (!SAUDI_VAT.test(extracted.sellerVat)) {
        collector.error('BR-KSA-40', 'Seller VAT number must contain 15 digits starting and ending with 3.', loc('/cac:AccountingSupplierParty/cac:Party/cac:PartyTaxScheme/cbc:CompanyID'));
    }

    // Buyer
    if (isStandard) {
        requireText(collector, 'BR-KSA-42', extracted.buyerName ?? '', 'Buyer name (BT-44) must be present on a standard tax invoice.', loc('/cac:AccountingCustomerParty/cac:Party/cac:PartyLegalEntity/cbc:RegistrationName'));
        if (!descend(customerParty, ['PostalAddress'])) {
            collector.error('BR-10', 'A standard invoice shall contain the Buyer postal address (BG-8).', loc('/cac:AccountingCustomerParty/cac:Party/cac:PostalAddress'));
        }
        const buyerAddress = descend(customerParty, ['PostalAddress']);
        const buyerStreet = textOf(firstNamed(buyerAddress, 'StreetName'));
        const buyerCity = textOf(firstNamed(buyerAddress, 'CityName'));
        const buyerCountry = textOf(descend(buyerAddress, ['Country', 'IdentificationCode']));
        if (!buyerStreet || !buyerCity || !buyerCountry) {
            collector.error('BR-KSA-10', 'Buyer address must contain street, city and country code.', loc('/cac:AccountingCustomerParty/cac:Party/cac:PostalAddress'));
        }
        if (buyerCountry === 'SA') {
            const buyerBuilding = textOf(firstNamed(buyerAddress, 'BuildingNumber'));
            const buyerPostal = textOf(firstNamed(buyerAddress, 'PostalZone'));
            const buyerDistrict = textOf(firstNamed(buyerAddress, 'CitySubdivisionName'));
            if (!buyerStreet || !buyerBuilding || !buyerPostal || !buyerCity || !buyerDistrict) {
                collector.error('BR-KSA-63', 'If the buyer country is SA, street, building number, postal code, city and district are mandatory.', loc('/cac:AccountingCustomerParty/cac:Party/cac:PostalAddress'));
            }
            if (buyerPostal && !/^\d{5}$/.test(buyerPostal)) {
                collector.error('BR-KSA-67', 'Buyer postal code must be 5 digits when buyer country is SA.', loc('/cac:AccountingCustomerParty/cac:Party/cac:PostalAddress/cbc:PostalZone'));
            }
        }
        if (!extracted.buyerVat) {
            const buyerIdNode = descend(customerParty, ['PartyIdentification', 'ID']);
            const buyerId = textOf(buyerIdNode);
            const buyerScheme = attr(buyerIdNode, 'schemeID');
            if (!buyerId) {
                collector.error('BR-KSA-81', 'A standard invoice without a buyer VAT number must contain another buyer ID (BT-46).', loc('/cac:AccountingCustomerParty/cac:Party/cac:PartyIdentification/cbc:ID'));
            } else if (!buyerScheme || !BUYER_SCHEMES.has(buyerScheme)) {
                collector.error('BR-KSA-14', `Buyer identification scheme '${buyerScheme}' is not allowed.`, loc('/cac:AccountingCustomerParty/cac:Party/cac:PartyIdentification/cbc:ID/@schemeID'));
            }
        }
    }

    if (extracted.buyerVat && !isExport && !SAUDI_VAT.test(extracted.buyerVat)) {
        collector.error('BR-KSA-44', 'Buyer VAT number must contain 15 digits starting and ending with 3.', loc('/cac:AccountingCustomerParty/cac:Party/cac:PartyTaxScheme/cbc:CompanyID'));
    }
    if (isExport && extracted.buyerVat) {
        collector.error('BR-KSA-46', 'Buyer VAT number must not exist on an export invoice.', loc('/cac:AccountingCustomerParty/cac:Party/cac:PartyTaxScheme/cbc:CompanyID'));
    }
    if (isSimplified && isSummary) {
        requireText(collector, 'BR-KSA-71', extracted.buyerName ?? '', 'A simplified summary invoice must contain the buyer name.', loc('/cac:AccountingCustomerParty/cac:Party/cac:PartyLegalEntity/cbc:RegistrationName'));
        const supplyEnd = textOf(descend(root, ['Delivery', 'LatestDeliveryDate']));
        if (!extracted.supplyDate || !supplyEnd) {
            collector.error('BR-KSA-72', 'A simplified summary invoice must contain supply date and supply end date.', loc('/cac:Delivery'));
        }
    }

    if (isStandard && typeCode === '388' && !extracted.supplyDate) {
        collector.error('BR-KSA-15', 'A standard tax invoice (388 / 01) must contain the supply date (KSA-5).', loc('/cac:Delivery/cbc:ActualDeliveryDate'));
    }
    if (extracted.supplyDate && !isValidDate(extracted.supplyDate)) {
        collector.error('BR-KSA-F-01', 'Supply date must be formatted YYYY-MM-DD.', loc('/cac:Delivery/cbc:ActualDeliveryDate'));
    }
    const supplyEnd = textOf(descend(root, ['Delivery', 'LatestDeliveryDate']));
    if (supplyEnd) {
        if (!extracted.supplyDate) {
            collector.error('BR-KSA-35', 'If a supply end date is present, the supply date must also be present.', loc('/cac:Delivery/cbc:ActualDeliveryDate'));
        } else if (isValidDate(supplyEnd) && isValidDate(extracted.supplyDate) && supplyEnd < extracted.supplyDate) {
            collector.error('BR-KSA-36', 'Supply end date must be greater than or equal to the supply date.', loc('/cac:Delivery/cbc:LatestDeliveryDate'));
        }
    }

    // ICV / PIH / signature
    if (!extracted.icv) {
        collector.error('BR-KSA-33', 'Each invoice must have an invoice counter value (ICV / KSA-16).', loc('/cac:AdditionalDocumentReference[cbc:ID="ICV"]/cbc:UUID'));
    } else if (!/^\d+$/.test(extracted.icv)) {
        collector.error('BR-KSA-34', 'The invoice counter value (KSA-16) must contain only digits.', loc('/cac:AdditionalDocumentReference[cbc:ID="ICV"]/cbc:UUID'));
    }

    if (!extracted.pih) {
        collector.error('BR-KSA-61', 'Previous invoice hash (PIH / KSA-13) must exist.', loc('/cac:AdditionalDocumentReference[cbc:ID="PIH"]'));
    } else if (!isSha256Base64(extracted.pih)) {
        collector.error('BR-KSA-26', 'Previous invoice hash must be a Base64-encoded SHA-256 value.', loc('/cac:AdditionalDocumentReference[cbc:ID="PIH"]/cac:Attachment/cbc:EmbeddedDocumentBinaryObject'));
    } else if (extracted.icv === '1' && extracted.pih !== FIRST_INVOICE_PIH) {
        collector.warn('BR-KSA-26', 'ICV is 1 but PIH is not the ZATCA first-invoice hash of "0". Confirm this is intentional.', loc('/cac:AdditionalDocumentReference[cbc:ID="PIH"]'));
    }

    const signature = firstNamed(root, 'Signature');
    const extensions = firstNamed(root, 'UBLExtensions');
    if (signature) {
        const sigId = textOf(firstNamed(signature, 'ID'));
        const sigMethod = textOf(firstNamed(signature, 'SignatureMethod'));
        if (sigId && sigId !== 'urn:oasis:names:specification:ubl:signature:Invoice') {
            collector.error('BR-KSA-29', 'Signature ID must be urn:oasis:names:specification:ubl:signature:Invoice.', loc('/cac:Signature/cbc:ID'));
        }
        if (sigMethod && sigMethod !== 'urn:oasis:names:specification:ubl:dsig:enveloped:xades') {
            collector.error('BR-KSA-30', 'Signature method must be urn:oasis:names:specification:ubl:dsig:enveloped:xades.', loc('/cac:Signature/cbc:SignatureMethod'));
        }
    } else if (isSimplified) {
        collector.warn('BR-KSA-60', 'Simplified invoices submitted to ZATCA must carry a cryptographic stamp. This unsigned invoice can still be checked offline before signing.', loc('/cac:Signature'));
    } else {
        collector.warn('BR-KSA-60', 'No cryptographic stamp is present. Standard invoices are typically stamped by ZATCA during clearance; simplified invoices must be stamped before reporting.', loc('/cac:Signature'));
    }
    if (extensions) {
        const sigInfoId = textOf(descend(extensions, ['UBLExtension', 'ExtensionContent', 'UBLDocumentSignatures', 'SignatureInformation', 'ID']));
        if (sigInfoId && sigInfoId !== 'urn:oasis:names:specification:ubl:signature:1') {
            collector.error('BR-KSA-28', 'Cryptographic stamp signature information ID must be urn:oasis:names:specification:ubl:signature:1.', loc('/ext:UBLExtensions'));
        }
    }

    // Payment means, credit/debit
    for (const [i, means] of childrenNamed(root, 'PaymentMeans').entries()) {
        const code = textOf(firstNamed(means, 'PaymentMeansCode'));
        if (!code) {
            collector.error('BR-49', 'A Payment instruction shall specify the Payment means type code (BT-81).', loc(`/cac:PaymentMeans[${i + 1}]/cbc:PaymentMeansCode`));
        } else if (!PAYMENT_MEANS.has(code)) {
            collector.error('BR-KSA-16', `Payment means code '${code}' is not in the KSA subset of UNTDID 4461.`, loc(`/cac:PaymentMeans[${i + 1}]/cbc:PaymentMeansCode`));
        }
        if (isCreditOrDebit && !textOf(firstNamed(means, 'InstructionNote'))) {
            collector.error('BR-KSA-17', 'Debit and credit notes must contain the reason for issuing (KSA-10).', loc(`/cac:PaymentMeans[${i + 1}]/cbc:InstructionNote`));
        }
    }
    if (isCreditOrDebit) {
        const billingId = textOf(descend(root, ['BillingReference', 'InvoiceDocumentReference', 'ID']));
        if (!billingId) {
            collector.error('BR-KSA-56', 'Credit and debit notes must contain the preceding invoice reference (BT-25).', loc('/cac:BillingReference/cac:InvoiceDocumentReference/cbc:ID'));
        }
        if (childrenNamed(root, 'PaymentMeans').length === 0) {
            collector.error('BR-KSA-17', 'Debit and credit notes must contain the reason for issuing (KSA-10).', loc('/cac:PaymentMeans/cbc:InstructionNote'));
        }
    }

    // Lines and allowances
    const linesNodes = invoiceLines(root);
    extracted.lineCount = linesNodes.length;
    if (linesNodes.length === 0) {
        collector.error('BR-16', 'An Invoice shall have at least one Invoice line (BG-25).', loc('/cac:InvoiceLine'));
    }

    const parsedLines: InvoiceLine[] = [];
    for (const [i, line] of linesNodes.entries()) {
        const lineLoc = loc(`/cac:InvoiceLine[${i + 1}]`);
        const lineId = textOf(firstNamed(line, 'ID'));
        const qtyText = textOf(firstNamed(line, 'InvoicedQuantity')) || textOf(firstNamed(line, 'CreditedQuantity'));
        const lineNetText = textOf(firstNamed(line, 'LineExtensionAmount'));
        const itemName = textOf(descend(line, ['Item', 'Name']));
        const price = parseNumber(textOf(descend(line, ['Price', 'PriceAmount'])));
        const baseQtyText = textOf(descend(line, ['Price', 'BaseQuantity']));
        const tax = taxCategoryOf(firstNamed(line, 'Item'));
        const lineTax = firstNamed(line, 'TaxTotal');
        const prepaymentRef = childrenNamed(line, 'DocumentReference').find((ref) => textOf(firstNamed(ref, 'DocumentTypeCode')) === '386');

        requireText(collector, 'BR-21', lineId, 'Each Invoice line shall have an Invoice line identifier (BT-126).', `${lineLoc}/cbc:ID`);
        requireText(collector, 'BR-22', qtyText, 'Each Invoice line shall have an Invoiced quantity (BT-129).', `${lineLoc}/cbc:InvoicedQuantity`);
        requireText(collector, 'BR-24', lineNetText, 'Each Invoice line shall have an Invoice line net amount (BT-131).', `${lineLoc}/cbc:LineExtensionAmount`);
        requireText(collector, 'BR-25', itemName, 'Each Invoice line shall contain the Item name (BT-153).', `${lineLoc}/cac:Item/cbc:Name`);
        if (price == null) {
            collector.error('BR-26', 'Each Invoice line shall contain the Item net price (BT-146).', `${lineLoc}/cac:Price/cbc:PriceAmount`);
        }
        if (!tax.id) {
            collector.error('BR-CO-04', 'Each Invoice line shall be categorized with an Invoiced item VAT category code (BT-151).', `${lineLoc}/cac:Item/cac:ClassifiedTaxCategory/cbc:ID`);
        } else if (!VAT_CATEGORIES.has(tax.id)) {
            collector.error('BR-KSA-18', `VAT category code '${tax.id}' must be one of S, Z, E, O.`, `${lineLoc}/cac:Item/cac:ClassifiedTaxCategory/cbc:ID`);
        }

        if (tax.percent != null && (tax.percent < 0 || tax.percent > 100 || decimalPlaces(String(tax.percent)) > 2 && textOf(descend(line, ['Item', 'ClassifiedTaxCategory', 'Percent'])).includes('.'))) {
            const rawPercent = textOf(descend(line, ['Item', 'ClassifiedTaxCategory', 'Percent']));
            if (rawPercent && (parseNumber(rawPercent) == null || (parseNumber(rawPercent) ?? 0) < 0 || (parseNumber(rawPercent) ?? 0) > 100 || decimalPlaces(rawPercent) > 2)) {
                collector.error('BR-KSA-DEC-02', 'VAT rates must be from 0.00 to 100.00 with at most two decimals.', `${lineLoc}/cac:Item/cac:ClassifiedTaxCategory/cbc:Percent`);
            }
        }

        if (tax.id === 'S' && (tax.percent == null || tax.percent <= 0)) {
            collector.error('BR-S-05', 'Standard-rated invoice lines must have a VAT rate greater than zero.', `${lineLoc}/cac:Item/cac:ClassifiedTaxCategory/cbc:Percent`);
        }
        if ((tax.id === 'Z' || tax.id === 'E' || tax.id === 'O') && tax.percent != null && tax.percent !== 0) {
            collector.error(tax.id === 'Z' ? 'BR-Z-05' : tax.id === 'E' ? 'BR-E-05' : 'BR-KSA-11', `VAT category ${tax.id} must use VAT rate 0.`, `${lineLoc}/cac:Item/cac:ClassifiedTaxCategory/cbc:Percent`);
        }

        const lineAllowances: AllowanceCharge[] = [];
        const lineCharges: AllowanceCharge[] = [];
        for (const [j, ac] of childrenNamed(line, 'AllowanceCharge').entries()) {
            const parsedAc = parseAllowance(ac, `${lineLoc}/cac:AllowanceCharge[${j + 1}]`);
            if (chargeIndicator(ac) == null) {
                collector.error('BR-KSA-F-02', 'Allowance/Charge indicator must be true or false.', `${parsedAc.location}/cbc:ChargeIndicator`);
            }
            if (parsedAc.amount == null) {
                collector.error(parsedAc.charge ? 'BR-43' : 'BR-41', 'Each invoice line allowance/charge shall have an amount.', `${parsedAc.location}/cbc:Amount`);
            }
            if (parsedAc.charge) {
                if (!textOf(firstNamed(ac, 'AllowanceChargeReasonCode'))) {
                    collector.error('BR-KSA-20', 'Each invoice line charge shall have a reason code (BT-145).', `${parsedAc.location}/cbc:AllowanceChargeReasonCode`);
                }
                if (!textOf(firstNamed(ac, 'AllowanceChargeReason'))) {
                    collector.error('BR-KSA-22', 'Each invoice line charge shall have a reason (BT-144).', `${parsedAc.location}/cbc:AllowanceChargeReason`);
                }
                lineCharges.push(parsedAc);
            } else {
                lineAllowances.push(parsedAc);
            }
        }

        const quantity = parseNumber(qtyText);
        const lineNet = parseNumber(lineNetText);
        const baseQuantity = parseNumber(baseQtyText) ?? 1;
        if (baseQtyText && (baseQuantity == null || baseQuantity <= 0)) {
            collector.error('BR-KSA-EN16931-12', 'Base quantity (BT-149) must be a positive number above zero.', `${lineLoc}/cac:Price/cbc:BaseQuantity`);
        }

        if (!prepaymentRef && quantity != null && price != null && lineNet != null && baseQuantity && baseQuantity > 0) {
            const expected = roundHalfUp(quantity * (price / baseQuantity) + lineCharges.reduce((s, c) => s + (c.amount ?? 0), 0) - lineAllowances.reduce((s, c) => s + (c.amount ?? 0), 0), 2);
            if (!amountsEqual(lineNet, expected, AMOUNT_TOLERANCE)) {
                collector.error('BR-KSA-EN16931-11', `Invoice line net amount ${lineNet} does not equal quantity × price ± line allowances/charges (${expected}).`, `${lineLoc}/cbc:LineExtensionAmount`);
            }
        }

        const lineVat = amountOf(lineTax, 'TaxAmount');
        const lineWithVat = amountOf(lineTax, 'RoundingAmount');
        if (isStandard) {
            if (lineVat == null) {
                collector.error('BR-KSA-52', 'Line VAT amount (KSA-11) is mandatory for standard tax invoices.', `${lineLoc}/cac:TaxTotal/cbc:TaxAmount`);
            }
            if (lineWithVat == null) {
                collector.error('BR-KSA-53', 'Line amount with VAT (KSA-12) is mandatory for standard tax invoices.', `${lineLoc}/cac:TaxTotal/cbc:RoundingAmount`);
            }
        }
        if (lineVat != null && lineWithVat != null && lineNet != null && !amountsEqual(lineWithVat, lineNet + lineVat)) {
            collector.error('BR-KSA-51', `Line amount with VAT ${lineWithVat} must equal line net ${lineNet} + line VAT ${lineVat}.`, `${lineLoc}/cac:TaxTotal/cbc:RoundingAmount`);
        }
        if (lineVat != null && lineNet != null && tax.percent != null && !prepaymentRef) {
            const expectedVat = roundHalfUp(lineNet * (tax.percent / 100), 2);
            if (!amountsEqual(lineVat, expectedVat, AMOUNT_TOLERANCE)) {
                collector.warn('BR-KSA-51', `Line VAT ${lineVat} differs from line net × rate (${expectedVat}). Document-level VAT is authoritative.`, `${lineLoc}/cac:TaxTotal/cbc:TaxAmount`);
            }
        }

        if (prepaymentRef) {
            if (!textOf(firstNamed(prepaymentRef, 'ID')) || !textOf(firstNamed(prepaymentRef, 'IssueDate')) || !textOf(firstNamed(prepaymentRef, 'IssueTime'))) {
                collector.error('BR-KSA-73', 'Prepayment adjustment lines must include prepayment ID, issue date and issue time.', `${lineLoc}/cac:DocumentReference`);
            }
            if (textOf(firstNamed(prepaymentRef, 'DocumentTypeCode')) !== '386') {
                collector.error('BR-KSA-74', 'Prepayment document type code must be 386.', `${lineLoc}/cac:DocumentReference/cbc:DocumentTypeCode`);
            }
            if ((price ?? 0) !== 0 || (lineNet ?? 0) !== 0 || (lineVat ?? 0) !== 0) {
                collector.error('BR-KSA-82', 'Prepayment adjustment lines must have zero price, line net and line VAT.', lineLoc);
            }
        }

        checkDecimals(collector, 'BR-DEC-23', lineNetText, `${lineLoc}/cbc:LineExtensionAmount`);
        parsedLines.push({
            node: line,
            index: i,
            id: lineId,
            quantity,
            lineNet,
            price,
            baseQuantity,
            category: tax.id,
            percent: tax.percent,
            lineVat,
            lineWithVat,
            allowances: lineAllowances,
            charges: lineCharges,
            isPrepayment: Boolean(prepaymentRef),
            location: lineLoc,
        });
    }

    const documentAllowances: AllowanceCharge[] = [];
    const documentCharges: AllowanceCharge[] = [];
    for (const [i, ac] of childrenNamed(root, 'AllowanceCharge').entries()) {
        const parsedAc = parseAllowance(ac, loc(`/cac:AllowanceCharge[${i + 1}]`));
        if (chargeIndicator(ac) == null) {
            collector.error('BR-KSA-F-02', 'Allowance/Charge indicator must be true or false.', `${parsedAc.location}/cbc:ChargeIndicator`);
        }
        if (parsedAc.amount == null) {
            collector.error(parsedAc.charge ? 'BR-36' : 'BR-31', 'Each document level allowance/charge shall have an amount.', `${parsedAc.location}/cbc:Amount`);
        }
        if (!parsedAc.category) {
            collector.error(parsedAc.charge ? 'BR-37' : 'BR-32', 'Each document level allowance/charge shall have a VAT category code.', `${parsedAc.location}/cac:TaxCategory/cbc:ID`);
        } else if (!VAT_CATEGORIES.has(parsedAc.category)) {
            collector.error('BR-KSA-18', `VAT category code '${parsedAc.category}' must be one of S, Z, E, O.`, `${parsedAc.location}/cac:TaxCategory/cbc:ID`);
        }
        if (parsedAc.charge) {
            if (!textOf(firstNamed(ac, 'AllowanceChargeReasonCode'))) {
                collector.error('BR-KSA-19', 'Each document level charge shall have a reason code (BT-105).', `${parsedAc.location}/cbc:AllowanceChargeReasonCode`);
            }
            if (!textOf(firstNamed(ac, 'AllowanceChargeReason'))) {
                collector.error('BR-KSA-21', 'Each document level charge shall have a reason (BT-104).', `${parsedAc.location}/cbc:AllowanceChargeReason`);
            }
            documentCharges.push(parsedAc);
        } else {
            documentAllowances.push(parsedAc);
        }
        checkDecimals(collector, parsedAc.charge ? 'BR-DEC-05' : 'BR-DEC-01', textOf(firstNamed(ac, 'Amount')), `${parsedAc.location}/cbc:Amount`);
    }

    // Totals
    const monetary = firstNamed(root, 'LegalMonetaryTotal');
    if (!monetary) {
        collector.error('BR-13', 'An Invoice shall have legal monetary totals.', loc('/cac:LegalMonetaryTotal'));
    }
    totals.lineExtensionAmount = amountOf(monetary, 'LineExtensionAmount');
    totals.allowanceTotalAmount = amountOf(monetary, 'AllowanceTotalAmount');
    totals.chargeTotalAmount = amountOf(monetary, 'ChargeTotalAmount');
    totals.taxExclusiveAmount = amountOf(monetary, 'TaxExclusiveAmount');
    totals.taxInclusiveAmount = amountOf(monetary, 'TaxInclusiveAmount');
    totals.prepaidAmount = amountOf(monetary, 'PrepaidAmount');
    totals.payableRoundingAmount = amountOf(monetary, 'PayableRoundingAmount');
    totals.payableAmount = amountOf(monetary, 'PayableAmount');

    if (totals.taxExclusiveAmount == null) {
        collector.error('BR-13', 'An Invoice shall have the Invoice total amount without VAT (BT-109).', loc('/cac:LegalMonetaryTotal/cbc:TaxExclusiveAmount'));
    }
    if (totals.taxInclusiveAmount == null) {
        collector.error('BR-14', 'An Invoice shall have the Invoice total amount with VAT (BT-112).', loc('/cac:LegalMonetaryTotal/cbc:TaxInclusiveAmount'));
    }
    if (totals.payableAmount == null) {
        collector.error('BR-15', 'An Invoice shall have the Amount due for payment (BT-115).', loc('/cac:LegalMonetaryTotal/cbc:PayableAmount'));
    }

    const sumLines = parsedLines.reduce((sum, line) => sum + (line.lineNet ?? 0), 0);
    const sumAllowances = documentAllowances.reduce((sum, item) => sum + (item.amount ?? 0), 0);
    const sumCharges = documentCharges.reduce((sum, item) => sum + (item.amount ?? 0), 0);
    totals.sumOfLineNetAmounts = roundHalfUp(sumLines, 2);
    totals.sumOfDocumentAllowances = roundHalfUp(sumAllowances, 2);
    totals.sumOfDocumentCharges = roundHalfUp(sumCharges, 2);

    if (totals.lineExtensionAmount != null && !amountsEqual(totals.lineExtensionAmount, totals.sumOfLineNetAmounts)) {
        collector.error('BR-CO-10', `Sum of invoice line net amounts is ${totals.sumOfLineNetAmounts}, but LineExtensionAmount is ${totals.lineExtensionAmount}.`, loc('/cac:LegalMonetaryTotal/cbc:LineExtensionAmount'));
    }
    if (totals.allowanceTotalAmount != null && !amountsEqual(totals.allowanceTotalAmount, totals.sumOfDocumentAllowances)) {
        collector.error('BR-CO-11', `Sum of document allowances is ${totals.sumOfDocumentAllowances}, but AllowanceTotalAmount is ${totals.allowanceTotalAmount}.`, loc('/cac:LegalMonetaryTotal/cbc:AllowanceTotalAmount'));
    }
    if (totals.chargeTotalAmount != null && !amountsEqual(totals.chargeTotalAmount, totals.sumOfDocumentCharges)) {
        collector.error('BR-CO-12', `Sum of document charges is ${totals.sumOfDocumentCharges}, but ChargeTotalAmount is ${totals.chargeTotalAmount}.`, loc('/cac:LegalMonetaryTotal/cbc:ChargeTotalAmount'));
    }
    if (totals.lineExtensionAmount != null && totals.taxExclusiveAmount != null) {
        const expectedExclusive = roundHalfUp(totals.lineExtensionAmount - (totals.allowanceTotalAmount ?? sumAllowances) + (totals.chargeTotalAmount ?? sumCharges), 2);
        if (!amountsEqual(totals.taxExclusiveAmount, expectedExclusive)) {
            collector.error('BR-CO-13', `Tax exclusive amount ${totals.taxExclusiveAmount} does not equal lines - allowances + charges (${expectedExclusive}).`, loc('/cac:LegalMonetaryTotal/cbc:TaxExclusiveAmount'));
        }
    }

    const taxTotals = documentTaxTotals(root);
    const taxTotalsWithSub = taxTotals.filter((node) => childrenNamed(node, 'TaxSubtotal').length > 0);
    const taxTotalsWithoutSub = taxTotals.filter((node) => childrenNamed(node, 'TaxSubtotal').length === 0);
    if (taxTotalsWithSub.length !== 1) {
        collector.error('BR-KSA-EN16931-08', 'Only one tax total with tax subtotals must be provided.', loc('/cac:TaxTotal'));
    }
    if (extracted.taxCurrency && taxTotalsWithoutSub.length !== 1) {
        collector.error('BR-KSA-EN16931-09', 'Only one tax total without tax subtotals must be provided when tax currency code is present.', loc('/cac:TaxTotal'));
    }
    if (extracted.taxCurrency && taxTotalsWithoutSub.length === 0) {
        collector.error('BR-53', 'If tax currency code is present, the invoice total VAT amount in accounting currency (BT-111) shall be provided.', loc('/cac:TaxTotal/cbc:TaxAmount'));
    }

    const breakdownTotal = taxTotalsWithSub[0] ?? null;
    const sarTotal = taxTotalsWithoutSub[0] ?? null;
    totals.taxAmount = amountOf(breakdownTotal, 'TaxAmount');
    totals.taxAmountSar = amountOf(sarTotal, 'TaxAmount');
    if (sarTotal) {
        const sarCurrency = attr(firstNamed(sarTotal, 'TaxAmount'), 'currencyID');
        if (sarCurrency && sarCurrency !== 'SAR') {
            collector.error('BR-KSA-EN16931-02', 'Invoice total VAT amount in accounting currency must be in SAR.', loc('/cac:TaxTotal/cbc:TaxAmount/@currencyID'));
        }
    }

    const subtotals = breakdownTotal ? childrenNamed(breakdownTotal, 'TaxSubtotal') : [];
    if (subtotals.length === 0) {
        collector.error('BR-CO-18', 'An Invoice shall have at least one VAT breakdown group (BG-23).', loc('/cac:TaxTotal/cac:TaxSubtotal'));
    }

    let vatSum = 0;
    const seenBreakdown = new Set<string>();
    for (const [i, sub] of subtotals.entries()) {
        const subLoc = loc(`/cac:TaxTotal/cac:TaxSubtotal[${i + 1}]`);
        const taxable = amountOf(sub, 'TaxableAmount');
        const taxAmount = amountOf(sub, 'TaxAmount');
        const tax = taxCategoryOf(sub);
        if (taxable == null) collector.error('BR-45', 'Each VAT breakdown shall have a VAT category taxable amount (BT-116).', `${subLoc}/cbc:TaxableAmount`);
        if (taxAmount == null) collector.error('BR-46', 'Each VAT breakdown shall have a VAT category tax amount (BT-117).', `${subLoc}/cbc:TaxAmount`);
        if (!tax.id) collector.error('BR-47', 'Each VAT breakdown shall have a VAT category code (BT-118).', `${subLoc}/cac:TaxCategory/cbc:ID`);
        else if (!VAT_CATEGORIES.has(tax.id)) collector.error('BR-KSA-18', `VAT category code '${tax.id}' must be one of S, Z, E, O.`, `${subLoc}/cac:TaxCategory/cbc:ID`);
        if (tax.id !== 'O' && tax.percent == null) {
            collector.error('BR-48', 'Each VAT breakdown shall have a VAT category rate (BT-119), except if not subject to VAT.', `${subLoc}/cac:TaxCategory/cbc:Percent`);
        }
        if (taxAmount != null) vatSum += taxAmount;

        if (tax.id === 'S') {
            if (tax.exemptionCode || tax.exemptionReason) {
                collector.error('BR-S-10', 'A standard-rate VAT breakdown shall not have an exemption reason.', `${subLoc}/cac:TaxCategory`);
            }
            if (taxable != null && tax.percent != null && taxAmount != null) {
                const expectedTax = roundHalfUp(taxable * (tax.percent / 100), 2);
                if (!amountsEqual(taxAmount, expectedTax)) {
                    collector.error('BR-CO-17', `VAT category tax amount ${taxAmount} does not equal taxable ${taxable} × ${tax.percent}% (${expectedTax}).`, `${subLoc}/cbc:TaxAmount`);
                }
            }
        }
        if (tax.id === 'Z' || tax.id === 'E' || tax.id === 'O') {
            if (taxAmount != null && taxAmount !== 0) {
                collector.error(tax.id === 'Z' ? 'BR-Z-09' : tax.id === 'E' ? 'BR-E-09' : 'BR-O-09', `VAT category ${tax.id} tax amount must be 0.`, `${subLoc}/cbc:TaxAmount`);
            }
            if (!tax.exemptionCode) {
                collector.error(tax.id === 'E' ? 'BR-KSA-23' : tax.id === 'O' ? 'BR-KSA-24' : 'BR-KSA-69', `VAT category ${tax.id} must have a Saudi exemption/exception reason code.`, `${subLoc}/cac:TaxCategory/cbc:TaxExemptionReasonCode`);
            } else if (!EXEMPTION_CODES[tax.id]?.has(tax.exemptionCode)) {
                collector.error('BR-KSA-CL-04', `Exemption reason code '${tax.exemptionCode}' is not valid for VAT category ${tax.id}.`, `${subLoc}/cac:TaxCategory/cbc:TaxExemptionReasonCode`);
            }
            if (!tax.exemptionReason) {
                collector.error('BR-KSA-83', `VAT category ${tax.id} must have an exemption/exception reason text.`, `${subLoc}/cac:TaxCategory/cbc:TaxExemptionReason`);
            }
            if ((tax.exemptionCode === 'VATEX-SA-EDU' || tax.exemptionCode === 'VATEX-SA-HEA')) {
                if (isSimplified && !extracted.buyerName) {
                    collector.error('BR-KSA-25', 'Simplified invoices using VATEX-SA-EDU or VATEX-SA-HEA must contain the buyer name.', loc('/cac:AccountingCustomerParty/cac:Party/cac:PartyLegalEntity/cbc:RegistrationName'));
                }
                const buyerIdNode = descend(customerParty, ['PartyIdentification', 'ID']);
                if (attr(buyerIdNode, 'schemeID') !== 'NAT' || !textOf(buyerIdNode)) {
                    collector.error('BR-KSA-49', 'VATEX-SA-EDU or VATEX-SA-HEA requires buyer national ID (scheme NAT).', loc('/cac:AccountingCustomerParty/cac:Party/cac:PartyIdentification/cbc:ID'));
                }
            }
        }

        const key = `${tax.id}|${tax.percent ?? ''}`;
        const lineSum = parsedLines
            .filter((line) => line.category === tax.id && (line.percent ?? null) === (tax.percent ?? null) && !line.isPrepayment)
            .reduce((sum, line) => sum + (line.lineNet ?? 0), 0);
        const allowanceSum = documentAllowances
            .filter((item) => item.category === tax.id && (item.percent ?? null) === (tax.percent ?? null))
            .reduce((sum, item) => sum + (item.amount ?? 0), 0);
        const chargeSum = documentCharges
            .filter((item) => item.category === tax.id && (item.percent ?? null) === (tax.percent ?? null))
            .reduce((sum, item) => sum + (item.amount ?? 0), 0);
        // Document allowances in SDK samples often omit matching percent precision (15 vs 15.00).
        const allowanceSumLoose = documentAllowances
            .filter((item) => item.category === tax.id)
            .reduce((sum, item) => sum + (item.amount ?? 0), 0);
        const chargeSumLoose = documentCharges
            .filter((item) => item.category === tax.id)
            .reduce((sum, item) => sum + (item.amount ?? 0), 0);
        const expectedTaxable = roundHalfUp(lineSum - (allowanceSum || allowanceSumLoose) + (chargeSum || chargeSumLoose), 2);
        if (taxable != null && parsedLines.length > 0 && !amountsEqual(taxable, expectedTaxable)) {
            const rule = tax.id === 'S' ? 'BR-S-08' : tax.id === 'Z' ? 'BR-Z-08' : tax.id === 'E' ? 'BR-E-08' : 'BR-O-08';
            collector.error(rule, `VAT category taxable amount ${taxable} does not equal lines - allowances + charges (${expectedTaxable}) for ${tax.id}/${tax.percent ?? 0}.`, `${subLoc}/cbc:TaxableAmount`);
        }
        seenBreakdown.add(tax.id);
        checkDecimals(collector, 'BR-DEC-19', textOf(firstNamed(sub, 'TaxableAmount')), `${subLoc}/cbc:TaxableAmount`);
        checkDecimals(collector, 'BR-DEC-20', textOf(firstNamed(sub, 'TaxAmount')), `${subLoc}/cbc:TaxAmount`);
    }

    for (const line of parsedLines) {
        if (line.category && !seenBreakdown.has(line.category) && !line.isPrepayment) {
            collector.error('BR-S-01', `Invoice uses VAT category ${line.category} but the VAT breakdown has no matching category.`, line.location);
        }
    }

    if (totals.taxAmount != null && !amountsEqual(totals.taxAmount, roundHalfUp(vatSum, 2))) {
        collector.error('BR-CO-14', `Invoice total VAT amount ${totals.taxAmount} does not equal the sum of VAT category tax amounts (${roundHalfUp(vatSum, 2)}).`, loc('/cac:TaxTotal/cbc:TaxAmount'));
    }
    if (totals.taxExclusiveAmount != null && totals.taxAmount != null && totals.taxInclusiveAmount != null) {
        const expectedInclusive = roundHalfUp(totals.taxExclusiveAmount + totals.taxAmount, 2);
        if (!amountsEqual(totals.taxInclusiveAmount, expectedInclusive)) {
            collector.error('BR-CO-15', `Tax inclusive amount ${totals.taxInclusiveAmount} does not equal exclusive + VAT (${expectedInclusive}).`, loc('/cac:LegalMonetaryTotal/cbc:TaxInclusiveAmount'));
        }
    }
    if (totals.taxInclusiveAmount != null && totals.payableAmount != null) {
        const expectedPayable = roundHalfUp(totals.taxInclusiveAmount - (totals.prepaidAmount ?? 0) + (totals.payableRoundingAmount ?? 0), 2);
        if (!amountsEqual(totals.payableAmount, expectedPayable)) {
            collector.error('BR-CO-16', `Payable amount ${totals.payableAmount} does not equal inclusive - prepaid + rounding (${expectedPayable}).`, loc('/cac:LegalMonetaryTotal/cbc:PayableAmount'));
        }
    }

    if (totals.prepaidAmount != null && totals.prepaidAmount > 0) {
        const prepayLines = parsedLines.filter((line) => line.isPrepayment);
        if (prepayLines.length === 0) {
            collector.error('BR-KSA-73', 'If a prepaid amount is provided, prepayment adjustment invoice lines are mandatory.', loc('/cac:InvoiceLine/cac:DocumentReference'));
        }
    }

    // Currency consistency
    if (extracted.documentCurrency) {
        const currencyNodes = descendantsNamed(root, 'LineExtensionAmount')
            .concat(descendantsNamed(root, 'TaxExclusiveAmount'))
            .concat(descendantsNamed(root, 'TaxInclusiveAmount'))
            .concat(descendantsNamed(root, 'PayableAmount'))
            .concat(descendantsNamed(root, 'PriceAmount'));
        for (const node of currencyNodes) {
            const currency = attr(node, 'currencyID');
            if (currency && currency !== extracted.documentCurrency) {
                collector.error('BR-KSA-CL-02', `currencyID '${currency}' must match invoice currency ${extracted.documentCurrency}.`, loc(`//${localName(node)}/@currencyID`));
                break;
            }
        }
    }

    // Non-negative amounts
    const amountChecks: Array<[number | null, string]> = [
        [totals.lineExtensionAmount, loc('/cac:LegalMonetaryTotal/cbc:LineExtensionAmount')],
        [totals.taxExclusiveAmount, loc('/cac:LegalMonetaryTotal/cbc:TaxExclusiveAmount')],
        [totals.taxInclusiveAmount, loc('/cac:LegalMonetaryTotal/cbc:TaxInclusiveAmount')],
        [totals.payableAmount, loc('/cac:LegalMonetaryTotal/cbc:PayableAmount')],
        [totals.taxAmount, loc('/cac:TaxTotal/cbc:TaxAmount')],
    ];
    for (const [value, location] of amountChecks) {
        if (value != null && value < 0) {
            collector.error('BR-KSA-F-04', 'Document amounts must be zero or positive.', location);
        }
    }

    // QR
    const qrPayload = embeddedDocument(qrRef);
    qr.present = Boolean(qrPayload);
    if (isSimplified && !qrPayload) {
        collector.error('BR-KSA-27', 'Simplified invoices must contain a QR code (KSA-14).', loc('/cac:AdditionalDocumentReference[cbc:ID="QR"]'));
    } else if (!qrPayload) {
        collector.warn('BR-KSA-27', 'No QR code is present. Standard invoices usually receive the QR from ZATCA during clearance; simplified invoices must include it before reporting.', loc('/cac:AdditionalDocumentReference[cbc:ID="QR"]'));
    }

    if (qrPayload) {
        const decoded = decodeQrTlv(qrPayload);
        qr.fields = decoded.fields;
        qr.decoded = decoded.errors.length === 0;
        for (const message of decoded.errors) {
            collector.error('BR-KSA-27', message, loc('/cac:AdditionalDocumentReference[cbc:ID="QR"]/cac:Attachment/cbc:EmbeddedDocumentBinaryObject'));
        }
        if (decoded.fields.sellerName && extracted.sellerName) {
            const match = decoded.fields.sellerName.trim() === extracted.sellerName.trim();
            qr.matches.sellerName = match;
            if (!match) collector.error('QR-SELLER', 'QR seller name does not match the XML seller name.', loc('/cac:AccountingSupplierParty/cac:Party/cac:PartyLegalEntity/cbc:RegistrationName'));
        }
        if (decoded.fields.vatNumber && extracted.sellerVat) {
            const match = decoded.fields.vatNumber.trim() === extracted.sellerVat.trim();
            qr.matches.vatNumber = match;
            if (!match) collector.error('QR-VAT', 'QR VAT number does not match the XML seller VAT number.', loc('/cac:AccountingSupplierParty/cac:Party/cac:PartyTaxScheme/cbc:CompanyID'));
        }
        if (decoded.fields.timestamp && extracted.issueDate && extracted.issueTime) {
            const match = timestampsMatch(decoded.fields.timestamp, extracted.issueDate, extracted.issueTime);
            qr.matches.timestamp = match;
            if (!match) collector.error('QR-TIMESTAMP', `QR timestamp '${decoded.fields.timestamp}' does not match XML issue date/time.`, loc('/cbc:IssueDate'));
        }
        const qrTotal = parseNumber(decoded.fields.invoiceTotal);
        const qrVat = parseNumber(decoded.fields.vatTotal);
        if (qrTotal != null && (totals.taxInclusiveAmount != null || totals.payableAmount != null)) {
            const matchesInclusive = totals.taxInclusiveAmount != null && amountsEqual(qrTotal, totals.taxInclusiveAmount);
            const matchesPayable = totals.payableAmount != null && amountsEqual(qrTotal, totals.payableAmount);
            const match = matchesInclusive || matchesPayable;
            qr.matches.invoiceTotal = match;
            if (!match) {
                collector.error(
                    'QR-TOTAL',
                    `QR invoice total ${qrTotal} does not match TaxInclusiveAmount ${totals.taxInclusiveAmount} or PayableAmount ${totals.payableAmount}.`,
                    loc('/cac:LegalMonetaryTotal/cbc:TaxInclusiveAmount'),
                );
            }
        }
        if (qrVat != null && (totals.taxAmount != null || totals.taxAmountSar != null)) {
            const matchesDocVat = totals.taxAmount != null && amountsEqual(qrVat, totals.taxAmount);
            const matchesSarVat = totals.taxAmountSar != null && amountsEqual(qrVat, totals.taxAmountSar);
            const match = matchesDocVat || matchesSarVat;
            qr.matches.vatTotal = match;
            if (!match) {
                collector.error(
                    'QR-VAT-TOTAL',
                    `QR VAT total ${qrVat} does not match the invoice VAT total ${totals.taxAmount} or the SAR tax total ${totals.taxAmountSar}.`,
                    loc('/cac:TaxTotal/cbc:TaxAmount'),
                );
            }
        }
        if (isSimplified && !decoded.fields.invoiceHash) {
            collector.warn('QR-PHASE2', 'Simplified Phase 2 QR codes should include Tag 6 (invoice hash), Tag 7 (signature) and Tag 8 (public key).', loc('/cac:AdditionalDocumentReference[cbc:ID="QR"]'));
        }
    }

    // Hash
    const computed = computeInvoiceHash(trimmed);
    hash.computed = computed.hash;
    hash.declaredInSignature = declaredSignatureHash(root);
    hash.declaredInQr = qr.fields.invoiceHash ?? null;
    if (computed.error) {
        hash.reliable = false;
        hash.note = `Best-effort hash check failed to compute: ${computed.error}`;
        collector.warn('HASH-COMPUTE', hash.note, loc('/'));
    }
    if (computed.hash && hash.declaredInSignature) {
        hash.matchesSignature = hashesEqual(computed.hash, hash.declaredInSignature);
        if (!hash.matchesSignature) {
            collector.error('HASH-SIGNATURE', 'Computed invoice hash does not match the DigestValue in the signature.', '//ds:DigestValue');
        }
    }
    if (computed.hash && hash.declaredInQr) {
        hash.matchesQr = hashesEqual(computed.hash, hash.declaredInQr);
        qr.matches.invoiceHash = hash.matchesQr;
        if (!hash.matchesQr) {
            collector.error('HASH-QR', 'Computed invoice hash does not match QR Tag 6.', loc('/cac:AdditionalDocumentReference[cbc:ID="QR"]'));
        }
    }
    if (hash.declaredInSignature && hash.declaredInQr && !hashesEqual(hash.declaredInSignature, hash.declaredInQr)) {
        collector.error('HASH-QR', 'QR Tag 6 invoice hash does not match the signature DigestValue.', loc('/cac:AdditionalDocumentReference[cbc:ID="QR"]'));
    }
    if (!hash.declaredInSignature && !hash.declaredInQr) {
        collector.warn('HASH-MISSING', 'No signature DigestValue or QR invoice hash is present, so the computed hash cannot be cross-checked.', loc('/'));
    }

    return finish(
        index,
        id,
        source,
        collector,
        extracted,
        totals,
        qr,
        hash,
        invoiceTypeLabel(typeCode),
        subtype,
    );
}

function finish(
    index: number,
    id: string | null,
    source: InvoiceValidationResult['source'],
    collector: Collector,
    extracted: ExtractedInvoice,
    totals: ComputedTotals,
    qr: QrCheck,
    hash: HashCheck,
    invoiceType: string | null,
    subtype: string | null,
): InvoiceValidationResult {
    return {
        index,
        id,
        valid: collector.errors.length === 0,
        invoiceType,
        subtype,
        errors: collector.errors,
        warnings: collector.warnings,
        extracted,
        totals,
        qr,
        hash,
        source,
    };
}
