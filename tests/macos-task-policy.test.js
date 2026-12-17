const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const sleeperSource = `
#include <unistd.h>
int main(void) { for (;;) pause(); }
`;

const callSource = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <mach/mach.h>
#include <mach/task_policy.h>
int main(int argc, char **argv) {
  mach_port_t port = MACH_PORT_NULL;
  if (task_name_for_pid(mach_task_self(), atoi(argv[1]), &port) != KERN_SUCCESS) return 2;
  struct task_category_policy category;
  category.role = TASK_FOREGROUND_APPLICATION;
  kern_return_t categoryResult = task_policy_set(port, TASK_CATEGORY_POLICY, (task_policy_t)&category, TASK_CATEGORY_POLICY_COUNT);
  struct {
    integer_t active, lowpri_cpu, timer_throttle, disk_throttle, cpu_limit, suspend, throughput_qos, suppressed_cpu, background_sockets, reserved[7];
  } suppression;
  memset(&suppression, 0, sizeof(suppression));
  kern_return_t suppressionResult = task_policy_set(port, TASK_SUPPRESSION_POLICY, (task_policy_t)&suppression, (mach_msg_type_number_t)(sizeof(suppression) / sizeof(integer_t)));
  printf("%d %d\\n", categoryResult, suppressionResult);
  return 0;
}
`;

const roleSource = `
#include <stdio.h>
#include <stdlib.h>
#include <mach/mach.h>
#include <mach/task_policy.h>
int main(int argc, char **argv) {
  mach_port_t port = MACH_PORT_NULL;
  if (task_for_pid(mach_task_self(), atoi(argv[1]), &port) != KERN_SUCCESS) return 2;
  struct task_category_policy category;
  category.role = -1;
  mach_msg_type_number_t count = TASK_CATEGORY_POLICY_COUNT;
  boolean_t isDefault = 0;
  if (task_policy_get(port, TASK_CATEGORY_POLICY, (task_policy_t)&category, &count, &isDefault) != KERN_SUCCESS) return 3;
  printf("%d\\n", (int)category.role);
  return 0;
}
`;

function compile(directory, name, source, args) {
  const sourcePath = path.join(directory, `${name}.c`);
  const binaryPath = path.join(directory, name);
  fs.writeFileSync(sourcePath, source);
  execFileSync("cc", [...args, "-o", binaryPath, sourcePath], { stdio: "pipe" });
  return binaryPath;
}

test("macOS task name ports still receive Chromium's process priority", { skip: process.platform !== "darwin" }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-task-policy-"));
  const library = compile(directory, "libYAAM-task-policy.dylib", fs.readFileSync(path.join(__dirname, "../scripts/macos-task-policy.c")), ["-dynamiclib"]);
  const sleeper = compile(directory, "sleeper", sleeperSource, []);
  const caller = compile(directory, "caller", callSource, []);
  const role = compile(directory, "role", roleSource, []);
  const entitlements = path.join(__dirname, "../scripts/macos-dev-entitlements.plist");
  execFileSync("codesign", ["--force", "--sign", "-", "--entitlements", entitlements, sleeper], { stdio: "pipe" });
  const child = spawn(sleeper, [], { stdio: "ignore" });
  // A macOS authorization dialog can block a synchronous native call past
  // Node's test timeout. Bound both probes so the rest of the suite can finish.
  const probeOptions = { encoding: "utf8", timeout: 30000, killSignal: "SIGKILL" };
  try {
    let output = "";
    for (let attempt = 0; attempt < 20 && !output.includes("\n"); attempt += 1) {
      try {
        output = execFileSync(caller, [String(child.pid)], {
          env: { ...process.env, DYLD_INSERT_LIBRARIES: library },
          ...probeOptions,
        });
      } catch (error) {
        if (error.code === "ETIMEDOUT") throw new Error("macOS did not finish the process-priority probe within 30 seconds. Check for a Developer Tools authorization dialog.", { cause: error });
        if (attempt === 19) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    assert.equal(output.trim(), "0 0");
    const applied = execFileSync(role, [String(child.pid)], probeOptions).trim();
    assert.equal(applied, "1");
  } finally {
    child.kill("SIGKILL");
  }
});
