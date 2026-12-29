const pinoHttp = require("pino-http");
const crypto = require("crypto");
const logger = require("../logger");

// A free timetable's share link is the only key to it (only its hash is
// stored), so its token never goes into the log. The path may be the full
// one or the one inside the timetable router.
const SHARE_TOKEN = /^((?:\/api\/timetable)?\/share\/)[^/?#]+/;
const redactUrl = (url) => (typeof url === "string" ? url.replace(SHARE_TOKEN, "$1[token]") : url);

const httpLogger = pinoHttp({
  logger,

  // The alert worker checks /api/health every 30 s; that isn't news.
  autoLogging: { ignore: (req) => req.headers["x-alert-self-check"] === "1" },

  genReqId: (req, res) => {
    const existing = req.headers["x-request-id"];
    const id = existing || crypto.randomUUID();
    res.setHeader("X-Request-Id", id);
    return id;
  },

  serializers: {
    req(req) {
      return {
        method: req.method,
        url: redactUrl(req.url),
        headers: {
          "user-agent": req.headers["user-agent"],
          "content-type": req.headers["content-type"],
          host: req.headers.host,
        },
        remoteAddress: req.remoteAddress,
      };
    },
    res(res) {
      return {
        statusCode: res.statusCode,
      };
    },
  },

  customLogLevel: (req, res, error) => {
    if (res.statusCode >= 500 || error) return "error";
    if (res.statusCode >= 400) return "warn";
    // A bell device asks every 5 seconds, all year: only trouble is news.
    if ((req.originalUrl || req.url) === "/api/bells/device/sync") return "silent";
    return "info";
  },

  customSuccessMessage: (req, res) => {
    return `${req.method} ${redactUrl(req.url)} completed ${res.statusCode}`;
  },

  customErrorMessage: (req, _res, error) => {
    return `${req.method} ${redactUrl(req.url)} errored: ${error.message}`;
  },

  customAttributeKeys: {
    req: "req",
    res: "res",
    err: "err",
    responseTime: "responseTime",
    reqId: "reqId",
  },
});

module.exports = httpLogger;
module.exports.redactUrl = redactUrl;
