/**
 * ESPN LEAGUE SLUGS — canonical league code -> ESPN competition slug.
 *
 * ESPN's unofficial site API addresses every soccer competition by a dotted
 * slug (`eng.1` = Premier League, `esp.1` = La Liga, `uefa.champions` =
 * Champions League). The slugs here are the ones this app is confident
 * about: the top-flight slugs are pinned by the sportsdataverse ESPN
 * reference (eng.1 / esp.1 / ger.1 / ita.1 / fra.1 / usa.1 /
 * uefa.champions) and the tier-2 / other-country slugs follow the same
 * documented `countrycode.tier` convention. They were NOT verified by a
 * live fetch in this environment (site.api.espn.com and
 * sports.core.api.espn.com are blocked by the browser policy), so the sync
 * service validates every payload before writing it: a slug that 404s is
 * recorded as unavailable for 30 days, and a payload whose teams do not
 * overlap the league's known teams is discarded as a league mismatch
 * instead of being stored under the wrong code.
 *
 * Only ONE code per competition is mapped. The canonical list deliberately
 * keeps duplicate codes for the same competition (e.g. `turkey_super_lig`
 * vs `turkey_superliga`, `spain_segunda_division` vs `spain_la_liga_2`,
 * `greece_superleague` vs `greece_super_league`); mapping both would fetch
 * the same ESPN league twice and write its history under two codes.
 * The unmapped duplicate stays on the Flashscore backfill.
 *
 * Leagues with NO entry here have no confident ESPN slug (most of the tail:
 * Saudi Div 2/3, Algeria U20, Guadeloupe, Ethiopia Higher League, World
 * Club Friendlies, Italy Primavera, Cyprus U19, Germany 2. Bundesliga
 * Women, ...). They are not attempted against ESPN at all and stay on the
 * Flashscore archive/standings rotation.
 */

const ESPN_SLUG_BY_CANONICAL_CODE: Readonly<Record<string, string>> = {
  // England
  E0: 'eng.1',
  england_championship: 'eng.2',
  england_league_one: 'eng.3',
  england_league_two: 'eng.4',
  // Spain
  SP1: 'esp.1',
  spain_segunda_division: 'esp.2',
  // Germany
  D1: 'ger.1',
  germany_2_bundesliga: 'ger.2',
  // Italy
  I1: 'ita.1',
  italy_serie_b: 'ita.2',
  // France
  F1: 'fra.1',
  france_ligue_2: 'fra.2',
  // Netherlands
  NL1: 'ned.1',
  netherlands_eerste_divisie: 'ned.2',
  // Portugal
  PO1: 'por.1',
  portugal_segunda_liga: 'por.2',
  // Scotland
  scotland_premier_league: 'sco.1',
  // Turkey
  turkey_super_lig: 'tur.1',
  // Russia
  russia_premier_league: 'rus.1',
  // Belgium / Switzerland / Austria
  belgium_jupiler_league: 'bel.1',
  switzerland_super_league: 'sui.1',
  austria_bundesliga: 'aut.1',
  austria_second_league: 'aut.2',
  // Nordics / Eastern Europe
  denmark_superliga: 'den.1',
  sweden_allsvenskan: 'swe.1',
  norway_eliteserien: 'nor.1',
  poland_ekstraklasa: 'pol.1',
  greece_superleague: 'gre.1',
  serbia_superliga: 'srb.1',
  bulgaria_first_league: 'bul.1',
  slovakia_slovak_championship: 'slo.1',
  israel_premier_league: 'isr.1',
  // Americas
  brazil_campeonato_brasileiro_serie_a: 'bra.1',
  argentina_primera_division: 'arg.1',
  mexico_liga_mx: 'mex.1',
  colombia_categoria_primera_a: 'col.1',
  // Asia / Oceania
  japan_j1_league: 'jpn.1',
  south_korea_k_league_1: 'kor.1',
  australia_a_league: 'aus.1',
  india_super_league: 'ind.1',
  saudi_arabia_saudi_professional_league: 'sau.1',
  // Africa
  egypt_premier_league: 'egy.1',
  morocco_botola: 'mar.1',
  algeria_ligue_1: 'alg.1',
  tunisia_ligue_1: 'tun.1',
  nigeria_premier_league: 'nga.1',
  south_africa_premier_soccer_league: 'rsa.1',
  // UEFA / CONMEBOL / international
  UCL: 'uefa.champions',
  UEL: 'uefa.europa',
  europe_uefa_nations_league: 'uefa.nations',
  south_america_copa_libertadores: 'conmebol.libertadores',
  south_america_copa_sudamericana: 'conmebol.sudamericana',
};

/** Canonical codes with a confident ESPN slug (51 of 175). */
export const ESPN_COVERED_LEAGUE_CODES: string[] = Object.keys(ESPN_SLUG_BY_CANONICAL_CODE);

/**
 * ESPN slug for a canonical league code, or null when the league has no
 * confident slug (not attempted against ESPN). Case-insensitive on the
 * canonical code, since the list mixes `E0`/`F1` short codes with
 * lower-case snake codes.
 */
export function resolveEspnSlug(canonicalCode?: string | null): string | null {
  if (!canonicalCode) return null;
  const raw = String(canonicalCode).trim();
  if (!raw) return null;
  return (
    ESPN_SLUG_BY_CANONICAL_CODE[raw] ??
    ESPN_SLUG_BY_CANONICAL_CODE[raw.toLowerCase()] ??
    ESPN_SLUG_BY_CANONICAL_CODE[raw.toUpperCase()] ??
    null
  );
}
