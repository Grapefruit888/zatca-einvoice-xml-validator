import { Actor, log } from 'apify';
import { resolveInvoiceInput, normalizeActorItems } from './load.js';
import type { InvoiceInputItem, InvoiceValidationResult } from './types.js';
import { validateInvoiceXml } from './validate.js';

interface ActorInput {
    invoices?: InvoiceInputItem[];
    items?: InvoiceInputItem[];
    xml?: string;
    base64?: string;
    url?: string;
    id?: string;
}

function failedResult(
    index: number,
    id: string | null,
    message: string,
    source: InvoiceValidationResult['source'],
): InvoiceValidationResult {
    return {
        index,
        id,
        valid: false,
        invoiceType: null,
        subtype: null,
        errors: [{ rule: 'INPUT', message, location: '/' }],
        warnings: [],
        extracted: {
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
        },
        totals: {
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
        },
        qr: { present: false, decoded: false, fields: {}, matches: {} },
        hash: {
            computed: null,
            declaredInSignature: null,
            declaredInQr: null,
            matchesSignature: null,
            matchesQr: null,
            method: 'Remove UBLExtensions, QR AdditionalDocumentReference and Signature; Canonical XML; SHA-256; Base64',
            reliable: true,
            note: 'Invoice could not be loaded, so the hash was not computed.',
        },
        source,
    };
}

await Actor.init();

try {
    const input = (await Actor.getInput<ActorInput>()) ?? {};
    const invoices = normalizeActorItems(input);

    if (invoices.length === 0) {
        throw new Error(
            'Input must include `invoices` (or `items`) as a non-empty array, or a single `xml`, `base64`, or `url` field. Each invoice item needs one of those three fields.',
        );
    }
    if (invoices.length > 200) {
        throw new Error('A single run can validate at most 200 invoices. Split larger batches.');
    }

    const startCharge = await Actor.charge({ eventName: 'actor-start', count: 1 });
    if (startCharge.eventChargeLimitReached) {
        log.warning('Caller budget cap reached at actor-start. Exiting cleanly.');
        await Actor.exit();
    }

    let processedCount = 0;
    let validCount = 0;

    for (let i = 0; i < invoices.length; i++) {
        const item = invoices[i] ?? {};
        const id = typeof item.id === 'string' ? item.id : null;
        let result: InvoiceValidationResult;
        try {
            const resolved = await resolveInvoiceInput(item);
            result = validateInvoiceXml(resolved.xml, i, id, resolved.source);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const source = item.url ? 'url' : item.base64 ? 'base64' : item.xml ? 'xml' : 'unknown';
            result = failedResult(i, id, message, source);
        }

        await Actor.pushData(result);
        processedCount += 1;
        if (result.valid) validCount += 1;

        const chargeResult = await Actor.charge({ eventName: 'invoice-validated', count: 1 });
        if (chargeResult.eventChargeLimitReached) {
            log.info(`Caller budget cap reached after ${processedCount} invoices. Stopping gracefully.`);
            break;
        }
    }

    log.info(`Finished validating ${processedCount} invoice(s). Valid: ${validCount}, Invalid: ${processedCount - validCount}.`);
} catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error(`ZATCA e-invoice XML validator failed: ${message}`);
    throw error;
} finally {
    await Actor.exit();
}
