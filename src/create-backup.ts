import { existsSync } from "node:fs";
import { createBackup } from "./backup.js";
import { loadConfig } from "./config.js";
import { StateManager } from "./state.js";

const path = process.env.CONFIG_PATH ?? "config.yaml";
const { data_dir } = loadConfig(path, { mode: "draft" });
const state = new StateManager(data_dir);
state.assertOperational();
console.log("Verified backup:", await createBackup(data_dir, existsSync(path) ? path : undefined));
