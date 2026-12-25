import http from 'node:http';
import zlib from 'node:zlib';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { StateGraph, MessagesAnnotation } from '@langchain/langgraph';
import { createLangfuse, maskAttribute } from '../../src/utils/langfuse.js';
import { traced, tracedRequest, getLangfuseClient, getTracerCallbacks, checkLangfuseReachable, flushTraces, resetLangfuseHealth } from '../../src/utils/tracer.js';

/** A Langfuse server that keeps what it is sent. */
async function fakeServer() {
  const spans = [];
  const scores = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = raw.length ? JSON.parse(req.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw) : null;
      if (req.url.includes('/otel/')) spans.push(...body.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
      else if (body) scores.push(body);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const attributes = (span) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue ?? value.arrayValue?.values.map((v) => v.stringValue)]));
  return {
    spans,
    scores,
    attributes,
    url: `http://127.0.0.1:${server.address().port}`,
    /** Flushes, then waits for `count` spans: a flush does not wait for one that is already running. */
    received: async (count) => {
      await getLangfuseClient().flushAsync();
      for (let i = 0; i < 100 && spans.length < count; i++) await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(spans.length).toBe(count);
    },
    named: (name) => spans.find((s) => s.name === name),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

describe('Langfuse adapter', () => {
  const originalEnv = process.env;
  let server;

  beforeEach(async () => {
    await flushTraces(); // drops a client another spec left behind
    server = await fakeServer();
    process.env = { ...originalEnv, LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test', LANGFUSE_HOST: server.url };
    resetLangfuseHealth();
  });

  afterEach(async () => {
    await flushTraces();
    process.env = originalEnv;
    resetLangfuseHealth();
    await server.close();
  });

  it('sends one trace per request, with its steps nested and its session on each of them', async () => {
    await checkLangfuseReachable();
    const inner = traced(() => ({ name: 'mcp_jira_search' }), async () => 'rows');
    const outer = traced(() => ({ name: 'tool_jira', input: { project: 'EM' } }), async () => inner());
    const model = traced(() => ({ name: 'llm_plan', type: 'generation', model: 'local', outcome: (o) => ({ output: o, usage: { input: 3, output: 5 } }) }), async () => 'plan');
    const res = await tracedRequest('open tickets', { sessionId: 's1', userId: 'u1' }, async () => {
      await outer();
      await model();
      return { answer: 'a', meta: {} };
    });
    await server.received(4);

    const root = server.named('Chat Request: "open tickets"');
    expect(new Set(server.spans.map((s) => s.traceId))).toEqual(new Set([res.meta.traceId]));
    expect(root.parentSpanId).toBeFalsy();
    // The Python service finds the root span from the trace ID alone.
    expect(root.traceId.slice(16)).toBe(root.spanId);
    expect(server.named('tool_jira').parentSpanId).toBe(root.spanId);
    expect(server.named('mcp_jira_search').parentSpanId).toBe(server.named('tool_jira').spanId);
    expect(server.spans.every((s) => server.attributes(s)['session.id'] === 's1')).toBeTrue();
    const generation = server.attributes(server.named('llm_plan'));
    expect(generation['langfuse.observation.type']).toBe('generation');
    expect(JSON.parse(generation['langfuse.observation.usage_details'])).toEqual({ input: 3, output: 5 });
  });

  it('records nothing for a step or model call outside a request', async () => {
    await checkLangfuseReachable();
    await traced(() => ({ name: 'llm_plan', type: 'generation' }), async () => 'plan')();
    await getLangfuseClient().flushAsync();
    expect(server.spans).toEqual([]);
  });

  it('masks credentials and email addresses in every field', async () => {
    await checkLangfuseReachable();
    const token = 'ghp_abcdefghij0123456789';
    const step = traced(() => ({ name: 'tool_x', input: { to: 'ann@example.com', password: 'hunter2' }, metadata: { apiKey: 'k1', note: 'cc bob@example.co.uk' } }), async () => { throw new Error(`denied for ann@example.com with ${token}`); });
    await expectAsync(tracedRequest('password: hunter2 and please send mail to ann@example.com', { userId: 'ann@example.com' }, step)).toBeRejected();
    await server.received(3);

    const sent = JSON.stringify(server.spans);
    for (const secret of ['ann@', 'bob@example.co.uk', 'hunter2', 'k1', token]) expect(sent).not.toContain(secret);
    expect(sent).toContain('[email]');
  });

  it('keeps LangGraph nodes and model calls, attached to the request, without its plumbing', async () => {
    await checkLangfuseReachable();
    const llm = new FakeListChatModel({ responses: ['hi'] });
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('agent', async (state, config) => ({ messages: [await llm.invoke(state.messages, config)] }))
      .addEdge('__start__', 'agent')
      .addConditionalEdges('agent', () => '__end__')
      .compile();
    const options = {};
    await tracedRequest('q', options, async () => {
      await graph.invoke({ messages: [{ role: 'user', content: 'hello' }] }, { callbacks: getTracerCallbacks(options) });
      return { answer: 'a', meta: {} };
    });
    await server.received(4);

    const names = server.spans.map((s) => s.name).sort();
    expect(names).toEqual(['Chat Request: "q"', 'FakeListChatModel', 'LangGraph', 'agent']);
    expect(new Set(server.spans.map((s) => s.traceId)).size).toBe(1);
    expect(server.named('LangGraph').parentSpanId).toBe(server.named('Chat Request: "q"').spanId);
    expect(server.named('FakeListChatModel').parentSpanId).toBe(server.named('agent').spanId);
  });

  it('masks inside JSON text and leaves other values as they are', () => {
    expect(maskAttribute('langfuse.observation.input', '{"id":12345678901234567890,"by":"a.b@c.io"}')).toContain('"by":"[email]"');
    expect(maskAttribute('langfuse.observation.metadata.token', 'abc')).toBe('***');
    expect(maskAttribute('x', '12345678901234567890')).toBe('12345678901234567890');
    expect(maskAttribute('x', 7)).toBe(7);
    expect(maskAttribute('x', 'my api key: abc123, thanks')).toBe('my api key: ***, thanks');
    expect(maskAttribute('x', 'used 500 tokens: fine')).toBe('used 500 tokens: fine');
  });

  it('sends a score for a trace', async () => {
    const client = createLangfuse({ publicKey: 'pk-test', secretKey: 'sk-test', baseUrl: server.url });
    client.score({ traceId: 'a'.repeat(32), name: 'user_feedback', value: 1, comment: 'from ann@example.com' });
    await client.shutdownAsync();
    expect(JSON.stringify(server.scores)).toContain('user_feedback');
    expect(JSON.stringify(server.scores)).not.toContain('ann@example.com');
  });
});
