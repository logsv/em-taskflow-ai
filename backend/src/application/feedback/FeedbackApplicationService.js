import feedbackRepository from '../../persistence/feedback/FeedbackRepository.js';
import { checkLangfuseReachable, getLangfuseClient } from '../../utils/tracer.js';
import { info, warn } from '../../utils/logger.js';

export class FeedbackApplicationService {
  constructor({ feedbackRepo = null, dbService = null } = {}) {
    this.feedbackRepo = feedbackRepo || createFeedbackRepoAdapter(dbService);
  }

  async submitFeedback({ payload, sessionContext = null, requestId = null }) {
    const { messageId, threadId, traceId, score, comment } = payload;

    const feedback = await this.feedbackRepo.createFeedback({
      sessionId: sessionContext?.sessionId || null,
      threadId: threadId || sessionContext?.threadId || null,
      messageId: messageId || null,
      traceId: traceId || null,
      score,
      comment: comment || null,
      metadata: {
        requestId,
      },
    });

    // Only the trace the answer came from: a score on any other ID would be a trace of its own.
    if (traceId && process.env.LANGFUSE_PUBLIC_KEY) {
      // Non-blocking telemetry as mandated by AGENTS.md Rule of Zero-Downtime Telemetry.
      // Skipped while Langfuse is unreachable, so the SDK never prints network stack traces.
      checkLangfuseReachable().then(async (reachable) => {
        if (!reachable) return;
        const langfuse = getLangfuseClient();
        if (!langfuse) return;

        const numericScore = typeof score === 'number' 
          ? score 
          : (score === 'thumbs_up' || score === 'like' || score === 1 || score === '1' ? 1.0 : 0.0);

        langfuse.score({
          traceId,
          name: 'user_feedback',
          value: numericScore,
          comment: comment || (numericScore === 1.0 ? 'Thumbs Up' : 'Thumbs Down'),
        });
        return langfuse.flushAsync().then(() => {
          info({ module: 'feedback', action: 'submitFeedback', traceId, numericScore }, `Langfuse feedback score (${numericScore}) logged successfully for trace`);
        });
      }).catch((err) => {
        warn({ module: 'feedback', action: 'submitFeedbackFallback', traceId, err }, 'Failed to submit feedback to Langfuse');
      });
    }

    return {
      status: 'success',
      feedbackId: feedback.id,
      requestId,
    };
  }
}

const feedbackApplicationService = new FeedbackApplicationService();
export default feedbackApplicationService;

function createFeedbackRepoAdapter(dbService) {
  if (!dbService) {
    return feedbackRepository;
  }

  return {
    createFeedback: (...args) => dbService.createFeedback(...args),
  };
}
