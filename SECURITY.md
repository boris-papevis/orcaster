# Security Policy

Orcaster is a single-owner, self-hosted voice gateway. See [docs/threat-model.md](docs/threat-model.md) and [ADR-0002](docs/adr/0002-call-admission-and-security.md).

## Reporting a Vulnerability

Do **not** open a public issue for security bugs, admission bypasses, or credential leaks.

1. Use GitHub Private Vulnerability Reporting once hosted, or contact the maintainers privately.
2. Include reproduction steps, affected commit/version, and whether default or optional (PSTN/outbound) settings are affected.
3. Never include API keys, SIP passwords, phone numbers, private IPs, or real transcripts.
