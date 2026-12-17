const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");
const { settingsPaths } = require("../src/shared/general-settings");

const testApp = launch({ files: { "example.txt": "project source" } });
const { app, home, project, native, page, until } = testApp;
const settings = settingsPaths(home);
const exit = app.exit.bind(app);
function fail(error) {
  console.error(error);
  exit(1);
}
setTimeout(() => fail(new Error("Reset did not close YAAM")), 45000).unref();

async function run() {
  const win = await testApp.start();
  await page(`document.getElementById("nav-close-project").click()`);
  await until(() => !win.webContents.isLoading() && win.webContents.getURL().endsWith("index.html"), "home page");
  await Promise.all([
    new Promise(resolve => win.webContents.once("did-finish-load", resolve)),
    page(`document.querySelector('a[href="settings.html"]').click()`),
  ]);
  await page(`document.querySelector('[data-section="advanced"]').click()`);
  const clickReset = () => page(`document.getElementById("reset-settings").click()`);
  const description = await page(`document.getElementById("reset-settings").previousElementSibling.lastElementChild.textContent.trim()`);
  assert.equal(description, "Delete all YAAM settings (not the project data) and close the app");
  assert.equal(settingsPaths().dir, settings.dir);
  const saved = fs.readFileSync(settings.file, "utf8");
  assert.equal(JSON.parse(saved).recentProjects[0].path, project);
  const protectedFiles = new Map([
    ["codebase/example.txt", "project source"],
    ["YAAM-data/workflow/workflow.json", fs.readFileSync(path.join(project, "YAAM-data/workflow/workflow.json"), "utf8")],
    ["YAAM-data/chats/example/example.json", '{"id":"example"}'],
    ["YAAM-data/chats/example/output/result.txt", "saved result"],
    ["kb/reference.txt", "saved reference"],
  ]);
  for (const [name, contents] of protectedFiles) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  fs.symlinkSync(project, path.join(settings.dir, "project-link"), "junction");

  native.dialogResponses.push("No");
  await clickReset();
  await until(() => native.dialogs.some(item => item.message === "Reset all YAAM settings?"), "confirmation");
  assert.equal(fs.readFileSync(settings.file, "utf8"), saved);

  const nestedProject = path.join(settings.dir, "nested");
  fs.mkdirSync(path.join(nestedProject, "YAAM-data"), { recursive: true });
  native.dialogResponses.push("Yes");
  await clickReset();
  await until(() => native.dialogs.some(item => item.type === "error" && item.detail.includes(nestedProject)), "nested project warning");
  assert.ok(fs.existsSync(path.join(nestedProject, "YAAM-data")));
  assert.equal(fs.readFileSync(settings.file, "utf8"), saved);
  fs.renameSync(nestedProject, path.join(testApp.scratch, "relocated-project"));

  app.exit = code => {
    try {
      assert.equal(code, 0);
      assert.equal(fs.existsSync(settings.dir), false);
      for (const [name, contents] of protectedFiles) {
        assert.equal(fs.readFileSync(path.join(project, name), "utf8"), contents);
      }
      console.log("PASS: cancel, nested project protection, settings deletion, project contents and application exit");
      testApp.cleanup();
      exit(0);
    } catch (error) { fail(error); }
  };
  native.dialogResponses.push("Yes");
  await clickReset();
}

run().catch(fail);
