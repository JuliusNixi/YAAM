const test = require("node:test");
const assert = require("node:assert/strict");
const schedule = require("../src/renderer/js/chat-schedule");

test("local datetime values round-trip through the system timezone without UTC shifting the clock", () => {
  const date = new Date(2026, 8, 18, 15, 30, 0, 0);
  const value = schedule.toLocalValue(date);
  assert.equal(value, "2026-09-18T15:30");
  const parsed = schedule.fromLocalValue(value);
  assert.equal(parsed.getFullYear(), 2026);
  assert.equal(parsed.getMonth(), 8);
  assert.equal(parsed.getDate(), 18);
  assert.equal(parsed.getHours(), 15);
  assert.equal(parsed.getMinutes(), 30);
  assert.equal(schedule.fromLocalValue("2026-13-40T99:99"), null);
  assert.equal(schedule.fromLocalValue(""), null);
  assert.match(schedule.toIso(date), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("the local clock fires due items immediately and waits for later send times", () => {
  const timers = new Map();
  let next = 0, now = Date.parse("2026-09-18T15:00:00Z");
  const fired = [];
  const clock = schedule.createClock({
    now: () => now,
    setTimer(callback, delay) { const id = ++next; timers.set(id, { callback, delay }); return id; },
    clearTimer(id) { timers.delete(id); },
    maxDelay: 60_000,
  });
  clock.arm("due", "2026-09-18T14:59:00Z", id => fired.push(id));
  clock.arm("later", "2026-09-18T15:02:00Z", id => fired.push(id));
  assert.equal(clock.size, 2);
  assert.equal([...timers.values()][0].delay, 0);
  assert.equal([...timers.values()][1].delay, 60_000);
  [...timers.values()][0].callback();
  assert.deepEqual(fired, ["due"]);
  now = Date.parse("2026-09-18T15:01:30Z");
  const waiting = [...timers.values()].at(-1);
  waiting.callback();
  assert.equal(fired.includes("later"), false);
  now = Date.parse("2026-09-18T15:02:00Z");
  [...timers.values()].at(-1).callback();
  assert.deepEqual(fired, ["due", "later"]);
  clock.clear();
  assert.equal(clock.size, 0);
});

test("seconds are included in local values only on request and parse back exactly", () => {
  const date = new Date(2026, 8, 18, 15, 30, 45, 0);
  assert.equal(schedule.toLocalValue(date), "2026-09-18T15:30");
  assert.equal(schedule.toLocalValue(date, { seconds: true }), "2026-09-18T15:30:45");
  assert.equal(schedule.toLocalValue("not a date", { seconds: true }), "");
  const parsed = schedule.fromLocalValue("2026-09-18T15:30:45");
  assert.equal(parsed.getSeconds(), 45);
  assert.equal(parsed.getTime(), date.getTime());
  assert.equal(schedule.fromLocalValue("2026-09-18T15:30:60"), null);
  assert.equal(schedule.fromLocalValue("2026-09-18T15:30:4"), null);
});

test("isFuture rejects past or current timestamps and minLocalValue rounds up to the next future slot", () => {
  const fixedNow = new Date(2026, 8, 18, 15, 30, 12, 345).getTime();
  const now = () => fixedNow;
  assert.equal(schedule.isFuture(new Date(fixedNow - 60_000), { now }), false);
  assert.equal(schedule.isFuture(new Date(fixedNow), { now }), false);
  assert.equal(schedule.isFuture(new Date(fixedNow + 1), { now }), true);
  assert.equal(schedule.isFuture("2026-09-18T15:30", { now }), false);
  assert.equal(schedule.isFuture("2026-09-18T15:31", { now }), true);
  assert.equal(schedule.isFuture("", { now }), false);
  assert.equal(schedule.minLocalValue({ now }), "2026-09-18T15:31");
  assert.equal(schedule.minLocalValue({ now, seconds: true }), "2026-09-18T15:30:13");
});
