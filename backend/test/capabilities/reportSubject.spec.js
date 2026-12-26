import { reportToReview } from '../../src/capabilities/reportSubject.js';
import { runCapabilityPipeline } from '../../src/pipeline/capabilityPipeline.js';

const REPORT = 'Lead time is 18.5 hours and the sprint is on track with 92% of the work done.';
const PREVIOUS = '### Delivery scorecard\nWIP is 7 against a limit of 5.';
const TRACE_QUERY = 'Audit and critique our sprint delivery report for executive clarity and risk identification';

describe('Finding the report a review question is about', () => {
  it('never takes the request itself as the report', () => {
    [
      TRACE_QUERY,
      'Critique this quarterly EM operational report for data consistency, clarity, and constructive tone.',
      'Audit this PIP improvement plan draft to ensure clear measurable deliverables and fair expectations.',
    ].forEach((q) => expect(reportToReview(q).draft_response).withContext(q).toBe(''));
  });

  it('reads the report text pasted in the question, without the request', () => {
    expect(reportToReview(`Audit this report:\n${REPORT}`).draft_response).toBe(REPORT);
    expect(reportToReview(`Audit this report: ${REPORT}`).draft_response).toBe(REPORT);
    expect(reportToReview(`Is "${REPORT}" fine to send?`).draft_response).toBe(REPORT);
    expect(reportToReview(`${REPORT}\nCan you audit that?`).draft_response).toContain(REPORT);
  });

  it('uses the previous answer only when the question points at it', () => {
    ['Audit this report', 'Audit this EM report against our standard operating procedures.', 'Audit your last answer', 'Critique the above'].forEach((q) => {
      expect(reportToReview(q, PREVIOUS)).withContext(q).toEqual({ draft_response: PREVIOUS, subject: 'the previous answer in this chat' });
    });
    [TRACE_QUERY, 'Critique my draft promotion proposal'].forEach((q) => expect(reportToReview(q, PREVIOUS).draft_response).withContext(q).toBe(''));
    expect(reportToReview(`Audit this report: ${REPORT}`, PREVIOUS).draft_response).toBe(REPORT);
  });

  it('asks for the report through the pipeline, and audits the previous answer when referred to', async () => {
    const decision = () => ({ toolsUsed: [], provenance: [], reasons: [] });
    const ask = await runCapabilityPipeline(TRACE_QUERY, { domains: ['critic'] }, decision(), { previousAnswer: PREVIOUS });
    expect(ask.answer).toContain('nothing was checked');
    expect(ask.answer).not.toContain('APPROVED');
    const audited = await runCapabilityPipeline('Audit your last answer', { domains: ['critic'] }, decision(), { previousAnswer: PREVIOUS });
    expect(audited.answer).toContain('**Reviewed**: the previous answer in this chat');
  });
});
