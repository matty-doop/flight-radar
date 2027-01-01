// Settings remembered in this browser, and a few shared constants.

export const POLL_MS = 5000;
export const COLORS = { in: '#3ddc84', out: '#ff9f43', other: '#7fb2ff', sel: '#ffe14d', gnd: '#9aa3ad' };
const saved = (() => { try { return JSON.parse(localStorage.getItem('fr') || '{}'); } catch { return {}; } })();
export const S = Object.assign({ airport: 'KGEG', mode: 'both', range: 100, hideGround: false, selPaths: false, airlines: true, collapsed: null, search: '', altMin: '', altMax: '' }, saved);
export const persist = () => { try { localStorage.setItem('fr', JSON.stringify(S)); } catch {} };
