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
  raw_payload: string;
  source_media_ref: string | null;
}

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
   * Returns null if the event should be ignored (e.g. an edited message).
   */
  normalizePayload(rawBody: string): Promise<NormalizedEvent | null>;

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
