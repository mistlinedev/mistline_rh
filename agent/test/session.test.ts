import { test } from "node:test";
import assert from "node:assert/strict";

import { parseSessionPolicy, sessionAllows, sessionAt } from "../src/session.ts";

// 2026-11-24 is a Tuesday. US Eastern is UTC-5 in November (standard time).
const et = (iso: string) => new Date(iso);

test("sessions on a weekday in standard time", () => {
  assert.equal(sessionAt(et("2026-11-24T08:59:00Z")), "overnight"); // 03:59 ET
  assert.equal(sessionAt(et("2026-11-24T09:00:00Z")), "pre"); // 04:00 ET
  assert.equal(sessionAt(et("2026-11-24T14:29:00Z")), "pre"); // 09:29 ET
  assert.equal(sessionAt(et("2026-11-24T14:30:00Z")), "regular"); // 09:30 ET
  assert.equal(sessionAt(et("2026-11-24T20:59:00Z")), "regular"); // 15:59 ET
  assert.equal(sessionAt(et("2026-11-24T21:00:00Z")), "post"); // 16:00 ET
  assert.equal(sessionAt(et("2026-11-25T01:00:00Z")), "overnight"); // 20:00 ET
});

test("weekend closure from Friday 20:00 to Sunday 20:00 ET", () => {
  assert.equal(sessionAt(et("2026-11-28T00:59:00Z")), "post"); // Fri 19:59 ET
  assert.equal(sessionAt(et("2026-11-28T01:00:00Z")), "closed"); // Fri 20:00 ET
  assert.equal(sessionAt(et("2026-11-28T17:00:00Z")), "closed"); // Sat
  assert.equal(sessionAt(et("2026-11-30T00:59:00Z")), "closed"); // Sun 19:59 ET
  assert.equal(sessionAt(et("2026-11-30T01:00:00Z")), "overnight"); // Sun 20:00 ET
});

test("daylight saving time shifts the UTC boundaries", () => {
  // 2026-07-07 is a Tuesday, ET is UTC-4.
  assert.equal(sessionAt(et("2026-07-07T13:29:00Z")), "pre");
  assert.equal(sessionAt(et("2026-07-07T13:30:00Z")), "regular");
});

test("policies", () => {
  const sat = et("2026-11-28T17:00:00Z");
  const pre = et("2026-11-24T10:00:00Z");
  const regular = et("2026-11-24T15:00:00Z");
  assert.equal(sessionAllows("always", sat), true);
  assert.equal(sessionAllows("extended", sat), false);
  assert.equal(sessionAllows("extended", pre), true);
  assert.equal(sessionAllows("regular", pre), false);
  assert.equal(sessionAllows("regular", regular), true);
  assert.equal(parseSessionPolicy(undefined), "always");
  assert.throws(() => parseSessionPolicy("weekends"));
});
