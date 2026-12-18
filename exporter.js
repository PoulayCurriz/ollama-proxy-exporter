// ollama-proxy-exporter — Prometheus exporter + transparent proxy for Ollama.
//
// Zero-dependency Node script (no npm install required).
//
// Two roles:
//  1. Collector: polls the Ollama API and exposes state metrics on /metrics.
//  2. Proxy (PROXY_PORT): clients (chat UIs, CI jobs, IDE plugins...) connect
//     to the exporter instead of Ollama directly. Traffic is passed through
//     untouched, but the final stats Ollama sends with completion
//     responses (eval_count / eval_duration / prompt_eval_count) are captured
//     to measure REAL request throughput — not synthetic benchmarks.
//
// Collector metrics:
//   ollama_up                                    1 if /api/ps answered
//   ollama_build_info{version}                   from /api/version
//   ollama_model_loaded{model}                   1 for each model in memory (/api/ps)
//   ollama_model_vram_bytes{model}               Memory used by loaded model (/api/ps; VRAM on GPU nodes, total size on CPU-only)
//   ollama_models_available                      count of pulled models (/api/tags)
//   ollama_model_disk_bytes{model}               size on disk of pulled models (/api/tags)
//
// Proxy metrics (real traffic):
//   ollama_requests_total{model}                 completed generation requests
//   ollama_request_eval_tokens_total{model}      generated tokens (counter)
//   ollama_request_eval_duration_seconds_total{model}  generation time (counter)
//   ollama_request_prompt_eval_tokens_total{model}     prompt tokens (counter)
//   ollama_request_last_tokens_per_sec{model}    tokens/s of the last request
//   ollama_request_last_prompt_tokens{model}     prompt size of the last request
//   ollama_request_duration_seconds{model,le}    end-to-end request duration (histogram)
//
//   Average real throughput over a window W:
//     rate(ollama_request_eval_tokens_total[W]) / rate(ollama_request_eval_duration_seconds_total[W])

const http = require('http');

const PORT = parseInt(process.env.PORT || '9200', 10);
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://ollama:11434';
const PROXY_PORT = process.env.PROXY_PORT ? parseInt(process.env.PROXY_PORT, 10) : null;
const COLLECT_INTERVAL_MS = parseInt(process.env.COLLECT_INTERVAL_MS || '15000', 10);
const PROXY_TIMEOUT_MS = parseInt(process.env.PROXY_TIMEOUT_MS || '600000', 10);

const ollamaHost = new URL(OLLAMA_URL).hostname;
const ollamaPort = new URL(OLLAMA_URL).port || 11434;

// Paths whose responses carry generation stats worth capturing.
const GENERATION_PATH_RE = /^\/(api\/generate|api\/chat|v1\/chat\/completions|v1\/completions)/;

// ---------------------------------------------------------------------------
// Ollama API client (collector)
// ---------------------------------------------------------------------------

function ollamaRequest(method, path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: ollamaHost,
        port: ollamaPort,
        path,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {}
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch (e) {
            reject(new Error(`invalid JSON from ${path}: ${e.message}`));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`${path} returned HTTP ${res.statusCode}`));
            return;
          }
          resolve(parsed);
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`${path} timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Metric state
// ---------------------------------------------------------------------------

// Collector series are rebuilt on every collect, so unloaded/removed models do
// not linger. Proxy series are cumulative counters, keyed by model.
const state = {
  up: 0,
  version: null,
  loaded: [], // [{ model, vram }]
  tags: [], // [{ model, size }]
  proxy: new Map() // model -> { requests, evalTokens, evalDurationSec, promptTokens, lastTps, durationBuckets }
};

const DURATION_BUCKETS = [0.25, 0.5, 1, 2, 5, 10, 30, 60, 120];

function proxyEntry(model) {
  let e = state.proxy.get(model);
  if (!e) {
    e = {
      requests: 0,
      evalTokens: 0,
      evalDurationSec: 0,
      promptTokens: 0,
      lastTps: null,
      lastPromptTokens: null,
      durationBuckets: new Array(DURATION_BUCKETS.length).fill(0)
    };
    state.proxy.set(model, e);
  }
  return e;
}

async function collect() {
  try {
    const ps = await ollamaRequest('GET', '/api/ps', null, 5000);
    state.up = 1;
    state.loaded = (ps.models || []).map((m) => ({
      model: m.name,
      // CPU-only runners report size_vram = 0 (model in system RAM); fall back
      // to size (model + KV cache + compute buffers) so the metric still exists.
      vram: m.size_vram || m.size || 0
    }));
  } catch (err) {
    state.up = 0;
    state.loaded = [];
    console.log(new Date().toISOString(), 'collect failed:', err.message);
  }

  try {
    const version = await ollamaRequest('GET', '/api/version', null, 5000);
    state.version = version.version || 'unknown';
  } catch (err) {
    state.version = null;
  }

  try {
    const tags = await ollamaRequest('GET', '/api/tags', null, 5000);
    state.tags = (tags.models || []).map((m) => ({ model: m.name, size: m.size || 0 }));
  } catch (err) {
    state.tags = [];
  }
}

// ---------------------------------------------------------------------------
// Transparent proxy with stats capture
// ---------------------------------------------------------------------------

// Extract generation stats from the tail of a response body. Handles both
// Ollama ndjson (final chunk carries eval_count / eval_duration) and the
// OpenAI-compatible SSE format (final `data:` chunk carries usage).
function extractStats(tailText) {
  const lines = tailText.split('\n');
  let model = null;
  let stats = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('data:')) line = line.slice(5).trim();
    if (!line || line === '[DONE]') continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch (e) {
      continue;
    }
    if (!model && typeof j.model === 'string' && j.model) model = j.model;
    if (!stats) {
      if (j.done === true && j.eval_count && j.eval_duration) {
        stats = {
          evalTokens: j.eval_count,
          evalDurationSec: j.eval_duration / 1e9,
          promptTokens: j.prompt_eval_count || 0
        };
      } else if (j.done_reason && j.eval_count && j.eval_duration) {
        stats = {
          evalTokens: j.eval_count,
          evalDurationSec: j.eval_duration / 1e9,
          promptTokens: j.prompt_eval_count || 0
        };
      } else if (j.usage && (j.usage.completion_tokens || j.usage.eval_count)) {
        stats = {
          evalTokens: j.usage.completion_tokens || j.usage.eval_count,
          evalDurationSec: j.usage.eval_duration ? j.usage.eval_duration / 1e9 : null,
          promptTokens: j.usage.prompt_tokens || j.usage.prompt_eval_count || 0
        };
      }
    }
    if (model && stats) break;
  }
  return { model, stats };
}

function recordRequest(model, stats, durationSec) {
  const m = model || 'unknown';
  const e = proxyEntry(m);
  e.requests += 1;
  if (stats) {
    if (stats.evalTokens) e.evalTokens += stats.evalTokens;
    if (stats.evalDurationSec) e.evalDurationSec += stats.evalDurationSec;
    if (stats.promptTokens) {
      e.promptTokens += stats.promptTokens;
      e.lastPromptTokens = stats.promptTokens;
    }
    if (stats.evalTokens && stats.evalDurationSec) {
      // Micro-generations (health checks, num_predict:1 tests) report absurd
      // speeds (1 token / 1µs); only keep the gauge for real generations.
      if (stats.evalTokens >= 8) {
        e.lastTps = stats.evalTokens / stats.evalDurationSec;
      }
    }
  }
  for (let i = 0; i < DURATION_BUCKETS.length; i++) {
    // Prometheus histograms keep cumulative bucket counters: an observation of
    // duration d lands in every bucket with le >= d.
    if (durationSec <= DURATION_BUCKETS[i]) e.durationBuckets[i] += 1;
  }
}

const proxy = http.createServer((clientReq, clientRes) => {
  const startedAt = Date.now();
  const isGeneration = GENERATION_PATH_RE.test(clientReq.url.split('?')[0]);

  const headers = { ...clientReq.headers };
  delete headers.host; // rewritten by http.request
  delete headers['accept-encoding']; // force identity so the tail stays parseable

  // True once the upstream response is fully received; guards the abort logic
  // below so we never destroy a connection we are done with.
  let upstreamFinished = false;

  const upstream = http.request(
    {
      hostname: ollamaHost,
      port: ollamaPort,
      path: clientReq.url,
      method: clientReq.method,
      headers
    },
    (upstreamRes) => {
      const capture = isGeneration && upstreamRes.statusCode >= 200 && upstreamRes.statusCode < 300;

      // Keep only the tail of the body: stats live in the final chunk.
      const tail = capture ? { text: '' } : null;

      if (capture) {
        upstreamRes.on('data', (chunk) => {
          tail.text = (tail.text + chunk.toString('utf8')).slice(-65536);
        });
      }

      upstreamRes.on('end', () => {
        upstreamFinished = true;
        const durationSec = (Date.now() - startedAt) / 1000;
        if (capture) {
          const { model, stats } = extractStats(tail.text);
          if (stats || model) {
            recordRequest(model, stats, durationSec);
          }
          if (stats) {
            const tps =
              stats.evalTokens && stats.evalDurationSec
                ? ` ${(stats.evalTokens / stats.evalDurationSec).toFixed(1)} tok/s`
                : '';
            console.log(
              new Date().toISOString(),
              `captured ${model || 'unknown'}: ${stats ? stats.evalTokens : '?'} tokens in ${durationSec.toFixed(2)}s${tps}`
            );
          } else {
            console.log(new Date().toISOString(), `no eval stats captured for ${clientReq.url}`);
          }
        }
      });

      clientRes.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      upstreamRes.pipe(clientRes, { end: true });
    }
  );

  // If the client goes away (cancel, timeout, closed tab), abort the upstream
  // connection: otherwise Ollama keeps generating for a dead client and
  // monopolises the OLLAMA_NUM_PARALLEL slot, queuing every other request.
  upstream.setTimeout(PROXY_TIMEOUT_MS, () => {
    upstream.destroy(new Error(`upstream timeout after ${PROXY_TIMEOUT_MS}ms`));
  });
  const abortUpstream = (reason) => {
    if (upstreamFinished) return;
    console.log(new Date().toISOString(), `client gone (${reason}), aborting upstream: ${clientReq.url}`);
    upstream.destroy();
  };
  clientRes.on('close', () => {
    if (!clientRes.writableEnded) abortUpstream('response closed early');
  });
  clientReq.on('aborted', () => abortUpstream('request aborted'));

  upstream.on('error', (err) => {
    upstreamFinished = true;
    console.log(new Date().toISOString(), 'proxy error:', clientReq.method, clientReq.url, '-', err.message);
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({ error: 'ollama-proxy-exporter: upstream unreachable' }));
    } else {
      clientRes.end();
    }
  });

  clientReq.pipe(upstream, { end: true });
});

// ---------------------------------------------------------------------------
// Prometheus text format rendering (format version 0.0.4)
// ---------------------------------------------------------------------------

function escapeLabelValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function escapeHelp(help) {
  return help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function formatSamples(out, name, help, type, samples) {
  if (samples.length === 0) return;
  out.push(`# HELP ${name} ${escapeHelp(help)}`);
  out.push(`# TYPE ${name} ${type}`);
  for (const { labels, value } of samples) {
    const labelPairs = Object.entries(labels)
      .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
      .join(',');
    out.push(`${name}${labelPairs ? `{${labelPairs}}` : ''} ${value}`);
  }
}

function renderMetrics() {
  const out = [];

  formatSamples(out, 'ollama_up', '1 if the Ollama API answered the last poll', 'gauge', [
    { labels: {}, value: state.up }
  ]);

  if (state.version) {
    formatSamples(out, 'ollama_build_info', 'Ollama build information', 'gauge', [
      { labels: { version: state.version }, value: 1 }
    ]);
  }

  formatSamples(
    out,
    'ollama_model_loaded',
    '1 for each model currently loaded in memory',
    'gauge',
    state.loaded.map((m) => ({ labels: { model: m.model }, value: 1 }))
  );

  formatSamples(
    out,
    'ollama_model_vram_bytes',
    'Memory (VRAM/RAM) used by each loaded model',
    'gauge',
    state.loaded.filter((m) => m.vram > 0).map((m) => ({ labels: { model: m.model }, value: m.vram }))
  );

  formatSamples(out, 'ollama_models_available', 'Number of models pulled on the instance', 'gauge', [
    { labels: {}, value: state.tags.length }
  ]);

  formatSamples(
    out,
    'ollama_model_disk_bytes',
    'Size on disk of each pulled model',
    'gauge',
    state.tags.map((m) => ({ labels: { model: m.model }, value: m.size }))
  );

  // --- Proxy metrics (real traffic) ---

  const proxyModels = [...state.proxy.keys()];
  if (proxyModels.length > 0) {
    formatSamples(
      out,
      'ollama_requests_total',
      'Completed generation requests seen through the proxy',
      'counter',
      proxyModels.map((m) => ({ labels: { model: m }, value: state.proxy.get(m).requests }))
    );

    formatSamples(
      out,
      'ollama_request_eval_tokens_total',
      'Generated (eval) tokens seen through the proxy',
      'counter',
      proxyModels.map((m) => ({ labels: { model: m }, value: state.proxy.get(m).evalTokens }))
    );

    formatSamples(
      out,
      'ollama_request_eval_duration_seconds_total',
      'Time spent generating tokens (sum), for rate() queries',
      'counter',
      proxyModels.map((m) => ({ labels: { model: m }, value: state.proxy.get(m).evalDurationSec.toFixed(4) }))
    );

    formatSamples(
      out,
      'ollama_request_prompt_eval_tokens_total',
      'Prompt tokens seen through the proxy',
      'counter',
      proxyModels.map((m) => ({ labels: { model: m }, value: state.proxy.get(m).promptTokens }))
    );

    const lastTps = proxyModels
      .filter((m) => state.proxy.get(m).lastTps !== null)
      .map((m) => ({ labels: { model: m }, value: state.proxy.get(m).lastTps.toFixed(2) }));
    formatSamples(
      out,
      'ollama_request_last_tokens_per_sec',
      'Generation speed of the last real request',
      'gauge',
      lastTps
    );

    const lastPrompt = proxyModels
      .filter((m) => state.proxy.get(m).lastPromptTokens !== null)
      .map((m) => ({ labels: { model: m }, value: state.proxy.get(m).lastPromptTokens }));
    formatSamples(
      out,
      'ollama_request_last_prompt_tokens',
      'Prompt size (tokens) of the last real request',
      'gauge',
      lastPrompt
    );

    const bucketSamples = [];
    const countSamples = [];
    const sumSamples = [];
    for (const m of proxyModels) {
      const e = state.proxy.get(m);
      DURATION_BUCKETS.forEach((le, i) => {
        bucketSamples.push({ labels: { model: m, le: String(le) }, value: e.durationBuckets[i] });
      });
      bucketSamples.push({ labels: { model: m, le: '+Inf' }, value: e.requests });
      countSamples.push({ labels: { model: m }, value: e.requests });
      sumSamples.push({ labels: { model: m }, value: e.evalDurationSec.toFixed(4) });
    }
    out.push(
      '# HELP ollama_request_duration_seconds End-to-end duration of proxied generation requests'
    );
    out.push('# TYPE ollama_request_duration_seconds histogram');
    for (const s of bucketSamples) {
      out.push(
        `ollama_request_duration_seconds_bucket{model="${escapeLabelValue(s.labels.model)}",le="${s.labels.le}"} ${s.value}`
      );
    }
    for (const s of sumSamples) {
      out.push(`ollama_request_duration_seconds_sum{model="${escapeLabelValue(s.labels.model)}"} ${s.value}`);
    }
    for (const s of countSamples) {
      out.push(`ollama_request_duration_seconds_count{model="${escapeLabelValue(s.labels.model)}"} ${s.value}`);
    }
  }

  // --- Synthetic probe metrics removed; real traffic is measured via the proxy. ---

  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// HTTP servers
// ---------------------------------------------------------------------------

const metricsServer = http.createServer((req, res) => {
  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.end();
    return;
  }
  const path = req.url.split('?')[0];
  if (path === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(renderMetrics());
    return;
  }
  if (path === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(state.up === 1 ? 'ok\n' : 'ollama unreachable\n');
    return;
  }
  res.statusCode = 404;
  res.end();
});

metricsServer.listen(PORT, '0.0.0.0', () => {
  console.log(new Date().toISOString(), `ollama-proxy-exporter metrics listening on :${PORT} -> ${OLLAMA_URL}`);
});

if (PROXY_PORT) {
  proxy.listen(PROXY_PORT, '0.0.0.0', () => {
    console.log(new Date().toISOString(), `ollama-proxy-exporter proxy listening on :${PROXY_PORT} -> ${OLLAMA_URL}`);
  });
}

collect();
setInterval(collect, COLLECT_INTERVAL_MS);
