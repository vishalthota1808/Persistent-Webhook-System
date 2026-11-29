import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { pool } from "../src/db/pool.js";
import request from "supertest";
import { app } from "../src/app.js";
import { receiverState } from "./test_receiver.js";
import { receiver } from "./test_receiver.js";
import { spawn, type ChildProcess } from "node:child_process";

async function waitForReceiverRequest(timeoutMs = 5000) {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (receiverState.receivedSignal) {
        console.log("got a signal from receiver")
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error("Receiver did not receive the request in time");
}

async function waitForDeliveryStatus(
  deliveryId: string,
  expectedStatus: string,
  timeoutMs:number,
) {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const result = await pool.query(
      `SELECT status FROM deliveries WHERE id = $1`,
      [deliveryId],
    );

    if (result.rows[0]?.status === expectedStatus) {
      return;
    }
    // console.log("didnt find the delivery")
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(
    `Delivery ${deliveryId} did not reach status ${expectedStatus}`,
  );
}

describe("Reaper crash test", () => {
  let receiverServer: any = null;
  beforeAll(() => {
    receiverState.responseStatus = 200;
    receiverServer = receiver.listen(4000, () => {
      console.log("Test receiver listening on port 4000");
    });
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      receiverServer.close((err: any) => (err ? reject(err) : resolve()));
    });
  });
  it("reaper crash integration test", async () => {
    let worker1: ChildProcess | null = null;
    let worker2: ChildProcess | null = null;

    try {
      receiverState.delayMs = 1000;

      const endpoint1 = await request(app).post("/endpoints").send({
        url: "http://localhost:4000/webhook",
      });

      expect(endpoint1.status).toBe(201);

      const event1 = await request(app).post("/events").send({
        type: "user.created",
        data: {},
        idempotency_key: "reaper-crash-test-1",
      });

      expect(event1.status).toBe(201);

      const deliveryResult = await pool.query(
        `
      SELECT id, status, attempt_count
      FROM deliveries
      WHERE endpoint_id = $1
      ORDER BY next_attempt_at DESC
      LIMIT 1
      `,
        [endpoint1.body.id],
      );

      expect(deliveryResult.rows.length).toBe(1);

      const deliveryId = deliveryResult.rows[0].id;

      expect(deliveryResult.rows[0].status).toBe("pending");

      worker1 = spawn("npm", ["run", "worker"], { detached: true });
      await waitForReceiverRequest(); //waiting for the incoming request signal to crash the worker

      //there are two types of killing of workers:
      //SIGTERM asks the process to terminate gracefully.
      //SIGKILL forcefully terminates it, without allowing cleanup handlers to run. npm spawns the real worker as a grandchild, so we kill the whole process group (-pid) instead of only the npm process.
      process.kill(-worker1.pid!, "SIGKILL"); //this makes to kill all the group including npm process, worker etc

      //verify the record is still in_flight
      const result = await pool.query(
        `SELECT status, locked_until, attempt_count
          FROM deliveries
          WHERE id = $1`,
        [deliveryId],
      );


      expect(result.rows[0].status).toBe("in_flight");
      expect(result.rows[0].locked_until).not.toBeNull();

      //starting another worker
      worker2 = spawn("npm", ["run", "worker"], { detached: true });

      await waitForDeliveryStatus(deliveryId, "delivered", 15000); //waiting for worker B to reap the delivery and claim it and also deliver it
      const attemptsResult = await pool.query(
          `SELECT response_status, error
          FROM attempts
          WHERE delivery_id = $1
          ORDER BY started_at ASC`,
          [deliveryId],
          );
          console.log(attemptsResult.rows[0])
      expect(attemptsResult.rows).toHaveLength(2);

      expect(attemptsResult.rows[0].response_status).toBeNull();
      expect(attemptsResult.rows[0].error).toBe("lease expired");

      expect(attemptsResult.rows[1].response_status).toBe(200);
      expect(attemptsResult.rows[1].error).toBeNull();
    } finally {
      //always kill both worker process groups, even when an assertion fails
      for (const worker of [worker1, worker2]) {
        if (!worker?.pid) continue;
        try {
          process.kill(-worker.pid, "SIGKILL");
        } catch {
          //already exited
        }
      }
    }
  }, 20000);
});
