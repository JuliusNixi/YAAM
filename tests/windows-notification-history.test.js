const test = require("node:test");
const assert = require("node:assert/strict");
const { clearWindowsChatNotifications } = require("../src/main/windows-notification-history");

test("Windows history removal uses scoped WinRT history and encoded data without invoking a shell", async () => {
  const scope = { appId: "C:\\YAAM's app\\electron.exe", conversationId: "chat-a", project: 'p1;$(exit)', groupId: "0123456789abcdef" };
  const result = await clearWindowsChatNotifications(scope, (command, args, options, done) => {
    assert.equal(command, "powershell.exe");
    assert.ok(args.includes("-NoProfile"));
    assert.equal(options.shell, undefined);
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
    const data = /FromBase64String\('([^']+)'\)/.exec(script)[1];
    assert.deepEqual(JSON.parse(Buffer.from(data, "base64").toString("utf8")), scope);
    assert.ok(!script.includes(scope.appId));
    assert.match(script, /GetHistory/);
    assert.match(script, /\$fields\['chat'\] -ceq \$scope.conversationId/);
    assert.match(script, /\$fields\['project'\] -ceq \$scope.project/);
    assert.match(script, /\$history.Remove\(\$toast.Tag, \$toast.Group, \[string\]\$scope.appId\)/);
    assert.doesNotMatch(script, /\.Clear\(/);
    done(null);
  });
  assert.equal(result.ok, true);
  assert.equal((await clearWindowsChatNotifications(scope, (_command, _args, _options, done) => done(Error("missing")))).ok, false);
});
