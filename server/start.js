
const { spawn } = require("node:child_process");
const path = require("node:path");

const processes = [
  "index.js",
  "worker.js",
  "dispatcher.js",
];

const children = new Set();
let shuttingDown = false;
let exitCode = 0;

function shutdown(code = 0, signal = "SIGTERM") {
  if (shuttingDown) return;

  shuttingDown = true;
  exitCode = code;

  console.log(`Shutting down TaskFlow (${signal})...`);

  for (const child of children) {
    child.kill(signal);
  }

  if (children.size === 0) {
    process.exit(exitCode);
  }

    const gracePeriod = Number(process.env.SHUTDOWN_GRACE_PERIOD_MS) || 30000;

  const forceExit = setTimeout(() => {
    console.error("Graceful shutdown timed out.");

    for (const child of children) {
      child.kill("SIGKILL");
    }

    process.exit(exitCode || 1);
  }, gracePeriod + 10000);

  forceExit.unref();
}

for (const file of processes) {
  const script = path.join(__dirname, "dist", file);

  const child = spawn(process.execPath, [script], {
    stdio: "inherit",
    env: process.env,
  });

  children.add(child);

  child.on("error", (error) => {
    console.error(`Failed to start ${file}:`, error);
    shutdown(1);
  });

  child.on("exit", (code, signal) => {
    children.delete(child);

    if (!shuttingDown) {
      console.error(
        `${file} exited unexpectedly. Code: ${code}, Signal: ${signal}`
      );
      shutdown(code || 1);
    } else if (children.size === 0) {
      process.exit(exitCode);
    }
  });
}

process.on("SIGTERM", () => shutdown(0, "SIGTERM"));
process.on("SIGINT", () => shutdown(0, "SIGINT"));

console.log("TaskFlow processes started.");
