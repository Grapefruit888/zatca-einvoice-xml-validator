import { createHash } from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { C14nCanonicalization } from 'xml-crypto';
import { HASH_METHOD } from './types.js';
import {
    childrenNamed,
    firstNamed,
    localName,
    textOf,
    type XmlNode,
} from './xml.js';

export interface HashComputation {
    hash: string | null;
    error: string | null;
    method: string;
}

function removeMatching(root: XmlNode, name: string, predicate?: (node: XmlNode) => boolean): void {
    const toRemove: XmlNode[] = [];
    const walk = (node: XmlNode) => {
        if (node.nodeType === 1 && localName(node) === name && (!predicate || predicate(node))) {
            toRemove.push(node);
            return;
        }
        for (const child of Array.from(node.childNodes || [])) walk(child);
    };
    walk(root);
    for (const node of toRemove) {
        node.parentNode?.removeChild(node);
    }
}

export function computeInvoiceHash(xml: string): HashComputation {
    try {
        const parser = new DOMParser({
            onError: (level, message) => {
                if (level === 'fatalError') throw new Error(String(message));
            },
        });
        const document = parser.parseFromString(xml, 'text/xml');
        const root = document.documentElement as unknown as XmlNode | null;
        if (!root) {
            return { hash: null, error: 'Cannot hash invoice: missing document element.', method: HASH_METHOD };
        }

        removeMatching(root, 'UBLExtensions');
        removeMatching(root, 'Signature');
        removeMatching(root, 'AdditionalDocumentReference', (node) => textOf(firstNamed(node, 'ID')) === 'QR');

        const canonical = new C14nCanonicalization().process(root as never, {});
        const hash = createHash('sha256').update(canonical, 'utf8').digest('base64');
        return { hash, error: null, method: HASH_METHOD };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { hash: null, error: message, method: HASH_METHOD };
    }
}

export function declaredSignatureHash(root: XmlNode): string | null {
    const digestNodes: XmlNode[] = [];
    const walk = (node: XmlNode) => {
        if (node.nodeType === 1 && localName(node) === 'DigestValue') digestNodes.push(node);
        for (const child of Array.from(node.childNodes || [])) walk(child);
    };
    walk(root);

    // The invoice digest is the first DigestValue under SignedInfo / Reference URI="".
    const signedInfo = (() => {
        const found: XmlNode[] = [];
        const visit = (node: XmlNode) => {
            if (node.nodeType === 1 && localName(node) === 'SignedInfo') found.push(node);
            for (const child of Array.from(node.childNodes || [])) visit(child);
        };
        visit(root);
        return found[0] ?? null;
    })();

    if (signedInfo) {
        for (const reference of childrenNamed(signedInfo, 'Reference')) {
            const uri = reference.getAttribute?.('URI') ?? '';
            if (uri === '' || uri == null) {
                const digest = textOf(firstNamed(reference, 'DigestValue'));
                if (digest) return digest;
            }
        }
        const firstDigest = textOf(firstNamed(childrenNamed(signedInfo, 'Reference')[0], 'DigestValue'));
        if (firstDigest) return firstDigest;
    }

    return digestNodes[0] ? textOf(digestNodes[0]) : null;
}

export function hashesEqual(left: string | null | undefined, right: string | null | undefined): boolean {
    if (!left || !right) return false;
    return left.replace(/\s+/g, '') === right.replace(/\s+/g, '');
}

export function isSha256Base64(value: string): boolean {
    const cleaned = value.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return false;
    try {
        const decoded = Buffer.from(cleaned, 'base64');
        if (decoded.length === 32) return true;
        const asText = decoded.toString('utf8');
        return /^[0-9a-fA-F]{64}$/.test(asText);
    } catch {
        return false;
    }
}

export const FIRST_INVOICE_PIH = 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==';
