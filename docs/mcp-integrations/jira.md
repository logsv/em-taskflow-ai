# Atlassian Jira OAuth 2.0 PKCE Setup

EM TaskFlow AI supports native Jira integration via **OAuth 2.0 with Proof Key for Code Exchange (PKCE)** and REST API tool definitions.

---

## 🛠️ Step-by-Step Configuration Guide

### 1. Create an Atlassian Developer App
1. Go to the [Atlassian Developer Console](https://developer.atlassian.com/console/myapps/).
2. Click **Create** $\rightarrow$ **OAuth 2.0 (3LO) integration**.
3. Set your App Name to `EM TaskFlow AI`.

### 2. Configure Permissions (Scopes)
Under **Permissions** $\rightarrow$ **Jira API**, add the following OAuth 2.0 scopes:
- `read:jira-work`
- `write:jira-work`
- `read:jira-user`
- `offline_access` *(required for automated token refresh)*

### 3. Set Authorization Callback URL
Under **Authorization**, set the callback URL:
```
http://localhost:4000/api/mcp/jira/oauth/callback
```

### 4. Configure the OAuth App credentials
Enter the Client ID and Client Secret in **Admin → Settings → Jira → Atlassian OAuth 2.0 (3LO)** and save. Or set them in `backend/.env`:
```bash
JIRA_OAUTH_CLIENT_ID=your_atlassian_client_id
JIRA_OAUTH_CLIENT_SECRET=your_atlassian_client_secret
JIRA_OAUTH_REDIRECT_URL=http://localhost:4000/api/mcp/jira/oauth/callback
```

### 5. Authorize Connection
1. Open the Admin Portal at `http://localhost:3000/admin?tab=settings`.
2. Click **Connect with Atlassian Jira** and approve the consent screen.
3. You return to Admin Settings with a success or failure notice, and the panel shows **Connected via Atlassian Jira OAuth**.

Once connected, Jira tools call `https://api.atlassian.com/ex/jira/<cloudId>` with the OAuth token instead of the API token. If you can access several sites, the one matching the configured Jira URL is used. Access tokens are refreshed automatically with Atlassian's rotating refresh token (needs the `offline_access` scope). If a refresh fails, the panel shows **expired**: disconnect and connect again.

---

## 🔧 Available Jira Tools

- **`jira_search`**: Searches Jira issues via JQL (`jql`, `max_results`).
- **`jira_get_issue`**: Retrieves full issue metadata, comments, and changelogs (`issueIdOrKey`).
- **`jira_create_issue`**: Creates new issues or tasks in a specified project.
