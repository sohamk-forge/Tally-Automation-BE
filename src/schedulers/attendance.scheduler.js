import {
  attendanceQueue,
  ATTENDANCE_JOB_OPTIONS,
  getAttendanceJobId,
} from "../queues/attendance.queue.js";

export async function startAttendanceScheduler() {

  if (process.env.ENABLE_ATTENDANCE_SYNC !== "true") {
    console.log("[Attendance Scheduler] Disabled");
    return null;
  }

  const companyId = Number(
    process.env.ETIMEOFFICE_COMPANY_ID
  );

  const intervalMs = Number(
    process.env.ETIMEOFFICE_SYNC_INTERVAL_MS ?? 120000
  );

  if (
    !Number.isInteger(companyId) ||
    companyId <= 0 ||
    companyId > 2147483647
  ) {
    throw new Error("Invalid attendance company ID");
  }

  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 60000 ||
    intervalMs > 300000
  ) {
    throw new Error(
      "Attendance sync interval must be between 1 and 5 minutes"
    );
  }

  await attendanceQueue.waitUntilReady();

  // Process one attendance job at a time
  await attendanceQueue.setGlobalConcurrency(1);

  // Create or update the recurring scheduler
  const job = await attendanceQueue.upsertJobScheduler(
    getAttendanceJobId(companyId),
    {
      every: intervalMs,
    },
    {
      name: "attendance-sync",
      data: { companyId },
      opts: ATTENDANCE_JOB_OPTIONS,
    }
  );

  console.log(
    `[Attendance Scheduler] Registered company ${companyId} every ${intervalMs / 1000} seconds`
  );

  return job;
}