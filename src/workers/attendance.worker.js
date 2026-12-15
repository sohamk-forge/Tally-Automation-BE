import { Worker } from "bullmq";
import IORedis from "ioredis";

import { ATTENDANCE_QUEUE_NAME } from "../queues/attendance.queue.js";

import { importEmployees } from "../services/employeeImport.service.js";
import { syncAttendance } from "../services/attendanceSync.service.js";
import { syncDailyAttendance } from "../services/dailyAttendance.service.js";
import { getAttendanceFreshness } from "../services/attendanceFreshness.service.js";

// Get current date in Indian timezone
function getCurrentAttendanceDate() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date());
}

// Process attendance synchronization job
export async function processAttendanceJob(job, pool) {
  const companyId = Number(job.data.companyId);

  const configuredCompanyId = Number(
    process.env.ETIMEOFFICE_COMPANY_ID
  );

  if (
    !Number.isInteger(companyId) ||
    companyId <= 0 ||
    companyId !== configuredCompanyId
  ) {
    throw new Error("Invalid attendance company ID");
  }

  const date = getCurrentAttendanceDate();

  console.log(
    `[Attendance Worker] Processing job ${job.id}`
  );

  console.log(
    `[Attendance Worker] Company: ${companyId}, Date: ${date}`
  );

  try {
    // 1. Import employees
    const employeeImport = await importEmployees({
      pool,
      companyId,
      date,
      dryRun: false,
    });

    await job.updateProgress(25);

    // 2. Synchronize raw biometric punches
    const punchSync = await syncAttendance({
      pool,
      companyId,
      initialLastRecord:
        process.env.ETIMEOFFICE_INITIAL_LAST_RECORD,
    });

    await job.updateProgress(50);

    // 3. Synchronize daily attendance
    const dailySync = await syncDailyAttendance({
      pool,
      companyId,
      date,
    });

    await job.updateProgress(75);

    // 4. Validate attendance freshness
    const freshness = await getAttendanceFreshness({
      pool,
      companyId,
    });

    if (!freshness.is_fresh) {
      throw new Error(
        `Attendance data is not fresh: ${freshness.reason}`
      );
    }

    await job.updateProgress(100);

    return {
      success: true,
      company_id: companyId,
      attendance_date: date,
      employee_import: employeeImport,
      punch_sync: punchSync,
      daily_sync: dailySync,
      freshness,
    };
  } catch (error) {
    console.error(
      `[Attendance Worker] Job ${job.id} failed:`,
      error.message
    );

    throw error;
  }
}

// Start attendance worker
export function startAttendanceWorker({ pool }) {
  if (process.env.ENABLE_ATTENDANCE_SYNC !== "true") {
    console.log("[Attendance Worker] Disabled");
    return null;
  }

  if (!pool || typeof pool.connect !== "function") {
    throw new Error("Invalid database connection pool");
  }

  const redisOptions = {
    maxRetriesPerRequest: null,
  };

  const connection = process.env.REDIS_URL
    ? new IORedis(process.env.REDIS_URL, redisOptions)
    : new IORedis({
        host: process.env.REDIS_HOST || "127.0.0.1",
        port: Number(process.env.REDIS_PORT || 6379),
        password: process.env.REDIS_PASSWORD || undefined,
        ...redisOptions,
      });

  const worker = new Worker(
    ATTENDANCE_QUEUE_NAME,
    (job) => processAttendanceJob(job, pool),
    {
      connection,
      concurrency: 1,
    }
  );

  worker.on("completed", (job) => {
    console.log(
      `[Attendance Worker] Job ${job.id} completed`
    );
  });

  worker.on("failed", (job, error) => {
    console.error(
      `[Attendance Worker] Job ${job?.id} failed:`,
      error.message
    );
  });

  worker.on("error", (error) => {
    console.error(
      "[Attendance Worker] Error:",
      error.message
    );
  });

  console.log("[Attendance Worker] Started");

  return {
    worker,
    connection,
  };
}