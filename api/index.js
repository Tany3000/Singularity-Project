const requestHandler = require("../backend/server.js");

module.exports = (req, res) => {
  const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const rewrittenPath = urlObj.searchParams.get("__path");

  if (rewrittenPath !== null) {
    urlObj.searchParams.delete("__path");
    const qs = urlObj.searchParams.toString();
    req.url = `/api/${rewrittenPath.replace(/^\/+/, "")}${qs ? `?${qs}` : ""}`;
  } else if (urlObj.pathname === "/api/index.js" || urlObj.pathname === "/api/index") {
    req.url = "/api/health";
  }

  return requestHandler(req, res);
};
