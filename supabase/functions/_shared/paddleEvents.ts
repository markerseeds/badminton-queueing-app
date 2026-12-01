// What the Edge Functions need to know about a Paddle event — enough to tag an
// error report and write a log line — before handing the raw payload to
// apply_paddle_event, which re-derives everything that decides an outcome. So
// nothing here gates anything, which is why it is forgiving: unknown shapes
// come back as nulls rather than exceptions.
//
// Free of Deno globals and `npm:` imports so vitest imports it as-is.

export type PaddleEventPayload = {
  event_id: string;
  event_type: string;
  occurred_at: string;
  notification_id?: string;
  data: Record<string, unknown>;
};

export type ParsedPaddleEvent = {
  eventId: string;
  eventType: string;
  kind: "transaction_completed" | "adjustment" | "other";
  transactionId: string | null;
  // custom_data.user_id, as create-checkout set it. A transaction only.
  userId: string | null;
  // Whether any item sells the configured price. A transaction only.
  priceMatches: boolean;
  occurredAt: string | null;
  // No `type`: whether an adjustment is full is decided by its money, in the
  // database, and its result says what became of the purchase. Paddle's label
  // disagrees with that whenever items are listed (review L8).
  adjustment: {
    action: string | null;
    status: string | null;
  } | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

export function parsePaddleEvent(
  payload: unknown,
  priceId: string,
): ParsedPaddleEvent | null {
  if (!isRecord(payload)) return null;
  const eventId = str(payload.event_id);
  const eventType = str(payload.event_type);
  if (!eventId || !eventType) return null;

  const data = isRecord(payload.data) ? payload.data : {};
  const occurredAt = str(payload.occurred_at);

  if (eventType === "transaction.completed") {
    const items = Array.isArray(data.items) ? data.items : [];
    const customData = isRecord(data.custom_data) ? data.custom_data : {};
    return {
      eventId,
      eventType,
      kind: "transaction_completed",
      transactionId: str(data.id),
      userId: str(customData.user_id),
      priceMatches: items.some(
        (i) => isRecord(i) && isRecord(i.price) && i.price.id === priceId,
      ),
      occurredAt,
      adjustment: null,
    };
  }

  if (eventType === "adjustment.created" || eventType === "adjustment.updated") {
    return {
      eventId,
      eventType,
      kind: "adjustment",
      transactionId: str(data.transaction_id),
      userId: null,
      priceMatches: false,
      occurredAt,
      adjustment: {
        action: str(data.action),
        status: str(data.status),
      },
    };
  }

  return {
    eventId,
    eventType,
    kind: "other",
    transactionId: null,
    userId: null,
    priceMatches: false,
    occurredAt,
    adjustment: null,
  };
}

// "Verify purchase" fetches a transaction from Paddle's API and feeds it through
// the same apply_paddle_event as a webhook would, so there is one code path. The
// event id is made up but deterministic — `sync:<txn>:<updated_at>` — so
// verifying twice is a duplicate rather than a second row, while a transaction
// that has changed since gets a fresh id. Paddle's own ids start `evt_`, so the
// two can never collide.
//
// occurred_at is when the transaction was billed — when the payment happened —
// not its updated_at, which moves whenever Paddle touches the transaction, a
// refund included (review L2): dated by updated_at, a sync run after a refund
// claimed to be newer than it. updated_at falls back in for a transaction
// with no billed_at, and stays in the event id either way, which is what
// makes a repeat sync a duplicate and a changed transaction a new event. A
// sync that runs after the real webhook is stale or a no-op; one that runs
// before it is overtaken — either way, nothing is applied twice.
export function syncEventFor(transaction: Record<string, unknown>): PaddleEventPayload {
  const id = String(transaction.id);
  const updatedAt = String(transaction.updated_at);
  return {
    event_id: `sync:${id}:${updatedAt}`,
    event_type: "transaction.completed",
    occurred_at: str(transaction.billed_at) ?? updatedAt,
    data: transaction,
  };
}
