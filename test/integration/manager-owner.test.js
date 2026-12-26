const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const trackFetch = require("./track-fetch");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { Disposable } = require("lumine");

describe("Code Lens manager request ownership", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let latestFetch, main, manager, editor, leases;
  const lens = (title, extra = {}) => ({
    range: [
      [0, 0],
      [0, 1],
    ],
    ...(title ? { title } : {}),
    ...extra,
  });
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("owned lens\n");
    main = (await lumine.packages.activatePackage("code-lens")).mainModule;
    manager = main.manager;
    leases = [];
    latestFetch = trackFetch(t, manager, editor);
  });
  afterEach(async () => {
    leases.forEach((lease) => lease.dispose());
    await lumine.packages.deactivatePackage("code-lens");
  });
  function provide(provider) {
    const lease = lumine.packages.serviceHub.provide("code-lens.provider", "1.0.0", provider);
    leases.push(lease);
    return lease;
  }

  it("does not invoke a provider after its documented scope getter retires the manager", async (t) => {
    let armed = false;
    const codeLenses = t.mock.fn(globalThis.mockResult.resolve([]));
    provide({
      get grammarScopes() {
        if (armed) main.deactivate();
        return [editor.getGrammar().scopeName];
      },
      codeLenses,
    });
    await latestFetch();
    codeLenses.mock.resetCalls();
    armed = true;

    manager.fetchEditor(editor);
    await latestFetch();

    assert.equal(codeLenses.mock.callCount(), 0);
  });

  it("does not execute a withdrawn visible source while another refetch remains pending", async (t) => {
    let delayed = false;
    const request = Promise.withResolvers();
    provide({ codeLenses: () => (delayed ? request.promise : []) });
    const execute = t.mock.fn();
    const old = provide({ codeLenses: () => [lens("Old action", { execute })] });
    await latestFetch();
    const entry = manager.states.get(editor).rows.get(0);
    const anchor = entry.item.firstChild;
    delayed = true;

    old.dispose();
    assert.equal(entry.marker.isDestroyed(), true);
    assert.equal(manager.states.get(editor).rows.has(0), false);
    manager.didClick(entry, { target: anchor, preventDefault() {} });
    await nextTurn();

    assert.equal(execute.mock.callCount(), 0);
    request.resolve([]);
    await latestFetch();
  });

  it("does not publish a retired lazy resolve into the still-visible old row", async () => {
    let delayed = false;
    const request = Promise.withResolvers();
    const resolving = Promise.withResolvers();
    const response = Promise.withResolvers();
    provide({
      codeLenses: () => (delayed ? request.promise : []),
    });
    const placeholder = lens(null);
    const old = provide({
      codeLenses: () => [placeholder],
      resolveCodeLens: () => {
        resolving.resolve();
        return response.promise;
      },
    });
    await latestFetch();
    const entry = manager.states.get(editor).rows.get(0);
    manager.resolveVisible(editor, [0, 1]);
    await resolving.promise;
    delayed = true;
    old.dispose();

    response.resolve(lens("Retired resolve"));
    await nextTurn();

    assert.ok(!entry.item.textContent.includes("Retired resolve"));
    request.resolve([]);
    await latestFetch();
  });

  it("does not lose a replacement manager created from old provider cleanup", () => {
    let replacement;
    provide({
      codeLenses: () => [],
      onDidInvalidate: () =>
        new Disposable(() => {
          main.activate();
          replacement = main.manager;
        }),
    });

    main.deactivate();

    assert.equal(main.manager, replacement);
    if (main.manager !== replacement) replacement.dispose();
  });

  it("does not create a block after a returned range getter retires the manager", async () => {
    provide({
      codeLenses: () => [
        {
          get range() {
            main.deactivate();
            return [
              [0, 0],
              [0, 1],
            ];
          },
          title: "Retired range",
        },
      ],
    });
    await latestFetch();

    assert.deepEqual(
      editor
        .getDecorations({ type: "block" })
        .filter((item) => item.getProperties().item?.classList?.contains("code-lens")),
      [],
    );
    assert.equal(manager.states.size, 0);
  });
});
