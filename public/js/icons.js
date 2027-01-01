// Plane markers: shape and size by kind of aircraft (see kindOf). L is Leaflet, loaded by index.html.

export const JET_PATH = 'M12 1.5c.9 0 1.5 1 1.5 2.4V9l8 4.6v2.1l-8-2.5v5l2.4 1.8v1.6L12 20.6l-3.9 1v-1.6l2.4-1.8v-5l-8 2.5v-2.1l8-4.6V3.9c0-1.4.6-2.4 1.5-2.4z';
export const SHAPES = {
  jet: JET_PATH,
  heavy: 'M12 .6c1 0 1.7 1.1 1.7 2.7v5.1l9.6 5.4v2.4l-9.6-3v5.5l2.8 2v1.7L12 21.5l-4.5.9v-1.7l2.8-2v-5.5l-9.6 3v-2.4l9.6-5.4V3.3C10.3 1.7 11 .6 12 .6z' +
         'M5.9 9.6h1.5v2.6H5.9zM16.6 9.6h1.5v2.6h-1.5z',
  biz: 'M12 2c.8 0 1.3.9 1.3 2.2v5.6l6.8 4.3v1.7l-6.8-2v3.6l3 2.1v1.4L12 20l-4.3.9v-1.4l3-2.1v-3.6l-6.8 2v-1.7l6.8-4.3V4.2C10.7 2.9 11.2 2 12 2z',
  prop: 'M12 2c.8 0 1.2.9 1.2 2.2v4.3l9.3.3v2.4l-9.3.7v5.7l3 1v1.6l-4.2.4-4.2-.4v-1.6l3-1v-5.7l-9.3-.7V8.8l9.3-.3V4.2C10.8 2.9 11.2 2 12 2z' +
        'M6.2 6.9h1.4v2H6.2zM16.4 6.9h1.4v2h-1.4z',
  light: 'M12 3c.7 0 1.1.8 1.1 1.9V8l9.4.2v2.3l-9.4.5v6.2l2.8.8v1.5L12 19.8l-3.9-.3V18l2.8-.8V11l-9.4-.5V8.2l9.4-.2V4.9C10.9 3.8 11.3 3 12 3z',
  heli: 'M12 6.4c1.9 0 3.2 1.9 3.2 4.4s-1.3 4.3-3.2 4.3-3.2-1.8-3.2-4.3 1.3-4.4 3.2-4.4z' +
        'M11.3 14.5h1.4v6.4h-1.4zM9.6 20.2h4.8v1.3H9.6z' +
        'M3.4 2.6l.9-.9 16.3 16.3-.9.9zM20.6 2.6l-.9-.9L3.4 18l.9.9z',
};
export const SIZES = { heavy: 32, jet: 24, regional: 21, propliner: 21, biz: 19, prop: 18, light: 15, heli: 19 };

export function planeIcon(color, rot, big, kind = 'jet') {
  const shape = SHAPES[kind] || (kind === 'propliner' ? SHAPES.prop : SHAPES.jet);
  const s = Math.round((SIZES[kind] || 22) * (big ? 1.3 : 1));
  return L.divIcon({
    className: '', iconSize: [s, s], iconAnchor: [s / 2, s / 2],
    html: `<svg class="plane" width="${s}" height="${s}" viewBox="0 0 24 24" style="transform:rotate(${rot}deg)">
      <path fill="${color}" stroke="#0b0e12" stroke-width="${(.8 * 24 / s).toFixed(2)}" d="${shape}"/></svg>`,
  });
}
