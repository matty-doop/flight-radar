// Flown paths for followed flights. The server sends each path in full once, then only the
// points added since; this keeps the whole path and puts the pieces together.
export function pathKeeper() {
  let airport = null, since = 0;
  const paths = new Map(); // callsign -> [[lat, lon], ...]
  return {
    // What to ask for: everything for a new airport, otherwise just what was added.
    url(icao) {
      if (icao !== airport) { airport = icao; since = 0; paths.clear(); }
      return `/api/watch?airport=${icao}&since=${since}`;
    },
    // Fills in f.trail for every flight in a reply.
    fill(icao, j) {
      if (icao !== airport) return;
      let gap = false;
      for (const f of j.flights) {
        if (!f.trail) {
          f.trail = (paths.get(f.cs) || []).concat(f.add);
          if (f.trail.length !== f.points) gap = true; // missed something
        }
        paths.set(f.cs, f.trail);
      }
      since = gap ? 0 : j.seq; // after a gap, ask for everything again next time
    },
  };
}
