export interface Finding {
    rule: string;
    message: string;
    location: string;
}

export interface ExtractedInvoice {
    invoiceNumber: string | null;
    uuid: string | null;
    issueDate: string | null;
    issueTime: string | null;
    invoiceTypeCode: string | null;
    invoiceTypeName: string | null;
    profileId: string | null;
    documentCurrency: string | null;
    taxCurrency: string | null;
    icv: string | null;
    pih: string | null;
    sellerName: string | null;
    sellerVat: string | null;
    sellerId: string | null;
    sellerIdScheme: string | null;
    buyerName: string | null;
    buyerVat: string | null;
    supplyDate: string | null;
    lineCount: number;
}

export interface ComputedTotals {
    lineExtensionAmount: number | null;
    allowanceTotalAmount: number | null;
    chargeTotalAmount: number | null;
    taxExclusiveAmount: number | null;
    taxAmount: number | null;
    taxAmountSar: number | null;
    taxInclusiveAmount: number | null;
    prepaidAmount: number | null;
    payableRoundingAmount: number | null;
    payableAmount: number | null;
    sumOfLineNetAmounts: number | null;
    sumOfDocumentAllowances: number | null;
    sumOfDocumentCharges: number | null;
}

export interface QrCheck {
    present: boolean;
    decoded: boolean;
    fields: Record<string, string>;
    matches: Record<string, boolean | null>;
}

export interface HashCheck {
    computed: string | null;
    declaredInSignature: string | null;
    declaredInQr: string | null;
    matchesSignature: boolean | null;
    matchesQr: boolean | null;
    method: string;
    reliable: boolean;
    note: string;
}

export interface InvoiceValidationResult {
    index: number;
    id: string | null;
    valid: boolean;
    invoiceType: string | null;
    subtype: string | null;
    errors: Finding[];
    warnings: Finding[];
    extracted: ExtractedInvoice;
    totals: ComputedTotals;
    qr: QrCheck;
    hash: HashCheck;
    source: 'xml' | 'base64' | 'url' | 'unknown';
}

export interface InvoiceInputItem {
    id?: string;
    xml?: string;
    base64?: string;
    url?: string;
}

export const HASH_METHOD =
    'Remove UBLExtensions, QR AdditionalDocumentReference and Signature; Canonical XML; SHA-256; Base64';
