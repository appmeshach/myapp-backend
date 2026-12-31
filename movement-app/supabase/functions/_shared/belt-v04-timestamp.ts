export type NormalizedTimestamp = { canonical: string; epochMicros: bigint };

const pgTimestamp = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|z|[+-](?:\d{2}(?::\d{2}){0,2}|\d{4}))$/;

/** Normalize PostgreSQL/PostgREST timestamptz text without dropping microseconds. */
export function normalizePostgresTimestamp(value: unknown): NormalizedTimestamp | null {
  if (typeof value !== 'string') return null;
  const match = pgTimestamp.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;

  const wall = new Date(0);
  wall.setUTCFullYear(year, month - 1, day);
  wall.setUTCHours(hour, minute, second, 0);
  if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day) return null;

  let offsetSeconds = 0;
  const zone = match[8];
  if (zone !== 'Z' && zone !== 'z') {
    const text = zone.slice(1);
    const fields = text.includes(':') ? text.split(':')
      : text.length === 4 ? [text.slice(0, 2), text.slice(2, 4)] : [text];
    const offsetHour = Number(fields[0]);
    const offsetMinute = fields[1] === undefined ? 0 : Number(fields[1]);
    const offsetSecond = fields[2] === undefined ? 0 : Number(fields[2]);
    if (offsetHour > 23 || offsetMinute > 59 || offsetSecond > 59
      || (offsetHour === 0 && offsetMinute === 0 && offsetSecond === 0 && zone[0] === '-')) return null;
    const direction = zone[0] === '+' ? 1 : -1;
    offsetSeconds = direction * (offsetHour * 3600 + offsetMinute * 60 + offsetSecond);
  }

  const utcMilliseconds = wall.getTime() - offsetSeconds * 1000;
  const utc = new Date(utcMilliseconds);
  if (!Number.isFinite(utc.getTime()) || utc.getUTCFullYear() < 1 || utc.getUTCFullYear() > 9999) return null;
  const fraction = (match[7] ?? '').padEnd(6, '0');
  return {
    canonical: `${utc.toISOString().slice(0, 19)}.${fraction}Z`,
    epochMicros: BigInt(utcMilliseconds) * 1000n + BigInt(fraction),
  };
}

export function isAfterNow(value: NormalizedTimestamp, nowMilliseconds = Date.now()) {
  return value.epochMicros > BigInt(nowMilliseconds) * 1000n;
}
