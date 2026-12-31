import { DOMParser } from '@xmldom/xmldom';

export interface XmlNode {
    nodeType: number;
    nodeName: string;
    localName?: string | null;
    namespaceURI?: string | null;
    prefix?: string | null;
    textContent?: string | null;
    childNodes: ArrayLike<XmlNode>;
    parentNode?: XmlNode | null;
    attributes?: ArrayLike<XmlAttr>;
    getAttribute?: (name: string) => string | null;
    getAttributeNS?: (ns: string | null, local: string) => string | null;
    removeChild: (child: XmlNode) => XmlNode;
}

export interface XmlAttr {
    name: string;
    value: string;
    localName?: string | null;
    namespaceURI?: string | null;
    prefix?: string | null;
}

export interface XmlDocument {
    documentElement: XmlNode | null;
    childNodes: ArrayLike<XmlNode>;
}

export interface ParseResult {
    document: XmlDocument | null;
    root: XmlNode | null;
    wellFormed: boolean;
    parseErrors: string[];
}

export function localName(node: XmlNode | null | undefined): string {
    if (!node) return '';
    if (node.localName) return node.localName;
    const name = node.nodeName || '';
    const idx = name.indexOf(':');
    return idx >= 0 ? name.slice(idx + 1) : name;
}

export function elementChildren(node: XmlNode | null | undefined): XmlNode[] {
    if (!node) return [];
    return Array.from(node.childNodes || []).filter((child) => child.nodeType === 1);
}

export function childrenNamed(node: XmlNode | null | undefined, name: string): XmlNode[] {
    return elementChildren(node).filter((child) => localName(child) === name);
}

export function firstNamed(node: XmlNode | null | undefined, name: string): XmlNode | null {
    return childrenNamed(node, name)[0] ?? null;
}

export function descend(node: XmlNode | null | undefined, names: string[]): XmlNode | null {
    let current: XmlNode | null | undefined = node;
    for (const name of names) {
        current = firstNamed(current, name);
        if (!current) return null;
    }
    return current ?? null;
}

export function textOf(node: XmlNode | null | undefined): string {
    return node ? String(node.textContent ?? '').trim() : '';
}

export function attr(node: XmlNode | null | undefined, name: string): string {
    if (!node) return '';
    if (typeof node.getAttribute === 'function') {
        const value = node.getAttribute(name);
        if (value != null && value !== '') return value;
    }
    const attrs = node.attributes ? Array.from(node.attributes) : [];
    const found = attrs.find((item) => item.name === name || item.localName === name);
    return found?.value ?? '';
}

export function descendantsNamed(node: XmlNode | null | undefined, name: string): XmlNode[] {
    const found: XmlNode[] = [];
    const walk = (current: XmlNode) => {
        if (current.nodeType === 1 && localName(current) === name) found.push(current);
        for (const child of Array.from(current.childNodes || [])) walk(child);
    };
    if (node) walk(node);
    return found;
}

export function findAdditionalDocumentReference(root: XmlNode, id: string): XmlNode | null {
    return childrenNamed(root, 'AdditionalDocumentReference').find((ref) => textOf(firstNamed(ref, 'ID')) === id) ?? null;
}

export function embeddedDocument(ref: XmlNode | null): string {
    return textOf(descend(ref, ['Attachment', 'EmbeddedDocumentBinaryObject']));
}

export function parseXml(xml: string): ParseResult {
    const parseErrors: string[] = [];
    const parser = new DOMParser({
        onError: (level, message) => {
            if (level === 'error' || level === 'fatalError') {
                parseErrors.push(String(message));
            }
        },
    });

    try {
        const document = parser.parseFromString(xml, 'text/xml') as unknown as XmlDocument;
        const root = document.documentElement;
        const parserError = root && localName(root) === 'parsererror';
        const wellFormed = Boolean(root) && !parserError && parseErrors.length === 0;
        return {
            document,
            root: wellFormed ? root : root,
            wellFormed,
            parseErrors: parserError
                ? [...parseErrors, textOf(root) || 'XML is not well-formed.']
                : parseErrors,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            document: null,
            root: null,
            wellFormed: false,
            parseErrors: [message],
        };
    }
}

export function xmlnsDeclarations(root: XmlNode): Record<string, string> {
    const declared: Record<string, string> = {};
    const attrs = root.attributes ? Array.from(root.attributes) : [];
    for (const item of attrs) {
        if (item.name === 'xmlns') declared[''] = item.value;
        else if (item.name.startsWith('xmlns:')) declared[item.name.slice(6)] = item.value;
        else if (item.prefix === 'xmlns' && item.localName) declared[item.localName] = item.value;
    }
    if (root.namespaceURI) declared[''] = declared[''] || root.namespaceURI;
    return declared;
}
