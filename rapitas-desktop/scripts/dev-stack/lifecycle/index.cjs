'use strict';
/**
 * lifecycle
 *
 * Public API of dev.js's process-lifetime work: the backend file watcher and
 * the exit cleanup (task 1656).
 */
module.exports = {
  ...require('./file-watcher.cjs'),
  ...require('./shutdown.cjs'),
};
