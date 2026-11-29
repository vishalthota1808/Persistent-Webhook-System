import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { reapExpiredDeliveries } from "../src/reaper.js";
import { pool } from "../src/db/pool.js";
import { MAX_ATTEMPTS } from "../src/config/index.js";


async function createDelivery({
    status,
    attemptCount,
    lockedUntil,
}: {
    status: string;
    attemptCount: number;
    lockedUntil: string;
}) {
    const endpoint = await pool.query(
        "INSERT INTO endpoints (url, secret) VALUES ($1, $2) RETURNING id",
        ["https://example.com/webhook", "whsec_test"],
    );

    const event = await pool.query(
        "INSERT INTO events (type, payload, idempotency_key) VALUES ($1, $2, $3) RETURNING id",
        ["user.created", JSON.stringify({}), crypto.randomUUID()],
    );

    const delivery = await pool.query(
        `INSERT INTO deliveries (event_id, endpoint_id, status, attempt_count, locked_until)
         VALUES ($1, $2, $3, $4, ${lockedUntil})
         RETURNING id`,
        [event.rows[0].id, endpoint.rows[0].id, status, attemptCount],
    );

    return delivery.rows[0].id;
}

describe("reapExpiredDeliveries", () => {
    it("should make an expired delivery pending when attempts remain", async () => {
        const id = await createDelivery({
            status: "in_flight",
            attemptCount: MAX_ATTEMPTS - 1,
            lockedUntil: "NOW() - interval '1 minute'",
        });

        const beforeReap = Date.now();
        const reaped = await reapExpiredDeliveries();

        expect(reaped).toHaveLength(1);
        expect(reaped[0].id).toBe(id);

        const delivery = await pool.query(
            "SELECT status, locked_until, next_attempt_at FROM deliveries WHERE id = $1",
            [id],
        );

        expect(delivery.rows[0].status).toBe("pending");
        expect(delivery.rows[0].locked_until).toBeNull();
        expect(
            new Date(delivery.rows[0].next_attempt_at).getTime(),
        ).toBeGreaterThanOrEqual(beforeReap);

        const attempts = await pool.query(
            "SELECT response_status, error FROM attempts WHERE delivery_id = $1",
            [id],
        );

        expect(attempts.rows).toHaveLength(1);
        expect(attempts.rows[0].response_status).toBeNull();
        expect(attempts.rows[0].error).toBe("lease expired");
    });

    it("should fail an expired delivery that reached max attempts", async () => {
        const id = await createDelivery({
            status: "in_flight",
            attemptCount: MAX_ATTEMPTS,
            lockedUntil: "NOW() - interval '1 minute'",
        });

        const reaped = await reapExpiredDeliveries();

        expect(reaped).toHaveLength(1);
        expect(reaped[0].id).toBe(id);

        const delivery = await pool.query(
            "SELECT status, locked_until FROM deliveries WHERE id = $1",
            [id],
        );

        expect(delivery.rows[0].status).toBe("failed");
        expect(delivery.rows[0].locked_until).toBeNull();

        const attempts = await pool.query(
            "SELECT response_status, error FROM attempts WHERE delivery_id = $1",
            [id],
        );

        expect(attempts.rows).toHaveLength(1);
        expect(attempts.rows[0].response_status).toBeNull();
        expect(attempts.rows[0].error).toBe("lease expired");
    });

    it("should leave an unexpired delivery in_flight", async () => {
        const id = await createDelivery({
            status: "in_flight",
            attemptCount: 0,
            lockedUntil: "NOW() + interval '1 minute'",
        });

        const reaped = await reapExpiredDeliveries();

        expect(reaped).toEqual([]);

        const delivery = await pool.query(
            "SELECT status FROM deliveries WHERE id = $1",
            [id],
        );

        expect(delivery.rows[0].status).toBe("in_flight");

        const attempts = await pool.query(
            "SELECT COUNT(*)::int AS count FROM attempts WHERE delivery_id = $1",
            [id],
        );

        expect(attempts.rows[0].count).toBe(0);
    });

    it("should return an empty array when there are no expired deliveries", async () => {
        const reaped = await reapExpiredDeliveries();

        expect(reaped).toEqual([]);
    });
});
