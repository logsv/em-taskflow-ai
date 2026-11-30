# Notion REST API & OAuth Setup

EM TaskFlow AI integrates with Notion to query engineering handbooks, SOP policies, career progression ladders, and retrospective boards.

---

## 🛠️ Step-by-Step Configuration Guide

### Option A: Internal Integration Token (Recommended for Self-Hosting)
1. Go to [Notion Integrations](https://www.notion.so/my-integrations).
2. Click **New integration** and select your workspace.
3. Name it `EM TaskFlow AI` and grant **Read content**, **Update content**, and **Insert content** capabilities.
4. Copy the **Internal Integration Secret**.
5. In Notion, open the root workspace pages you want the assistant to access (e.g. Engineering Wiki, OKRs, Career Ladder), click **...** $\rightarrow$ **Connections** $\rightarrow$ **Connect to EM TaskFlow AI**.
6. Add token to [`backend/.env`](file:///Users/logsv/Documents/agent-dev/em-taskflow-ai/backend/.env):
   ```bash
   NOTION_API_KEY=secret_your_notion_api_key
   MCP_NOTION_ENABLED=true
   ```

### Option B: Public integration OAuth
1. At [Notion Integrations](https://www.notion.so/profile/integrations), create a **Public** integration.
2. Add the redirect URI `http://localhost:4000/api/mcp/notion/oauth/callback`.
3. Enter the OAuth Client ID and Client Secret in **Admin → Settings → Notion → Notion public integration OAuth** and save. Or set `NOTION_OAUTH_CLIENT_ID`, `NOTION_OAUTH_CLIENT_SECRET` and optionally `NOTION_OAUTH_REDIRECT_URL`.
4. Click **Connect with Notion**, then pick the pages to share on Notion's consent screen.

When connected, Notion tools call `api.notion.com` with the OAuth token instead of the integration secret. Notion has no PKCE, so the single-use, 10-minute `state` protects the callback. Tokens from Notion's hosted MCP server (`mcp.notion.com`) do not work against the REST API, so this flow uses the public-integration OAuth.

---

## 🔧 Available Notion Tools

- **`notion_search`**: Searches workspace pages and databases by query text.
- **`notion_get_page`**: Fetches page blocks, properties, and formatted body text.
- **`notion_query_database`**: Queries structured Notion databases with filtering and sorting.
