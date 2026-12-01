const express = require("express");
const router = express.Router();
const systemCtl = require("../controllers/system.ctl");

router.get("/info", systemCtl.getServerInfo);

module.exports = router;
