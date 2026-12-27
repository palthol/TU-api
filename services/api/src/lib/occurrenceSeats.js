import { OCCUPYING_STATUSES } from './bookingStatuses.js';

function sameInstant(left, right) {
  const leftMs = new Date(left).getTime();
  const rightMs = new Date(right).getTime();
  return Number.isFinite(leftMs) && leftMs === rightMs;
}

function occupyingCount(rows) {
  return (Array.isArray(rows) ? rows : []).filter((row) => OCCUPYING_STATUSES.has(row.status)).length;
}

function sessionCapacity(session, occurrenceCapacity) {
  if (session?.capacity != null) return session.capacity;
  if (occurrenceCapacity != null) return occurrenceCapacity;
  return null;
}

/**
 * Pick the unique non-cancelled session for a class occurrence (`class_id` + `starts_at`).
 * Zero or several matches yield no session id.
 * @param {{ class_id?: string, starts_at?: string }} occurrence
 * @param {Array<Record<string, unknown>>} sessions
 */
export function sessionForOccurrence(occurrence, sessions) {
  if (!occurrence?.class_id) return null;
  const matches = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session || session.cancelled_at) continue;
    if (session.class_id !== occurrence.class_id) continue;
    if (!sameInstant(session.starts_at, occurrence.starts_at)) continue;
    matches.push(session);
  }
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Add `session_id` and `open_spots` to each public occurrence.
 * Unmaterialized (or ambiguous) occurrences keep `session_id: null` and treat
 * all class capacity as open.
 * @param {Array<Record<string, unknown>>} occurrences
 * @param {Array<Record<string, unknown>>} sessions
 * @param {Map<string, Array<{ status?: string }>>} bookingsBySession
 */
export function attachOccurrenceSeats(occurrences, sessions, bookingsBySession = new Map()) {
  return (Array.isArray(occurrences) ? occurrences : []).map((occurrence) => {
    const session = sessionForOccurrence(occurrence, sessions);
    if (!session) {
      return {
        ...occurrence,
        session_id: null,
        open_spots: occurrence.capacity ?? null,
      };
    }
    const capacity = sessionCapacity(session, occurrence.capacity);
    const occupied = occupyingCount(bookingsBySession.get(session.id) || []);
    return {
      ...occurrence,
      session_id: session.id,
      open_spots: capacity == null ? null : Math.max(0, capacity - occupied),
    };
  });
}
