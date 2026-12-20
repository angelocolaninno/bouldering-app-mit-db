(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SammelbuchGym = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  // Minimum Boulder Leutsch, Leutschenbachstrasse 44, 8050 Zürich.
  const GYM = { id: 'minimum-leutsch', name: 'Minimum Leutsch', lat: 47.41594, lon: 8.55469 };
  // Bewusst eng, weil gleich nebenan gearbeitet wird. Die App stempelt nie selbst, sie fragt nur nach.
  // Die Ungenauigkeit des Standorts zählt bis MAX_ACCURACY_BONUS dazu.
  const RADIUS_M = 60;
  const MAX_ACCURACY_BONUS_M = 30;
  // Ungenauere Messungen werden ignoriert, damit keine Frage aus der Nachbarschaft entsteht.
  const MAX_ACCURACY_M = 75;

  function distanceMeters(a, b) {
    const R = 6371000;
    const rad = (deg) => deg * Math.PI / 180;
    const dLat = rad(b.lat - a.lat);
    const dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // coords: { latitude, longitude, accuracy } wie von navigator.geolocation geliefert.
  function checkPosition(coords, gym = GYM) {
    if (!coords || !Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude)) {
      return { atGym: false, distance: null, reason: 'invalid' };
    }
    const accuracy = Number.isFinite(coords.accuracy) ? coords.accuracy : Infinity;
    const distance = Math.round(distanceMeters({ lat: coords.latitude, lon: coords.longitude }, gym));
    if (accuracy > MAX_ACCURACY_M) return { atGym: false, distance, reason: 'inaccurate' };
    const atGym = distance <= RADIUS_M + Math.min(accuracy, MAX_ACCURACY_BONUS_M);
    return { atGym, distance, reason: atGym ? 'inside' : 'outside' };
  }

  return { GYM, RADIUS_M, distanceMeters, checkPosition };
});
