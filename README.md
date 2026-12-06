# Agent Yard

A local-first multi-agent workbench. It talks directly to an Ollama service; there is no Agent Yard account, OAuth flow, analytics, package dependency, or third-party font/CDN request.

## Run it

Requires Node.js 20 or newer. No `npm install` is needed.

```sh
npm start
```

Open <http://127.0.0.1:4173>. The default Ollama address is `http://127.0.0.1:11434`. Change it with the gear button if the Ollama service is elsewhere. Agent Yard is a browser app and runs headless; it needs no VNC, X server, or desktop session.

By default, it binds to loopback so only a browser on the same machine can connect. To run it on a headless Linux host and open it from another machine on your trusted LAN:

```sh
HOST=0.0.0.0 npm start
```

Then open `http://<server-lan-ip>:4173` in your browser. Set `PORT` to change the port. Keep the host behind a trusted LAN or firewall; this first version has no user login.

The Ollama host must be reachable from the machine running Agent Yard. For a remote Ollama host, its service needs to accept connections from this machine. The app itself does not configure Ollama or expose Ollama to the network.

## How missions work

Choose a crew preset, write a mission brief, and pick models. The three role agents work independently in parallel. The Coordinator then reconciles their answers into one practical response. Presets cover general work, software builds, troubleshooting, and research.

The page shows live agent status and lets you cancel a long run. When a run finishes, ask up to three follow-up rounds. Export the full mission and its answers as Markdown. Recent missions, connection settings, and per-role model choices are saved in `data/` beside the app. Clear history from the UI at any time.

Rounds run through a bounded worker pool (`MAX_CONCURRENT_ROUNDS`, default 3).
Beyond that, a mission is accepted with status `queued` and starts when a slot
frees; queued missions make no model calls and can be cancelled before starting.
An identical submission while a mission is still queued reuses that mission
rather than queueing a duplicate.

Repeated endpoint failures open a short circuit breaker (`CIRCUIT_FAILURES`,
default 3; `CIRCUIT_COOLDOWN_MS`, default 60 s). While open, calls fail fast with
"Endpoint paused…" instead of retrying a dead endpoint for every role, and the
next successful call closes the circuit.

Each mission also has a spending budget: `MISSION_TOKEN_BUDGET` (default 400,000
total tokens) and `MISSION_MAX_SECONDS` (default 1800). When either is reached the
remaining roles and the Coordinator are refused, the run records
`budgetStopped`, and no further model calls are made.

Transient network, HTTP 408/429, and server-side model failures are retried with
a short bounded backoff. Identical submissions reuse an active mission instead
of launching duplicate model work. If the service restarts during a mission,
the run is durably marked interrupted rather than left falsely running.
Autonomous coding stops early when consecutive cycles produce identical files,
test output, and review instead of consuming the full retry bound without
progress.
When an endpoint returns usage telemetry, Agent-Yard saves per-call API dialect,
attempt count, token counts, and Ollama duration fields with the run and shows
aggregate prompt/output tokens in the mission header.
Each model answer is limited to 64,000 UTF-8 bytes before it is saved or reused
by the Coordinator; oversized answers fail once and are not retried.

No prompt is sent anywhere except the Ollama endpoint you configured. Agent Yard does not sign in to provider accounts. Agents plan and review; they do not edit files, run shell commands, or stay running as background workers.

## Test

```sh
npm test
```

## Configuration

The endpoint can be an Ollama server or an OpenAI-compatible service. Models are
discovered from `/api/tags` with `/v1/models` as a fallback. Chat uses
`/api/chat`, falling back to `/v1/chat/completions` only when the Ollama route is
not implemented (HTTP 404/405). The settings API also accepts a model timeout
from 20 to 600 seconds.

## Phase 2: mission workspaces (experimental)

Each created mission now owns a directory under `data/workspaces/<mission-id>/`. Open a mission debrief and use **Mission workspace** to list/read files, propose text-file writes, or propose a permitted command. Proposed actions **never execute until you click Approve**. The Reject button records a rejection. Action decisions are appended to `data/workspace-audit.jsonl`.

Allowed commands: `node --test`, `npm test`, `git status --short`, and `git diff --`. Commands run without a shell, in the mission directory, with a 30-second deadline and 256 KB process-output limit. Commands such as `npm test` execute code and should only be approved for trusted workspace content. No arbitrary command or Git push capability is exposed.

### Workspace API

- `GET /api/runs/:id/workspace` returns files and approval tickets.
- `POST /api/runs/:id/resume` re-runs only the latest round's unfinished roles
  and coordinator after an interruption. Completed role answers are preserved;
  an already-running mission or a completed mission is rejected.
- `GET /api/runs/:id/workspace/file?path=src/file.txt` reads a text file.
- `POST /api/runs/:id/workspace/actions` accepts `{"action":"write","path":"src/file.txt","content":"hello"}` or `{"action":"command","command":"node-test"}`.
- `POST /api/runs/:id/workspace/approvals/:ticketId` accepts `{"approve":true}` or `{"approve":false}`.

**Scope/limitations:** This is an approval-gated human-operated workspace, not yet an autonomous agent tool loop. Approval tickets are in memory and expire on server restart. The audit log and written files persist. In-progress model calls are marked interrupted after restart, not automatically resumed. No OS/container isolation is provided: execute only trusted code, use a dedicated unprivileged account, and **do not expose the server to untrusted networks**. A future stage should add container execution isolation and AI-proposed tool actions.

## Ollama connection troubleshooting

Agent Yard's backend (Node.js), **not your browser**, contacts Ollama. The default `http://127.0.0.1:11434` works only when Ollama runs on the same host or container network namespace as Agent Yard. On a separate Ollama host use `http://OLLAMA-LAN-IP:11434` in Settings. For a Docker-based Agent Yard, localhost means the container itself.

From the **Agent Yard host**, verify the selected service:

```sh
curl -v http://OLLAMA-LAN-IP:11434/api/tags
```

If the Ollama host listens only on loopback, configure its listener to accept connections from the trusted LAN, e.g. set `OLLAMA_HOST=0.0.0.0:11434` in the Ollama service environment, restart it, and allow TCP 11434 between the machines.

Use **Test connection**, then **Save settings**. A test probes the entered URL without saving it. Save now validates the endpoint and saves an actual available model selection before reporting success. The API attempts `/api/tags` and, if necessary, `/v1/models`, reporting failures instead of silently showing an empty selector.

For diagnosis from a browser with Agent Yard open, request `/api/models` on the Agent Yard origin, not on the browser's Ollama host. If models load but missions fail, confirm the configured model supports the Ollama `/api/chat` endpoint and inspect the per-agent error in the mission result.
