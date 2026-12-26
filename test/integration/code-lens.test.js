const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const os = require("os");
const path = require("path");
const { CompositeDisposable, Emitter } = require("lumine");

const packageRoot = path.join(__dirname, "../..");

// Flushes pending microtasks so the fetch/resolve chains settle without
// advancing the fake clock.
async function microtasks(count = 40) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

const lensAt = (row, title, extra = {}) => ({
  range: [
    [row, 0],
    [row, 1],
  ],
  ...(title == null ? {} : { title }),
  ...extra,
});

describe("code-lens", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule, manager, editor, disposables;

  beforeEach(async () => {
    const workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    globalThis.attachToDOM(workspaceElement);
    disposables = new CompositeDisposable();
    lumine.notifications.clear();

    editor = await lumine.workspace.open(path.join(os.tmpdir(), "code-lens-example.js"));
    editor.setText("function one() {}\nfunction two() {}\nfunction three() {}\n");

    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    manager = mainModule.manager;
    lumine.config.set("code-lens.enabled", true);
    await microtasks();
  });

  afterEach(async (t) => {
    try {
      disposables.dispose();
    } finally {
      t.mock.timers.reset();
      try {
        await lumine.packages.deactivatePackage("code-lens");
      } finally {
        for (const open of lumine.workspace.getTextEditors()) open.destroy();
      }
    }
  });

  // A provider following the code-lens.provider contract: `grammarScopes` is a
  // getter, `codeLenses` answers for the whole buffer, and `resolveCodeLens`
  // only exists when the provider can complete a placeholder.
  function addProvider({ codeLenses, resolveCodeLens, priority } = {}) {
    const emitter = new Emitter();
    const provider = {
      get grammarScopes() {
        return [editor.getGrammar().scopeName];
      },
      priority,
      codeLenses,
      onDidInvalidate: (fn) => emitter.on("invalidate", fn),
      invalidate: (event) => emitter.emit("invalidate", event),
    };
    if (resolveCodeLens) provider.resolveCodeLens = resolveCodeLens;
    disposables.add(mainModule.consumeCodeLens(provider));
    return provider;
  }

  const rowItems = () => editor.getElement().querySelectorAll(".code-lens");
  const textsByRow = () =>
    [...rowItems()].map((item) => [...item.children].map((a) => a.textContent));

  it("clears lenses and suspends providers for None until a grammar is selected", async (t) => {
    const grammar = editor.getGrammar();
    const codeLenses = t.mock.fn(globalThis.mockResult.value([lensAt(0, "reference")]));
    addProvider({ codeLenses });
    await microtasks();
    assert.equal(rowItems().length, 1);
    const calls = codeLenses.mock.callCount();
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(lumine.commands.canDispatch(editor.getElement(), "code-lens:refresh"), false);
    await microtasks();
    manager.fetchEditor(editor);
    await microtasks();
    assert.equal(rowItems().length, 0);
    assert.equal(codeLenses.mock.callCount(), calls);
    editor.setGrammar(grammar);
    await microtasks();
    assert.ok(codeLenses.mock.callCount() > calls);
    assert.equal(rowItems().length, 1);
  });

  it("retires an older edit debounce before resuming the same grammar", async (t) => {
    const grammar = editor.getGrammar();
    const codeLenses = t.mock.fn(globalThis.mockResult.value([lensAt(0, "reference")]));
    addProvider({ codeLenses });
    await microtasks();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    manager.scheduleFetch(manager.states.get(editor));
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    await microtasks();
    const resumed = codeLenses.mock.callCount();
    t.mock.timers.tick(1001);
    await microtasks();
    assert.equal(codeLenses.mock.callCount(), resumed);
    assert.equal(rowItems().length, 1);
  });

  it("renders lenses as block decorations grouped per row", async () => {
    addProvider({
      codeLenses: async () => [
        lensAt(0, "3 references", { execute() {} }),
        lensAt(0, "run test", { execute() {} }),
        lensAt(2, "1 reference", { execute() {} }),
      ],
    });
    await microtasks();

    assert.equal(rowItems().length, 2);
    assert.ok(
      ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(textsByRow(), [
        "3 references",
        "run test",
      ]),
    );
    assert.ok(
      ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(textsByRow(), [
        "1 reference",
      ]),
    );

    const state = manager.states.get(editor);
    assert.deepEqual([...state.rows.keys()].sort(), [0, 2]);
    assert.equal(state.rows.get(0).decoration.getProperties().type, "block");
    assert.equal(state.rows.get(0).decoration.getProperties().position, "before");
  });

  it("stacks the lenses of several providers on one row, highest priority first", async () => {
    addProvider({ priority: 1, codeLenses: async () => [lensAt(0, "from low")] });
    addProvider({ priority: 5, codeLenses: async () => [lensAt(0, "from high")] });
    await microtasks();

    assert.deepEqual(textsByRow(), [["from high", "from low"]]);
  });

  it("shows a placeholder for an unresolved lens and resolves it on viewport entry", async (t) => {
    const row = 180;
    const stopped = Promise.withResolvers();
    disposables.add(editor.onDidStopChanging(stopped.resolve));
    editor.setText("const value = 1;\n".repeat(220));
    editor.setScrollTopRow(0);
    await waitForFrames(
      () =>
        manager.tracker.visibleRangeForEditor(editor) && editor.getFirstVisibleScreenRow() === 0,
      { description: "the editor's initial viewport" },
    );
    // Let the edit's own stopped-changing event settle before testing the scroll timer.
    await stopped.promise;

    assert.ok(manager.tracker.visibleRangeForEditor(editor)[1] < row);

    const resolveCodeLens = t.mock.fn(async (lens) => ({
      ...lens,
      title: "Resolved",
      execute() {},
    }));
    addProvider({ codeLenses: async () => [lensAt(row, null, { data: 7 })], resolveCodeLens });
    await microtasks();

    const entry = manager.states.get(editor).rows.get(row);
    assert.equal(entry.item.children[0].textContent, "…");
    assert.equal(resolveCodeLens.mock.callCount(), 0);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    editor.setScrollTopRow(row - 2);
    await waitForFrames(
      () => {
        const [first, last] = editor.getVisibleRowRange();
        return first <= row && row <= last;
      },
      { description: "the lens row to be visible" },
    );
    assert.equal(resolveCodeLens.mock.callCount(), 0);
    t.mock.timers.tick(151);
    await microtasks();
    assert.equal(resolveCodeLens.mock.callCount(), 1);
    const [resolvedLens, resolvedEditor] = resolveCodeLens.mock.calls[0].arguments;
    assert.equal(resolvedLens?.data, 7);
    assert.equal(resolvedEditor, editor);
    assert.equal(entry.item.children[0].textContent, "Resolved");

    editor.setScrollTopRow(row - 3);
    t.mock.timers.tick(151);
    await microtasks();
    assert.equal(resolveCodeLens.mock.callCount(), 1);
  });

  it("drops a titleless lens from a provider that cannot resolve it", async () => {
    addProvider({ codeLenses: async () => [lensAt(0, null), lensAt(1, "kept")] });
    await microtasks();

    assert.deepEqual(textsByRow(), [["kept"]]);
  });

  it("refreshes in place on invalidation, keeping the marker and item of a surviving row", async () => {
    let lenses = [lensAt(0, "2 references"), lensAt(2, "old row")];
    const provider = addProvider({ codeLenses: async () => lenses });
    await microtasks();

    const state = manager.states.get(editor);
    const survivor = state.rows.get(0);
    const removed = state.rows.get(2);

    lenses = [lensAt(0, "3 references"), lensAt(1, "new row")];
    provider.invalidate({ editor });
    await microtasks();

    assert.equal(state.rows.get(0), survivor);
    assert.equal(state.rows.get(0).marker.isDestroyed(), false);
    assert.equal(state.rows.get(0).decoration, survivor.decoration);
    assert.equal(state.rows.get(0).item.children[0].textContent, "3 references");
    assert.equal(removed.marker.isDestroyed(), true);
    assert.deepEqual([...state.rows.keys()].sort(), [0, 1]);
  });

  it("runs the lens on click, and does nothing for a lens with nothing to run", async (t) => {
    const execute = t.mock.fn();
    addProvider({
      codeLenses: async () => [lensAt(0, "run test", { execute }), lensAt(1, "a label")],
    });
    await microtasks();

    const click = (node) =>
      node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    click(editor.getElement().querySelector(".code-lens a"));
    await microtasks();
    assert.equal(execute.mock.callCount(), 1);

    const label = manager.states.get(editor).rows.get(1).item.children[0];
    assert.equal(label.classList.contains("code-lens-inert"), true);
    click(label);
    await microtasks();
    assert.equal(execute.mock.callCount(), 1);
  });

  it("reports a failing lens command in one dismissable error notification", async () => {
    addProvider({
      codeLenses: async () => [
        lensAt(0, "boom", {
          execute() {
            throw new Error("no can do");
          },
        }),
      ],
    });
    await microtasks();

    editor
      .getElement()
      .querySelector(".code-lens a")
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await microtasks();

    const notifications = lumine.notifications.getNotifications();
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].getType(), "error");
    assert.equal(notifications[0].isDismissable(), true);
    assert.equal(notifications[0].getOptions().detail, "no can do");
  });

  it("asks no provider and renders nothing while the setting is off", async (t) => {
    lumine.config.set("code-lens.enabled", false);
    const codeLenses = t.mock.fn(globalThis.mockResult.resolve([lensAt(0, "hidden")]));
    addProvider({ codeLenses });
    await microtasks();

    assert.equal(codeLenses.mock.callCount(), 0);
    assert.equal(manager.states.get(editor).rows.size, 0);

    // Turning it back on fetches without waiting for an edit.
    lumine.config.set("code-lens.enabled", true);
    await microtasks();
    assert.ok(codeLenses.mock.callCount() > 0);
    assert.deepEqual(textsByRow(), [["hidden"]]);
  });

  it("reacts immediately when a scoped-only override changes", async () => {
    addProvider({ codeLenses: async () => [lensAt(0, "visible")] });
    await microtasks();
    assert.deepEqual(textsByRow(), [["visible"]]);

    const rootScope = editor.getRootScopeDescriptor().getScopesArray()[0];
    lumine.config.set("code-lens.enabled", false, { scopeSelector: `.${rootScope}` });
    await microtasks();
    assert.equal(manager.states.get(editor).rows.size, 0);
  });

  it("keeps the other providers rendering when one throws", async () => {
    addProvider({
      priority: 5,
      codeLenses: async () => {
        throw new Error("provider is broken");
      },
    });
    addProvider({ priority: 1, codeLenses: async () => [lensAt(0, "still here")] });
    await microtasks();

    assert.deepEqual(textsByRow(), [["still here"]]);
  });

  it("drops everything a provider rendered once it is disposed", async () => {
    const subscription = mainModule.consumeCodeLens({
      codeLenses: async () => [lensAt(0, "temporary")],
    });
    await microtasks();
    assert.equal(rowItems().length, 1);

    subscription.dispose();
    await microtasks();
    assert.equal(rowItems().length, 0);
  });
});
