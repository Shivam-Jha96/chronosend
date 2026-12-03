export interface NluParseRequest {
  rawText: string;
  timezone: string;
}

export interface NluParseResponse {
  intent: string;
  recipient_name: string | null;
  recipient_e164: string | null;
  scheduled_at_iso: string | null;
  message_body: string | null;
  validation?: {
    valid: boolean;
    reason?: string;
  };
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Calls the NLU parsing endpoint in volatile RAM only (zero disk/cache persistence).
 */
export async function parseScheduleInVolatileRam(
  endpointUrl: string,
  { rawText, timezone }: NluParseRequest,
  fetchImpl: FetchLike = fetch,
): Promise<NluParseResponse> {
  const response = await fetchImpl(endpointUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw_text: rawText, timezone }),
  });

  if (!response.ok) {
    throw new Error(`NLU service error: HTTP ${response.status}`);
  }

  return (await response.json()) as NluParseResponse;
}
