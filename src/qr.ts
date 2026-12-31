export interface DecodedQr {
    fields: Record<string, string>;
    tags: Array<{ tag: number; length: number; value: string }>;
    errors: string[];
}

const TAG_KEYS: Record<number, string> = {
    1: 'sellerName',
    2: 'vatNumber',
    3: 'timestamp',
    4: 'invoiceTotal',
    5: 'vatTotal',
    6: 'invoiceHash',
    7: 'signature',
    8: 'publicKey',
    9: 'stamp',
};

const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeTagValue(tag: number, bytes: Buffer): string {
    if (tag >= 1 && tag <= 5) return bytes.toString('utf8');
    const asUtf8 = bytes.toString('utf8');
    if (/^[\x20-\x7E]+$/.test(asUtf8)) return asUtf8;
    return bytes.toString('base64');
}

export function decodeQrTlv(qrBase64Raw: string): DecodedQr {
    const cleaned = qrBase64Raw.replace(/\s+/g, '');
    const errors: string[] = [];
    const fields: Record<string, string> = {};
    const tags: Array<{ tag: number; length: number; value: string }> = [];

    if (!cleaned) {
        return { fields, tags, errors: ['QR payload is empty.'] };
    }
    if (cleaned.length % 4 !== 0 || !STRICT_BASE64.test(cleaned)) {
        return { fields, tags, errors: ['QR payload is not valid Base64.'] };
    }

    const buffer = Buffer.from(cleaned, 'base64');
    let offset = 0;
    const seen = new Set<number>();

    while (offset < buffer.length) {
        if (offset + 2 > buffer.length) {
            errors.push(`Truncated TLV header at byte offset ${offset}.`);
            break;
        }
        const tag = buffer[offset];
        const length = buffer[offset + 1];
        offset += 2;
        if (offset + length > buffer.length) {
            errors.push(`Truncated TLV value for Tag ${tag}.`);
            break;
        }
        const slice = buffer.subarray(offset, offset + length);
        offset += length;
        const value = decodeTagValue(tag, slice);
        tags.push({ tag, length, value });
        const key = TAG_KEYS[tag];
        if (key) fields[key] = value;
        if (seen.has(tag)) errors.push(`Duplicate QR TLV Tag ${tag}.`);
        seen.add(tag);
    }

    for (const required of [1, 2, 3, 4, 5]) {
        if (!fields[TAG_KEYS[required]]) {
            errors.push(`QR is missing required Tag ${required}.`);
        }
    }

    return { fields, tags, errors };
}

export function normalizeTimestamp(value: string): string {
    return value.trim().replace(/Z$/i, '').replace(' ', 'T');
}

export function timestampsMatch(qrTimestamp: string, issueDate: string, issueTime: string): boolean {
    const qr = normalizeTimestamp(qrTimestamp);
    const xml = `${issueDate}T${issueTime.replace(/Z$/i, '')}`;
    if (qr === xml) return true;
    if (qr.startsWith(xml)) return true;
    return qr.slice(0, 19) === xml.slice(0, 19);
}
