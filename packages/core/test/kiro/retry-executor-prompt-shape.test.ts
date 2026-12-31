/**
 * The executor parses the prompt's cache shape once per call and hands the same object to the
 * pool (content placement) and to `notePromptServed` (cache accounting), so the two cannot
 * disagree about the prompt.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/kiro/prompt-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/kiro/prompt-cache.js')>();
  return {
    ...actual,
    promptShapeOf: vi.fn(actual.promptShapeOf),
    notePromptServed: vi.fn(actual.notePromptServed),
  };
});

import { notePromptServed, promptShapeOf } from '../../src/kiro/prompt-cache.js';
import { RetryExecutor } from '../../src/kiro/retry-executor.js';
import type { AcquireOptions } from '../../src/kiro/token-source.js';
import { type RequestContext, requestContextStorage } from '../../src/shared/request-context.js';
import {
  makeRequest,
  makeStubAxios,
  makeStubTokenManager,
} from '../helpers/retry-executor-stubs.js';

const shapeOf = vi.mocked(promptShapeOf);
const served = vi.mocked(notePromptServed);

function body(withSignature: boolean): string {
  return JSON.stringify({
    conversationState: {
      conversationId: 'sess_shape',
      history: [
        {
          userInputMessage: {
            content: 'hi there',
            modelId: 'claude-opus-5.5',
            origin: 'KIRO_CLI',
            images: [],
            userInputMessageContext: { toolResults: [], tools: [] },
          },
        },
        {
          assistantResponseMessage: {
            content: 'hello',
            ...(withSignature
              ? { reasoningContent: { reasoningText: { text: 'x', signature: 'sig' } } }
              : {}),
          },
        },
      ],
      currentMessage: {
        userInputMessage: {
          content: 'read the file',
          modelId: 'claude-opus-5.5',
          origin: 'KIRO_CLI',
          images: [],
          userInputMessageContext: { tools: [], toolResults: [] },
        },
      },
    },
  });
}

function run(executor: RetryExecutor, request: string): Promise<unknown> {
  const ctx: RequestContext = { reqId: 'shape', startTime: Date.now() };
  return requestContextStorage.run(ctx, () => executor.execute(makeRequest(request)));
}

function acquireOptions(tm: ReturnType<typeof makeStubTokenManager>): AcquireOptions[] {
  return vi.mocked(tm.acquireContext).mock.calls.map((c) => c[0] as AcquireOptions);
}

beforeEach(() => {
  shapeOf.mockClear();
  served.mockClear();
});

describe('RetryExecutor prompt shape', () => {
  it('is computed once and the pool and notePromptServed get the same object', async () => {
    const tm = makeStubTokenManager();
    const { client } = makeStubAxios({ status: 200, data: 'ok', headers: {} });
    await run(new RetryExecutor(tm, client), body(false));

    expect(shapeOf).toHaveBeenCalledTimes(1);
    const shape = acquireOptions(tm)[0]?.promptShape;
    expect(shape).toBeDefined();
    expect(served).toHaveBeenCalledTimes(1);
    expect(served.mock.calls[0]?.[2]).toBe(shape);
  });

  it('after the thinking-signature strip the served body gets its own shape', async () => {
    const tm = makeStubTokenManager();
    const { client } = makeStubAxios([
      { status: 400, data: '{"reason":"THINKING_SIGNATURE_INVALID"}', headers: {} },
      { status: 200, data: 'ok', headers: {} },
    ]);
    const original = body(true);
    await run(new RetryExecutor(tm, client), original);

    const [, servedBody, servedShape] = served.mock.calls[0] ?? [];
    expect(servedBody).not.toBe(original);
    expect(servedShape).toEqual(promptShapeOf(servedBody as string));
    expect(servedShape).not.toEqual(acquireOptions(tm)[0]?.promptShape);
  });
});
