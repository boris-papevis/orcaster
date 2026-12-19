# Changelog

All notable changes to Orcaster are documented here ([Keep a Changelog](https://keepachangelog.com/en/1.1.0/), [SemVer](https://semver.org/)).

## [Unreleased]

### Added
- Initial open-source release (MIT `LICENSE`, `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `THIRD_PARTY_NOTICES.md`, ADRs `0001`–`0005`, threat model, and GitHub Actions CI).
- SIP-first Asterisk 22 `chan_websocket` + ARI media bridge with real-time wall-clock PCM pacing, `MEDIA_XOFF`/`MEDIA_XON` backpressure queue, connect chime, and instant barge-in `FLUSH_MEDIA`.
- Pluggable `VoiceProvider` (`openai-ws`, `gemini-ws`, `mock`) and `HarnessAdapter` (`orca`, `codex`, `mock`) with bot-first Home/subchat routing, direct SIP extensions (`sip.direct_extensions`), live chat watching (`watch_target`), overview (`get_overview`), history search (`search_history`), voice hangup (`end_call`), and opt-in transcript logging (`security.log_transcripts`).
- `init`, `doctor`, and `chat` CLI workflows, host-native Gateway + pinned Asterisk Docker Compose deployment (Option A), and unit + wire-level E2E test suites.

### Security
- Enforced private/VPN/loopback-only validation on `sip.bind_address` and `asterisk.media_ws_host`, and `wss://` on non-loopback `codex` harness endpoints.
- Added fail-closed TLS cert/key checks in `init` and `doctor` plus read-only `/etc/asterisk/keys` mount in `deploy/compose.yaml`.
- Sanitized bot specialties and subchat titles in `formatBotOverview()`, bounded `MediaWsServer` `maxPayload` to `64 KiB`, guarded `end_call` under `blockWritesUntilNextUserTurn`, and set Linux-readable `0o640`/`0o644` modes on generated Asterisk configs.
