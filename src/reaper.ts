import { MAX_ATTEMPTS } from "./config/index.js";
import { pool } from "./db/pool.js";
export async function reapExpiredDeliveries(){
    //SQL query for updating in_filght crashed delivereis to pending or failed. we need to select the id again in the lower partsof the query to use ORDER LIMIT etc.
    const client = await pool.connect();
    try{
        await client.query("BEGIN");
        const response = await client.query(`
                UPDATE deliveries 
                SET status = CASE
                    WHEN attempt_count < $1 THEN 'pending'
                    ELSE 'failed'
                    END,
                    locked_until = NULL,
                    next_attempt_at = NOW(),
                    last_error = 'lease expired (worker presumed dead)'
                WHERE id in ( 
                SELECT id FROM deliveries
                WHERE status = 'in_flight' 
                    AND locked_until < NOW() 
                    ORDER BY locked_until 
                    LIMIT 100 
                    FOR UPDATE SKIP LOCKED)
                    RETURNING id, status
            `, [MAX_ATTEMPTS]
        )

            const deliveries = response.rows;
            for(const delivery of deliveries){
                await client.query(`
                        INSERT INTO attempts (response_status, error, delivery_id) VALUES (NULL, 'lease expired', $1)`, [delivery.id])
            }
            await client.query("COMMIT");
            return deliveries;
    }
    catch(err){
        await client.query("ROLLBACK");
        throw err;
    }
    finally{
        await client.release();
    }

}