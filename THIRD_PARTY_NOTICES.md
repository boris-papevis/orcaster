# Third-Party Notices

Orcaster's original source code and documentation are licensed under the MIT License ([LICENSE](LICENSE)). Separately distributed third-party components retain their own licenses and terms. Orcaster is an independent community project and is not affiliated with or endorsed by any listed vendor.

| Component | Role | License / Terms | Distribution |
| --- | --- | --- | --- |
| **Asterisk / PJSIP** | SIP PBX, TLS/SRTP signaling, `chan_websocket` media | GPLv2 (Asterisk) / PJSIP GPLv2 or dual | Separate container/process; never linked into MIT code. |
| **Private VPN / Overlay** (user-supplied, e.g., WireGuard) | Private transport between SIP client, Gateway, and hosts | Respective license | Operator-managed; not bundled. |
| **Orca CLI / `orca serve`** | Reference coding-agent harness | Upstream Orca terms | External binary/service; not bundled in source. |
| **Cloud Voice APIs** (e.g., OpenAI, Google) | Optional external voice providers | Respective API terms | Optional paid external APIs. |

*Pinned package dependencies and SBOMs will be generated automatically per release once runtime code lands.*
