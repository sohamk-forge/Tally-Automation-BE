import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";

export async function getChassisNumbers(companyId) {
    const result = await pool.query(`
        SELECT DISTINCT TRIM(chassis_no) AS chassis_no
        FROM ${DB_SCHEMA}.bookings
        WHERE company_id = $1
        AND NULLIF(TRIM(chassis_no), '') IS NOT NULL
        ORDER BY chassis_no
    `, [companyId]);

    return result.rows.map(row => row.chassis_no);
}
