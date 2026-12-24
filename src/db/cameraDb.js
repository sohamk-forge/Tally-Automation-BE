import "dotenv/config";
import pg from "pg";

const { Pool } = pg;


const cameraPool = new Pool({
    host: process.env.CAMERA_DB_HOST,
    port: Number(process.env.CAMERA_DB_PORT || 5432),
    user: process.env.CAMERA_DB_USER,
    password: process.env.CAMERA_DB_PASSWORD,
    database: process.env.CAMERA_DB_NAME,

    max: 2,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,

    application_name: "tally-camera-integration",

    options: "-c default_transaction_read_only=on -c statement_timeout=5000"
});

cameraPool.on("error", (error) => {
    console.error(
        "[Camera Database]",
        error.message
    );
});

export default cameraPool;