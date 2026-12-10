# IFFA Rückblick

A season review for one Sleeper league, one set of story cards per team.

- `build.mjs` reads the league from the Sleeper API and writes `data.json`.
- `index.html` renders `data.json`. Open it with `?user=<Sleeper name>`, or without a parameter for the team list.
- `.github/workflows/pages.yml` runs the build and publishes both files to GitHub Pages.

## Setup

1. Push these files to a repository, branch `main`.
2. Repository Settings > Pages > Source: **GitHub Actions**.
3. The workflow runs on every push, every Wednesday, and on demand under Actions > Saisonrueckblick > Run workflow.
4. Open `https://<you>.github.io/<repo>/?user=<SLEEPER_USERNAME>`.

## Local run

```
node build.mjs            # writes data.json, Node 18 or newer
npx serve .               # index.html needs a web server, it will not load data.json from file://
```

Another league: `node build.mjs <league_id>`, or change `LEAGUE_ID` at the top of `build.mjs`.

All numbers cover the regular season. The final place on the last card comes from the playoff brackets once those games are played.
