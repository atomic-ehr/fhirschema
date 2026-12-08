// minValue[x] / maxValue[x]: is a value within a limit?
//
// Three answers, not two. A limit can be impossible to compare with a value — a year
// against a day inside that year, grams against a unit that is not UCUM — and then the
// honest answer is "unknown": the validator reports no issue and lists the rule in
// `notChecked`. DESIGN.md §5.11.

import { ucum } from '@atomic-ehr/ucum';

export type LimitSide = 'min' | 'max';

export type LimitResult =
  | { outcome: 'ok' }
  // The value has another shape than the limit is about (a string where a number is
  // expected): that is a type error, reported elsewhere.
  | { outcome: 'not-applicable' }
  | { outcome: 'unknown' }
  | { outcome: 'broken'; expected: unknown; got: unknown };

const OK: LimitResult = { outcome: 'ok' };
const NOT_APPLICABLE: LimitResult = { outcome: 'not-applicable' };
const UNKNOWN: LimitResult = { outcome: 'unknown' };

const LIMIT_KEY = /^(min|max)Value([A-Z][A-Za-z0-9]*)$/;

/** `minValueDate` → `{ side: 'min', type: 'Date' }`. Not a limit: `undefined`. */
export function limitKey(key: string): { side: LimitSide; type: string } | undefined {
  const m = LIMIT_KEY.exec(key);
  // `minValueSet` / `maxValueSet` are value sets of a binding, not limits.
  if (!m || m[2] === 'Set') return undefined;
  return { side: m[1] as LimitSide, type: m[2] as string };
}

const NUMBER_TYPES = new Set(['Integer', 'Decimal', 'UnsignedInt', 'PositiveInt']);
const MOMENT_TYPES = new Set(['Date', 'DateTime', 'Instant']);

/**
 * `type` is the type in the name of the limit: `Date` of `minValueDate`.
 */
export function checkLimit(
  side: LimitSide,
  type: string,
  limit: unknown,
  value: unknown,
  now: number = Date.now(),
): LimitResult {
  if (NUMBER_TYPES.has(type)) {
    if (typeof limit !== 'number') return UNKNOWN;
    if (typeof value !== 'number') return NOT_APPLICABLE;
    return verdict(side, value < limit, value > limit, limit, value);
  }
  if (type === 'Integer64') return checkInteger64(side, limit, value);
  if (MOMENT_TYPES.has(type)) {
    const l = typeof limit === 'string' ? parseMoment(limit) : undefined;
    if (!l) return UNKNOWN;
    const v = typeof value === 'string' ? parseMoment(value) : undefined;
    if (!v) return NOT_APPLICABLE;
    return checkRange(side, l, v, limit, value);
  }
  if (type === 'Time') {
    const l = typeof limit === 'string' ? parseTime(limit) : undefined;
    if (!l) return UNKNOWN;
    const v = typeof value === 'string' ? parseTime(value) : undefined;
    if (!v) return NOT_APPLICABLE;
    return checkRange(side, l, v, limit, value);
  }
  if (type === 'Quantity' || type === 'Duration') {
    // On a date the limit is a length of time counted from now.
    return typeof value === 'string'
      ? checkFromNow(side, limit, value, now)
      : checkQuantity(side, limit, value);
  }
  // Whatever else a profile may hold here.
  return UNKNOWN;
}

function verdict(
  side: LimitSide,
  below: boolean,
  above: boolean,
  expected: unknown,
  got: unknown,
): LimitResult {
  return (side === 'min' ? below : above) ? { outcome: 'broken', expected, got } : OK;
}

// ─── integer64 ────────────────────────────────────────────────────────────────

// A string in FHIR JSON: the value does not fit a JSON number.
function toBigInt(value: unknown): bigint | undefined {
  if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : undefined;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return undefined;
  return BigInt(value);
}

function checkInteger64(side: LimitSide, limit: unknown, value: unknown): LimitResult {
  const l = toBigInt(limit);
  if (l === undefined) return UNKNOWN;
  const v = toBigInt(value);
  if (v === undefined) return NOT_APPLICABLE;
  return verdict(side, v < l, v > l, limit, value);
}

// ─── date, dateTime, instant, time ────────────────────────────────────────────

// What a date or a time says is a stretch of time: `2024` is the whole year, `2024-03`
// the month, `2024-03-05` the day. With seconds it is a point.
type Range = { start: number; end: number; zone: boolean };

const MOMENT =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?(Z|[+-]\d{2}:\d{2})?)?)?)?$/;
const TIME = /^(\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Local time is UTC−12:00 … UTC+14:00 somewhere.
const EARLIEST_ZONE = 14 * HOUR;
const LATEST_ZONE = 12 * HOUR;

// `Date.UTC` reads the years 0–99 as 1900–1999.
function utc(year: number, month: number, day: number, hour = 0, minute = 0): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, 0, 0);
  return date.getTime();
}

function parseMoment(text: string): Range | undefined {
  const m = MOMENT.exec(text);
  if (!m) return undefined;
  const year = Number(m[1]);
  // A value that is not a date at all is a format error, reported elsewhere.
  if (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > 12)) return undefined;
  if (m[3] !== undefined && (Number(m[3]) < 1 || Number(m[3]) > 31)) return undefined;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59)) return undefined;
  if (m[2] === undefined)
    return { start: utc(year, 0, 1), end: utc(year + 1, 0, 1) - 1, zone: false };
  const month = Number(m[2]) - 1;
  if (m[3] === undefined) {
    return { start: utc(year, month, 1), end: utc(year, month + 1, 1) - 1, zone: false };
  }
  const day = Number(m[3]);
  if (m[4] === undefined) {
    return { start: utc(year, month, day), end: utc(year, month, day + 1) - 1, zone: false };
  }
  const minuteStart = utc(year, month, day, Number(m[4]), Number(m[5]));
  const offset = m[7] === undefined || m[7] === 'Z' ? 0 : zoneOffset(m[7]);
  const zone = m[7] !== undefined;
  if (m[6] === undefined) {
    return { start: minuteStart - offset, end: minuteStart + MINUTE - 1 - offset, zone };
  }
  const point = minuteStart + Number(m[6]) * 1000 - offset;
  return { start: point, end: point, zone };
}

function zoneOffset(zone: string): number {
  const sign = zone.startsWith('-') ? -1 : 1;
  return sign * (Number(zone.slice(1, 3)) * HOUR + Number(zone.slice(4, 6)) * MINUTE);
}

function parseTime(text: string): Range | undefined {
  const m = TIME.exec(text);
  if (!m) return undefined;
  if (Number(m[1]) > 23 || Number(m[2]) > 59) return undefined;
  const minuteStart = Number(m[1]) * HOUR + Number(m[2]) * MINUTE;
  if (m[3] === undefined) return { start: minuteStart, end: minuteStart + MINUTE - 1, zone: true };
  const point = minuteStart + Number(m[3]) * 1000;
  return { start: point, end: point, zone: true };
}

// One of the two states its time zone and the other does not: where the other one is on
// the time line is known only to within the span of the world's time zones. Its start
// and its end are then each "somewhere between".
type Bounds = { startLo: number; startHi: number; endLo: number; endHi: number };

function bounds(range: Range, floating: boolean): Bounds {
  const early = floating ? EARLIEST_ZONE : 0;
  const late = floating ? LATEST_ZONE : 0;
  return {
    startLo: range.start - early,
    startHi: range.start + late,
    endLo: range.end - early,
    endHi: range.end + late,
  };
}

function checkRange(
  side: LimitSide,
  limit: Range,
  value: Range,
  expected: unknown,
  got: unknown,
): LimitResult {
  const l = bounds(limit, !limit.zone && value.zone);
  const v = bounds(value, !value.zone && limit.zone);
  if (side === 'min') {
    // All of the value is before all of the limit: below, whatever the precision.
    if (v.endHi < l.startLo) return { outcome: 'broken', expected, got };
    return v.startLo >= l.startHi ? OK : UNKNOWN;
  }
  if (v.startLo > l.endHi) return { outcome: 'broken', expected, got };
  return v.endHi <= l.endLo ? OK : UNKNOWN;
}

// ─── Quantity ─────────────────────────────────────────────────────────────────

const UCUM = 'http://unitsofmeasure.org';
// A converted value is a floating-point product: `37 Cel` is `98.59999999999997 [degF]`.
// Closer to the limit than this, relative to their size, is "at the limit".
const TOLERANCE = 1e-9;

type Quantity = { value?: unknown; system?: unknown; code?: unknown; comparator?: unknown };

function quantityText(q: Quantity): string {
  return typeof q.code === 'string' ? `${String(q.value)} ${q.code}` : String(q.value);
}

function checkQuantity(side: LimitSide, limit: unknown, value: unknown): LimitResult {
  if (limit === null || typeof limit !== 'object') return UNKNOWN;
  const l = limit as Quantity;
  if (typeof l.value !== 'number') return UNKNOWN;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return UNKNOWN;
  const v = value as Quantity;
  if (typeof v.value !== 'number') return NOT_APPLICABLE;
  // `< 5 mg` is not a point: where it is against the limit is not known.
  if (v.comparator !== undefined) return UNKNOWN;

  let amount = v.value;
  if (v.system !== l.system || v.code !== l.code) {
    if (v.system !== UCUM || l.system !== UCUM) return UNKNOWN;
    if (typeof v.code !== 'string' || typeof l.code !== 'string') return UNKNOWN;
    try {
      amount = ucum.convert(v.value, v.code, l.code);
    } catch {
      // Not a UCUM unit, or units of different kinds (`[in_i]` against `kg`).
      return UNKNOWN;
    }
    if (!Number.isFinite(amount)) return UNKNOWN;
    const scale = Math.max(1, Math.abs(amount), Math.abs(l.value));
    if (Math.abs(amount - l.value) <= TOLERANCE * scale) return OK;
  }
  return verdict(side, amount < l.value, amount > l.value, quantityText(l), quantityText(v));
}

// ─── a limit counted from now ─────────────────────────────────────────────────

// `minValueDuration: 100 a` on a date: not earlier than 100 years before now.
// `maxValueDuration: 10 a`: not later than 10 years after now. The units are the ones the
// reference validator takes (BaseDateTimeType.applyUcumDelta): years and months are
// calendar steps and have to be whole; the rest are fixed lengths.
const FIXED_LENGTH: Record<string, number> = {
  ms: 1,
  s: 1000,
  min: MINUTE,
  h: HOUR,
  d: 24 * HOUR,
  wk: 7 * 24 * HOUR,
};
// What `Date` can hold.
const LAST_MOMENT = 8.64e15;

function shifted(now: number, amount: number, code: string): number | undefined {
  if (code === 'a' || code === 'mo') {
    if (!Number.isInteger(amount)) return undefined;
    const from = new Date(now);
    const months =
      from.getUTCFullYear() * 12 + from.getUTCMonth() + (code === 'a' ? amount * 12 : amount);
    const year = Math.floor(months / 12);
    const month = months - year * 12;
    // 29 February plus a year is 28 February, not 1 March.
    const lastDay = new Date(utc(year, month + 1, 0)).getUTCDate();
    const to = new Date(now);
    to.setUTCFullYear(year, month, Math.min(from.getUTCDate(), lastDay));
    return to.getTime();
  }
  const length = FIXED_LENGTH[code];
  if (length === undefined) return undefined;
  if (code === 'ms' && !Number.isInteger(amount)) return undefined;
  return now + Math.round(amount * length);
}

function checkFromNow(side: LimitSide, limit: unknown, value: string, now: number): LimitResult {
  if (limit === null || typeof limit !== 'object') return UNKNOWN;
  const l = limit as Quantity;
  if (typeof l.value !== 'number' || l.value < 0 || l.comparator !== undefined) return UNKNOWN;
  if (l.system !== UCUM || typeof l.code !== 'string') return UNKNOWN;
  const at = shifted(now, side === 'min' ? -l.value : l.value, l.code);
  if (at === undefined || !Number.isFinite(at) || Math.abs(at) > LAST_MOMENT) return UNKNOWN;
  const v = parseMoment(value);
  if (!v) return UNKNOWN;
  const expected = {
    limit: new Date(at).toISOString(),
    counted: `${quantityText(l)} ${side === 'min' ? 'before' : 'after'} ${new Date(now).toISOString()}`,
  };
  return checkRange(side, { start: at, end: at, zone: true }, v, expected, value);
}
