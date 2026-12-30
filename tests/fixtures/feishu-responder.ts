type Call = { name: string; input: unknown };
export const reactStep = { name: 'react', input: { emoji: 'THINKING' } };
export const dispatchStep = {
  name: 'dispatch',
  input: { target: 'codex', effort: 'medium' },
};

export async function withResponderModel<T>(
  run: (config: {
    apiKey: string;
    model: string;
    responsesUrl: string;
  }) => Promise<T>,
  steps: Array<Call[] | number> = [[reactStep], [dispatchStep]],
  observe?: (body: unknown) => void,
) {
  let index = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/responses')
        return new Response(null, { status: 404 });
      observe?.(await request.json());
      const step = steps[index++];
      if (step === undefined || typeof step === 'number')
        return new Response(null, { status: step ?? 400 });
      return Response.json({
        id: `resp_${index}`,
        created_at: 1,
        model: 'synthetic-model',
        status: 'completed',
        output: step.map(({ name, input }, i) => ({
          id: `fc_${index}_${i}`,
          type: 'function_call',
          name,
          call_id: `call_${index}_${i}`,
          arguments: JSON.stringify(input),
        })),
        usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 },
      });
    },
  });
  try {
    return await run({
      model: 'synthetic-model',
      apiKey: crypto.randomUUID(),
      responsesUrl: new URL('/responses', server.url).href,
    });
  } finally {
    await server.stop(true);
  }
}
