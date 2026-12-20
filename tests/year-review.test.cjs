const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('../data-model.js');
const review = require('../year-review.js');

test('year review summarises months, weekdays, grades, buddy and training', () => {
  const snapshot = model.validateSnapshot({
    checkins: [
      { date: '2026-03-02', level: 'leicht' }, // Montag
      { date: '2026-03-04', level: 'stark' },  // Mittwoch
      { date: '2026-03-09' },                  // Montag
      { date: '2026-07-01', level: 'stark' },  // Mittwoch
      { date: '2026-07-06' },                  // Montag
      { date: '2025-12-29' },                  // anderes Jahr
    ],
    routes: [
      { date: '2026-03-02', g: 3, o: 1 },
      { date: '2026-07-01', g: 2, b: 1, p: 2 },
      { date: '2026-07-06', b: 2 },
    ],
    buddyWeeks: ['2026-W10', '2026-W27', '2025-W52'],
    settings: { goal: 4, buddy_name: ' Kollegin ' },
    activityTypes: [{ id: 'run', label: 'Joggen', color: '#2a4eaa' }, { id: 'push', label: 'Liegestütz', color: '#3a9a3a' }],
    activities: [{ date: '2026-02-01', typeId: 'run' }, { date: '2026-02-03', typeId: 'run' }, { date: '2026-02-03', typeId: 'push' }],
  });
  const r = review.compute(model.yearView(snapshot, 2026), { year: 2026, activityTypes: snapshot.activityTypes, longestStreak: 2, badgesEarned: 3 });
  assert.equal(r.total, 5);
  assert.equal(r.goalPct, 125);
  assert.deepEqual(r.topMonth, { index: 2, name: 'März', count: 3 });
  assert.equal(r.monthsHit, 2);
  assert.deepEqual(r.topWeekday, { index: 0, name: 'Montag', count: 3 });
  assert.equal(r.bestWeek, 2);
  assert.deepEqual(r.levels, { leicht: 1, normal: 2, stark: 2 });
  assert.deepEqual(r.hardest, { key: 'b', first: '2026-07-01', days: 2 });
  assert.equal(r.gradeDays.p, 1);
  assert.equal(r.buddyWeeks, 2);
  assert.equal(r.buddyName, 'Kollegin');
  assert.equal(r.trainingTotal, 3);
  assert.deepEqual(r.topActivity, { id: 'run', label: 'Joggen', color: '#2a4eaa', count: 2 });
  assert.equal(r.firstDay, '2026-03-02');
  assert.equal(r.badgesEarned, 3);
});

test('empty year has no highlights', () => {
  const r = review.compute(model.yearView(model.emptySnapshot(), 2026), { year: 2026 });
  assert.equal(r.total, 0);
  assert.equal(r.topMonth, null);
  assert.equal(r.topWeekday, null);
  assert.equal(r.hardest, null);
  assert.equal(r.topActivity, null);
  assert.equal(r.goalPct, 0);
});

test('year review counts active weeks, weekly goal weeks and the previous year', () => {
  const snapshot = model.validateSnapshot({
    checkins: [{ date: '2026-03-02' }, { date: '2026-03-04' }, { date: '2026-03-09' }, { date: '2026-07-01' }, { date: '2025-05-05' }],
    settings: { goal: 40, weekly_goal: 2 },
  });
  const r = review.compute(model.yearView(snapshot, 2026), { year: 2026, longestStreak: 1, badgesEarned: 0, previousTotal: 1 });
  assert.equal(r.activeWeeks, 3);      // W10, W11, W27
  assert.equal(r.weeklyGoal, 2);
  assert.equal(r.goalWeeks, 1);        // nur W10 hat 2 Besuche
  assert.equal(r.previousTotal, 1);
  assert.equal(r.weekGrid.length, 52); // W53 erscheint nur, wenn darin geklettert wurde
  assert.equal(r.weekGrid.filter(Boolean).length, 3);
  assert.equal(r.weekGrid[9], true);
  const none = review.compute(model.yearView(snapshot, 2026), { year: 2026 });
  assert.equal(none.previousTotal, 0);
});
