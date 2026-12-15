import "dotenv/config";

import {
    attendanceQueue
} from "../src/queues/attendance.queue.js";

import {
    redisConnection
} from "../src/config/redis.js";

async function main() {

    try {

        await attendanceQueue.waitUntilReady();

        const serverInfo = await redisConnection.info("server");

console.log(
  serverInfo.match(/redis_version:([^\r\n]+)/)?.[0]
);

console.log("Redis port:", redisConnection.options.port);

        const redisStatus =
            await redisConnection.ping();

        const jobCounts =
            await attendanceQueue.getJobCounts();

        console.log(
            JSON.stringify({
                success: true,
                queue_name: attendanceQueue.name,
                redis_status: redisStatus,
                job_counts: jobCounts
            }, null, 4)
        );

    } catch (error) {

        console.error(
            "Attendance queue test failed:",
            error.message
        );

        process.exitCode = 1;

    } finally {

        await attendanceQueue.close();
        await redisConnection.quit();
    }
}

main();