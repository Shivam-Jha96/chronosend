# Security Policy — SchedulerBot (Model C v4.4 HYBRID)

## Supported Versions

| Version / Branch | Supported |
| --- | --- |
| `master` (Model C v4.4 HYBRID) | Yes |
| Legacy v1.2 branches | No (retired) |

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Please report security issues privately using GitHub Private Vulnerability Reporting ("Security" tab -> "Report a vulnerability") or contact the repository maintainers directly (`@Shivam-Jha96`, `@Preeti123456`).

Include:
- Affected component (e.g., `apps/api-gateway`, `packages/crypto`, `packages/database`, `infra/terraform`)
- Reproduction steps or proof of concept
- Potential security impact (e.g., PII exposure, HMAC bypass, KMS envelope leak, CAS replay)

We aim to acknowledge reports within **48 hours** and provide a remediation plan or patch within **7 days** for Critical/High findings.

## Security Architecture Highlights

- **Ingress Authentication**: All inbound Meta WhatsApp Cloud API webhooks require valid `X-Hub-Signature-256` HMAC-SHA256 verification over raw request bytes plus timestamp replay protection (`<= 5 minutes`) and durable `inbound_webhook_events` deduplication.
- **Zero-Trust Encryption**: Scheduled message bodies use single-use 256-bit Cloud KMS envelope DEKs (`AES-256-GCM`) and are terminally crypto-shredded (`E'\x00'::bytea`) upon delivery or Tier-1 24-hour retention expiry.
- **Zero-Storage Phase 1**: No S3/R2 buckets, no unencrypted PII logs, and strict CI guardrail enforcement (`npm run lint:v12-guard`).
