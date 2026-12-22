# QazvuWork tune server

Serves call tones and voice notices, and gives each new call a start time when the network is busy.
It never carries call audio.

```
app ── tones + "when can I call?" ──> tune server ── slots ──> Redis
app ── signalling (+ticket) ────────> main server ── load report every 5 s ──> tune server
app <═ call audio (WebRTC / TURN) ═> other phone
```

## 1. Run it
```
cp .env.example .env          # fill the three secrets: openssl rand -hex 32
mkdir certs                   # add fullchain.pem and privkey.pem
# edit server_name in nginx.conf
docker compose up -d --build
curl https://tunes.yourdomain.com/readyz
```
On a platform that provides HTTPS itself (such as Render), deploy the Dockerfile without nginx and set
`REDIS_URL` to its managed Redis (`rediss://` works). Then add your own per-IP rate limit there.

## 2. Connect the main server
Set on the main server, then redeploy it with `call-gate.js`, `resources.js` and `realtime.js`:

| Variable | Value |
|---|---|
| TUNE_URL | https://tunes.yourdomain.com |
| TICKET_SECRET | same as the tune server |
| INTERNAL_KEY | same as the tune server |
| JWT_SECRET | same as the tune server (it must sign access tokens with HS256) |
| CALL_CAPACITY | most simultaneous calls one main server may hold (optional ceiling; unset = sized from memory) |

`nginx.conf` allows `/internal/` from private networks only. If the main server is elsewhere,
add its outgoing IP addresses with `allow`, or load reports get 403.

For a different backend, port `integration/call-gate.js`: verify the ticket on each new call offer,
and POST `{node, activeCalls, capacity, lagMs}` to `/internal/load` with `Authorization: Bearer INTERNAL_KEY`.

## 3. Connect the app
```
flutter pub get
flutter build apk --dart-define=API_BASE_URL=https://api.yourdomain.com \
                  --dart-define=TUNE_BASE_URL=https://tunes.yourdomain.com
```
HTTPS is required. If you pin a CA with `API_CA_PEM_B64`, the tune server certificate must chain to it.
Without `TUNE_BASE_URL` the app behaves as before.

## API
| Endpoint | Auth | Purpose |
|---|---|---|
| GET /v1/tunes/manifest | none | tunes per language, with SHA-256 (ETag) |
| GET /v1/tunes/files/:hash | none | audio, cacheable forever (CDN friendly) |
| POST /v1/admission `{bookingId}` | user access token | `go`/`wait` with `waitMs`,`ticket`, or `reject` with `retryAfterMs` |
| POST /internal/load | INTERNAL_KEY | main server load |
| GET /healthz, /readyz, /metrics | metrics: INTERNAL_KEY | operations |

## How timed start works
- New calls get slots spaced `1 / rate` apart, shared by all instances. Rate = `CALLS_PER_SECOND`, or if `auto`,
  reported capacity / `RAMP_SECONDS` (10).
- Load = the higher of (active calls / capacity) and (event loop delay / MAX_LAG_MS).
- Up to SOFT_LOAD: full rate. Between SOFT and HARD: rate falls. At HARD: new calls are asked to retry.
- A wait longer than MAX_WAIT_SECONDS is refused with a retry time.
- Tune server or Redis down: calls start without a ticket; the main server still allows them only while it has headroom.

## Voices and languages
`tunes/en` holds machine-voice placeholders made by `scripts/make-tunes.sh`. Replace them with your recordings.
For another language add `tunes/ml/`, `tunes/hi/`, etc. with the same file names, then restart.
The app picks the phone's language and falls back to English.

## Before going live
- Auto sizes are estimates. Load test your main server and TURN server, then set CALL_CAPACITY as the ceiling
  (TURN bandwidth is not visible to either server).
- The included main server is a test mock: in memory, one instance. It will not handle large traffic.
- With several main servers, store used ticket ids in Redis (see call-gate.js).
- Keep server clocks synced (NTP).
- Tests: `npm test` (needs Redis). Load: `npm run loadtest`.

## Automatic sizing
- Tune server: one worker per CPU (container limits respected), open-request limit from memory, halved while it lags.
- Call gate on the main server: capacity from memory, cut while CPU, memory or event loop delay is high, then restored.
- App: lowers voice bitrate on a weak link, raises it when the link recovers, and spreads out reconnects.
- `/metrics` shows the worker that answered, not a total.

## STUN first, TURN as fallback
1. Run coturn: see `docker-compose.turn.yml`.
2. On the main server set `TURN_HOST` and `TURN_SECRET`, and answer `GET /calls/config` with `integration/ice-config.js`.
3. Set `RELAY_ONLY=true` to force TURN. Direct calls let the two phones see each other's IP address.
