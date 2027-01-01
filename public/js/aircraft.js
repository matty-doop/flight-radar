// Reading fields from a raw ADS-B aircraft record, and working out what kind of plane it is.

export const csOf = ac => (ac.flight || '').trim();
export const onGround = ac => ac.alt_baro === 'ground';
// Airliner types (not business jets or light aircraft), used to spot airline planes parked
// at the airport that are not broadcasting a flight number with a published route.
export const AIRLINER = /^(A3[0-8]\d|A1[89]N|A2[01]N|A3[3-9]\w|A38\d|BCS[13]|B7[0-8]\w|B3[789]M|B3XM|B46\w|CRJ[1-9X]|E1[3-9]\d|E2[79]\d|E45X|E7[05][LS]|E17\d|E19\d|DH8[A-D]|AT[47]\d|MD[89]\d|MD1\d|RJ\d\d|SF34|DC\d\d)$/;
export const altOf = ac => onGround(ac) ? 0 : (typeof ac.alt_baro === 'number' ? ac.alt_baro : ac.alt_geom);
export const vsOf = ac => ac.baro_rate ?? ac.geom_rate ?? 0;
export const trackOf = ac => ac.track ?? ac.true_heading ?? ac.mag_heading ?? 0;

// Plane kind by type code, falling back to the broadcast size category.
export const HEAVY = /^(A30\w|A310|A33\w|A34\w|A35\w|A38\w|B74\w|B76\w|B77\w|B78\w|B79\w|MD11|DC10|L101|IL96|IL76|C17|C5M?|KC10|K35R|KC46|A400|A124|AN12|AN22|B52|E3TF|E3CF|BLCF|A3ST)$/;
export const REGIONAL = /^(CRJ\w|E1[3-9]\d|E17\d|E19\d|E7[05][LS]|E2[79]\d|E45X|RJ\d\d|B46\w|F70|F100|BCS1|J328)$/;
export const PROPLINER = /^(DH8\w|AT[4-7]\w|SF34|SB20|E120|F50|D328|JS41|SW4)$/;
export const PROP = /^(B190|BE20|BE30|B350|BE9L|BE9T|BE99|BE10|PC12|C208|C30J|C130|DHC6|DHC7|L410|PAY\w|P180|TBM\w|M600|PA46|P46T|C441|C425|AN2\d|AN3\d|Y12|DO28|CN35|C295|BN2\w|AC\d\w|MU2|KODI|PC6T|C406|JS3\d)$/;
export const HELI = /^(H47|H53|H60|H64|H500|H269|EC\d\d\w?|AS\d\d\w?|R22|R44|R66|B06|B06T|B407|B412|B429|B505|B212|B222|B230|BK17|A109|A119|A139|A169|A189|AW\d+|S76|S92|UH\d+|MD52|MD60|EXPL|EH10|NH90|CH\d+|AH\d+|S61|S64|K32|MI8|MI17|G2CA|ALO\d|R300|EN\d\d|H160|H135|H145|H125|H130|H155|H175|H215|H225)$/;
export const BIZ = /^(C25\w|C5\d\w|C56X|C68A|C700|C750|C510|C501|CL30|CL35|CL60|GLEX|GL[5-8]T|GLF\d|GA\dC|G150|G280|LJ\d\d|FA\d\w|F2TH|F900|E50P|E55P|E545|E550|H25\w|HDJT|PC24|BE40|PRM1|SF50|EA50|ASTR|WW24|GALX)$/;
export const LIGHT = /^(C1[5-9]\d|C2[01]\d|C17\w|C18\w|P28\w|PA\d\d|SR2\d|DA\d\w|M20\w|BE3[356]|BE23|BE76|BE55|BE58|C310|C340|AA5|RV\d+|GLID|ULAC|J3|CH7A|DV20|TB\d\d|P32R|S22T|AMPH|BL8|SIRA|PA\w\w)$/;
export function kindOf(ac) {
  const t = ac.t || '', cat = ac.category || '';
  if (HELI.test(t) || cat === 'A7') return 'heli';
  if (HEAVY.test(t)) return 'heavy';
  if (REGIONAL.test(t)) return 'regional';
  if (PROPLINER.test(t)) return 'propliner';
  if (PROP.test(t)) return 'prop';
  if (BIZ.test(t)) return 'biz';
  if (LIGHT.test(t)) return 'light';
  if (AIRLINER.test(t)) return 'jet';
  if (cat === 'A5') return 'heavy';
  if (cat === 'A1' || cat === 'B1' || cat === 'B4') return 'light';
  if (cat === 'A2') return 'biz';
  return 'jet';
}
