import { describe, it, expect } from "vitest";
import request from "supertest";
import crypto from "node:crypto";
import { app } from "../src/app.js";
import { pool } from "../src/db/pool.js";

// Creates an endpoint + event, which creates one delivery, then forces that
// delivery into the given status and returns its id.
async function createDelivery(status: "failed" | "delivered") {
    await request(app)
        .post("/endpoints")
        .send({ url: "https://example.com/webhook" });

    const event = await request(app)
        .post("/events")
        .send({
            type: "user.created",
            data: { name: "retry-test" },
            idempotency_key: crypto.randomUUID(),
        });

    const result = await pool.query(
        "SELECT id FROM deliveries WHERE event_id = $1",
        [event.body.event_id],
    );

    const id = result.rows[0].id;

    await pool.query(
        "UPDATE deliveries SET status = $2 WHERE id = $1",
        [id, status],
    );

    return id;
}

describe("POST /deliveries/:id/retry", () => {
    it("should replay a failed delivery and reset its retry state", async () => {
        const id = await createDelivery("failed");

        await pool.query(
            `UPDATE deliveries
             SET attempt_count = 3,
                 locked_until = NOW() + interval '5 minutes',
                 next_attempt_at = NOW() - interval '1 hour'
             WHERE id = $1`,
            [id],
        );

        // Existing attempt history that must survive the replay.
        await pool.query(
            `INSERT INTO attempts (delivery_id, response_status, error)
             VALUES ($1, 500, 'HTTP 500'), ($1, 502, 'HTTP 502')`,
            [id],
        );

        const beforeRetry = Date.now();

        const response = await request(app).post(`/deliveries/${id}/retry`);

        expect(response.status).toBe(200);
        expect(response.body.message).toBe("success");
        expect(response.body.data.status).toBe("pending");
        expect(response.body.data.attempt_count).toBe(0);
        expect(response.body.data.locked_until).toBeNull();
        expect(
            new Date(response.body.data.next_attempt_at).getTime(),
        ).toBeGreaterThanOrEqual(beforeRetry);

        // Check the persisted row too, not just the response.
        const dbRow = await pool.query(
            "SELECT status, attempt_count, locked_until, next_attempt_at FROM deliveries WHERE id = $1",
            [id],
        );

        expect(dbRow.rows[0].status).toBe("pending");
        expect(dbRow.rows[0].attempt_count).toBe(0);
        expect(dbRow.rows[0].locked_until).toBeNull();
        expect(
            new Date(dbRow.rows[0].next_attempt_at).getTime(),
        ).toBeGreaterThanOrEqual(beforeRetry);

        const attempts = await pool.query(
            "SELECT COUNT(*)::int AS count FROM attempts WHERE delivery_id = $1",
            [id],
        );

        expect(attempts.rows[0].count).toBe(2);
    });

    it("should return 409 and keep the delivery unchanged when it is not failed", async () => {
        const id = await createDelivery("delivered");

        await pool.query(
            "UPDATE deliveries SET attempt_count = 2 WHERE id = $1",
            [id],
        );

        const response = await request(app).post(`/deliveries/${id}/retry`);

        expect(response.status).toBe(409);

        const dbRow = await pool.query(
            "SELECT status, attempt_count FROM deliveries WHERE id = $1",
            [id],
        );

        expect(dbRow.rows[0].status).toBe("delivered");
        expect(dbRow.rows[0].attempt_count).toBe(2);
    });

    it("should return 404 when the delivery does not exist", async () => {
        const response = await request(app).post("/deliveries/999999/retry");

        expect(response.status).toBe(404);
        expect(response.body.error).toBe("Delivery not found");
    });

    it("should return 400 for a malformed id without changing the delivery", async () => {
        const id = await createDelivery("failed");

        await pool.query(
            "UPDATE deliveries SET attempt_count = 2 WHERE id = $1",
            [id],
        );

        const response = await request(app).post(
            "/deliveries/not-a-valid-id/retry",
        );

        expect(response.status).toBe(400);

        const dbRow = await pool.query(
            "SELECT status, attempt_count FROM deliveries WHERE id = $1",
            [id],
        );

        expect(dbRow.rows[0].status).toBe("failed");
        expect(dbRow.rows[0].attempt_count).toBe(2);
    });

    it("should pass database errors to the error handler", async () => {
        // Bigger than BIGINT's maximum, so the UPDATE fails in Postgres.
        const response = await request(app).post(
            "/deliveries/9223372036854775808/retry",
        );

        expect(response.status).toBe(500);
        expect(response.body).toEqual({ error: "Internal server error" });
    });

    it("should allow only one of two concurrent retries", async () => {
        const id = await createDelivery("failed");

        await pool.query(
            "UPDATE deliveries SET attempt_count = 4 WHERE id = $1",
            [id],
        );

        const [first, second] = await Promise.all([
            request(app).post(`/deliveries/${id}/retry`),
            request(app).post(`/deliveries/${id}/retry`),
        ]);

        const statuses = [first.status, second.status].sort();

        expect(statuses).toEqual([200, 409]);

        const dbRow = await pool.query(
            "SELECT status, attempt_count, locked_until FROM deliveries WHERE id = $1",
            [id],
        );

        expect(dbRow.rows[0].status).toBe("pending");
        expect(dbRow.rows[0].attempt_count).toBe(0);
        expect(dbRow.rows[0].locked_until).toBeNull();
    });
});
