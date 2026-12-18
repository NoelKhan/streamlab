# streamlab

A local-first video platform: upload a video and it is transcoded into an adaptive HLS ladder (video on demand), or stream live from OBS and watch it back as a recording. Everything runs on one Mac with Docker Compose; nothing is deployed anywhere.

## Architecture

```mermaid
flowchart LR
    Browser[Browser] -->|pages, /api/*| Web[web: Next.js :3000]
    Web -->|/api rewrite| API[api: Fastify :8080]
    Browser -->|presigned upload, HLS segments| S3[(SeaweedFS S3 :9000)]
    OBS[OBS] -->|RTMP :1935| MTX[MediaMTX]
    Browser -->|LL-HLS :8888| MTX
    MTX -->|publish/read auth| API
    API --> PG[(Postgres :5433)]
    Worker[worker] -->|claims jobs| PG
    Worker -->|source in, ladder out| S3
    MTX -->|fMP4 recordings| Rec[.data/recordings]
    Rec --> Worker
    Prom[Prometheus :9090] -->|/metrics| API
    Prom -->|/metrics :9464| Worker
    Graf[Grafana :3001] --> Prom
```

- **api** (`backends/ts`): REST API from `contract/openapi.yaml`, sessions and roles, presigned uploads, stream-key auth for MediaMTX.
- **worker** (same image, other command): a Postgres-backed job queue (leases, retries). It transcodes uploads with ffmpeg (H.264 ladder, about 4 s fMP4 segments, `master.m3u8`, poster, thumbnail sprite) and turns finished live recordings into videos. [docs/encoding-and-packaging.md](docs/encoding-and-packaging.md) explains the ladder, segment and packaging choices with measured numbers.
- **web** (`web`): the Next.js app, with `/api/*` proxied to the API.
- **infra**: Postgres, SeaweedFS (buckets `streamlab-uploads` private, `streamlab-media` public read) and MediaMTX in `infra/compose.yaml`.

## Quick start

Needs Docker Desktop, Node 22 and ffmpeg.

```sh
make services-up          # postgres, seaweedfs, mediamtx
make up                   # build and start api, worker, web (prod-like images)
open http://localhost:3000
```

Sign up, then use the studio to upload a video or create a live channel. `make down` stops api, worker and web; `make services-down` stops the base stack.

To develop without the images, run the backend and web from source with the services up: `npm run dev` and `npm run worker:dev` in `backends/ts` (needs `DATABASE_URL=postgres://streamlab:streamlab@localhost:5433/streamlab`) and `npm run dev` in `web`.

## Going live from OBS

1. Create a channel in the studio. The stream key is shown once; copy it then (rotate it if you lose it).
2. In OBS, Settings, Stream, Service Custom:
   - Server: `rtmp://localhost:1935/live`
   - Stream key: `<channel id>?key=<secret>` exactly as the studio shows it.
3. Start streaming. The live page plays the LL-HLS stream from MediaMTX (`:8888`); when you stop, the recording becomes a video.

A wrong or rotated key is refused at once.

Every published port (web, API, Postgres, S3, RTMP, HLS) binds `127.0.0.1` only, so OBS must run on the same Mac. To stream from another machine, change `127.0.0.1:1935:1935` in `infra/compose.yaml` to `1935:1935` yourself, and know that the default stream-key hook token (`dev-internal-token`) then faces your network; set `INTERNAL_TOKEN`.

## make targets

| Target                               | What it does                                                       |
| ------------------------------------ | ------------------------------------------------------------------ |
| `make services-up` / `services-down` | Postgres, SeaweedFS, MediaMTX (`services-logs` follows their logs) |
| `make up` / `make down`              | Build and start / stop only the `app` profile (api, worker, web)   |
| `make obs-up` / `obs-down`           | Prometheus on :9090 and Grafana on :3001 (dashboard "streamlab")   |
| `make ci` / `make ci-fast`           | Local CI, full / the pre-push subset                               |
| `make db-reset`                      | Recreate and migrate the CI database (`DB=<name>` to pick another) |

## Observability

`make obs-up` starts Prometheus (scrapes the API and the worker) and Grafana with a provisioned dashboard: request rate, p95 latency, jobs by result, job seconds. Grafana allows anonymous viewing; the admin login is `admin` with `GRAFANA_ADMIN_PASSWORD` (default `streamlab-dev`, local use only). The targets only report once `make up` is running.

## Local CI

`make ci` runs `ci/run.sh`: preflight, static checks, unit tests, services, contract tests, browser e2e (Playwright), a live-streaming smoke, audit and teardown. Each stage is timed and the run writes `.ci/latest/report.md`. `STAGES=static,unit make ci` runs a subset; `CI_IMAGES=1` also builds the Docker images with `--no-cache` and removes them again (needs about 15 GB of free disk; `CI_PRUNE=1` additionally prunes the build cache, which is off by default because Docker may be shared). The `--fast` mode (`make ci-fast`) is what the pre-push hook runs: it never starts Docker and uses the services only if they are already up. Test media is generated with ffmpeg and never committed.

## Cloud CI

No GitHub workflow runs automatically. `.github/workflows/streamlab-ci.yml` is manual only, started with:

```sh
scripts/cloud-ci.sh [--stages a,b] [--backends ts] [--ref <branch>] [--yes]
```

The branch must be pushed first. The script prints this and asks before it starts:

> Self-made is private: this run is billed against your 3,000-minute allowance (~N min)

N is the last local run's time times 1.5, plus 3 minutes of setup. The report is downloaded to `.ci/cloud-<run id>/`.

## Roadmap

1. Phase 1 (this): contract, schema, infra, TypeScript backend and worker, web, contract tests, e2e, live smoke, local CI, cloud workflow and script.
2. Phase 2: Python backend and worker (FastAPI) passing the same contract.
3. Phase 3: Go backend and worker passing the same contract.
4. Phase 4: live chat (SSE and Postgres LISTEN/NOTIFY), view analytics, and an AI add-on (Whisper captions, local-model tagging with Ollama).

Non-goals: payments, DRM, a CDN, a mobile app, a real deployment, email delivery.

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the local checks and good first areas, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). This project is developed in the maintainer's Self-made monorepo and published here; references to `scripts/ci/` or root `.github/workflows/` point to that monorepo.

## License

MIT, see [LICENSE](LICENSE).
