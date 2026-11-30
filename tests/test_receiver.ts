// this is a basic server running as a receiver for our tests

import express from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { pool } from "../src/db/pool.js";

export const receiver = express();

type RawBodyRequest = express.Request & { rawBody?: Buffer }; //adding rawBody as a new parameter for express.Request

// Preserve the exact bytes that arrived. The HMAC must be checked against the
// bytes the worker signed, not a re-serialized JSON object (key order and
// whitespace could differ and produce a false mismatch). and also different clients may generate diff strings on a given object
receiver.use(
  express.json({
    verify: (req, _res, buf) => { 
      (req as RawBodyRequest).rawBody = Buffer.from(buf);
    },
  })
);

//here we are accessing the req before express changes it. bcoz the express's parse json may change the exact bytes or may differ.
//so we grab the req before it parses and stores it with verify().
//buf is the original request body as a Buffer. so verify enables us to copy the bytes and store them in rawBody param.

const SECRET_PREFIX = "whsec_";
const MAX_TIMESTAMP_SKEW_SECONDS = 5 * 60; // five minutes

export const receiverState = {
    payload: null as any,
    responseStatus: 200,
    delayMs: 0,
    concurencyDelay : 0,
    receivedSignal: false,
    // Optional fixed signing secret. When null, the receiver looks up the
    // endpoint's secret from the database using the delivery id in webhook-id.
    secret: null as string | null, //here for the tests, they can directly fix the secret so just to avoid lookups from db.
    lastAuthError: null as string | null
};
export const count = {
  requestCount: 0
} 

function headerValue(req: express.Request, name: string): string | null {
  const value = req.headers[name];
  // A repeated header arrives as string[]; treat that as malformed.
  if (typeof value !== "string" || value.length === 0) return null;
  return value;
}

function parseSignatureHeader(header: string): string | null {
  // Format: "v1,<base64>".
  for (const entry of header.split(" ")) { //just avoiding the white spaces 
    if (!entry.startsWith("v1,")) continue;

    const signature = entry.slice("v1,".length);
    if (signature.length > 0) return signature;
  }

  return null;
}

function timestampIsFresh(header: string): boolean {
  // Unix seconds only. Reject ISO strings, floats, negatives, etc. Unix is the format that represents the exact seconds[inHuman]
  if (!/^\d+$/.test(header)) return false; 

  const timestamp = Number(header);
  if (!Number.isSafeInteger(timestamp)) return false;

  const now = Math.floor(Date.now() / 1000);
  // Reject timestamps more than five minutes old (or too far in the future).
  return Math.abs(now - timestamp) <= MAX_TIMESTAMP_SKEW_SECONDS;
}

async function resolveSecret(webhookId: string): Promise<string | null> {
  if (receiverState.secret !== null) return receiverState.secret; //check is secret is available


  const result = await pool.query(
    `SELECT ep.secret
       FROM deliveries d
       INNER JOIN endpoints ep ON ep.id = d.endpoint_id
      WHERE d.id = $1`,
    [webhookId]
  );

  const secret = result.rows[0]?.secret;
  return typeof secret === "string" ? secret : null;
}

// Returns null when the request is authorized, otherwise a rejection reason.
async function authorize(req: RawBodyRequest): Promise<string | null> {
  //parse the headers from the req
  const webhookId = headerValue(req, "webhook-id");
  const timestampHeader = headerValue(req, "webhook-timestamp");
  const signatureHeader = headerValue(req, "webhook-signature");

  // Missing or malformed headers are rejected before touching the database.
  if (!webhookId || !timestampHeader || !signatureHeader) {
    return "missing webhook headers";
  }

  if (!timestampIsFresh(timestampHeader)) {
    return "stale or invalid webhook-timestamp";
  }

  const receivedSignature = parseSignatureHeader(signatureHeader);
  if (!receivedSignature) {
    return "malformed webhook-signature";
  }

  if (!req.rawBody) {
    return "missing raw request body";
  }

  const secret = await resolveSecret(webhookId);
  if (!secret || !secret.startsWith(SECRET_PREFIX)) {
    return "unknown signing secret";
  }

  // The whsec_ prefix is not part of the key; the remainder is Base64.
  const key = Buffer.from(secret.slice(SECRET_PREFIX.length), "base64");
  if (key.length === 0) {
    return "invalid signing secret";
  }

  // Recreate exactly the message signPayload() hashed.
  const message = `${webhookId}.${timestampHeader}.${req.rawBody.toString("utf8")}`; //builds the same string s using our bytes stored in rawBody.
  const expectedSignature = createHmac("sha256", key).update(message).digest();

  // Decode the received Base64 signature to raw bytes, then compare bytes.
  const receivedBuffer = Buffer.from(receivedSignature, "base64");

  //NOTE: here the comapring strings/buffer using === will be easily prone to attacks. bcoz the === comparision short circuits on first different bit which makes attackers to decode the string with multiple attempts and its timing pattern. so we use timingSafeEqual comparision which compares bytes in constant time.  

  // timingSafeEqual throws when lengths differ, so compare lengths first.
  if (receivedBuffer.length !== expectedSignature.length) {
    return "signature mismatch";
  }

  if (!timingSafeEqual(expectedSignature, receivedBuffer)) {
    return "signature mismatch";
  }

  return null;
}

receiver.post("/webhook", async (req, res) => {

  //authorizing the request
  let authError: string | null;
  try {
    authError = await authorize(req as RawBodyRequest);
  } catch (err) {
    // Database or unexpected failure: never accept an unverified delivery.
    console.log("Signature verification failed:", err);
    receiverState.lastAuthError = "verification error";
    res.status(500).json({ error: "signature verification error" });
    return;
  }

  if (authError) {
    receiverState.lastAuthError = authError;
    console.log("Rejected webhook:", authError);
    res.status(401).json({ error: authError });
    return;
  }

  receiverState.lastAuthError = null;

  count.requestCount = count.requestCount+1;
  receiverState.receivedSignal = true;
  
  receiverState.payload = req.body;
  await new Promise(resolve => setTimeout(resolve, receiverState.delayMs)); // this isfor testing REQUEST_TIMEOUTs.
  await new Promise(resolve => setTimeout(resolve, receiverState.concurencyDelay)); //this is for our concurrent 1000 deliveries 3 workers demo
  console.log("Received webhook!");
  console.log("Headers:", req.headers);
  console.log("Body:", req.body);

  res.status(receiverState.responseStatus).json({
    message: "Webhook received successfully",
  });
});

//now we can use https://localhost:4000/webhook to send an actual delivery
// so, in the above, we are awaiting a new promise of delaying the response from this particular receiver by about 50 milliseconds. we are doing this for our concurrency demo of having like three workers working on 1000 deliveries. so, if we don't have like the 50 milliseconds of delay, and if the receiver will respond it instantly within 1 millisecond, then we might possibly get that worker one which had started earlier. will try to complete all the deliveries instantly and leave very few deliveries for worker 2 and worker 3 to compete. so, this becomes very unusual distributions of accepting and delivering deliveries by three workers. so, if we delay the response of the receiver by 50 milliseconds or some small number, this will enable to have or compete. all the three workers in delivering and accepting the request from the receiver.

//new route for testing always fall off server
receiver.post("/fail" , (req, res) => {
  res.status(500).json({message: "intentional Fail"})
})