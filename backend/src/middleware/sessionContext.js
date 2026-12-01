import sessionApplicationService from '../application/session/SessionApplicationService.js';

export async function attachSessionContext(req, res, next) {
  try {
    const sessionContext = await sessionApplicationService.resolveSession({
      headers: req.headers,
      query: req.query,
      ip: req.ip,
      protocol: req.protocol,
      secure: req.secure,
      socket: req.socket,
    });
    req.sessionContext = {
      sessionId: sessionContext.sessionId,
      threadId: sessionContext.threadId,
      created: sessionContext.created,
      // Set by requireOwner when the request carries the owner's credentials; null when no one is signed in.
      signedInUser: req.auth?.owner ? { owner: true, method: req.auth.method } : null,
    };

    if (sessionContext.cookieValue) {
      res.setHeader('Set-Cookie', sessionContext.cookieValue);
    }

    next();
  } catch (error) {
    next(error);
  }
}
