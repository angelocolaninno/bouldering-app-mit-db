// Jahresrückblick: reine Berechnung aus der Jahresansicht (Data.yearView), ohne DOM.
// Läuft im Browser (window.SammelbuchReview) und in Node-Tests.
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SammelbuchReview = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
  const WEEKDAYS = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];
  // Schwierigkeit aufsteigend; 'p' (Guess the Grade) ist keine Stufe.
  const GRADE_ORDER = ['y', 'g', 'o', 'b', 'r', 'w', 'bl'];

  function parse(iso) { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
  function weekday(iso) { return (parse(iso).getUTCDay() + 6) % 7; } // Montag = 0
  function weekKey(iso) {
    const t = parse(iso);
    t.setUTCDate(t.getUTCDate() + 3 - weekday(iso));
    const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
    const n = 1 + Math.round(((t - first) / 86400000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
    return `${t.getUTCFullYear()}-W${String(n).padStart(2, '0')}`;
  }
  function argmax(values) {
    let best = -1, index = -1;
    values.forEach((v, i) => { if (v > best) { best = v; index = i; } });
    return best > 0 ? index : -1;
  }

  /**
   * view: Ergebnis von SammelbuchData.yearView(snapshot, year)
   * extra: { year, activityTypes, longestStreak, badgesEarned, previousTotal }
   */
  function compute(view, extra) {
    const year = extra.year;
    const days = [...view.checkins].sort();
    const total = days.length;
    const goal = view.goal || 0;
    const months = Array(12).fill(0);
    const weekdays = Array(7).fill(0);
    const weekCounts = new Map();
    days.forEach((iso) => {
      months[Number(iso.slice(5, 7)) - 1] += 1;
      weekdays[weekday(iso)] += 1;
      const key = weekKey(iso);
      weekCounts.set(key, (weekCounts.get(key) || 0) + 1);
    });
    const topMonth = argmax(months);
    const topWeekday = argmax(weekdays);
    const levels = { leicht: 0, normal: 0, stark: 0 };
    days.forEach((iso) => { levels[view.levels[iso] || 'normal'] += 1; });

    const gradeDays = {};
    const gradeFirst = {};
    Object.keys(view.routes).sort().forEach((iso) => {
      Object.entries(view.routes[iso]).forEach(([k, v]) => {
        if (v > 0) {
          gradeDays[k] = (gradeDays[k] || 0) + 1;
          if (!gradeFirst[k]) gradeFirst[k] = iso;
        }
      });
    });
    const hardest = [...GRADE_ORDER].reverse().find((k) => gradeDays[k] > 0) || null;
    // Entwicklung: Anteil der Tage mit der zweitschwersten Stufe oder schwerer, erste vs. zweite Jahreshälfte
    const routeDays = Object.keys(view.routes).sort();

    const activityCounts = new Map();
    Object.values(view.activities).forEach((ids) => ids.forEach((id) => activityCounts.set(id, (activityCounts.get(id) || 0) + 1)));
    const types = extra.activityTypes || [];
    const topActivityId = [...activityCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    const topActivity = topActivityId ? {
      ...(types.find((t) => t.id === topActivityId[0]) || { id: topActivityId[0], label: 'Training', color: '#6b6862' }),
      count: topActivityId[1],
    } : null;
    const trainingTotal = [...activityCounts.values()].reduce((a, b) => a + b, 0);
    const weeklyGoal = view.weeklyGoal || 0;
    const goalWeeks = weeklyGoal > 0 ? [...weekCounts.values()].filter((n) => n >= weeklyGoal).length : 0;
    const previousTotal = Number.isInteger(extra.previousTotal) && extra.previousTotal > 0 ? extra.previousTotal : 0;

    return {
      year,
      total,
      goal,
      goalPct: goal > 0 ? Math.round((total / goal) * 100) : 0,
      firstDay: days[0] || null,
      lastDay: days[days.length - 1] || null,
      months,
      topMonth: topMonth >= 0 ? { index: topMonth, name: MONTHS[topMonth], count: months[topMonth] } : null,
      monthsHit: months.filter((n) => n > 0).length,
      weekdays,
      topWeekday: topWeekday >= 0 ? { index: topWeekday, name: WEEKDAYS[topWeekday], count: weekdays[topWeekday] } : null,
      bestWeek: weekCounts.size ? Math.max(...weekCounts.values()) : 0,
      activeWeeks: weekCounts.size,
      // Raster für die Karte "Dranbleiben": Woche 1–52 (53 falls vorhanden), true = mindestens ein Besuch
      weekGrid: Array.from({ length: [...weekCounts.keys()].some((k) => k === `${year}-W53`) ? 53 : 52 },
        (_, i) => weekCounts.has(`${year}-W${String(i + 1).padStart(2, '0')}`)),
      weeklyGoal,
      goalWeeks,
      previousTotal,
      longestStreak: extra.longestStreak || 0,
      levels,
      routeDays: routeDays.length,
      gradeDays,
      hardest: hardest ? { key: hardest, first: gradeFirst[hardest], days: gradeDays[hardest] } : null,
      buddyWeeks: view.buddyWeeks.length,
      buddyName: (view.buddyName || '').trim(),
      pauseWeeks: (view.pauseWeeks || []).length,
      notes: Object.keys(view.notes || {}).length,
      trainingTotal,
      trainingTypes: activityCounts.size,
      topActivity,
      badgesEarned: extra.badgesEarned || 0,
    };
  }

  return { compute, MONTHS, WEEKDAYS, GRADE_ORDER };
});
