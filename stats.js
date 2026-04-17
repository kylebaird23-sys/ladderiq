// netlify/functions/stats.js
// ─────────────────────────────────────────────────────────────────────────────
// Proxies Balldontlie API so the key never touches the browser.
// Per-player cache: game logs cached for 6 hours (stats don't change mid-day).
//
// Environment variable required (set in Netlify dashboard):
//   BDL_API_KEY = your-balldontlie-key-here
//
// Endpoint:
//   GET /.netlify/functions/stats?player=LeBron+James
//   → returns { games: [...], player, cached, fetchedAt }

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours — stats don't change mid-game

// In-memory cache keyed by normalized player name
const playerCache   = {}; // playerName -> { id, fetchedAt }
const gameLogCache  = {}; // playerName -> { games, fetchedAt }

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

function normalizeName(name) {
  return (name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function isRealGame(g) {
  if (!g.min) return false;
  const min = String(g.min).trim();
  if (!min || min === '0' || min === '00' || min === '0:00' || min === '00:00') return false;
  const parts = min.split(':');
  const totalMin = parseInt(parts[0] || 0) + (parseInt(parts[1] || 0) / 60);
  return totalMin >= 2;
}

async function findPlayerId(playerName, apiKey) {
  const normalized = normalizeName(playerName);
  if (playerCache[normalized] && (Date.now() - playerCache[normalized].fetchedAt) < CACHE_TTL_MS) {
    return playerCache[normalized].id;
  }

  const parts    = playerName.trim().split(' ');
  const lastName = parts[parts.length - 1];
  const url      = `https://api.balldontlie.io/v1/players?search=${encodeURIComponent(lastName)}&per_page=10`;

  const r = await fetch(url, { headers: { Authorization: apiKey } });
  if (r.status === 429) {
    await new Promise(res => setTimeout(res, 3000));
    return findPlayerId(playerName, apiKey);
  }
  if (!r.ok) return null;

  const data = await r.json();
  const players = data.data || [];

  // Try exact normalized full name match first
  let match = players.find(p =>
    normalizeName(p.first_name + ' ' + p.last_name) === normalized
  );
  // Fall back to last-name match
  if (!match) {
    match = players.find(p =>
      normalizeName(p.last_name) === normalizeName(lastName)
    );
  }
  // Single result fallback
  if (!match && players.length === 1) match = players[0];
  if (!match) return null;

  playerCache[normalized] = { id: match.id, fetchedAt: Date.now() };
  console.log(`[Stats] Matched "${playerName}" → ${match.first_name} ${match.last_name} (id:${match.id})`);
  return match.id;
}

async function fetchGameLog(playerName, apiKey) {
  const normalized = normalizeName(playerName);
  const cached     = gameLogCache[normalized];

  if (cached && (Date.now() - cached.fetchedAt) < CACHE_TTL_MS) {
    return { games: cached.games, cached: true, fetchedAt: cached.fetchedAt };
  }

  const playerId = await findPlayerId(playerName, apiKey);
  if (!playerId) return null;

  const season = new Date().getMonth() >= 9
    ? new Date().getFullYear()
    : new Date().getFullYear() - 1;

  const url = `https://api.balldontlie.io/v1/stats?player_ids[]=${playerId}&seasons[]=${season}&per_page=100`;
  const r   = await fetch(url, { headers: { Authorization: apiKey } });

  if (r.status === 429) {
    await new Promise(res => setTimeout(res, 3000));
    return fetchGameLog(playerName, apiKey);
  }
  if (!r.ok) return null;

  const data  = await r.json();
  const games = (data.data || [])
    .filter(isRealGame)
    .sort((a, b) => {
      const da = a.game?.date || '';
      const db = b.game?.date || '';
      return db.localeCompare(da); // most recent first
    });

  if (games.length < 3) return null;

  console.log(`[Stats] Loaded ${games.length} games for "${playerName}"`);
  gameLogCache[normalized] = { games, fetchedAt: Date.now() };
  return { games, cached: false, fetchedAt: Date.now() };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(), body: '' };
  }

  const apiKey = process.env.BDL_API_KEY;
  if (!apiKey) {
    return respond(500, { error: 'BDL_API_KEY environment variable not set' });
  }

  const playerName = event.queryStringParameters?.player;
  if (!playerName) {
    return respond(400, { error: 'Missing ?player= query parameter' });
  }

  try {
    const result = await fetchGameLog(decodeURIComponent(playerName), apiKey);
    if (!result) {
      return respond(404, { error: `No game log found for "${playerName}"`, games: [] });
    }
    return respond(200, {
      player:    playerName,
      games:     result.games,
      cached:    result.cached,
      fetchedAt: result.fetchedAt,
      count:     result.games.length,
    });
  } catch (err) {
    console.error('[Stats] Error:', err.message);
    return respond(503, { error: err.message, games: [] });
  }
};
