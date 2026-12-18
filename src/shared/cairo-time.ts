/**
 * Computes the UTC Date corresponding to 00:00:00 in the given IANA timezone
 * (e.g. "Africa/Cairo") for the calendar day containing `date`.
 * Handles DST transitions without external libraries.
 */
export function getStartOfDayInTimezone(
  date: Date,
  timeZone = 'Africa/Cairo',
): Date {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const [year, month, day] = formatter.format(date).split('-').map(Number);

  const noonUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  const tzParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(noonUtc);
  const getPart = (type: string) =>
    Number(tzParts.find((p) => p.type === type)?.value ?? '0');
  const localAsUtc = Date.UTC(
    getPart('year'),
    getPart('month') - 1,
    getPart('day'),
    getPart('hour') % 24,
    getPart('minute'),
    getPart('second'),
  );
  const offsetMs = localAsUtc - noonUtc.getTime();
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - offsetMs);
}
