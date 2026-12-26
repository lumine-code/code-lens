const { beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const trackFetch = require("./track-fetch");
const { setImmediate: nextTurn } = require("node:timers/promises");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// These guards also precede activation in the existing package specs.
beforeEach((t) => {
  for (const operation of ["openExternal", "openPath", "showItemInFolder", "openApplication"]) {
    if (!(typeof lumine.shell[operation]?.mock?.callCount === "function"))
      t.mock.method(lumine.shell, operation, async () => {});
  }
  if (!(typeof lumine.application.openWindow?.mock?.callCount === "function"))
    t.mock.method(lumine.application, "openWindow", async () => {});
});

describe("Code Lens editor identity", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let latestFetch, first, second, firstPane, scratch, tempRoot, lease;
  const lens = (title) => ({
    range: [
      [0, 0],
      [0, 4],
    ],
    title,
  });
  const titles = (editor = first) =>
    [...editor.getElement().querySelectorAll(".code-lens a")].map((anchor) => anchor.textContent);

  beforeEach(async (t) => {
    if (lumine.packages.isPackageLoaded("code-lens"))
      await lumine.packages.unloadPackage("code-lens");
    tempRoot = fs.realpathSync.native(os.tmpdir());
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(tempRoot, "code-lens-identity-")));
    for (const name of ["before.txt", "after.txt"])
      fs.writeFileSync(path.join(scratch, name), "symbol\n");
    globalThis.attachToDOM(lumine.workspace.getElement());
    first = await lumine.workspace.open(path.join(scratch, "before.txt"));
    first.getElement().setUpdatedSynchronously(true);
    firstPane = lumine.workspace.paneForItem(first);
    const { mainModule } = await lumine.packages.activatePackage("code-lens");
    latestFetch = trackFetch(t, mainModule.manager, first);
  });

  afterEach(async () => {
    lease?.dispose();
    lease = null;
    if (lumine.packages.isPackageLoaded("code-lens"))
      await lumine.packages.unloadPackage("code-lens");
    first?.destroy();
    second?.destroy();
    second = null;
    await lumine.fileWatchClient.settlePendingTeardown();
    const resolved = fs.realpathSync.native(scratch);
    const relative = path.relative(tempRoot, resolved);
    if (
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      !path.basename(resolved).startsWith("code-lens-identity-")
    )
      throw new Error("Owned fixture cleanup escaped its temporary root");
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function provide(codeLenses) {
    lease = lumine.packages.serviceHub.provide("code-lens.provider", "1.0.0", { codeLenses });
  }

  it("refreshes the inactive split editor that dispatched the command", async () => {
    firstPane.splitRight();
    second = await lumine.workspace.open(path.join(scratch, "after.txt"));
    second.getElement().setUpdatedSynchronously(true);
    firstPane.activate();
    const calls = [];
    provide((editor) => {
      calls.push(editor);
      return [lens(path.basename(editor.getPath()))];
    });
    await latestFetch(second);
    calls.length = 0;

    lumine.commands.dispatch(second.getElement(), "code-lens:refresh");
    await latestFetch(second);

    assert.equal(lumine.workspace.getActiveTextEditor(), first);
    assert.deepEqual(calls, [second]);
    assert.deepEqual(titles(second), ["after.txt"]);
  });

  it("does not refresh an editor for an unrelated workspace target", async () => {
    const calls = [];
    provide((editor) => {
      calls.push(editor);
      return [lens("ordinary")];
    });
    await latestFetch();
    calls.length = 0;
    lumine.commands.dispatch(lumine.workspace.getElement(), "code-lens:refresh");
    await nextTurn();
    assert.deepEqual(calls, []);
    assert.deepEqual(titles(), ["ordinary"]);
  });

  it("refetches path-dependent lenses when the path changes without a text edit", async () => {
    provide((editor) => [lens(path.basename(editor.getPath()))]);
    await latestFetch();
    assert.deepEqual(titles(), ["before.txt"]);
    const oldText = first.getText();
    const oldGrammar = first.getGrammar();

    first.getBuffer().setPath(path.join(scratch, "after.txt"));
    await latestFetch();

    assert.equal(first.getText(), oldText);
    assert.equal(first.getGrammar(), oldGrammar);
    assert.deepEqual(titles(), ["after.txt"]);
  });

  it("rejects a pending response for the old path after the document is renamed", async () => {
    const requests = [];
    provide(
      (editor) =>
        new Promise((resolve) => requests.push({ file: path.basename(editor.getPath()), resolve })),
    );
    const oldFetch = latestFetch();
    const oldRequest = requests.find((request) => request.file === "before.txt");
    first.getBuffer().setPath(path.join(scratch, "after.txt"));
    const currentFetch = latestFetch();
    const currentRequest = requests.findLast((request) => request.file === "after.txt");
    assert.ok(oldRequest);
    assert.ok(currentRequest);
    currentRequest.resolve([lens("after.txt")]);
    await currentFetch;
    oldRequest.resolve([lens("before.txt")]);
    await oldFetch;

    assert.deepEqual(titles(), ["after.txt"]);
  });
});
