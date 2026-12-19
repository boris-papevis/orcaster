# Orcaster

**A minimal, single-owner, self-hosted Voice AI Gateway for calling and orchestrating independent AI coding agents over SIP.**

Dial in from any standard SIP client on your private network (VPN or LAN) — no custom mobile app, no database, no monorepo. Spoken languages are handled directly by whichever voice model you configure.

```text
SIP Client ──(SIP TCP/TLS + SRTP, private VPN/LAN)──► Asterisk / PJSIP (22.12 LTS)
                                                            │ ARI + chan_websocket (PCM)
                                                            ▼
                                                 Orcaster (single Node.js/TS process)
                                                  ├── data/state.json (pending/sent/failed/unknown)
                                                  ├── VoiceProvider   (openai-ws, gemini-ws, mock)
                                                  └── HarnessAdapter  (orca, codex, mock)
```

## Principles

1. **Simplicity first:** One TypeScript package, 3 runtime dependencies (`ws`, `yaml`, `zod`), one atomic `state.json` file (no SQL), and a separate pinned Asterisk container.
2. **Resilience:** Calls are disposable; coding tasks run independently and survive hangups or Gateway restarts.
3. **Security:** Fail closed. Private SIP + local `chan_websocket` bridging avoids public webhooks and direct provider SIP exposure by default.
4. **Extensibility:** Two small TypeScript interfaces (`VoiceProvider` and `HarnessAdapter`) for swapping voice models and agent harnesses.

## Quick Start

```bash
npm ci
cp config.example.yaml config.yaml
# Edit config.yaml: set sip.bind_address to your private VPN/LAN IP, voice.provider, and harnesses.

npm run init                         # Generates strong secrets in .env & renders deploy/asterisk/generated/*.conf
# Export OPENAI_API_KEY or GEMINI_API_KEY in your shell env (or set in .env; not required for "mock").
```

Start the pinned Asterisk container (dedicated `orcaster-net` bridge network, host port forwarding strictly scoped to `sip.bind_address` and `127.0.0.1`) and run Orcaster as an unprivileged host process next to your local agent CLIs:

```bash
docker compose --env-file .env -f deploy/compose.yaml up -d
npm run build && npm start
npm run doctor
```

*(On Linux hosts, see [deploy/orcaster.service](deploy/orcaster.service) for a hardened `systemd` unit using `flock`. If using `sip.transport: "tls"`, place `server.crt` and `server.key` inside `deploy/asterisk/keys/` — or `sip.tls_keys_dir` — before running `npm run init`.)*

- **Local text-only test (no Asterisk or paid APIs):** `npm run chat` (add `-- --mock` to force the mock harness).
- **Register your SIP client:** connect over TCP (inside an encrypted VPN) or TLS to `sip.bind_address:port` with the endpoint username and `SIP_PASSWORD_<ENDPOINT>` from `.env`, then dial extension `100` (or any configured `sip.direct_extensions` to jump straight into a specific bot).
- **Voice capabilities:** ask *"what can you do?"* on a call for a spoken guide — supports bot-first Home/subchat routing, `get_overview`, `list_targets`, `read`, `search_history`, `send_task`, `steer`, `cancel`, hands-free `watch_target` (including open subchats), `end_call`, and opt-in `security.log_transcripts`.
- **Revoke a lost/stolen device:** remove or change its endpoint password in `.env` / `config.yaml`, re-run `npm run init`, run `docker compose --env-file .env -f deploy/compose.yaml restart asterisk`, restart Orcaster, and revoke the peer in your VPN.
- **Upgrade / rollback:** pull a newer pinned image/commit, run `docker compose --env-file .env -f deploy/compose.yaml up -d`, rebuild and restart Orcaster (re-run `npm run init` after editing `config.yaml`; existing `.env` secrets are never overwritten).

## Docs

- [Architecture](docs/architecture.md) — topology, call/barge-in flow, layout, and milestones.
- [Extensibility](docs/extensibility.md) — `VoiceProvider` & `HarnessAdapter` interfaces and config example.
- [Threat Model](docs/threat-model.md) — assets, trust boundaries, threats, and controls.
- [Discovery](docs/discovery.md) — verified upstream CLI/API facts and experimental gates.
- [ADRs](docs/adr/README.md) — five short decision records (`0001`–`0005`).
- [Reviews](docs/reviews.md) — consolidated multi-vendor design review log.

## Status & License

- **Status:** Core M1–M4 implemented (`openai-ws`, `gemini-ws`, `mock` voice providers; `orca`, `codex`, `mock` harnesses; Asterisk 22.12 LTS `chan_websocket` + ARI; `init`/`doctor`/`chat` CLI; Docker Compose + CI; unit and wire-level E2E tests). Live provider, 30-min Asterisk soak, and physical SIP handset checks (`V-01`–`V-05`) require user credentials/hardware.
- **License:** MIT ([LICENSE](LICENSE)). Third-party runtime software keeps its own license ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
- **Disclaimer:** Independent community project; not affiliated with Orca, OpenAI, Google, Anthropic, or Asterisk.
