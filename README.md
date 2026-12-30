# EM TaskFlow AI

**A private assistant for engineering managers.** It shows what needs you today, prepares your 1:1s and answers questions about your team's work and documents. The AI runs on your own computer with [Ollama](https://ollama.com).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Documentation](https://img.shields.io/badge/Docs-VitePress-brightgreen.svg)](https://logsv.github.io/em-taskflow-ai/)

## What it does

| Page | What you get |
|---|---|
| **Chat** `/` | Ask about blocked work, pull requests, tickets, meetings or your documents. Answers from documents show the passages they used. |
| **My Day** `/today` | Today's meetings, pull requests, tickets, to-dos and action items on one page. |
| **Action Hub** `/actions` | Regular checks of delivery, people and process, turned into an inbox: risks with their evidence and a drafted Slack message to approve, and action items. |
| **Risk checks** | Every 4 hours the app looks for stalled pull requests, blocked tickets and sprints falling behind, looks for the cause and drafts a Slack message. Nothing is sent until you approve it. Approval works [through the API](docs/autonomous-jobs/durable-hitl-workflows.md) for now; a screen is planned. |
| **1:1 prep** | One person's open work, last and next 1:1, and a short agenda built from facts. No scores and no rankings. |
| **Admin** `/admin` | Connect tools, manage your team and documents, and check system health. |

It connects to Jira, GitHub, Notion, Google Calendar and Slack. All of them are optional.

## Install

You need [Docker](https://docs.docker.com/get-docker/) with Compose, [Ollama](https://ollama.com/download), 16 GB of memory and about 15 GB of free disk space.

1. **Download the AI models** (about 5.5 GB):

   ```bash
   ollama pull qwen3:8b
   ollama pull nomic-embed-text
   ```

   Then give the chat model the context window the app expects. Do this again whenever you pull the model.

   ```bash
   curl http://localhost:11434/api/create -d '{"model":"qwen3:8b","from":"qwen3:8b","parameters":{"num_ctx":8192}}'
   ```

2. **Get the code:**

   ```bash
   git clone https://github.com/logsv/em-taskflow-ai.git
   cd em-taskflow-ai
   ```

3. **Create your two secrets.** The app does not start without them. If you already have a `backend/.env`, add the two lines to it instead, because this command replaces the file.

   ```bash
   (umask 077; printf 'AUTH_TOKEN=%s\nCREDENTIALS_ENC_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > backend/.env)
   ```

4. **Start it.** The first start builds the images and takes several minutes.

   ```bash
   docker compose up -d --build
   ```

5. **Sign in.** Open <http://localhost:3000> and paste the token that this prints:

   ```bash
   grep AUTH_TOKEN backend/.env
   ```

Something not working? See [troubleshooting](docs/operations/troubleshooting.md).

## Try it without connecting anything

1. Open **Admin → Documents** and choose **Add the sample handbook**.
2. In chat, ask: *How fast must on-call acknowledge a page?*
3. Open **Sources** under the answer to see the passage it used.

Then connect your tools in **Admin → Connections**, and add your team with their work emails in **Admin → People**.

## Good to know

- **Speed:** a local model takes several seconds to answer, and longer on a computer without a GPU.
- **Privacy:** no cloud AI is used. The app contacts only the tools you connect, and downloads a small ranking model once. Tracing is off until you add Langfuse keys; then your full questions and answers, including what they say about people, go to Langfuse Cloud with credentials and email addresses masked.
- **One user:** it is made for one person on their own computer. Read [SECURITY.md](SECURITY.md) before you put it on a network.

## Common commands

```bash
docker compose logs -f backend worker              # follow the logs
docker compose down                                # stop; your data is kept
docker compose --profile tools up -d               # optional: database explorer on port 8080
```

`docker compose down -v` also **deletes all your data**.

## Develop

See the [installation guide](docs/getting-started/installation.md) for running the services without Docker, [CONTRIBUTING.md](CONTRIBUTING.md) for how to send a change, and [AGENTS.md](AGENTS.md) for the project map and rules.

| Folder | What |
|---|---|
| `backend/` | Node 22 API, AI routing, integrations and background jobs |
| `services/python-ai-service/` | Document reading, search and ranking |
| `frontend/` | React app |
| `docs/` | Architecture, decisions and operations ([website](https://logsv.github.io/em-taskflow-ai/)) |

## License

[MIT](LICENSE)
