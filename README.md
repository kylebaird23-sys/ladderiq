# LadderIQ — Netlify Deployment

## Structure
```
ladderiq-netlify/
├── netlify.toml                  # Netlify config — routes /api/odds to the function
├── netlify/
│   └── functions/
│       └── odds.js               # Serverless proxy — handles Odds API calls + caching
└── public/
    └── index.html                # The app (all users share this)
```

## How the cache works
- The `odds.js` function calls The Odds API on behalf of ALL users
- Results are cached in memory for **30 minutes**
- 50 users opening the app in 30 minutes = **1 API credit**, not 50
- Cache automatically refreshes after 30 minutes on the next user request
- If the API fails, stale cached data is served with a warning

## Deployment steps

### 1. Set up Netlify
1. Go to [netlify.com](https://netlify.com) and sign in
2. Click **Add new site → Deploy manually**
3. Drag the entire `ladderiq-netlify` folder onto the deploy zone

### 2. Set your Odds API key (required)
1. In Netlify dashboard → **Site settings → Environment variables**
2. Click **Add variable**
3. Key: `ODDS_API_KEY`
4. Value: your key from the-odds-api.com
5. Click **Save**
6. Go to **Deploys → Trigger deploy → Deploy site** to apply

### 3. Set your Balldontlie key (required for hit rates)
1. In Netlify dashboard → **Site settings → Environment variables**
2. Click **Add variable**
3. Key: `BDL_API_KEY`
4. Value: your key from balldontlie.io (ALL-STAR tier recommended)
5. Click **Save** and redeploy

Users never see or enter this key — it's handled entirely server-side.

## Admin panel
Tap the word **SETTINGS** 5 times in the Settings tab to reveal the admin panel.
Shows: masked API key, credits remaining, credits used this session, last fetch time.

## Forcing a fresh fetch
Add `?refresh` to the function URL to bypass the cache (admin use only):
```
https://your-site.netlify.app/.netlify/functions/odds?refresh
```

## Credit usage
- **Before:** every user open = 1 credit × number of games fetched (4-6 credits)
- **After:** 1 fetch per 30 minutes = 4-6 credits regardless of user count
- With 500 free credits/month and 4 credits per fetch: **~125 refreshes/month**
- At 30-min intervals that covers **~62 hours of live coverage** per month

## Local development
```bash
npm install -g netlify-cli
netlify dev
```
Set both keys in a `.env` file for local testing:
```
ODDS_API_KEY=your-odds-api-key-here
BDL_API_KEY=your-balldontlie-key-here
```
