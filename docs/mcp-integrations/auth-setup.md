# Setting up authentication and authorization for every integration

This page tells you, for each integration, the fastest way to connect it and what each permission allows. The app reads integrations live and only reads. Writes (Slack posts, calendar events) always wait for human approval.

## How the app picks credentials

For each integration the app uses the first credential that works, in this order:

1. **A token in `backend/.env` or Admin → Settings** (API token, personal access token, bot token). These are never removed or overwritten by connecting with OAuth.
2. **Your own OAuth app**, if you entered its Client ID (and secret) in Admin → Settings.
3. **The zero-setup connection** through the official MCP server (Jira and Notion only, see ADR-013).

When a live call fails, the app shows the last live result from Redis (at most 5 minutes old) or says the data is unavailable. It never invents data.

## Before you start (all integrations)

Set an encryption key for stored tokens in `backend/.env`, the same value for the API and the worker:

```bash
openssl rand -hex 32
```

Put the output in `CREDENTIALS_ENC_KEY`. Without it, production refuses to store OAuth tokens. Changing it later makes stored tokens unreadable, and you will need to connect again.

Callback URLs below are the defaults when the API runs at `http://localhost:4000`; Admin → Settings shows the exact URL in use for each integration. Behind another host, use that host instead and set the matching `*_REDIRECT_URL` variable.

## Summary

| Integration | Easiest path | Setup on the provider side | What you do in the app |
|---|---|---|---|
| Jira | Zero-setup connection | None | Admin → Settings → Jira → **Connect with Atlassian Jira**, sign in |
| Notion | Zero-setup connection | None | Admin → Settings → Notion → **Connect with Notion**, sign in, pick pages |
| GitHub | Fine-grained personal access token | Create the token (2 minutes) | `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO` in `backend/.env` |
| Slack | Bot token | Create a Slack app once | `SLACK_BOT_TOKEN`, `SLACK_DEFAULT_CHANNEL` in `backend/.env` |
| Google Calendar | API key (public calendars) | Create a key in Google Cloud | `GOOGLE_CALENDAR_API_KEY`, `GOOGLE_CALENDAR_ID` in `backend/.env` |

## Jira (Atlassian)

### Zero-setup connection (recommended)

1. Leave `JIRA_OAUTH_CLIENT_ID` empty.
2. In **Admin → Settings → Jira**, click **Connect with Atlassian Jira**. From chat, the **Connect Jira** card does the same.
3. Sign in to Atlassian and approve access. You return to the app connected.

What happens: the app discovers the authorization server of the official Atlassian MCP server (`https://mcp.atlassian.com/v1/mcp/authv2`), registers itself as a public client (no secret), and signs you in with authorization code + PKCE (S256). It asks for `read:me read:jira-work offline_access`: read your profile and Jira issues, and stay connected with a refresh token. It cannot create or edit issues.

Notes:

- The token works only with the Atlassian MCP server. Jira reads go through its tools (`searchJiraIssuesUsingJql`, `getJiraIssue`).
- If your Atlassian organisation restricts third-party apps, an admin may need to allow the Atlassian MCP server first.
- Override the server with `JIRA_MCP_URL` only if Atlassian changes the address.

### Alternative: API token

Use this for a service account or when OAuth is not allowed. In `backend/.env`:

- `JIRA_BASE_URL`, for example `https://your-site.atlassian.net`
- `JIRA_USER_EMAIL`, the account's email
- `JIRA_API_TOKEN`, created at <https://id.atlassian.com/manage-profile/security/api-tokens> (prefer a token with read scopes)
- `JIRA_PROJECT_KEY` (optional), limits searches to one project

### Alternative: your own Atlassian OAuth app

1. Create an OAuth 2.0 (3LO) app at <https://developer.atlassian.com/console/myapps>.
2. Add the Jira API scopes `read:jira-work`, `read:jira-user` and `offline_access`.
3. Set the callback URL to the one shown in Admin → Settings → Jira (default `http://localhost:4000/api/mcp/jira/oauth/callback`).
4. Enter the Client ID and secret in Admin → Settings → Jira, or set `JIRA_OAUTH_CLIENT_ID` / `JIRA_OAUTH_CLIENT_SECRET`.

### Disconnect

Admin → Settings → Jira → **Disconnect OAuth**. The zero-setup connection is revoked at Atlassian. For your own OAuth app, Atlassian has no revoke API: also remove the app under your Atlassian account settings → **Connected apps**.

## Notion

### Zero-setup connection (recommended)

1. Leave `NOTION_OAUTH_CLIENT_ID` empty.
2. In **Admin → Settings → Notion**, click **Connect with Notion**, or use the chat's **Connect Notion** card.
3. Sign in, choose the workspace, and approve. The app reads only what your Notion account can read.

What happens: the app registers itself with the official Notion MCP server (`https://mcp.notion.com/mcp`) and signs you in with authorization code + PKCE (S256). Reads go through its tools (`notion-search`, `notion-fetch`).

### Alternative: internal integration secret

1. Create an internal integration at <https://www.notion.so/profile/integrations> with **Read content** only.
2. Share the pages and databases the app should read with the integration (page menu → **Connections**).
3. Put the secret in `NOTION_API_KEY`.

### Alternative: your own public integration

Create a public integration with the redirect URI shown in Admin → Settings → Notion (default `http://localhost:4000/api/mcp/notion/oauth/callback`), then enter its Client ID and secret in Admin → Settings → Notion (`NOTION_OAUTH_CLIENT_ID` / `NOTION_OAUTH_CLIENT_SECRET`).

### Disconnect

Admin → Settings → Notion → **Disconnect OAuth** revokes the zero-setup connection at Notion and removes the stored token.

## GitHub

GitHub's official MCP server does not let apps register themselves, so a one-time credential is always needed.

### Fine-grained personal access token (recommended)

1. Go to <https://github.com/settings/personal-access-tokens/new>.
2. Choose the resource owner (your organisation, if the repositories belong to one) and **Only select repositories**.
3. Repository permissions, all **Read-only**: **Contents**, **Issues**, **Pull requests**, **Metadata**, and **Actions** (for build data used by DORA metrics).
4. Set an expiry and create the token.
5. In `backend/.env`: `GITHUB_TOKEN`, `GITHUB_OWNER` (organisation or user) and `GITHUB_REPO`.

An organisation may require an admin to approve fine-grained tokens.

### Alternative: your own GitHub OAuth app

1. Register an OAuth app at <https://github.com/settings/developers>.
2. Callback URL: the one shown in Admin → Settings → GitHub (default `http://localhost:4000/api/mcp/github/oauth/callback`).
3. Enter the Client ID and secret in Admin → Settings → GitHub (`GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET`), then click **Connect with GitHub**.

OAuth apps have no read-only repository scope: the default scope `repo read:org read:user` also allows writes, although the app never writes. Prefer the fine-grained token.

## Slack

Slack's official MCP server needs a Slack app and workspace-admin approval, and does not let apps register themselves. The app uses a bot token.

1. Create an app at <https://api.slack.com/apps> → **From scratch**.
2. **OAuth & Permissions** → Bot Token Scopes: `channels:read`, `channels:history`, `chat:write` (posts still need approval in the app), and `groups:read` if private channels are needed.
3. **Install to Workspace** (a workspace admin may need to approve), then copy the **Bot User OAuth Token** (`xoxb-…`).
4. Invite the bot to the channels it should read or post in: `/invite @your-app`.
5. In `backend/.env`: `SLACK_BOT_TOKEN` and `SLACK_DEFAULT_CHANNEL`.

Message search (`search.messages`) needs a user token, which a bot token is not, so Slack search may return an error with this setup.

## Google Calendar

Google's Calendar MCP server is in preview and needs your own Google Cloud OAuth client. Today the app reads calendars with an API key:

1. In Google Cloud Console, enable the **Google Calendar API**.
2. **APIs & Services → Credentials → Create credentials → API key**, and restrict it to the Google Calendar API.
3. In `backend/.env`: `GOOGLE_CALENDAR_API_KEY` and `GOOGLE_CALENDAR_ID` (the calendar's ID from its settings; it must be public for an API key to read it).

A pasted short-lived OAuth access token (`ya29.…`) also works for private calendars, but it expires after about an hour and cannot be refreshed.

## Checking a connection

- Admin → Settings shows each integration's state, and **Test connection** reports the provider's real HTTP status.
- `GET /api/v1/mcp/<jira|github|notion>/oauth/status` returns the connection state, including `remoteMcp` for the zero-setup connection. It never returns tokens.

## Security notes

- Tokens, refresh tokens and registered client secrets are encrypted at rest (AES-256-GCM, `CREDENTIALS_ENC_KEY`) and never logged.
- Each sign-in uses a single-use `state` that expires after 10 minutes, and PKCE (S256) where the provider supports it.
- Expired tokens are refreshed under a row lock, so the API and the worker never use a rotating refresh token twice.
- Disconnecting revokes the grant at the provider when the provider supports revocation (zero-setup Jira and Notion).
