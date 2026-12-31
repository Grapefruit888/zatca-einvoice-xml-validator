import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { InvoiceInputItem } from './types.js';

const MAX_XML_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

export interface ResolvedInvoice {
    xml: string;
    source: 'xml' | 'base64' | 'url';
}

function decodeBase64Xml(value: string): string {
    const cleaned = value.replace(/\s+/g, '');
    if (!cleaned) throw new Error('base64 invoice payload is empty.');
    const buffer = Buffer.from(cleaned, 'base64');
    if (buffer.length === 0) throw new Error('base64 invoice payload could not be decoded.');
    if (buffer.length > MAX_XML_BYTES) throw new Error(`Invoice exceeds the ${MAX_XML_BYTES} byte limit.`);
    const xml = buffer.toString('utf8');
    if (!xml.includes('<')) throw new Error('Decoded base64 payload does not look like XML.');
    return xml;
}

function isPrivateIp(ip: string): boolean {
    if (ip === '::1' || ip === '0.0.0.0') return true;
    if (ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
    const parts = ip.split('.').map(Number);
    if (parts.length === 4 && parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80')) return true;
    return false;
}

async function assertPublicHttpUrl(raw: string): Promise<URL> {
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        throw new Error(`Invalid invoice URL: ${raw}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Invoice URL must use http or https.');
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
        throw new Error('Invoice URL must not point to a local host.');
    }
    if (isIP(host) && isPrivateIp(host)) {
        throw new Error('Invoice URL must not point to a private IP address.');
    }
    if (!isIP(host)) {
        const records = await lookup(host, { all: true });
        if (records.some((record) => isPrivateIp(record.address))) {
            throw new Error('Invoice URL resolved to a private IP address.');
        }
    }
    return parsed;
}

async function fetchXml(url: string): Promise<string> {
    const parsed = await assertPublicHttpUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const response = await fetch(parsed, {
            signal: controller.signal,
            redirect: 'follow',
            headers: { Accept: 'application/xml, text/xml, */*' },
        });
        if (!response.ok) {
            throw new Error(`Failed to download invoice XML (${response.status} ${response.statusText}).`);
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > MAX_XML_BYTES) {
            throw new Error(`Downloaded invoice exceeds the ${MAX_XML_BYTES} byte limit.`);
        }
        return buffer.toString('utf8');
    } finally {
        clearTimeout(timer);
    }
}

export async function resolveInvoiceInput(item: InvoiceInputItem): Promise<ResolvedInvoice> {
    const xml = typeof item.xml === 'string' ? item.xml.trim() : '';
    const base64 = typeof item.base64 === 'string' ? item.base64.trim() : '';
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    const provided = [xml, base64, url].filter(Boolean).length;
    if (provided === 0) {
        throw new Error('Each invoice must include one of `xml`, `base64`, or `url`.');
    }
    if (provided > 1) {
        throw new Error('Each invoice must include only one of `xml`, `base64`, or `url`.');
    }
    if (xml) {
        if (Buffer.byteLength(xml, 'utf8') > MAX_XML_BYTES) {
            throw new Error(`Invoice exceeds the ${MAX_XML_BYTES} byte limit.`);
        }
        return { xml, source: 'xml' };
    }
    if (base64) return { xml: decodeBase64Xml(base64), source: 'base64' };
    return { xml: await fetchXml(url), source: 'url' };
}

export function normalizeActorItems(input: {
    invoices?: InvoiceInputItem[];
    items?: InvoiceInputItem[];
    xml?: string;
    base64?: string;
    url?: string;
    id?: string;
}): InvoiceInputItem[] {
    if (Array.isArray(input.invoices) && input.invoices.length > 0) return input.invoices;
    if (Array.isArray(input.items) && input.items.length > 0) return input.items;
    if (input.xml || input.base64 || input.url) {
        return [{ id: input.id, xml: input.xml, base64: input.base64, url: input.url }];
    }
    return [];
}
