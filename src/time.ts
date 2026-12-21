/**
 * Timers and the monotonic clock, taken once when the module loads. With the fake timers of Jest or Vitest, which
 * replace them later, a retry or a timeout of ours would never end.
 */
import { performance } from "node:perf_hooks";
import * as timers from "node:timers";

export const { setTimeout: setTimer, clearTimeout: clearTimer } = timers;
/** Milliseconds; only differences mean something. */
export const now = performance.now.bind(performance);
