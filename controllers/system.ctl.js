const os = require("os");
const fs = require("fs");
const path = require("path");
const db = require("../config/db");

function getLocalLanIp() {
  const interfaces = os.networkInterfaces();
  const virtualKeywords = [
    "vethernet",
    "wsl",
    "vmware",
    "virtualbox",
    "hyper-v",
    "docker",
    "loopback",
  ];
  let fallbackIp = null;

  for (const [name, addrs] of Object.entries(interfaces)) {
    const lowerName = name.toLowerCase();
    const isVirtual = virtualKeywords.some((kw) => lowerName.includes(kw));

    for (const iface of addrs) {
      if (iface.family === "IPv4" && !iface.internal) {
        if (
          !isVirtual &&
          (iface.address.startsWith("192.168.") ||
            iface.address.startsWith("10."))
        ) {
          return iface.address;
        }
        if (!isVirtual && !fallbackIp) {
          fallbackIp = iface.address;
        }
      }
    }
  }
  return fallbackIp || "127.0.0.1";
}

function getDiskInfo() {
  try {
    const rootPath = path.parse(process.cwd()).root || "C:\\";
    const stats = fs.statfsSync(rootPath);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bavail * stats.bsize;
    const usedBytes = totalBytes - freeBytes;
    const toGB = (bytes) => Number((bytes / 1024 ** 3).toFixed(1));

    return {
      drive: rootPath.replace(/\\+$/, ""),
      total_gb: toGB(totalBytes),
      free_gb: toGB(freeBytes),
      used_gb: toGB(usedBytes),
      used_percent:
        totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
    };
  } catch (err) {
    return null;
  }
}

exports.getServerInfo = (req, res) => {
  try {
    const lanIp = getLocalLanIp();
    const port = db.getConfig()?.server?.api_port || 3456;
    const io = req.app.get("io");
    const connectedClients = io ? io.engine.clientsCount : 0;

    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const usedMemBytes = totalMemBytes - freeMemBytes;
    const toGB = (bytes) => Number((bytes / 1024 ** 3).toFixed(1));

    res.json({
      status: "online",
      hostname: os.hostname(),
      lan_ip: lanIp,
      port: port,
      base_url: `http://${lanIp}:${port}`,
      connected_devices: connectedClients,
      uptime_seconds: Math.floor(os.uptime()),
      memory: {
        total_gb: toGB(totalMemBytes),
        used_gb: toGB(usedMemBytes),
        free_gb: toGB(freeMemBytes),
        used_percent: Math.round((usedMemBytes / totalMemBytes) * 100),
      },
      disk: getDiskInfo(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
