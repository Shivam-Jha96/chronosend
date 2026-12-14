# Security Policy — Chronosend (Model C v4.4 HYBRID)

## Supported Versions

| Version / Branch | Supported |
| --- | --- |
| `master` (Model C v4.4 HYBRID) | Yes |
| Legacy v1.2 branches | No (retired) |

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Please report security issues privately using GitHub Private Vulnerability Reporting ("Security" tab -> "Report a vulnerability") or contact the repository maintainers directly (`@Shivam-Jha96`, `@Preeti123456`).

Include:
- Affected component (e.g., `apps/api-gateway`, `packages/crypto`, `packages/database`, `infra/terraform-aws`, `infra/lean-vps`)
- Reproduction steps or proof of concept
- Potential security impact (e.g., PII exposure, HMAC bypass, KMS envelope leak, CAS replay)

We aim to acknowledge reports within **48 hours** and provide a remediation plan or patch within **7 days** for Critical/High findings.

## Security Architecture Highlights

- **Ingress Authentication & Rate Limiting**: All inbound Meta WhatsApp Cloud API webhooks require valid `X-Hub-Signature-256` HMAC-SHA256 verification over raw request bytes plus timestamp replay protection (`<= 5 minutes`) and durable `inbound_webhook_events` deduplication. Phase-2 webhooks enforce per-provider cryptographic verification (`HMAC-SHA256` for Viber, LINE, BlueBubbles iMessage, and Stripe; `Ed25519` for Discord) alongside global `@fastify/rate-limit` throttling, JWT Bearer authentication on Portal routes, and strict `Content-Security-Policy` headers on `apps/web-dashboard`.
- **Zero-Trust Encryption, Blind Indexing & Recurrence Privacy (ADR-003)**: Scheduled message bodies use single-use 256-bit Cloud KMS envelope DEKs (`AES-256-GCM`) via `AppDekKeyRing` with `finally`-block `zeroizeBuffer()` RAM cleanup, and are terminally crypto-shredded (`E'\\x00'::bytea` + `wa_me_link = ''`) upon delivery or Tier-1 24-hour retention expiry (active recurring series are governed by ratified [ADR-003](./docs/adr/003-m5-recurrence-retention-privacy.md) and gated behind `ENABLE_PHASE2_RECURRENCE=false`). Phone lookups use full 64-hex `HMAC-SHA256(PHONE_PEPPER, E164)` blind indexing with zero low-entropy name hashes.
- **Zero-Storage Phase 1 & PII Log Redaction**: No S3/R2 buckets, Pino nested wildcard + E.164 + CR/LF log-injection scrubbing, and automated CI security gates: `npm audit --omit=dev --audit-level=high` (`.github/workflows/ci.yml`), CodeQL `security-extended` SAST (`.github/workflows/codeql.yml`, `v4.39.6`), weekly Dependabot (`.github/dependabot.yml`), and `npm run lint:v12-guard`.
