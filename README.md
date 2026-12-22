# TaskFlow

TaskFlow is a distributed job processing platform built to explore reliable background execution, queue-based architecture, and failure handling.

**Live demo:** https://taskflow-seven-silk.vercel.app/

Instead of executing expensive work inside an HTTP request, TaskFlow accepts a job through an API, persists it in PostgreSQL, records a transactional outbox event, dispatches that event to BullMQ/Redis, and lets independent workers process the job asynchronously.

## Why this project exists

The project focuses on the problems that appear once a simple "API + database" application needs to handle:

- asynchronous background work
- retries and exponential backoff
- duplicate client requests
- process crashes and queue outages
- worker and dispatcher restarts
- rate limiting and queue backpressure
- graceful shutdown
- observability
- horizontal worker scaling
- production deployment

## Architecture

```mermaid
flowchart TD
    B[Browser] --> F[React + Vite / Nginx]
    F --> A[Express API]
    A --> DB[(Neon PostgreSQL)]
    A --> R[(Upstash Redis)]
    DB --> O[Transactional Outbox]
    O --> D[Dispatcher]
    D --> R
    R --> Q[BullMQ]
    Q --> W[Worker]
    W --> DB
    A --> M[Metrics / Health / Readiness]
    M --> F
```

### Job lifecycle

```text
Client
  |
  | POST /api/v1/jobs
  v
API
  |
  | PostgreSQL transaction
  | 1. Insert job
  | 2. Insert job.dispatch outbox event
  v
PostgreSQL
  |
  | Dispatcher polls outbox
  v
Dispatcher
  |
  | BullMQ job
  v
Redis
  |
  v
Worker
  |
  | execute handler
  v
PostgreSQL
  |
  v
Completed / Failed
```

The job row and its outbox event are committed in the same PostgreSQL transaction. This prevents the failure where a database row exists but the queue message is lost.

## Core engineering features

### Transactional Outbox

Job creation and the `job.dispatch` event are written atomically to PostgreSQL.

The dispatcher uses `FOR UPDATE SKIP LOCKED`, allowing multiple dispatcher instances to work without processing the same outbox row concurrently.

Existing waiting or delayed jobs can also be backfilled into the outbox.

### Idempotency

`POST /api/v1/jobs` accepts an optional `Idempotency-Key`. Keys are scoped per user, with a unique constraint on `(user_id, idempotency_key)`.

A replay of the same request returns the existing job instead of creating and dispatching another one. Reusing a key with different job properties returns `409 Conflict`.

### Retries

Jobs use BullMQ attempts and exponential backoff. The default is three attempts, configurable with `JOB_ATTEMPTS` and `JOB_BACKOFF_DELAY_MS`.

### Worker crash recovery

The dispatcher periodically reconciles stale active jobs. Recovery is lock-aware: an active BullMQ job with a valid lock is protected, while an abandoned job whose lock has expired can be re-enqueued.

PostgreSQL tracks both cumulative attempts and attempts within the current recovery cycle.

### Rate limiting

Job submission is protected by a Redis-backed per-user rate limiter.

```text
JOB_SUBMISSION_RATE_LIMIT=60
JOB_SUBMISSION_RATE_WINDOW_MS=60000
```

The API returns `429` with rate-limit headers when the limit is exceeded.

### Queue backpressure

The API checks queue pressure before admitting new work, counting BullMQ waiting, active and delayed jobs plus pending, processing and retryable outbox events.

A PostgreSQL advisory lock coordinates capacity decisions across API instances. When capacity is exceeded, the API returns `503 QUEUE_BACKPRESSURE` with a retry hint.

### Graceful shutdown

API, worker and dispatcher processes handle `SIGINT` and `SIGTERM`. Workers stop accepting new work and drain active processing during the grace period (`SHUTDOWN_GRACE_PERIOD_MS=30000` by default).

### Observability

- `/health` and `/ready`
- authenticated `/api/v1/metrics`
- structured request, worker and dispatcher logs
- queue statistics and outbox status
- worker and Redis heartbeats
- recovery, rate-limit and backpressure counters

## Deployment

### Docker

The application is containerized as four runtime components: frontend (Nginx), API, worker and dispatcher. Neon PostgreSQL and Upstash Redis are external managed services.

The frontend uses a multi-stage build and unprivileged Nginx. The API, worker and dispatcher share one backend image.

### CI/CD

GitHub Actions validates the application and publishes Docker images to GitHub Container Registry.

### Railway

| Service | Component |
|---|---|
| `taskflow` | API |
| `upbeat-motivation` | Worker |
| `taskflow-dispatcher` | Dispatcher |
| `taskflow-frontend` | Frontend |

The frontend Nginx proxies `/api/*` to the API service.

## Load testing

Local benchmark using `server/scripts/load-test.mjs`: 500 jobs per run, median of 3 runs per setting.

| Worker concurrency | End-to-end jobs/s | p50 | p95 | p99 |
|---:|---:|---:|---:|---:|
| 5 | 61.64 | 96 ms | 149 ms | 215 ms |
| 10 | 59.77 | 101 ms | 167 ms | 201 ms |
| 20 | 58.92 | 102 ms | 158 ms | 177 ms |

Latencies are for job submission. End-to-end throughput is completed jobs divided by the time from first job creation to last completion, calculated from database timestamps. The script's own processing figure only times the period after submission, so it is not used here.

All 9 runs (4,500 jobs) completed with no failures, retries or timeouts.

**Setup:** Intel Core 5 120U, 16 GB RAM, Windows 11, Node 22; PostgreSQL 16 and Redis 7 in local Docker containers; one API, dispatcher and worker process; no-op jobs; 10 parallel submissions; `DISPATCHER_BATCH_SIZE=100` (default 20); 1000 ms poll interval; raised submission rate limit.

Worker concurrency had no clear effect on throughput in this test. Jobs do almost no work, so submission and dispatch likely set the pace.

## Testing

Backend tests cover the core API, reliability, idempotency, outbox, recovery, rate limiting, backpressure and shutdown behavior.

```text
84 passed
0 failed
3 skipped
```

## Local development

### Prerequisites

- Node.js
- Docker Desktop
- PostgreSQL-compatible database
- Redis-compatible service

### Main commands

```bash
npm run dev
npm run server:dev
npm run server:worker:dev
npm run server:dispatcher:dev
```

### Docker Compose

```bash
docker compose up --build
```

Compose runs the frontend, API, worker and dispatcher together, using the configured external PostgreSQL and Redis services.

## Repository structure

```text
taskFlow/
├── server/
│   ├── src/
│   ├── scripts/
│   ├── Dockerfile
│   └── ...
├── src/
├── public/
├── docker/
│   └── nginx.conf
├── Dockerfile.frontend
├── docker-compose.yml
├── docker-compose.prod.yml
├── .github/
│   └── workflows/
├── docs/
└── README.md
```

## Engineering lessons

1. A database write and a queue publish are not automatically atomic.
2. Idempotency must be enforced at the database boundary, not only in application memory.
3. A worker being "running" does not guarantee that a job is still being processed.
4. Queue pressure needs admission control before the system becomes overloaded.
5. Graceful shutdown matters when jobs can run longer than an HTTP request.
6. Production observability should expose dependency health and operational state.
7. Check what a benchmark timer actually measures. An earlier run appeared to show a large speedup from adding workers, but it timed only the work left after submission.

## Status

TaskFlow is deployed and has been production-smoke-tested across its frontend, API, worker, dispatcher, PostgreSQL, Redis, authentication, queue processing, retries, idempotency and reliability paths.