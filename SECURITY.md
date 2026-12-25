# Security

## Report a problem

Please do not open a public issue. Use **Security → Report a vulnerability** on the [GitHub repository](https://github.com/logsv/em-taskflow-ai/security). Say what is affected, how to reproduce it and what an attacker could do. Leave out real tokens and personal data.

Only the latest version on `main` gets security fixes.

## How the app is meant to run

EM TaskFlow AI is made for **one person on their own computer**. It is not hardened for the public internet or for several users.

- Everyone who has `AUTH_TOKEN` can see everything. Keep it secret.
- `CREDENTIALS_ENC_KEY` encrypts the saved OAuth tokens. If you lose it, connect your tools again.
- Docker Compose uses default database passwords. The database, Redis, Temporal and the other internal ports are open on your own computer only. Keep it that way.
- The app itself (port 3000) and its API (port 4000) can be reached from your network. On a shared network, block them with a firewall. Do not forward them to the internet.
- AI runs in your local Ollama. The app talks to the tools you connect (Jira, GitHub, Notion, Google Calendar, Slack). Optional error and trace reporting sends data only if you configure it.
- Text from documents, tickets and messages can contain instructions aimed at the AI. Check an answer before you act on it.
