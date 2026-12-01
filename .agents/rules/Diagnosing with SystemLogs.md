---
trigger: always_on
---

In the .env, the URI is pointing to the local DB. To diagnose an error on production, use SystemLogs of the production DB to actually understand what set of events happened.

To achieve so, replace "local" with "prod" in the URI.