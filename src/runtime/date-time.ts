const NANOSECONDS_PER_SECOND = 1_000_000_000n;
const NANOSECONDS_PER_DAY = 86_400n * NANOSECONDS_PER_SECOND;
const MAX_DURATION_NANOSECONDS = (1n << 63n) - 1n;
const MIN_DURATION_NANOSECONDS = -(1n << 63n);

const monthNames = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;
const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

interface TerraformTimestamp {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly nanosecond: number;
  readonly offsetMinutes: number;
  readonly zulu: boolean;
  readonly instantNanoseconds: bigint;
}

export function parseTerraformTimestamp(value: string): TerraformTimestamp {
  return parseTimestamp(value, false);
}

function parseTimestamp(value: string, allowGoExtensions: boolean): TerraformTimestamp {
  const pattern = allowGoExtensions
    ? /^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d+))?(Z|[+-]\d{2}:\d{2})$/
    : /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;
  const match = pattern.exec(value);
  if (!match) throw new Error(`not a valid RFC3339 timestamp: ${JSON.stringify(value)}`);

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  const zone = match[8]!;
  const nanosecond = Number((fraction + '000000000').slice(0, 9));

  if (month < 1 || month > 12) throw new Error(`not a valid RFC3339 timestamp: invalid month ${JSON.stringify(match[2])}`);
  const daysInMonth = month === 2
    ? isLeapYear(year) ? 29 : 28
    : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (day < 1 || day > daysInMonth) throw new Error(`not a valid RFC3339 timestamp: invalid day ${JSON.stringify(match[3])}`);
  if (hour > 23) throw new Error(`not a valid RFC3339 timestamp: invalid hour ${JSON.stringify(match[4])}`);
  if (minute > 59) throw new Error(`not a valid RFC3339 timestamp: invalid minute ${JSON.stringify(match[5])}`);
  if (second > 59) throw new Error(`not a valid RFC3339 timestamp: invalid second ${JSON.stringify(match[6])}`);

  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const offsetHours = Number(zone.slice(1, 3));
    const offsetRemainder = Number(zone.slice(4, 6));
    if (offsetHours > (allowGoExtensions ? 24 : 23) || offsetRemainder > (allowGoExtensions ? 60 : 59)) {
      throw new Error(`not a valid RFC3339 timestamp: invalid UTC offset ${JSON.stringify(zone)}`);
    }
    const sign = zone[0] === '-' ? -1 : 1;
    offsetMinutes = sign * (offsetHours * 60 + offsetRemainder);
  }

  const wallSeconds = BigInt(daysFromCivil(year, month, day)) * 86_400n
    + BigInt(hour * 3_600 + minute * 60 + second);
  const instantNanoseconds = (wallSeconds - BigInt(offsetMinutes * 60)) * NANOSECONDS_PER_SECOND
    + BigInt(nanosecond);
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    nanosecond,
    offsetMinutes,
    zulu: zone === 'Z',
    instantNanoseconds,
  };
}

export function formatTerraformDate(format: string, timestamp: string): string {
  const date = parseTerraformTimestamp(timestamp);
  let result = '';
  for (let index = 0; index < format.length;) {
    const character = format[index]!;
    if (character === "'") {
      if (format[index + 1] === "'") {
        result += "'";
        index += 2;
        continue;
      }
      let end = index + 1;
      let literal = '';
      while (end < format.length) {
        if (format[end] === "'") {
          if (format[end + 1] === "'") {
            literal += "'";
            end += 2;
            continue;
          }
          break;
        }
        literal += format[end]!;
        end += 1;
      }
      if (end >= format.length) throw new Error('unterminated literal in formatdate specification');
      result += literal;
      index = end + 1;
      continue;
    }

    if (!/[A-Za-z]/.test(character)) {
      result += character;
      index += 1;
      continue;
    }

    let end = index + 1;
    while (format[end] === character) end += 1;
    const token = format.slice(index, end);
    result += formatDateToken(token, date);
    index = end;
  }
  return result;
}

export function addTerraformTime(timestamp: string, duration: string): string {
  const date = parseTerraformTimestamp(timestamp);
  const durationNanoseconds = parseTerraformDuration(duration);
  const localWallNanoseconds = (date.instantNanoseconds
    + BigInt(date.offsetMinutes * 60) * NANOSECONDS_PER_SECOND)
    + durationNanoseconds;
  const localSeconds = floorDivide(localWallNanoseconds, NANOSECONDS_PER_SECOND);
  const nanoseconds = localWallNanoseconds - localSeconds * NANOSECONDS_PER_SECOND;
  const localDays = floorDivide(localSeconds, 86_400n);
  const secondsInDay = localSeconds - localDays * 86_400n;
  const { year, month, day } = civilFromDays(Number(localDays));
  const hour = Number(secondsInDay / 3_600n);
  const minute = Number((secondsInDay % 3_600n) / 60n);
  const second = Number(secondsInDay % 60n);
  const zone = date.offsetMinutes === 0 ? 'Z' : formatTimezone(date.offsetMinutes, true);
  void nanoseconds;
  return `${formatYear(year)}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}${zone}`;
}

export function compareTerraformTimes(left: string, right: string): -1 | 0 | 1 {
  const leftNanoseconds = parseTimestamp(left, true).instantNanoseconds;
  const rightNanoseconds = parseTimestamp(right, true).instantNanoseconds;
  return leftNanoseconds < rightNanoseconds ? -1 : leftNanoseconds > rightNanoseconds ? 1 : 0;
}

export function currentTerraformTimestamp(): string {
  return new Date().toISOString().slice(0, 19) + 'Z';
}

function formatDateToken(token: string, date: TerraformTimestamp): string {
  const width = token.length;
  switch (token[0]) {
    case 'Y':
      if (width === 2) return pad2(date.year % 100);
      if (width === 4) return formatYear(date.year);
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: year must either be "YY" or "YYYY"`);
    case 'M':
      if (width === 1) return String(date.month);
      if (width === 2) return pad2(date.month);
      if (width === 3) return monthNames[date.month - 1]!.slice(0, 3);
      if (width === 4) return monthNames[date.month - 1]!;
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: month must be "M", "MM", "MMM", or "MMMM"`);
    case 'D':
      if (width === 1) return String(date.day);
      if (width === 2) return pad2(date.day);
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: day of month must either be "D" or "DD"`);
    case 'E': {
      const weekday = weekdayNames[weekdayFromCivil(date.year, date.month, date.day)]!;
      if (width === 3) return weekday.slice(0, 3);
      if (width === 4) return weekday;
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: day of week must either be "EEE" or "EEEE"`);
    }
    case 'h':
      if (width === 1) return String(date.hour);
      if (width === 2) return pad2(date.hour);
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: 24-hour must either be "h" or "hh"`);
    case 'H': {
      const hour = date.hour % 12 || 12;
      if (width === 1) return String(hour);
      if (width === 2) return pad2(hour);
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: 12-hour must either be "H" or "HH"`);
    }
    case 'A':
    case 'a':
      if (width !== 2) throw new Error(`invalid date format verb ${JSON.stringify(token)}: must be "${token[0]}${token[0]}"`);
      return token[0] === 'A' ? date.hour < 12 ? 'AM' : 'PM' : date.hour < 12 ? 'am' : 'pm';
    case 'm':
      if (width === 1) return String(date.minute);
      if (width === 2) return pad2(date.minute);
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: minute must either be "m" or "mm"`);
    case 's':
      if (width === 1) return String(date.second);
      if (width === 2) return pad2(date.second);
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: second must either be "s" or "ss"`);
    case 'Z':
      if (width === 1) return date.offsetMinutes === 0 ? 'Z' : formatTimezone(date.offsetMinutes, true);
      if (width === 3) return date.offsetMinutes === 0 ? 'UTC' : formatTimezone(date.offsetMinutes, false);
      if (width === 4) return formatTimezone(date.offsetMinutes, false);
      if (width === 5) return formatTimezone(date.offsetMinutes, true);
      throw new Error(`invalid date format verb ${JSON.stringify(token)}: timezone must be Z, ZZZ, ZZZZ, or ZZZZZ`);
    default:
      throw new Error(`invalid date format verb ${JSON.stringify(token)}`);
  }
}

function parseTerraformDuration(value: string): bigint {
  if (value.length === 0) throw new Error('invalid duration ""');
  let input = value;
  let sign = 1n;
  if (input[0] === '+' || input[0] === '-') {
    if (input[0] === '-') sign = -1n;
    input = input.slice(1);
  }
  if (input.length === 0) throw new Error(`invalid duration ${JSON.stringify(value)}`);
  if (input === '0') return 0n;

  const units: Readonly<Record<string, bigint>> = {
    ns: 1n,
    us: 1_000n,
    'µs': 1_000n,
    'μs': 1_000n,
    ms: 1_000_000n,
    s: NANOSECONDS_PER_SECOND,
    m: 60n * NANOSECONDS_PER_SECOND,
    h: 3_600n * NANOSECONDS_PER_SECOND,
  };
  let total = 0n;
  let index = 0;
  while (index < input.length) {
    const numberStart = index;
    while (isDigit(input[index])) index += 1;
    const integerDigits = input.slice(numberStart, index);
    let fractionDigits = '';
    if (input[index] === '.') {
      index += 1;
      const fractionStart = index;
      while (isDigit(input[index])) index += 1;
      fractionDigits = input.slice(fractionStart, index);
    }
    if (integerDigits.length === 0 && fractionDigits.length === 0) {
      throw new Error(`invalid duration ${JSON.stringify(value)}`);
    }
    const unitStart = index;
    while (index < input.length && !isDigit(input[index]) && input[index] !== '.') index += 1;
    if (unitStart === index) throw new Error(`missing unit in duration ${JSON.stringify(value)}`);
    const unit = input.slice(unitStart, index);
    const unitNanoseconds = units[unit];
    if (unitNanoseconds === undefined) throw new Error(`unknown unit ${JSON.stringify(unit)} in duration ${JSON.stringify(value)}`);

    const whole = BigInt(integerDigits || '0') * unitNanoseconds;
    const fractional = fractionDigits.length === 0
      ? 0n
      : BigInt(fractionDigits) * unitNanoseconds / (10n ** BigInt(fractionDigits.length));
    total += whole + fractional;
  }

  total *= sign;
  if (total > MAX_DURATION_NANOSECONDS || total < MIN_DURATION_NANOSECONDS) {
    throw new Error(`duration ${JSON.stringify(value)} overflows time.Duration`);
  }
  return total;
}

function daysFromCivil(year: number, month: number, day: number): number {
  const adjustedYear = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(adjustedYear / 400);
  const yearOfEra = adjustedYear - era * 400;
  const shiftedMonth = month + (month > 2 ? -3 : 9);
  const dayOfYear = Math.floor((153 * shiftedMonth + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

function civilFromDays(daysSinceEpoch: number): { readonly year: number; readonly month: number; readonly day: number } {
  const shiftedDays = daysSinceEpoch + 719_468;
  const era = Math.floor(shiftedDays / 146_097);
  const dayOfEra = shiftedDays - era * 146_097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1_460) + Math.floor(dayOfEra / 36_524) - Math.floor(dayOfEra / 146_096)) / 365);
  let year = yearOfEra + era * 400;
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1;
  const month = shiftedMonth + (shiftedMonth < 10 ? 3 : -9);
  year += month <= 2 ? 1 : 0;
  return { year, month, day };
}

function weekdayFromCivil(year: number, month: number, day: number): number {
  const weekday = (daysFromCivil(year, month, day) + 4) % 7;
  return (weekday + 7) % 7;
}

function floorDivide(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  const remainder = value % divisor;
  return remainder < 0n ? quotient - 1n : quotient;
}

function formatTimezone(offsetMinutes: number, colon: boolean): string {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absolute = Math.abs(offsetMinutes);
  const hours = pad2(Math.floor(absolute / 60));
  const minutes = pad2(absolute % 60);
  return colon ? `${sign}${hours}:${minutes}` : `${sign}${hours}${minutes}`;
}

function formatYear(year: number): string {
  return year < 0 ? `-${String(-year).padStart(4, '0')}` : String(year).padStart(4, '0');
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isDigit(value: string | undefined): boolean {
  return value !== undefined && value >= '0' && value <= '9';
}
