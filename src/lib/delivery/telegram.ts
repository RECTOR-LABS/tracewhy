/**
 * The Telegram deliverer (§22; SPEC-UIUX §13; Task 44).
 *
 * One `deliver` call posts one message: `POST
 * https://api.telegram.org/bot${botToken}/sendMessage` with JSON body
 * `{ chat_id, text, link_preview_options: { is_disabled: true } }` (no link
 * preview: the permalink the push carries is rendered as plain text).
 *
 * Secret discipline (§18/§22): the bot token travels in the request path to
 * api.telegram.org only. Every error string this module returns — an HTTP
 * error body or a thrown network failure, both of which can echo the request
 * URL — has the token substring removed before it leaves the deliverer, so
 * nothing a caller records can carry the token.
 */

import type { FetchLike } from '../coingecko/client';

export type { FetchLike };

export interface DelivererOptions {
  botToken: string;
  chatId: string;
  fetchImpl?: FetchLike;
}

export interface DeliverMessage {
  text: string;
}

export type DeliverOutcome = { ok: true } | { ok: false; error: string };

export interface Deliverer {
  deliver(message: DeliverMessage): Promise<DeliverOutcome>;
}

/** Error snippets stored with a delivery are bounded diagnostic context. */
const ERROR_SNIPPET_MAX = 400;
const TELEGRAM_SEND_URL = 'https://api.telegram.org';

/** Removes every occurrence of the bot token substring from `text`. */
export function redactToken(text: string, botToken: string): string {
  return text.split(botToken).join('[REDACTED]');
}

export function createDeliverer(opts: DelivererOptions): Deliverer {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${TELEGRAM_SEND_URL}/bot${opts.botToken}/sendMessage`;
  return {
    async deliver(message: DeliverMessage): Promise<DeliverOutcome> {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chat_id: opts.chatId,
            text: message.text,
            link_preview_options: { is_disabled: true },
          }),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { ok: false, error: redactToken(detail, opts.botToken) };
      }
      const body = (await response.text()).slice(0, ERROR_SNIPPET_MAX);
      if (!response.ok) {
        return {
          ok: false,
          error: redactToken(`sendMessage HTTP ${response.status}: ${body}`, opts.botToken),
        };
      }
      // Telegram pairs 2xx with a JSON `{ok: true}` body; a 2xx body that
      // explicitly reports failure is recorded, never published.
      try {
        const parsed = JSON.parse(body) as { ok?: unknown; description?: unknown };
        if (parsed.ok === false) {
          const description = typeof parsed.description === 'string' ? parsed.description : body;
          return {
            ok: false,
            error: redactToken(`sendMessage rejected: ${description}`, opts.botToken),
          };
        }
      } catch {
        // Non-JSON 2xx: HTTP status governs.
      }
      return { ok: true };
    },
  };
}
