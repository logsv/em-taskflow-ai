import express from 'express';
import healthRouter from './health.js';
import sessionsRouter from './sessions.js';
import chatRouter from './chat.js';
import emRouter from './em.js';
import todayRouter from './today.js';
import peopleRouter from './people.js';
import spaceHealthRouter from './spaceHealth.js';
import actionsRouter from '../actions.js';
import adminRouter from '../admin/index.js';
import ragRouter from '../rag.js';
import uploadRouter from '../upload.js';
import docsRouter from '../docs.js';
import authRouter from './auth.js';
import { requireOwner } from '../../middleware/auth.js';
import {
  startJiraOAuthFlow,
  completeJiraOAuthFlow,
  getJiraOAuthStatus,
  disconnectJiraOAuth,
} from '../../mcp/jiraOAuth.js';
import {
  startGithubOAuthFlow,
  completeGithubOAuthFlow,
  getGithubOAuthStatus,
  disconnectGithubOAuth,
} from '../../mcp/githubOAuth.js';
import {
  startNotionOAuthFlow,
  completeNotionOAuthFlow,
  getNotionOAuthStatus,
  disconnectNotionOAuth,
} from '../../mcp/notionOAuth.js';
import {
  startGoogleOAuthFlow,
  completeGoogleOAuthFlow,
  getGoogleOAuthStatus,
  disconnectGoogleOAuth,
} from '../../mcp/googleOAuth.js';
import { recordHandledError } from '../../core/safe.js';
import { getPendingOAuthState, clearPendingOAuthState, normalizeReturnTo } from '../../mcp/oauthShared.js';
import { warn } from '../../utils/logger.js';
import { sendError } from '../../middleware/errorHandler.js';
import { renderPrometheus } from '../../core/metrics.js';
import { getReadiness } from '../../application/health/readiness.js';

const router = express.Router();

// Attach API Version header to all v1 responses
router.use((req, res, next) => {
  res.setHeader('X-API-Version', 'v1');
  next();
});

// ---- Public routes (no owner auth) ----
router.use('/', healthRouter);
router.use('/', authRouter);

// OAuth providers wired to /mcp/<name>/oauth/{start,callback,status,disconnect}.
const oauthProviders = {
  jira: { start: startJiraOAuthFlow, complete: completeJiraOAuthFlow, status: getJiraOAuthStatus, disconnect: disconnectJiraOAuth },
  github: { start: startGithubOAuthFlow, complete: completeGithubOAuthFlow, status: getGithubOAuthStatus, disconnect: disconnectGithubOAuth },
  notion: { start: startNotionOAuthFlow, complete: completeNotionOAuthFlow, status: getNotionOAuthStatus, disconnect: disconnectNotionOAuth },
  google: { start: startGoogleOAuthFlow, complete: completeGoogleOAuthFlow, status: getGoogleOAuthStatus, disconnect: disconnectGoogleOAuth },
};

/**
 * OAuth callbacks are top-level redirects from the provider: SameSite=Strict cookies are not
 * sent on them, so they must stay public. They only accept a one-time code plus the single-use
 * `state` issued by /start, and always redirect with a fixed outcome: back to Admin Settings, or,
 * for a connection started from chat, to /oauth/done (a page that tells the chat window and closes).
 */
function oauthCallbackHandler(name, complete) {
  return async (req, res) => {
    const frontendBase = process.env.FRONTEND_URL || 'http://localhost:3000';
    const back = (outcome, reason, returnTo = 'admin') => {
      const query = `${name}_oauth=${outcome}${reason ? `&reason=${reason}` : ''}`;
      return res.redirect(returnTo === 'chat'
        ? `${frontendBase}/oauth/done?provider=${name}&${query}`
        : `${frontendBase}/admin?tab=settings&${query}`);
    };
    const { code, state, error: providerError } = req.query;
    // A callback without a code ends the pending request, so its state can never be used later.
    // Jira and Notion may have started through the zero-setup MCP connection (`<name>_mcp`, ADR-013).
    const abandon = async () => {
      let returnTo = null;
      for (const key of [name, `${name}_mcp`]) {
        const pending = await getPendingOAuthState(key).catch((e) => { recordHandledError(`routes.v1.${name}OAuthCallback.pending`, e); return null; });
        returnTo = returnTo || pending?.returnTo || null;
        await clearPendingOAuthState(key).catch((e) => recordHandledError(`routes.v1.${name}OAuthCallback.clear`, e));
      }
      return normalizeReturnTo(returnTo);
    };
    if (providerError) {
      warn({ module: 'routes.v1', action: `${name}OAuthCallback`, providerError: String(providerError).slice(0, 64) }, `${name} OAuth was declined or failed at the provider`);
      return back('error', 'denied', await abandon());
    }
    if (!code || typeof code !== 'string') {
      return back('error', 'missing_code', await abandon());
    }
    try {
      const result = await complete(code, typeof state === 'string' ? state : '');
      return back('success', null, normalizeReturnTo(result?.returnTo));
    } catch (error) {
      recordHandledError(`routes.v1.${name}OAuthCallback`, error);
      return back('error', error?.code === 'OAUTH_STATE_INVALID' ? 'invalid_state' : 'exchange_failed', normalizeReturnTo(error?.returnTo));
    }
  };
}

for (const [name, flow] of Object.entries(oauthProviders)) {
  router.get(`/mcp/${name}/oauth/callback`, oauthCallbackHandler(name, flow.complete));
}

// ---- Everything below requires the owner ----
router.use(requireOwner);

router.use('/', sessionsRouter);
router.use('/', chatRouter);
router.use('/', emRouter);
router.use('/', todayRouter);
router.use('/', peopleRouter);
router.use('/', spaceHealthRouter);

// OAuth start / status / disconnect (Jira 3LO, GitHub OAuth App, Notion public integration)
for (const [name, flow] of Object.entries(oauthProviders)) {
  router.get(`/mcp/${name}/oauth/start`, async (req, res) => {
    try {
      const result = await flow.start({ returnTo: normalizeReturnTo(req.query.return_to) });
      res.json({ success: true, ...result });
    } catch (error) {
      return sendError(req, res, error, `${name}OAuth.start`);
    }
  });

  router.get(`/mcp/${name}/oauth/status`, async (req, res) => {
    try {
      const status = await flow.status();
      res.json({ success: true, ...status });
    } catch (error) {
      return sendError(req, res, error, `${name}OAuth.status`);
    }
  });

  router.post(`/mcp/${name}/oauth/disconnect`, async (req, res) => {
    try {
      const result = await flow.disconnect();
      res.json({ success: true, ...result });
    } catch (error) {
      return sendError(req, res, error, `${name}OAuth.disconnect`);
    }
  });
}

// Mount feature sub-routers
// Metrics and full readiness detail (owner only)
router.get('/metrics', (req, res) => {
  res.type('text/plain; version=0.0.4').send(renderPrometheus());
});
router.get('/health/ready/details', async (req, res) => {
  try {
    const readiness = await getReadiness();
    res.status(readiness.ready ? 200 : 503).json({ ...readiness, requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'health.ready.details');
  }
});

router.use('/rag', ragRouter);
router.use('/chat/upload', uploadRouter);
router.use('/admin', adminRouter);
router.use('/docs', docsRouter);
router.use('/actions', actionsRouter);

export default router;
