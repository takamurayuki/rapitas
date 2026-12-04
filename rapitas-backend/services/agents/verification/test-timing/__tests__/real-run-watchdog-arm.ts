/**
 * real-run-watchdog-arm
 *
 * Arms the watchdog as a side effect of being imported, so that a stop during
 * the test file's later imports is also covered (task 1784). Import it first.
 * It must stay free of product imports. The importer disarms it in afterAll;
 * if the file fails to load, that hook never registers and the watcher ends with
 * the test process, or fails it at the cap.
 */
import { armWatchdog } from './real-run-watchdog';

export const realRunWatchdog = armWatchdog();
realRunWatchdog.stage('watchdog armed');
