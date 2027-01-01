// What the page currently knows. Everything that changes lives on `st`.
import { S } from './settings.js';

export const st = {
  apt: null,          // {icao, iata, name, lat, lon, elev}
  aircraft: [],       // latest snapshot
  selected: null,     // hex
  watchInfo: null,    // {tracked} when following airline flights worldwide
  needFit: false,
  nearbyCount: 0, followedCount: 0,
};
export const watchMode = () => !!st.apt && S.airlines && S.mode !== 'all';
export const routes = new Map();       // callsign -> route | null
export const routePending = new Set();
export const secondAsked = new Set();  // callsigns already checked with the second route source
export const tags = new Map();         // hex -> {dir:'in'|'out', t} from the approach/departure heuristic
export const wasGroundAtApt = new Map(); // hex -> timestamp
export const trails = new Map();       // hex -> [[lat,lon],...]
