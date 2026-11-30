/**
 * The model answered, but not with a transcript (a refusal, an apology, a description of the audio). Thrown by
 * `transcribeSegment`; the pipeline classifies it (see pipeline/segmentFailure) instead of re-parsing the reply.
 */
export class SegmentReplyError extends Error {
  readonly code = 'reply_unusable';
  constructor(message: string) {
    super(message);
    this.name = 'SegmentReplyError';
  }
}
