# Gogi Open Source

All-in-one Docker stack: **1 frontend + 3 backends + 1 PostgreSQL server** (with 3 auto-created databases).

## Stack

| Service | Folder | Port |
|---|---|---|
| Frontend | `agent-office` | `5173` |
| Research Worker | `research_worker` | `8001` |
| Validator | `validator-agent` | `8000` |
| Engine | `engine` | `8008` |
| PostgreSQL | — | `5432` |

## Prerequisites

- Docker Desktop running (engine steady, `docker ps` works)
- Windows PowerShell (or any shell)

## Quick Start

```powershell
cd E:\Gogi_Workspace\gogi-open-source
docker compose up --build -d
```

Or with the helper script:

```powershell
.\start.ps1
```

First run builds 4 images + creates the database — takes ~5–10 minutes.

## URLs & Database Strings

**Backend URLs** (enter in frontend UI):

| Agent | URL |
|---|---|
| Frontend | `http://localhost:5173` |
| Research | `http://localhost:8001` |
| Validator | `http://localhost:8000` |
| Engine | `http://localhost:8008` |

**Database URLs** (enter in frontend UI):

| Agent | DB URL |
|---|---|
| Research | `postgresql://gogi_user:karan-gogi@postgres:5432/research_work` |
| Validator | `postgresql://gogi_user:karan-gogi@postgres:5432/validator_db` |
| Engine | `postgresql://gogi_user:karan-gogi@postgres:5432/engine_db` |

> ⚠️ Use `postgres` (service name), **not** `localhost`, in DB URLs — the backends run inside Docker and reach the DB over the compose network.

## Verify

```powershell
curl.exe http://localhost:8001/health
curl.exe http://localhost:8000/health
curl.exe http://localhost:8008/health
```

## Common Commands

```powershell
docker compose ps              # container status
docker compose images          # built images
docker compose logs -f         # all logs
docker compose logs -f engine  # one service
docker compose stop            # stop (keep data)
docker compose down            # remove containers (keep data)
docker compose down -v         # remove containers AND database data
```

## Files

| File | Purpose |
|---|---|
| `docker-compose.yml` | Orchestration for all 5 services |
| `init-db.sql` | Creates `research_work`, `validator_db`, `engine_db` on first start |
| `start.ps1` | One-command launcher + prints URLs |

## Notes

- `init-db.sql` only runs on **first** container start. To re-run: `docker compose down -v` then `up`.
- `agent-office/.dockerignore` must contain `**/node_modules` so host packages aren't copied into the image.
- Set `VITE_DISABLE_PROXY=true` (already in compose) so the browser calls backends directly.
- Frontend uses Vite dev server; for production use a static build served via nginx.
