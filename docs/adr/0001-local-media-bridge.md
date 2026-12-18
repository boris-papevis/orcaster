# ADR-0001: Local Asterisk `chan_websocket` Bridge Instead of Direct SIP

- **Status:** Accepted · **Date:** 2026-12-16 · **Review:** [Round 1](../reviews.md#round-1--media-plane-admission--voiceprovider-2026-12-16)

## Decision

Terminate SIP at Asterisk/PJSIP and bridge raw PCM over a local **`chan_websocket`** to Orcaster, which opens an **outbound** WebSocket to the voice provider.

| Option | Public Ingress | Multi-Provider | Gateway Crash | Verdict |
| --- | --- | --- | --- | --- |
| Direct SIP only | Webhook + SIP URI | Native-SIP only | Paid SIP call can stay open | Deferred |
| Local `chan_websocket` bridge | None | Any WS or local pipeline | Outbound WS closes immediately | **Selected** |

## Invariants

- Negotiate wideband codecs: prefer `opus` on x86_64 and **`g722`** as the portable default on ARM64 (where binary `codec_opus` is often unavailable). Match `chan_websocket` to provider rate (`slin24` for 24 kHz OpenAI WS → zero resampling; `slin16` for 16 kHz-input Gemini Live).
- Use **SIP over TCP** inside an already-encrypted VPN (avoids self-signed CA pain on mobile clients) or **TLS + SRTP** (DNS-01 cert or generated CA) on plain LAN; never use UDP (fragments over VPN tunnel MTUs) and never disable TLS verification. Anchor media (`direct_media=no`). In default Docker `bridge` mode (`orcaster-net`), Asterisk advertises `external_signaling_address` / `external_media_address = sip.bind_address` while Docker publishes ports strictly on `sip.bind_address` (SIP + RTP `10000–10020`) and `127.0.0.1` (ARI).
- Set `rtp_timeout = 30` (hangs up dead/dropped phones so billing stops) and `dtmf_mode = rfc4733` (Opus/G.722 corrupt in-band DTMF).
- Bound audio queues and drop stale chunks on WAN stalls; keep file I/O and CLI calls off the audio path.
- Barge-in: cancel turn → bump generation → drop queued frames → `FLUSH_MEDIA` → truncate provider history using `playedMs`.

## Revisit Trigger

Add Direct SIP only if a required model is SIP-only, isolated bridge overhead misses latency targets (`V-03`), or `chan_websocket` proves unstable (`V-02`).
