# ollama-proxy-exporter

Zero-dependency Prometheus exporter **and** transparent proxy for
[Ollama](https://ollama.com). One small Node script, no `npm install`, no
client library — just `node exporter.js`.

## Why?

`/api/ps` tells you a model is loaded, but it cannot tell you how your
instances are *actually used*: real request rates, real generated tokens,
real prompt sizes, real end-to-end latency. Those numbers only exist inside
completion responses — and streaming clients consume them before any scraper
can look.

This exporter sits **in front of Ollama** (chat UIs, CI jobs, IDE plugins
connect to it instead of Ollama directly) and captures the final stats of
every completion response on the fly:

```
client ──► ollama-proxy-exporter ──► Ollama
              │
              └──► /metrics (Prometheus)
```

Traffic passes through untouched (streaming included). Metrics are updated
from the tail of each response — no benchmark requests, no synthetic probes.

## Metrics

Collector (state, polled from `/api/ps`, `/api/version`, `/api/tags`):

| Metric | Meaning |
|---|---|
| `ollama_up` | 1 if the Ollama API answered the last poll |
| `ollama_build_info{version}` | Ollama build information |
| `ollama_model_loaded{model}` | 1 for each model currently loaded in memory |
| `ollama_model_vram_bytes{model}` | Memory used by each loaded model (VRAM on GPU, RAM on CPU-only) |
| `ollama_models_available` | Number of models pulled on the instance |
| `ollama_model_disk_bytes{model}` | Size on disk of each pulled model |

Proxy (real traffic, captured from completion responses — Ollama ndjson and
OpenAI-compatible SSE are both handled):

| Metric | Meaning |
|---|---|
| `ollama_requests_total{model}` | Completed generation requests |
| `ollama_request_eval_tokens_total{model}` | Generated tokens (counter) |
| `ollama_request_eval_duration_seconds_total{model}` | Time spent generating (counter) |
| `ollama_request_prompt_eval_tokens_total{model}` | Prompt tokens (counter) |
| `ollama_request_last_tokens_per_sec{model}` | tokens/s of the last real request |
| `ollama_request_last_prompt_tokens{model}` | Prompt size of the last real request |
| `ollama_request_duration_seconds{model,le}` | End-to-end request duration (histogram) |

## Quickstart

### Node (>= 18)

```sh
OLLAMA_URL=http://localhost:11434 PROXY_PORT=11435 node exporter.js
# scrape http://localhost:9200/metrics
```

### Docker

```sh
docker build -t ollama-proxy-exporter .
docker run -d --name ollama-proxy-exporter \
  -p 9200:9200 -p 11435:11435 \
  -e PROXY_PORT=11435 \
  -e OLLAMA_URL=http://host.docker.internal:11434 \
  ollama-proxy-exporter
```

### Docker Compose

```yaml
services:
  ollama-proxy-exporter:
    image: <your-registry>/ollama-proxy-exporter:latest
    environment:
      OLLAMA_URL: http://ollama:11434   # the Ollama service
      PROXY_PORT: "11435"               # omit to run collector-only
    ports:
      - "9200:9200"
      - "11435:11435"
```

Point your clients at the proxy port (`11435` above): Open WebUI
(`OLLAMA_BASE_URL`), CI jobs, `aider` (`OLLAMA_API_BASE`), etc.

## Prometheus

```yaml
scrape_configs:
  - job_name: ollama
    static_configs:
      - targets: ["ollama-proxy-exporter:9200"]
```

Useful queries — average real generation speed over the last 5 minutes:

```promql
rate(ollama_request_eval_tokens_total[5m])
  /
rate(ollama_request_eval_duration_seconds_total[5m])
```

Per-request latency distribution: histogram `ollama_request_duration_seconds`.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `9200` | Metrics + `/healthz` listen port |
| `OLLAMA_URL` | `http://ollama:11434` | Upstream Ollama base URL |
| `PROXY_PORT` | _(disabled)_ | Set to enable the transparent proxy on this port |
| `COLLECT_INTERVAL_MS` | `15000` | Polling interval for state metrics |
| `PROXY_TIMEOUT_MS` | `600000` | Upstream timeout for proxied requests (generations can be long) |

## Notes & limits

- Stats are kept in memory: counters reset when the process restarts.
- The proxy is HTTP-only (Ollama itself exposes no TLS by default); put your
  usual reverse proxy in front if you need TLS.
- Responses are buffered only for their tail (last 64 KiB) to find the final
  stats chunk; streaming is otherwise untouched.

## Grafana dashboard

A ready-made dashboard (`dashboards/ollama-monitoring.json`) covers: Ollama
health, loaded models and memory, models available, real throughput
(tokens/s), request rate, prompt sizes and request duration percentiles.

**Import via the UI**: Grafana → Dashboards → Import → upload the JSON file
(Grafana 11+ schema v2 format; pick your Prometheus datasource on import).

**Or provision it** (auto-loading at startup):

```yaml
# grafana provisioning: dashboards.yml
apiVersion: 1
providers:
  - name: ollama-proxy-exporter
    type: file
    options:
      path: /etc/grafana/provisioning/dashboards
```

## Security & supply chain

- **Zero runtime dependencies**: the exporter is a single Node file using only
  the standard library — nothing to compromise, nothing to `npm audit`.
- **Non-root container**, pinned base image (`node:lts-alpine` by digest).
- **Multi-arch**: `linux/amd64` and `linux/arm64` images are built on release.
- **Attestations**: releases on GHCR ship SBOM and build provenance. Verify
  before deploying (e.g. with `cosign`):

  ```sh
  cosign verify \
    --certificate-identity-regexp "^https://github.com/OWNER/ollama-proxy-exporter" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    ghcr.io/OWNER/ollama-proxy-exporter:latest
  ```

  And/or pin the image by digest in your compose files — Renovate proposes
  digest bumps as pull requests.
- **GitHub Actions**: every action is pinned by commit SHA (not mutable tags),
  token permissions are read-only by default and widened to `packages: write`
  only in the release job. Renovate keeps the SHAs current via pull requests.

## License

[MIT](LICENSE)
