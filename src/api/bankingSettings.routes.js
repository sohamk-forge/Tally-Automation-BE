import express from "express";
import { getNarrationSettings, saveNarrationSettings } from "../services/bankNarration.service.js";

const router = express.Router();

// Mounted behind requireSessionAndCompany, which checks company access.
router.get("/banking-settings", async (req, res) => {
  try {
    const { company_id } = req.query;
    if (!company_id) return res.status(400).json({ status: "error", message: "company_id is required" });
    return res.json({ status: "success", narration: await getNarrationSettings(company_id) });
  } catch (err) {
    console.log("GET BANKING SETTINGS ERROR:", err.message);
    return res.status(500).json({ status: "error", message: "Could not load banking settings." });
  }
});

router.put("/banking-settings", async (req, res) => {
  try {
    const { company_id, narration } = req.body ?? {};
    if (!company_id || !narration) {
      return res.status(400).json({ status: "error", message: "company_id and narration are required" });
    }
    return res.json({ status: "success", narration: await saveNarrationSettings(company_id, narration) });
  } catch (err) {
    console.log("SAVE BANKING SETTINGS ERROR:", err.message);
    return res.status(500).json({ status: "error", message: "Could not save banking settings." });
  }
});

export default router;
