# NEXUS AI — Universal AI Gaming Assistant

NEXUS AI reads what is on your screen, explains the game you are playing, and tells you
what your options and risks actually are. It is an Android app with its own icon that opens
like any normal app, backed by a real AI vision/reasoning engine running behind a server —
never in the app, so no API key ever ships inside the APK.

It does not play for you, does not place bets, and never claims to predict a random outcome.

---

## 1. Get the Android app (APK)

The installable file is built by GitHub Actions, because an APK must be compiled with the
Android toolchain.

1. Open this repository on GitHub → **Actions** → **Build NEXUS AI APK**.
2. Press **Run workflow** and paste your backend address into `app_url`, for example
   `https://your-app.appjet.dev`.
3. When the run finishes, open the run and download the **nexus-ai-apk** artifact, or grab
   `nexus-ai.apk` from the release the workflow creates.
4. Open `nexus-ai.apk` on your phone and install it. Android will warn that the app comes
   from outside Play — that is expected for a sideloaded APK; allow installation for your
   browser or file manager.
5. Launch **NEXUS AI**. It has its own launcher icon and opens straight into the dashboard.

Prefer not to type the address every time? Save it once as a repository variable named
`NEXUS_APP_URL` (Settings → Secrets and variables → Actions → Variables) and every future
build uses it automatically.

### Permissions the app asks for, and why

| Permission | Why it is needed | What it does **not** do |
| --- | --- | --- |
| Screen capture (MediaProjection) | Reads **one** frame so the AI can see the game you are on | No continuous recording, no background monitoring |
| Display over other apps | Keeps the small floating NEXUS badge visible while you play | Does not draw on, block, or tap the game |
| Notifications | Shows the "reading your screen" notice required by Android | No marketing or spam notifications |

Both special permissions are granted by you, and both can be revoked at any time in Android
settings. If you revoke them, the app keeps working for everything else.

---

## 2. Run the backend

```bash
npm install     # no runtime dependencies; this is a zero-dependency Node server
npm start       # http://0.0.0.0:3000
npm test        # 46 backend checks
```

### Connect the AI engine

The AI layer talks to any OpenAI-compatible vision endpoint and is configured **only** on
the server:

| Variable | Required | Meaning |
| --- | --- | --- |
| `AI_API_KEY` | for AI answers | Provider key. Without it the app still runs and says clearly that the engine is not connected — it never invents advice. |
| `AI_BASE_URL` | optional | Defaults to the OpenAI endpoint. Point it at any compatible gateway. |
| `AI_MODEL` | optional | Vision-capable model name. |
| `DATA_DIR` | optional | Where accounts, settings, analyses and chat are stored (default `./data`). |
| `PORT` | optional | Defaults to `3000`. |

Set these in **Settings → Environment variables** on AppJet, or export them locally. A key
pasted into the app or committed to the repo is never used.

---

## 3. What is inside

```
server.js              HTTP server, routes, session cookies, static files
src/ai.js              provider client + the "not configured" error, no fake fallbacks
src/analysis.js        game-aware prompt building, Mines probability maths, reply parsing
src/games.js           23-game catalog + deterministic odds helpers
src/db.js              atomic JSON store: users, sessions, settings, analyses, chat
src/auth.js            scrypt password hashing, timing-safe verification
public/                dashboard UI (no framework, no build step)
scripts/test.js        backend contract checks (46)
android/               the Android app (Kotlin)
.github/workflows/     APK build + release
```

### Features

- **Dashboard** — welcome, engine status, Connect Game, Live Screen Analysis, recent
  analyses, AI chat, settings.
- **Game selection** — searchable catalog of 23 titles across crash, mines/bomb, puzzle,
  strategy and pool games, built so new games are a data change, not a rewrite.
- **Live screen analysis** — capture one frame, send it to the vision model, get identified
  elements, available moves, risks and a recommendation.
- **Floating assistant** — a movable badge that stays over the game, expands to show status
  and an Analyse button.
- **AI chat** — ask what is happening, what the options are, or what the rules say.
- **History and settings** — every analysis is saved; risk preference, AI style, privacy
  toggles and the floating-assistant switch persist per account.
- **Assisted control** — suggested tap points are highlighted for you to confirm. NEXUS
  never taps, bets or acts on its own, and never claims certainty about hidden information.

### Game-specific honesty

- **Aviator / crash** — reads visible multipliers and past results, explains probability and
  uncertainty. It will not claim to predict the next crash.
- **Mines / bomb** — computes exact odds from the real grid size, mine count and revealed
  tiles (`safeOdds`, `mineOdds`, fair multipliers). It never invents bomb locations.
- **Puzzles / strategy** — analyses the board and recommends the next logical move.

---

## 4. API surface

`POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/me`,
`PATCH /api/profile`, `GET /api/games`, `POST /api/analyze`, `POST /api/chat`,
`GET /api/history`, `GET|PATCH /api/settings`, `POST /api/messages`, `GET /api/messages`,
`GET /api/health`.

Errors always return `{ "error": { "code", "message", "hint"? } }`. When the AI engine is not
configured, analysis returns `503` with `code: "ai_not_configured"` and a hint explaining how
to connect it — it never returns invented advice.

---

## 5. Honest limitations

- The APK is produced by CI. This environment cannot compile Android, so the build itself
  runs on GitHub's runner; download the artifact from the run.
- Live analysis is limited by what is visible in the frame you share. Hidden information
  (unrevealed mines, future crashes) is unknowable, and the app says so rather than guessing.
- Screen capture behaviour differs slightly between Android versions; the app requests the
  projection dialog each time it reads a frame instead of recording in the background.
