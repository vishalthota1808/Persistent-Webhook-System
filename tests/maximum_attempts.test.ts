import {receiver} from "./test_receiver.ts"
import { describe, it, expect , beforeAll, afterAll, beforeEach} from "vitest";
import request from "supertest";
import { app } from "../src/app";
import {claimDelivery, processDelivery} from "../src/worker.ts"
import { startWorker } from "../src/worker.ts";
import { pool } from "../src/db/pool.ts";
import { receiverState } from "./test_receiver.ts";
import { MAX_ATTEMPTS } from "../src/config/index.js";

describe("testing max attempts", () => {
    let receiverServer:any = null;
    beforeAll(() => {
        receiverState.responseStatus = 200;
        receiverServer = receiver.listen(4000, () => {
        console.log("Test receiver listening on port 4000");
        });
    })
    it("max attempts test", async () => {
        const endpoint = await request(app)
                .post("/endpoints")
                .send({
                    url: "http://localhost:4000/fail"
                });
        
                expect(endpoint.status).toBe(201);
        
                const event = await request(app)
                .post("/events")
                .send({
                    type: "user.created",
                    data: { name: "test" },
                    idempotency_key: "failure-test"
                });
        
                expect(event.status).toBe(201);
            
                const deliveryResult = await pool.query(
                    `SELECT id FROM deliveries
                    WHERE event_id = (
                        SELECT id FROM events
                        WHERE idempotency_key = $1
                    )`,
                    ["failure-test"]
                );
                
                const deliveryId = deliveryResult.rows[0].id;
                const controller = new AbortController();
        
                // Give the worker the signal
                const workerPromise = startWorker(controller.signal);
                try{
        
                    const deadline = Date.now() + 15000;
                    let result = null;
                    while (Date.now() < deadline) { //we are actually polling the db every 50ms until 4 attempts recorded.
                        result = await pool.query(
                            `SELECT status, attempt_count
                            FROM deliveries 
                            WHERE id = $1`,
                            [deliveryId]
                        );
                        if(result.rows[0].status == 'failed'){
                            break;
                        }
                        await new Promise(resolve => setTimeout(resolve, 50));
                    }
                   
                    expect(Number((result as any).rows[0].attempt_count)).toBe(5);
                    expect(((result as any).rows[0].status)).toBe('failed');
                }
                finally{
                    // Tell the worker to stop
                    controller.abort();
                    await workerPromise;
                }

    }, 20000)

    it("a stale worker cannot fail a delivery that was re-claimed", async () => {
        const endpoint = await request(app)
            .post("/endpoints")
            .send({
                url: "http://localhost:4000/fail"
            });

        expect(endpoint.status).toBe(201);

        const event = await request(app)
            .post("/events")
            .send({
                type: "user.created",
                data: { name: "stale" },
                idempotency_key: "stale-worker-test"
            });

        expect(event.status).toBe(201);

        const deliveryResult = await pool.query(
            `SELECT id FROM deliveries
             WHERE event_id = (
                 SELECT id FROM events
                 WHERE idempotency_key = $1
             )`,
            ["stale-worker-test"]
        );

        const deliveryId = deliveryResult.rows[0].id;

        const attemptResult = await pool.query(
            `INSERT INTO attempts (delivery_id) VALUES ($1) RETURNING id`,
            [deliveryId]
        );

        const attemptId = attemptResult.rows[0].id;

        // Simulate another worker having re-claimed the delivery: its
        // attempt_count is now MAX_ATTEMPTS and it holds a fresh lease.
        await pool.query(
            `UPDATE deliveries
             SET status = 'in_flight',
                 attempt_count = $2,
                 locked_until = now() + interval '60 seconds'
             WHERE id = $1`,
            [deliveryId, MAX_ATTEMPTS]
        );

        // The stale worker still believes it owns the previous attempt.
        const staleDelivery = {
            id: deliveryId,
            attempt_count: MAX_ATTEMPTS - 1,
            attempt_id: attemptId,
        };

        await expect(processDelivery(staleDelivery)).rejects.toThrow(
            "Delivery is not in in_flight state."
        );

        const after = await pool.query(
            `SELECT status, attempt_count FROM deliveries WHERE id = $1`,
            [deliveryId]
        );

        expect(after.rows[0].status).toBe("in_flight");
        expect(Number(after.rows[0].attempt_count)).toBe(MAX_ATTEMPTS);
    }, 10000)
})
