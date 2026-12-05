const express = require("express");
const router = express.Router();
const dashboardCtrl = require("../controllers/dashboard.ctrl");

// GET /api/dashboard?from=YYYY-MM-DD&to=YYYY-MM-DD[&prev_from=&prev_to=]
router.get("/", dashboardCtrl.getDashboard);

module.exports = router;
