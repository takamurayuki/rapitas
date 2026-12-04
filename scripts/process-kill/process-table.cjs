/**
 * process-table
 *
 * Public entry point of the process table: reading it (table/read.cjs) and
 * executing handle-verified kills (table/kill.cjs). Holds no logic of its own.
 */
'use strict';

const read = require('./table/read.cjs');
const kill = require('./table/kill.cjs');

module.exports = {
  bindChildProcess: read.bindChildProcess,
  TICKS_AT_UNIX_EPOCH: read.TICKS_AT_UNIX_EPOCH,
  msToTicks: read.msToTicks,
  ticksToMs: read.ticksToMs,
  parseWindowsTable: read.parseWindowsTable,
  parsePosixTable: read.parsePosixTable,
  readTableSync: read.readTableSync,
  readTable: read.readTable,
  executeKillsSync: kill.executeKillsSync,
  executeKills: kill.executeKills,
  killCommand: kill.killCommand,
  windowsKillScript: kill.windowsKillScript,
};
