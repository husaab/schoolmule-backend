// middleware/requireBellDevice.js
//
// A bell device's own sign-in (services/bells/devices.js): its token finds
// its row, and the row says which school. It is never a user, so nothing
// past /api/bells/device accepts it. 401 BELL_DEVICE_REVOKED is the one
// answer that makes a device forget its token, so only a token that belongs
// to no device gets it; a database error is a 500 and the bells keep ringing.

const devices = require('../services/bells/devices');

module.exports = async function requireBellDevice(req, res, next) {
  try {
    const [scheme, token] = String(req.headers.authorization || '').split(' ');
    const device = scheme === 'Bearer' ? await devices.findByToken(token) : null;
    if (!device) {
      return res.status(401).json({ status: 'failed', code: 'BELL_DEVICE_REVOKED', message: 'This device was removed in School Bells.' });
    }
    req.bellDevice = device;
    return next();
  } catch (err) {
    return next(err);
  }
};
