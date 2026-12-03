# ADR-002: Dual-Profile Zero-Trust Ingress Hosting Architecture

- **Status**: Ratified
- **Issue / Epic**: `#34` (M0-T6), `#14` (EPIC-14)
- **Cross-References**: [infra/README.md](../../infra/README.md)

---

## 1. Context

SchedulerBot requires a production hosting topology that balances:
1. **Lean operational cost** during early rollout and steady-state workloads.
2. **Zero-Trust ingress** (no exposed public database or worker ports; all Meta Cloud API v22.0 webhooks and admin endpoints terminated behind authenticated tunnels or managed load balancers).
3. **Rapid failover / scale-out** to managed AWS infrastructure if single-node VPS capacity, compliance, or availability SLAs require horizontal scaling.

---

## 2. Decision

We ratify a **Dual-Profile Zero-Trust Ingress** hosting architecture:

1. **Default Profile — Lean VPS + Cloudflare QUIC Tunnel**:
   - Single-node Docker Compose stack (`api`, `worker`, `postgres:16`, `redis:7`, `caddy`/`cloudflared`).
   - All inbound traffic enters exclusively through a **Cloudflare QUIC Tunnel** (`cloudflared`), eliminating public inbound firewall ports (`80`/`443` closed on host).
   - PostgreSQL 16 and Redis 7 remain bound to internal Docker networks only.

2. **Failover / Scale-Out Profile — AWS ECS Fargate + Aurora PostgreSQL 16**:
   - Stateless `api` and `worker` containers deployed on **AWS ECS Fargate** behind an Application Load Balancer (ALB) with AWS WAF.
   - Persistent state backed by **Amazon Aurora PostgreSQL 16** (Multi-AZ) and **ElastiCache Redis**.
   - Secrets managed via **AWS Secrets Manager** and **AWS KMS** (`alias/schedulerbot-dek`), matching the canonical KMS contract.

---

## 3. Consequences

- Application code remains **profile-agnostic**: both profiles consume identical environment variables (`DATABASE_URL`, `REDIS_URL`, `KMS_*`, `META_*`) and health-check endpoints.
- Infrastructure-as-Code and deployment runbooks in `infra/README.md` and EPIC-14 (`#14`) must maintain parity across both profiles.
