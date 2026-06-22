import pino from "pino";
import { loadConfig } from "../config/index.js";

const cfg = (() => {
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
})();

export const logger = pino(
  cfg?.logPretty
    ? {
        level: "debug",
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "HH:MM:ss.l", ignore: "pid,hostname" },
        },
      }
    : { level: "debug" },
);

export type Logger = typeof logger;
