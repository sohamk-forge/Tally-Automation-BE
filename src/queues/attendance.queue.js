import { Queue } from "bullmq";

import {
    redisConnection
} from "../config/redis.js";

export const ATTENDANCE_QUEUE_NAME =
    "attendance-sync";

export const ATTENDANCE_JOB_OPTIONS = {

    attempts: 3,

    backoff: {
        type: "exponential",
        delay: 5000
    },

    removeOnComplete: 100,

    removeOnFail: 100
};

export function getAttendanceJobId(companyId) {

    return `attendance-sync-${companyId}`;
}

export const attendanceQueue = new Queue(

    ATTENDANCE_QUEUE_NAME,

    {
        connection: redisConnection,

        defaultJobOptions:
            ATTENDANCE_JOB_OPTIONS
    }
);

export default attendanceQueue;