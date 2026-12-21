import { Router } from "express";
import { getChassisNumbersController } from "./chassis.controller.js";

const router = Router();

router.get("/chassis-numbers", (req, res) =>
    getChassisNumbersController(req, res)
);

export default router;
