// controllers/bellsDevice.controller.js
//
// What a bell device may ask (/api/bells/device). Answers may gain fields
// but never lose or change one: a bell screen can run the same JavaScript
// for months.

const devices = require('../services/bells/devices');
const { fail } = require('./bells.controller');

const route = (fn) => async (req, res) => {
  try {
    return res.status(200).json({ status: 'success', data: (await fn(req)) ?? null });
  } catch (error) {
    return fail(res, error);
  }
};

const pair = route((req) => devices.pair(req.body || {}));
const sync = route((req) => devices.sync(req.bellDevice, req.body || {}));
const unpair = route((req) => devices.deleteDevice(req.bellDevice.school, req.bellDevice.device_id));

module.exports = { pair, sync, unpair };
