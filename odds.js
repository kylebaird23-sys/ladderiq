// netlify/functions/odds.js
// ─────────────────────────────────────────────────────────────────────────────
// Proxies The Odds API so the key never touches the browser.
// Shared in-memory cache: all users get the same data for 30 minutes.
// Only one real API call per 30 min regardless of how many users open the app.
//
// Environment variable required (set in Netlify dashboard):
//   ODDS_API_KEY = your-key-here
//
// Endpoints called:
//   GET /.netlify/functions/odds          → returns full ladder JSON
//   GET /.netlify/functions/odds?refresh  → forces a fresh fetch (admin use)

const CACHE_TTL_MS  = 30 * 60 * 1000; // 30 minutes
const MAX_EVENTS    = 6;               // fetch up to 6 games per slate

const MARKETS = [
  'player_points_alternate',
  'player_assists_alternate',
  'player_rebounds_alternate',
  'player_threes_alternate',
  'player_points_rebounds_assists_alternate',
  'player_points_assists_alternate',
  'player_points_rebounds_alternate',
  'player_rebounds_assists_alternate',
].join(',');

// ── In-memory cache (persists across warm invocations of the same instance) ──
let cache = {
  data:       null,   // parsed ladder array
  fetchedAt:  0,      // timestamp of last successful fetch
  credits:    null,   // credits remaining from last fetch
  error:      null,   // last error message if fetch failed
};

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type':                 'application/json',
  };
}

function respond(statusCode, body) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify(body) };
}

// ── Parse a single event response into ladder objects ─────────────────────────
const MARKET_LABELS = {
  'player_points_alternate':                  'Points',
  'player_assists_alternate':                 'Assists',
  'player_rebounds_alternate':                'Rebounds',
  'player_threes_alternate':                  '3-Pointers',
  'player_points_rebounds_assists_alternate': 'PRA',
  'player_points_assists_alternate':          'PA',
  'player_points_rebounds_alternate':         'PR',
  'player_rebounds_assists_alternate':        'RA',
};

function impliedProb(odds) {
  if (odds < 0) return (-odds) / (-odds + 100);
  return 100 / (odds + 100);
}

function parseEvent(data) {
  const ladders = [];
  if (!data || !data.bookmakers || !data.bookmakers.length) return ladders;

  const home = data.home_team || '';
  const away = data.away_team || '';
  const gameTime = data.commence_time
    ? new Date(data.commence_time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })
    : '';
  const opponent = away + ' @ ' + home;

  // Aggregate odds across bookmakers — use best (highest) odds per outcome
  const playerMarkets = {}; // key: "player||stat" -> { [threshold]: bestOdds }

  for (const bk of data.bookmakers) {
    for (const mkt of (bk.markets || [])) {
      const statLabel = MARKET_LABELS[mkt.key];
      if (!statLabel) continue;
      for (const outcome of (mkt.outcomes || [])) {
        const player = outcome.description || outcome.name;
        const threshold = outcome.point;
        if (!player || threshold === undefined) continue;
        const mapKey = player + '||' + statLabel;
        if (!playerMarkets[mapKey]) playerMarkets[mapKey] = {};
        // Keep best (highest) odds for the player
        const existing = playerMarkets[mapKey][threshold];
        if (existing === undefined || outcome.price > existing) {
          playerMarkets[mapKey][threshold] = outcome.price;
        }
      }
    }
  }

  // Build ladder objects
  for (const [mapKey, thresholds] of Object.entries(playerMarkets)) {
    const [player, stat] = mapKey.split('||');
    const sorted = Object.entries(thresholds)
      .map(([t, odds]) => ({
        label: parseFloat(t) + '+',
        odds:  Math.round(odds),
        p:     impliedProb(odds),
      }))
      .sort((a, b) => b.p - a.p); // highest prob first

    if (sorted.length < 2) continue;

    // Try to determine team from home/away (rough heuristic — BDL corrects this)
    ladders.push({
      id:       data.id + '::' + player + '::' + stat,
      player,
      stat,
      team:     '',   // enriched client-side from BDL if needed
      opponent,
      gameTime,
      ladder:   sorted,
    });
  }

  return ladders;
}

// ── Main fetch from Odds API ──────────────────────────────────────────────────
async function fetchFromOddsAPI(apiKey) {
  // Step 1: get today's NBA events (1 credit)
  const evRes = await fetch(
    `https://api.the-odds-api.com/v4/sports/basketball_nba/events?apiKey=${apiKey}`
  );

  if (evRes.status === 401) throw new Error('Invalid Odds API key');
  if (evRes.status === 429) throw new Error('Odds API rate limit hit');
  if (!evRes.ok)            throw new Error(`Odds API error ${evRes.status}`);

  const creditsAfterEvents = evRes.headers.get('x-requests-remaining');
  const events = await evRes.json();

  if (!events.length) {
    return { ladders: [], credits: creditsAfterEvents ? parseInt(creditsAfterEvents) : null };
  }

  // Step 2: fetch props for up to MAX_EVENTS games
  const toFetch = events.slice(0, MAX_EVENTS);
  const allLadders = [];
  let latestCredits = creditsAfterEvents ? parseInt(creditsAfterEvents) : null;

  for (const ev of toFetch) {
    try {
      const oddsRes = await fetch(
        `https://api.the-odds-api.com/v4/sports/basketball_nba/events/${ev.id}/odds` +
        `?apiKey=${apiKey}&regions=us&markets=${MARKETS}&oddsFormat=american`
      );
      if (!oddsRes.ok) continue;

      const rem = oddsRes.headers.get('x-requests-remaining');
      if (rem) latestCredits = parseInt(rem);

      const data = await oddsRes.json();
      allLadders.push(...parseEvent(data));

      // Small delay to avoid hammering the API
      await new Promise(r => setTimeout(r, 150));
    } catch (e) {
      console.error('[LadderIQ] Error fetching event', ev.id, e.message);
    }
  }

  return { ladders: allLadders, credits: latestCredits };
}

// ── Lambda handler ────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  // Handle CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(), body: '' };
  }

  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) {
    return respond(500, { error: 'ODDS_API_KEY environment variable not set' });
  }

  const forceRefresh = event.queryStringParameters?.refresh !== undefined;
  const now = Date.now();
  const cacheAge = now - cache.fetchedAt;
  const cacheValid = cache.data !== null && cacheAge < CACHE_TTL_MS;

  // Serve from cache if still fresh
  if (cacheValid && !forceRefresh) {
    const expiresIn = Math.round((CACHE_TTL_MS - cacheAge) / 1000 / 60);
    return respond(200, {
      ladders:      cache.data,
      credits:      cache.credits,
      cached:       true,
      fetchedAt:    cache.fetchedAt,
      expiresInMin: expiresIn,
      source:       'cache',
    });
  }

  // Fetch fresh data
  try {
    console.log('[LadderIQ] Fetching fresh data from Odds API...');
    const { ladders, credits } = await fetchFromOddsAPI(apiKey);

    // Update cache
    cache.data      = ladders;
    cache.credits   = credits;
    cache.fetchedAt = now;
    cache.error     = null;

    console.log(`[LadderIQ] Fetched ${ladders.length} ladders. Credits remaining: ${credits}`);

    return respond(200, {
      ladders,
      credits,
      cached:    false,
      fetchedAt: now,
      source:    'live',
    });
  } catch (err) {
    console.error('[LadderIQ] Fetch failed:', err.message);
    cache.error = err.message;

    // If we have stale cached data, serve it with a warning
    if (cache.data !== null) {
      return respond(200, {
        ladders:   cache.data,
        credits:   cache.credits,
        cached:    true,
        stale:     true,
        fetchedAt: cache.fetchedAt,
        error:     err.message,
        source:    'stale-cache',
      });
    }

    return respond(503, { error: err.message, ladders: [] });
  }
};
