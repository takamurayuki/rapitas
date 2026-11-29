'use strict';
/**
 * frontend-watch
 *
 * Public API of dev.js's frontend watchers: the port probe and the process
 * watchdog. dev.js owns the timers and every start or stop of the frontend.
 */
module.exports = {
  ...require('./port-probe.cjs'),
  ...require('./cpu-spin.cjs'),
  ...require('./process-sampler.cjs'),
};
