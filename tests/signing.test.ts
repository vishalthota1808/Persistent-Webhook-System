// Tests for the outbound webhook signature (webhook-id / webhook-timestamp /
// webhook-signature) verified by tests/test_receiver.ts.
//
// These tests configure the receiver with a fixed test secret, so they do not
// need to create endpoints or deliveries in the database.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { receiver, receiverState, count } from "./test_receiver.js";
import { signPayload } from "../src/signing.js";

const SECRET = "whsec_" + Buffer.from("signing-test-secret-123456").toString("base64");
const OTHER_SECRET = "whsec_" + Buffer.from("a-different-secret").toString("base64");
const WEBHOOK_ID = "123";

let server: ReturnType<typeof receiver.listen>;

// The exact JSON string the worker would sign and send.
function validBody(): string {
  return JSON.stringify({
    type: "user.created",
    timestamp: "2026-01-01T00:00:00.000Z",
    data: { user_id: 42 },
  });
}

type PostOptions = {
  body?: string;
  id?: string;
  timestamp?: number;
  signature?: string;
  omitHeaders?: boolean;
};

async function postWebhook(options: PostOptions = {}) {
  const body = options.body ?? validBody();
  const id = options.id ?? WEBHOOK_ID;
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };

  if (!options.omitHeaders) {
    headers["webhook-id"] = id;
    headers["webhook-timestamp"] = String(timestamp);
    headers["webhook-signature"] =
      options.signature ?? signPayload(SECRET, id, timestamp, body);
  }

  return fetch("http://127.0.0.1:4000/webhook", {
    method: "POST",
    headers,
    body,
  });
}

describe("webhook signing", () => {
  beforeAll(async () => {
    receiverState.secret = SECRET;
    receiverState.responseStatus = 200;
    receiverState.delayMs = 0;
    receiverState.concurencyDelay = 0;

    server = receiver.listen(4000);
    await new Promise<void>((resolve) => server.once("listening", resolve));
  });

  afterAll(async () => {
    receiverState.secret = null;

    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("accepts a correctly signed request", async () => {
    const before = count.requestCount;

    const response = await postWebhook();

    expect(response.status).toBe(200);
    expect(count.requestCount).toBe(before + 1);
    expect(receiverState.lastAuthError).toBeNull();
  });

  it("rejects a request whose body changed after signing", async () => {
    const before = count.requestCount;

    // Sign the original body, then send a different body with that signature.
    const signedBody = validBody();
    const tamperedBody = JSON.stringify({
      type: "user.created",
      timestamp: "2026-01-01T00:00:00.000Z",
      data: { user_id: 999 },
    });
    const timestamp = Math.floor(Date.now() / 1000);

    const response = await postWebhook({
      body: tamperedBody,
      timestamp,
      signature: signPayload(SECRET, WEBHOOK_ID, timestamp, signedBody),
    });

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("signature mismatch");
    expect(count.requestCount).toBe(before);
  });

  it("rejects a signature made with the wrong secret", async () => {
    const timestamp = Math.floor(Date.now() / 1000);

    const response = await postWebhook({
      timestamp,
      signature: signPayload(OTHER_SECRET, WEBHOOK_ID, timestamp, validBody()),
    });

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("signature mismatch");
  });

  it("rejects a request with no webhook headers", async () => {
    const response = await postWebhook({ omitHeaders: true });

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("missing webhook headers");
  });

  it("rejects a timestamp older than five minutes", async () => {
    const staleTimestamp = Math.floor(Date.now() / 1000) - 301;

    // The signature is valid for the stale timestamp; freshness is what fails.
    const response = await postWebhook({ timestamp: staleTimestamp });

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("stale or invalid webhook-timestamp");
  });

  it("rejects a malformed signature header", async () => {
    const response = await postWebhook({ signature: "v2,not-a-v1-signature" });

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("malformed webhook-signature");
  });

  it("does not count rejected requests as deliveries", async () => {
    const before = count.requestCount;

    const response = await postWebhook({ omitHeaders: true });

    expect(response.status).toBe(401);
    expect(count.requestCount).toBe(before);
    expect(receiverState.lastAuthError).toBe("missing webhook headers");
  });
});
