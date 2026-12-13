# Runbook: streamlab API availability

This runbook is for the `SLOErrorBudgetBurnPage` and `SLOErrorBudgetBurnTicket` alerts with
`slo="streamlab-api-availability"`. The rules come from
[gameday-in-a-box](https://github.com/NoelKhan/gameday-in-a-box) (`slo/streamlab.yaml`, compiled by
[slo-compiler](https://github.com/NoelKhan/slo-compiler)).

**SLO:** 99.9% of API requests over a rolling 30 days do not fail with a 5xx response. The SLI is
`http_requests_total{job="streamlab-api",status=~"5.."}` divided by all `http_requests_total`.

| Alert                      | Means                                                                             | Act                  |
| -------------------------- | --------------------------------------------------------------------------------- | -------------------- |
| `SLOErrorBudgetBurnPage`   | A fast burn: 14.4x over 1 hour (2% of the month's budget) or 6x over 6 hours (5%) | Now                  |
| `SLOErrorBudgetBurnTicket` | A slower, steady burn (10% of the budget over 1 to 3 days)                        | Within a working day |

If the API is down completely, these alerts can go **quiet**: a process that is not running
exports no `http_requests_total`. Check `StreamlabApiCrashLooping` and the `up` series too
(gameday-in-a-box's `api-crash-loop` drill found exactly this).

## 1. Confirm and scope (2 minutes)

In Prometheus (`make obs-up`, then <http://localhost:9090>):

```promql
# error ratio now, by route
sum by (route) (rate(http_requests_total{job="streamlab-api",status=~"5.."}[5m]))
  / sum by (route) (rate(http_requests_total{job="streamlab-api"}[5m]))

# is the API being scraped at all?
up{job="streamlab-api"}
```

- **Every route failing** usually means a dependency: Postgres or SeaweedFS. Go to step 2.
- **One route failing** usually means a code path or bad input on that route. Go to step 3.
- **`up` is 0 or flapping**: the API is crashing or restarting. Go to step 4.

## 2. Check the dependencies

```sh
curl -s http://localhost:8080/readyz         # {"status":"ok","db":true,"storage":true}
docker compose -f infra/compose.yaml ps      # postgres, seaweedfs should be healthy
```

`/readyz` returns 503 and says which side is down.

- **`db: false`:** `docker compose -f infra/compose.yaml logs --tail 100 postgres`. Check that
  Postgres is up and healthy, then check disk space (`docker system df`). Restart it with
  `docker compose -f infra/compose.yaml restart postgres`. The API reconnects on its own; no restart
  is needed.
- **`storage: false`:** `docker compose -f infra/compose.yaml logs --tail 100 seaweedfs`, then
  `make services-up` (it is idempotent and re-runs the bucket init).

## 3. Check the API itself

```sh
docker compose -f infra/compose.yaml logs --since 15m api | grep -i '"level":50\|error'
```

Look for the failing route from step 1. If a deploy (a new `make up`) started the errors, roll back
to the previous image or commit and run `make up` again.

## 4. Crash loop or no metrics

```sh
docker compose -f infra/compose.yaml ps api                 # restarts, exit code
docker compose -f infra/compose.yaml logs --tail 200 api    # the last lines before each exit
```

Common causes are a failed migration at start-up, a missing environment variable, and the process
running out of memory. Fix the cause, then `make up`.

## 5. After recovery

- The page alert can keep firing for a while after the fix. Its slow window pair (6h/30m) clears only
  once the 30-minute window holds no errors, so expect about 30 minutes of "still firing". This is
  expected; do not silence the alert to make it stop. (gameday-in-a-box measured about 95 s in its
  x20 compressed drill mode.)
- Note the start, detection and recovery times, and write a short postmortem. gameday-in-a-box's
  reports in `docs/examples/` show the format.
