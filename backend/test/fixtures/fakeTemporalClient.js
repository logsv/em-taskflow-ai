/**
 * Stand-in for the Temporal client in specs (pass to setTemporalClientForTests). Records started
 * workflows and signals; no server is contacted.
 */
export function fakeTemporalClient() {
  const started = [];
  const signals = [];
  return {
    started,
    signals,
    workflow: {
      start: jasmine.createSpy('workflow.start').and.callFake(async (type, opts) => {
        started.push({ type, ...opts });
        return { workflowId: opts.workflowId, firstExecutionRunId: `run-${started.length}` };
      }),
      getHandle: (workflowId) => ({
        signal: async (name, payload) => { signals.push({ workflowId, name, payload }); },
      }),
    },
  };
}
