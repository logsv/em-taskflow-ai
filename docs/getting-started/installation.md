# Installation

## With Docker (recommended)

You need Docker with Compose v2, [Ollama](https://ollama.com/download), 16 GB of memory and about 15 GB of free disk space. It runs on macOS, Linux and Windows (WSL2).

### 1. Download the AI models

```bash
ollama pull qwen3:8b
ollama pull nomic-embed-text
```

On Linux, Ollama must accept connections from Docker. Start it with `OLLAMA_HOST=0.0.0.0`, and block port 11434 from other computers with your firewall.

### 2. Get the code

```bash
git clone https://github.com/logsv/em-taskflow-ai.git
cd em-taskflow-ai
```

Then give the chat model the context window the app expects. Without it, Ollama can cut the start of long prompts. Do this again whenever you pull the model.

```bash
curl http://localhost:11434/api/create -d '{"model":"qwen3:8b","from":"qwen3:8b","parameters":{"num_ctx":8192}}'
```

### 3. Create your two secrets

The backend does not start without them:

| Setting | What it does |
| :--- | :--- |
| `AUTH_TOKEN` | You sign in with it. At least 24 characters. |
| `CREDENTIALS_ENC_KEY` | Encrypts the saved OAuth tokens. At least 32 characters. |

This command creates both. If you already have a `backend/.env`, add the two lines to it instead, because this command replaces the file.

```bash
(umask 077; printf 'AUTH_TOKEN=%s\nCREDENTIALS_ENC_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > backend/.env)
```

### 4. Start

```bash
docker compose up -d --build
docker compose ps        # every service should be "Up"
```

### 5. Sign in

Open <http://localhost:3000> and paste the token from `grep AUTH_TOKEN backend/.env`.

### 6. Check that it works

Open **Admin → Documents**, choose **Add the sample handbook**, and ask in chat: *How fast must on-call acknowledge a page?* The answer should say 15 minutes and show its source.

## Addresses

| Address | What | Started by |
| :--- | :--- | :--- |
| <http://localhost:3000> | The app; Admin is at `/admin` | default |
| <http://localhost:4000/api/docs> | API explorer | default |
| <http://localhost:8233> | Background jobs (Temporal) | default |
| <https://us.cloud.langfuse.com> | AI traces (Langfuse Cloud) | Langfuse keys in `backend/.env` |
| <http://localhost:8080> | Database explorer (Adminer) | `docker compose --profile tools up -d` |

## Without Docker, for development

You need Node.js 22 and Python 3.12 with [`uv`](https://docs.astral.sh/uv/). Create the two secrets as in step 3, then run each block in its own terminal:

```bash
docker compose up -d postgres redis temporal temporal-ui
```

```bash
cd services/python-ai-service
POSTGRES_HOST=localhost TEMPORAL_HOST=localhost:7233 uv run python app/main.py
```

```bash
cd backend
npm install
npm start
```

```bash
cd frontend
npm install
npm start
```

The test commands are in [AGENTS.md](https://github.com/logsv/em-taskflow-ai/blob/main/AGENTS.md).
