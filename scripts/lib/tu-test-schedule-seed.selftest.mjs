/**
 * Offline checks for scheduling seed fixtures. No network. No production writes.
 */
import assert from 'node:assert/strict';
import { TU_TEST_DISPLAY_PREFIX, tuTestEmail } from './tu-test-data.mjs';
import {
  MIN_BOOKING_PEOPLE,
  WAITLIST_CLASS_CAPACITY,
  schedulingClassCatalog,
} from './tu-test-schedule-seed.mjs';

const runId = 'selftest1';
const catalog = schedulingClassCatalog(runId);

assert.equal(MIN_BOOKING_PEOPLE, 3);
assert.equal(WAITLIST_CLASS_CAPACITY, 2);
assert.equal(catalog.length, 2);

const gi = catalog.find((c) => c.key === 'gi');
const open = catalog.find((c) => c.key === 'open');
assert.ok(gi, 'gi class');
assert.ok(open, 'open mat class');
assert.equal(gi.capacity, WAITLIST_CLASS_CAPACITY);
assert.equal(gi.day_of_week, 1);
assert.equal(open.day_of_week, 7);

for (const cls of catalog) {
  assert.ok(cls.name.startsWith(TU_TEST_DISPLAY_PREFIX), `${cls.key} name prefix`);
  assert.ok(cls.instructor.startsWith(TU_TEST_DISPLAY_PREFIX), `${cls.key} instructor prefix`);
  assert.ok(cls.description.includes(`tu-test-run:${runId}`), `${cls.key} run note`);
  assert.match(cls.start_time, /^\d{2}:\d{2}:\d{2}$/);
}

assert.ok(tuTestEmail(`${runId}-db-0`).endsWith('@tu-test.invalid'));

console.log('tu-test-schedule-seed.selftest: ok');
