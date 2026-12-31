export const AMOUNT_TOLERANCE = 0.02;

export function parseNumber(value: string | null | undefined): number | null {
    if (value == null) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
}

export function decimalPlaces(value: string): number {
    const trimmed = value.trim();
    const idx = trimmed.indexOf('.');
    return idx >= 0 ? trimmed.length - idx - 1 : 0;
}

export function roundHalfUp(value: number, places = 2): number {
    const factor = 10 ** places;
    const scaled = value * factor;
    const sign = scaled < 0 ? -1 : 1;
    return (sign * Math.round(Math.abs(scaled) + Number.EPSILON)) / factor;
}

export function nearlyEqual(left: number, right: number, tolerance = AMOUNT_TOLERANCE): boolean {
    return Math.abs(left - right) <= tolerance + 1e-9;
}

export function amountsEqual(left: number | null, right: number | null, tolerance = AMOUNT_TOLERANCE): boolean {
    if (left == null || right == null) return false;
    return nearlyEqual(left, right, tolerance);
}

export function formatAmount(value: number | null): string | null {
    if (value == null || !Number.isFinite(value)) return null;
    return roundHalfUp(value, 2).toFixed(2);
}
