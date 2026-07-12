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
   * Parses the raw webhook into the generic NormalizedEvent format.
   * Returns null if the event should be ignored (e.g. an edited message).
   */
  normalizePayload(req: Request): Promise<NormalizedEvent | null>;

  /**
   * Fetches media as a stream to be pushed to storage.
   */
  fetchMediaStream(mediaRef: string): Promise<ReadableStream | null>;
}

export interface CognitiveAdapter<T = Record<string, unknown>> {
  /**
   * Extracts structured data from the raw payload.
   */
  extract(text: string): Promise<T>;
}

export interface DestinationAdapter<T = Record<string, unknown>> {
  /**
   * Syncs the structured data and attachment to the target system.
   * Returns the ID of the created/updated destination record.
   */
  sync(
    event: NormalizedEvent,
    extraction: T,
    attachmentUrl?: string,
  ): Promise<string | null>;
}
