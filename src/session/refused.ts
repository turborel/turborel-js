/**
 * A refusal read when Hello cannot be written
 * (`[PROTOCOL Opening a connection]`). A server may refuse a connection as it is made, before
 * it reads Hello, then close, so writing Hello fails though its Error
 * waits to be read. The server's first frame is read before the write's
 * failure is given, and an Error read there is the one given.
 *
 * @packageDocumentation
 */

import { MAX_BODY } from '../codec/frame.js';
import { decodeReply } from '../codec/replies.js';
import { TurborelError, connectionFailure } from '../error.js';
import type { FrameStream } from '../transport/frames.js';

/**
 * The Error the server sent first, if one can be read from `stream`; else `unsent`, the write's failure.
 *
 * @param stream - the connection's frames, Hello not written to it
 * @param unsent - why Hello was not written
 * @param ms - the milliseconds the read may take, or undefined for no limit
 * @returns the server's failure, or the write's
 */
export async function refusalOr(stream: FrameStream, unsent: unknown, ms: number | undefined): Promise<TurborelError> {
  const failure =
    unsent instanceof TurborelError ? unsent : connectionFailure(`cannot send: ${String(unsent)}`, unsent);
  try {
    const frame = await stream.next(MAX_BODY, ms);
    const reply = decodeReply(frame.kind, frame.body);
    return reply.kind === 'error' ? reply.failure : failure;
  } catch {
    return failure;
  }
}
