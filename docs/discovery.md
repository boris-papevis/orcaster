# Discovery

Verified upstream contracts (2026-12-16) and open experimental gates.

## 1. Orca CLI (`v1.4.301`, schema v1 — 433 commands)

| Capability | Command | Notes |
| --- | --- | --- |
| Headless server | `orca serve [--port 6768] [--bind <ip>] [--refuse-public]` | Accepts loopback and private/LAN ranges by default; `--refuse-public` blocks all public IPs. |
| Pairing | `orca pair [--address <host>] [--rotate]`, `pair devices`, `pair revoke <id>` | First pairing makes a loopback-only server listen on all interfaces unless `--bind` was pinned. Omit `--grant-desktop-control`. |
| Host routing | `host list --json`, `environment list --json` | Separates local host, SSH (`--host ssh:<id>`), and paired servers (`--environment <name>` for reads/agents; `--on <server>` for `orchestration send`). |
| Linux binary | `ORCA_CLI_COMMAND` or `orca-ide` | Bare `orca` on Linux may resolve to the GNOME screen reader; pin an explicit path. |
| Discovery & read | `project list`, `worktree list/ps`, `bot list`, `bot chats --bot <n>`, `agent list/show/read --limit <n>` (`--json`) | Both `blocked` and `waiting` mean input needed. Crashed terminal agents can stay `working`; cross-check `agent show`. |
| Send (chat) | `orca agent send --id <id> --text <text> [--now] [--retry-request <id>] --json` | Chat agents only (refuses terminals). `--now` steers. Returns acceptance `request-id`, not completion. |
| Wait (chat) | `orca agent wait <request-id> [--timeout 1..600] --json` | `done` (0), `timed_out` (2), `shared` / `unproven` / `fenced` / `refused` (1). |
| Send (bot/term) | `orca orchestration send --to bot:<n>\|term_... --subject <s> --body-file - --type question\|handoff [--chat <id\|new>] [--on <srv>] [--retry-request <id>] --json` | Uses stdin (`--body-file -`) to keep prompts off argv. |
| Reconcile | `orca orchestration request-show --request <id> [--on <srv>] --json` | Read-only: `completed`, `pending`, or `absent` (absent does not prove non-delivery). |
| Events | None in CLI | No subscribe/watch command in `v1.4.301`. Plugin Host API `1.10` has terminal push events (`agent.status.changed`), but lacks `bot.*`, `agent.send/read`, and `orchestration.*`. |

## 2. Voice APIs & Asterisk Media

- **OpenAI Live API (`gpt-live-1.1`):** supports server-to-server WebSocket (`wss://api.openai.com/v1/live/sessions`, `session.start`, `session.input_audio.append`, PCM16 24 kHz), plus native SIP TLS/SRTP + webhook + sideband WS.
- **Google Gemini Live API:** outbound WebSocket (`BidiGenerateContent`), PCM16 16 kHz in / 24 kHz out, native barge-in. No SIP ingress.
- **Asterisk `chan_websocket` (Asterisk 20.16.0+, 21.11.0+, 22.6.0+, 23.0.0+):** local WebSocket binary PCM via dialplan or ARI `POST /ari/channels/externalMedia` (`transport: websocket`, `encapsulation: none`, configured in `websocket_client.conf`). Supports `slin16` (16 kHz) and `slin24` (24 kHz), Asterisk-managed RTP pacing, initial `MEDIA_START` text frame (`channel_id`, `format`, `optimal_frame_size`, `ptime`), and `FLUSH_MEDIA` to cancel buffered playback immediately. (Older `AudioSocket` is limited to 8 kHz `slin` with manual pacing.)

## 3. Open Experimental Gates

| Gate | What to Verify | When |
| --- | --- | --- |
| `V-01` | Live `gpt-live-1.1` / Realtime WS availability and tool calling in a test account. | M2 |
| `V-02` | Pin an Asterisk image with `chan_websocket` (`slin24`, `slin16`, `FLUSH_MEDIA`); 30-min soak + flush test on AMD64/ARM64. *(Image pinned & modules verified: `andrius/asterisk:22.12.0_debian-trixie@sha256:aa8b3aedefae40a31ed9d5d7c5c6607b9abdd6175f1337d0fc171558702ffb27`, amd64+arm64, includes `chan_websocket.so`, `res_websocket_client.so`, `codec_g722.so`, `codec_opus.so`; 30-min soak still pending.)* | M2 |
| `V-03` | Real SIP-client latency (≥50 turns), speakerphone/Bluetooth echo & self-interruption, and locked-screen behavior. *(Note: mobile OSes suspend background SIP apps, so future inbound-to-phone alerts need push.)* | M2 |
| `V-04` | Non-production Orca bot: does `--retry-request` accept caller-generated IDs on first send? Does `orchestration send` work with `agent wait`? CLI warm latency & leading-dash `--text` handling. | M3 |
| `V-05` | Pinned Orca CLI pairing from inside an unprivileged container against `orca serve --bind <private-ip> --refuse-public`. | M3 |
