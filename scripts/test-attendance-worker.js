import "dotenv/config";
import pg from "pg";
import { QueueEvents } from "bullmq";

import {
  attendanceQueue,
  ATTENDANCE_QUEUE_NAME,
} from "../src/queues/attendance.queue.js";

import {
  redisConnection,
} from "../src/config/redis.js";

import {
  startAttendanceWorker,
} from "../src/workers/attendance.worker.js";

const { Pool } = pg;

const databaseUrl =
  process.env.ATTENDANCE_IMPORT_DATABASE_URL;

if (!databaseUrl) {
  throw new Error(
    "ATTENDANCE_IMPORT_DATABASE_URL is required"
  );
}

if (
  new URL(databaseUrl).pathname !== "/tally_dashboard"
) {
  throw new Error("Unexpected database");
}

const pool = new Pool({
  connectionString: databaseUrl,
});

let workerInstance;
let queueEvents;

try {
  const companyId = Number(
    process.env.ETIMEOFFICE_COMPANY_ID
  );

  if (companyId !== 4) {
    throw new Error("Unexpected company ID");
  }

  // Verify Redis connection
  await attendanceQueue.waitUntilReady();

  const serverInfo =
    await redisConnection.info("server");

  console.log(
    serverInfo.match(/redis_version:([^\r\n]+)/)?.[0]
  );

  if (
    !serverInfo.includes("redis_version:7.") ||
    Number(redisConnection.options.port) !== 6380
  ) {
    throw new Error("Expected Redis 7 on port 6380");
  }

  // Verify database connection
  const dbResult = await pool.query(
    "SELECT current_database() AS database"
  );

  console.log("Database:", dbResult.rows[0].database);

  // Enable worker only for this test process
  process.env.ENABLE_ATTENDANCE_SYNC = "true";

  workerInstance = startAttendanceWorker({ pool });

  await workerInstance.worker.waitUntilReady();

  const workerInfo =
    await workerInstance.connection.info("server");

  const getRunId = (info) =>
    info.match(/run_id:([^\r\n]+)/)?.[1];

  if (
    !getRunId(serverInfo) ||
    getRunId(serverInfo) !== getRunId(workerInfo) ||
    redisConnection.options.db !==
      workerInstance.connection.options.db
  ) {
    throw new Error("Worker and queue Redis mismatch");
  }

  // Listen for job completion
  queueEvents = new QueueEvents(
    ATTENDANCE_QUEUE_NAME,
    {
      connection: redisConnection.duplicate({
        maxRetriesPerRequest: null,
      }).options,
    }
  );

  await queueEvents.waitUntilReady();

  // Create a manual attendance job
  const job = await attendanceQueue.add(
    "attendance-sync",
    { companyId },
    {
      jobId: `attendance-test-${Date.now()}`,
      attempts: 1,
    }
  );

  console.log("Job created:", job.id);

  const result = await job.waitUntilFinished(
    queueEvents,
    180000
  );

  console.log(
    JSON.stringify(
      {
        success: true,
        job_id: job.id,
        job_status: await job.getState(),
        result,
      },
      null,
      2
    )
  );
} catch (error) {
  console.error("Worker test failed:", error.message);
  process.exitCode = 1;
} finally {
  if (workerInstance) {
    await workerInstance.worker.close();
    await workerInstance.connection.quit();
  }

  if (queueEvents) {
    await queueEvents.close();
  }

  await attendanceQueue.close();
  await redisConnection.quit();
  await pool.end();
}