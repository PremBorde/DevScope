import { Router, type IRouter } from "express";
import healthRouter from "./health";
import analyzeRouter from "./analyze";
import historyRouter from "./history";
import authRouter from "./auth";
import analysesRouter from "./analyses";
import aiRouter from "./ai";
import compareRouter from "./compare";
import reportRouter from "./report";
import debugRouter from "./debug";
import badgeRouter from "./badge";
import roadmapProgressRouter from "./roadmap-progress";
import interviewRouter from "./interview";
import resumeRouter from "./resume";
import { aiLimiter } from "../middleware/rate-limit";

const router: IRouter = Router();

const isProd = process.env.NODE_ENV === "production";
const debugScoreEnabled = process.env.ENABLE_DEBUG_SCORE === "true";

router.use(healthRouter);
router.use("/auth", authRouter);
router.use("/analyze", analyzeRouter);
router.use("/compare", compareRouter);
router.use("/report", reportRouter);
router.use("/history", historyRouter);
router.use("/analyses", analysesRouter);
router.use("/ai", roadmapProgressRouter);
router.use("/ai", aiLimiter, aiRouter);
router.use("/ai", aiLimiter, interviewRouter);
router.use("/ai", aiLimiter, resumeRouter);
router.use("/badge", badgeRouter);
if (!isProd || debugScoreEnabled) {
  router.use("/debug-score", debugRouter);
}
router.use("/stats", async (req, res) => {
  res.redirect(307, "/api/history/stats/platform");
});

export default router;
