# SOP-05: Crypto-Shredding SLA (<= 24h) & KMS / App_DEK Incident Response

- **SLO Covered:** **SLO-6** (Tier-1 Crypto-Shredding `<= 24 hours` post-terminal state)
- **Primary Compliance:** ISO 27701 / GDPR / DPDP (`E'\\x00'::bytea` + `wa_me_link = ''`), Zero PII in Logs
- **Owner:** Security / Platform SRE

---

## 1. Symptoms & Trigger Conditions
- Terminal messages (`SENT_VIA_PERSONAL`, `SENT_VIA_BOT`, `CANCELLED`, `EXPIRED`, `FAILED`) older than `24 hours` still retain non-shredded `dek_encrypted`, `message_content_encrypted`, or non-empty `wa_me_link`.
- Or KMS (`alias/chronosend-dek`) decryption errors / `APP_DEK_MAP` rotation failures.

## 2. Immediate Triage
1. Audit Tier-1 crypto-shred compliance directly in PostgreSQL 16 (zero plaintext queried):
   ```sql
   SELECT status, COUNT(*) AS unshredded_count
   FROM scheduled_messages
   WHERE status IN ('SENT_VIA_PERSONAL', 'SENT_VIA_BOT', 'CANCELLED', 'EXPIRED', 'FAILED')
     AND updated_at < NOW() - INTERVAL '24 hours'
     AND (
       dek_encrypted <> E'\\x00'::bytea
       OR message_content_encrypted <> E'\\x00'::bytea
       OR wa_me_link <> ''
     )
   GROUP BY status;
   ```
2. Audit `inbound_webhook_events` (`> 24h`) and `conversation_states` (`expires_at < NOW()`):
   ```sql
   SELECT
     (SELECT COUNT(*) FROM inbound_webhook_events WHERE received_at < NOW() - INTERVAL '24 hours') AS stale_webhooks,
     (SELECT COUNT(*) FROM conversation_states WHERE expires_at < NOW()) AS expired_conv_states;
   ```
3. Check Loki (`{app="chronosend"}`) for `KMS` or `AppDekKeyRing` decryption errors and verify Promtail scrubbing (`+[REDACTED_PHONE]`, `[REDACTED_WA_ME_LINK]`).

## 3. Mitigation & Containment
- **If Tier-1 shred is lagging:** Execute the bounded Tier-1 crypto-shred update immediately and inspect `pg_cron` job logs (`cron.job_run_details`).
- **If `App_DEK` rotation caused decryption errors:** Verify `APP_DEK_MAP` includes **both** the previous `keyVersion` (for in-flight messages) and the new primary `keyVersion` (`[1B key_version | 12B IV | 16B tag | N]`). Never drop an active `keyVersion` while non-terminal rows reference it.

## 4. Recovery & Closure
- Confirm `unshredded_count == 0` across all terminal statuses `> 24h` old and verify `Loki` / `CloudWatch` log retention remains strictly `30 days` (`720h`).
