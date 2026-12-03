# Security

Keep `TELEGRAM_BOT_TOKEN` outside source control and inject it through a secret manager or protected service environment. Never put it in a JSON config committed to a repository.

Set `LL_TS_WEBHOOK_SECRET` to a high-entropy value and expose only the webhook path through the reverse proxy. Use HTTPS; `RuntimeConfig.tls` supports server certificates and optional mutual TLS (`requestCert: true` plus `ca`). Restrict health, readiness, and metrics endpoints to trusted networks.

Run the process as a non-root user with a read-only application directory. Grant write access only to the spool and dead-letter directories. These files contain Telegram updates and must have restrictive permissions. Rotate or delete them according to your retention policy.

When a spool or dead-letter path is configured, the runtime creates its persistence files with mode `0600` and flushes writes before accepting an update or acknowledging completion. Without `spoolPath`, queued updates are memory-only and will not survive a process crash. Files still contain sensitive Telegram update data: protect their directories, restrict backups, and set a retention policy. Keep configured spool, dead-letter, and polling-offset paths separate; a persistent polling offset requires a durable spool.

The queue is bounded to provide backpressure. A full queue returns HTTP 429, allowing an upstream proxy or Telegram retry behavior to apply. The runtime validates `update_id`, bounds webhook body size, authenticates the Telegram secret header with a constant-time value comparison, and never evaluates update content as code. Delivery is at least once: side effects may repeat if a process crashes after calling Telegram but before the update is durably acknowledged. The spool is local to one process and is not safe for multiple replicas to consume concurrently; use a single process per spool file.
