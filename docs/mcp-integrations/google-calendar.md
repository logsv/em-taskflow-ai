# Google Calendar Dynamic ID Setup

The Google Calendar MCP tool powers sprint capacity planning (PTO schedules, company holidays) and 1-on-1 meeting tracking for the People micro-agent.

---

## 🛠️ Step-by-Step Configuration Guide

### 1. Enable Google Calendar API in Google Cloud
1. Go to the [Google Cloud Console](https://console.cloud.google.com/).
2. Select your project and navigate to **APIs & Services** $\rightarrow$ **Library**.
3. Search for **Google Calendar API** and click **Enable**.

### 2. Create API Credentials
1. Go to **APIs & Services** $\rightarrow$ **Credentials**.
2. Click **Create Credentials** $\rightarrow$ **API key** (or Service Account / OAuth 2.0 Client ID).
3. Restrict the key to Google Calendar API for production security.

### 3. Configure Backend Environment
Add the credentials to [`backend/.env`](file:///Users/logsv/Documents/agent-dev/em-taskflow-ai/backend/.env):
```bash
GOOGLE_API_KEY=your_google_api_key
GOOGLE_CALENDAR_ID=primary
MCP_GOOGLE_ENABLED=true
```

---

## 🔐 Connect with Google (OAuth, for private calendars)

An API key reads only public calendars, and a pasted `ya29.…` token expires after about an hour. OAuth gives a refreshable, read-only connection. Google's servers do not let apps register themselves, so this needs one OAuth client, created once:

1. In Google Cloud Console, enable the **Google Calendar API** for your project.
2. **Google Auth Platform → Branding / Audience**: set the app name and support email. While the app is in **Testing**, add your Google account under **Test users**.
3. **Data Access → Add scopes**: `https://www.googleapis.com/auth/calendar.readonly` (read events only).
4. **Clients → Create client → Web application**. Authorized redirect URI: `http://localhost:4000/api/v1/mcp/google/oauth/callback` (use your API host if it is not localhost, and set `GOOGLE_OAUTH_REDIRECT_URL` to match).
5. In `backend/.env`, add `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`, then restart the backend.
6. In **Admin → Settings → Google Calendar**, click **Connect with Google** and approve.

How it works:

- Authorization code + PKCE (S256), single-use `state`, `access_type=offline` for a refresh token. Tokens are encrypted at rest (`CREDENTIALS_ENC_KEY`) and refreshed automatically.
- An API key in `GOOGLE_CALENDAR_API_KEY` / Admin still takes precedence; remove it to use OAuth.
- Event creation (always behind human approval) needs write access: set `GOOGLE_OAUTH_SCOPE` to `https://www.googleapis.com/auth/calendar.events` and reconnect.
- **Disconnect** revokes the grant at Google and deletes the stored tokens.

## 🔧 Available Google Calendar Tools

- **`get_calendar_events`**: Fetches events within a time window (e.g. `7d`, `14d`) for dynamic attendee emails or primary calendar.
- **`calendar_list_events`**: Detailed calendar event listing.
- **`calendar_create_event`**: Creates calendar invites for 1-on-1s or sprint reviews.
