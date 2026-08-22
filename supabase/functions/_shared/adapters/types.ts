/**
 * IDTP Core Adapter Interfaces
 *
 * These interfaces define the boundaries between the generic inbox engine
 * and the specific source/cognitive/destination integrations.
 */

export interface NormalizedEvent {
  source_actor_id: string;
  source_channel_id: string;
  source_message_id: string;
  source_actor_name: string;
  /**
   * The human-authored text of the event, empty when there is none.
   *
   * Empty is meaningful and must not be conflated with absent: a media-only
   * message (a photo or voice note posted with no caption) is a real event
   * worth persisting and worth transferring the attachment for, but it carries
   * nothing for the cognitive layer to read. The worker skips extraction when
   * this is blank rather than paying for a request that can only report that
   * there was nothing to extract.
   */
  raw_payload: string;
  source_media_ref: string | null;
}

/**
 * What a source adapter decided about one inbound webhook body.
 *
 * The three outcomes exist because "I cannot process this" and "there is
 * nothing here" are different facts with different consequences, and collapsing
 * them into a single `null` return is what let unsupported updates disappear
 * without trace. Only `discard` may leave no record behind.
 */
export type NormalizationResult =
  /** Actionable. Persist as `pending`; the worker will claim it. */
  | { kind: "process"; event: NormalizedEvent }
  /**
   * Recognized as a real inbound event, but outside what this adapter can turn
   * into a work item. Persist as `unsupported` — a terminal state at birth — so
   * the loss is measurable and the payload is still there to replay once
   * coverage catches up. `reason` is a stable machine-readable token, not prose:
   * it is what `inbox_unsupported_summary` groups by to answer "which update
   * types are actually worth supporting".
   */
  | { kind: "record"; event: NormalizedEvent; reason: string }
  /**
   * Nothing worth a row: an empty or unparseable body, or traffic refused by
   * the chat allowlist. Acknowledged and dropped.
   */
  | { kind: "discard"; reason: string };

export interface SourceAdapter {
  /**
   * Validates the incoming webhook signature/auth.
   * Returns true if valid, or a Response object to immediately short-circuit.
   */
  authenticate(req: Request): boolean | Response;

  /**
   * Parses the already-read raw webhook body into the generic NormalizedEvent
   * format. The ingestion boundary reads the body — enforcing the size cap —
   * before calling this, so the adapter never touches the Request stream and the
   * size limit holds regardless of whether a `Content-Length` header was sent.
   *
   * An implementation must return `discard` only when there is genuinely
   * nothing to record. Anything it recognizes as an inbound event but cannot
   * turn into a work item belongs in `record`, so the gap is measurable and
   * replayable instead of silent.
   */
  normalizePayload(rawBody: string): Promise<NormalizationResult>;

  /**
   * Fetches media as a stream to be pushed to storage.
   * The signal cancels the transfer when the worker's execution budget expires.
   */
  fetchMediaStream(
    mediaRef: string,
    signal?: AbortSignal,
  ): Promise<ReadableStream | null>;
}

export interface CognitiveAdapter<T = Record<string, unknown>> {
  /**
   * Extracts structured data from the raw payload.
   * The signal cancels the request when the worker's execution budget expires.
   */
  extract(text: string, signal?: AbortSignal): Promise<T>;
}

export interface DestinationAdapter<T = Record<string, unknown>> {
  /**
   * Syncs the structured data and attachment to the target system.
   * Returns the ID of the created/updated destination record.
   *
   * Must be idempotent per NormalizedEvent: a retry of an event whose prior
   * attempt already created the destination record (e.g. the create succeeded
   * server-side but the response was lost to a timeout) must resolve to the
   * existing record instead of creating a duplicate.
   *
   * The signal cancels in-flight requests when the worker's execution budget
   * expires.
   */
  sync(
    event: NormalizedEvent,
    extraction: T,
    attachmentUrl?: string,
    signal?: AbortSignal,
  ): Promise<string | null>;
}
