const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  currentUserHome,
  findSkillFiles,
  isInsideHome,
  isSkillFileName,
} = require("../src/main/skill-search");

test("currentUserHome reads the OS user then falls back to homedir", () => {
  assert.deepEqual(currentUserHome({
    userInfo: () => ({ username: "ada", homedir: path.join(path.sep, "Users", "ada") }),
    homedir: () => path.join(path.sep, "fallback"),
  }), { username: "ada", home: path.join(path.sep, "Users", "ada") });
  assert.equal(currentUserHome({
    userInfo: () => { throw new Error("no user"); },
    homedir: () => path.join(path.sep, "home", "ada"),
  }).home, path.join(path.sep, "home", "ada"));
});

test("isSkillFileName matches SKILL.md regardless of case", () => {
  assert.equal(isSkillFileName("SKILL.md"), true);
  assert.equal(isSkillFileName("skill.md"), true);
  assert.equal(isSkillFileName("Skill.MD"), true);
  assert.equal(isSkillFileName("SKILLS.md"), false);
  assert.equal(isSkillFileName("note.md"), false);
});

test("isInsideHome rejects paths outside the home folder", () => {
  const home = path.join(path.sep, "Users", "ada");
  assert.equal(isInsideHome(path.join(home, ".config", "SKILL.md"), home), true);
  assert.equal(isInsideHome(path.join(path.sep, "tmp", "SKILL.md"), home), false);
  assert.equal(isInsideHome(home, home), false);
});

test("findSkillFiles walks hidden folders at every level and skips other names", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-skill-search-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, ".hidden", "deep"), { recursive: true });
  await fs.mkdir(path.join(root, "visible", "more"), { recursive: true });
  await fs.writeFile(path.join(root, ".hidden", "deep", "SKILL.md"), "hidden");
  await fs.writeFile(path.join(root, "visible", "more", "SKILL.md"), "visible");
  await fs.writeFile(path.join(root, "visible", "OTHER.md"), "no");
  await fs.writeFile(path.join(root, "SKILL.md"), "root");
  const found = await findSkillFiles(root);
  assert.deepEqual(found, [
    path.join(root, ".hidden", "deep", "SKILL.md"),
    path.join(root, "SKILL.md"),
    path.join(root, "visible", "more", "SKILL.md"),
  ].sort((a, b) => a.localeCompare(b)));
});

test("findSkillFiles does not walk symbolic-link directories", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-skill-link-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const real = path.join(root, "real");
  await fs.mkdir(real);
  await fs.writeFile(path.join(real, "SKILL.md"), "linked");
  try {
    await fs.symlink(real, path.join(root, "alias"), "dir");
  } catch {
    t.skip("symlinks are unavailable");
    return;
  }
  const found = await findSkillFiles(root);
  assert.deepEqual(found, [path.join(real, "SKILL.md")]);
});
