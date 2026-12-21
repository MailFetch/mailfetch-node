# Changelog

## 0.1.0 (unreleased)

First release.

- `MailFetch` with `newAddress()` and `wait()`, with `after` and `since` and timeouts longer than 60 seconds.
- Messages (list, get, raw email, attachments, delete), claimed addresses, account and domains.
- Webhooks: create, list, delete, enable, test, deliveries, retry; `verifyWebhook()` and `parseWebhook()`.
- `stream()`: new messages over one connection, reconnecting without losing or repeating messages.
- Retries of rate limits, cut connections and server errors where a request may safely be sent again.
- Proxies from `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`.
