const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const trackFetch = require("./track-fetch");
const { setImmediate: nextTurn } = require("node:timers/promises");
const path = require("path");
const { CompositeDisposable, Emitter } = require("lumine");

describe("code-lens provider connection lifetime", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let latestFetch, main, editor, hub, consumer, disposables;
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("function example() {}\n");
    ({ mainModule: main } = await lumine.packages.activatePackage(path.join(__dirname, "../..")));
    latestFetch = trackFetch(t, main.manager, editor);
    hub = new lumine.packages.serviceHub.constructor();
    consumer = hub.consume("code-lens.provider", "^1.0.0", (provider) =>
      main.consumeCodeLens(provider),
    );
    disposables = new CompositeDisposable(consumer);
  });
  afterEach(async () => {
    disposables.dispose();
    await lumine.packages.deactivatePackage("code-lens");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });
  function exampleProvider(t) {
    const emitter = new Emitter();
    disposables.add(emitter);
    let title = "first";
    const callbacks = [];
    const payload = {
      codeLenses: t.mock.fn(async () => [
        {
          title,
          range: [
            [0, 0],
            [0, 1],
          ],
        },
      ]),
      onDidInvalidate(callback) {
        callbacks.push(callback);
        return emitter.on("invalidate", callback);
      },
    };
    return {
      payload,
      callbacks,
      listeners: () => emitter.listenerCountForEventName("invalidate"),
      invalidate(nextTitle) {
        title = nextTitle;
        emitter.emit("invalidate", { editor });
      },
    };
  }
  function provide(payload) {
    const lease = hub.provide("code-lens.provider", "1.0.0", payload);
    disposables.add(lease);
    return lease;
  }
  const titles = () =>
    [...editor.getElement().querySelectorAll(".code-lens a")].map((item) => item.textContent);

  it("shares one rendered provider and invalidation subscription until the final hub edge ends", async (t) => {
    const entry = exampleProvider(t);
    const first = provide(entry.payload),
      second = provide(entry.payload);
    await latestFetch();
    assert.equal(entry.listeners(), 1);
    assert.deepEqual(titles(), ["first"]);
    first.dispose();
    assert.equal(entry.listeners(), 1);
    entry.invalidate("updated");
    await latestFetch();
    assert.deepEqual(titles(), ["updated"]);
    second.dispose();
    await latestFetch();
    assert.equal(entry.listeners(), 0);
    assert.deepEqual(titles(), []);
  });

  it("retires all subscriptions and ignores saved callbacks after package deactivation", async (t) => {
    const entry = exampleProvider(t);
    provide(entry.payload);
    provide(entry.payload);
    await latestFetch();
    const registry = main.manager.registry;
    const invalidate = t.mock.fn();
    disposables.add(registry.onDidInvalidate(invalidate));
    await lumine.packages.deactivatePackage("code-lens");
    assert.equal(entry.listeners(), 0);
    entry.callbacks.forEach((callback) => callback({ editor }));
    assert.equal(invalidate.mock.callCount(), 0);
    assert.deepEqual(titles(), []);
  });

  it("keeps a replacement registration when an old manual lease is disposed", async (t) => {
    const entry = exampleProvider(t);
    const registry = main.manager.registry;
    const oldLease = registry.addProvider(entry.payload);
    disposables.add(oldLease);
    registry.removeProvider(entry.payload);
    provide(entry.payload);
    oldLease.dispose();
    await latestFetch();
    assert.equal(entry.listeners(), 1);
    assert.deepEqual(titles(), ["first"]);
    entry.payload.codeLenses.mock.resetCalls();
    entry.callbacks[0]({ editor });
    await nextTurn();
    assert.equal(entry.payload.codeLenses.mock.callCount(), 0);
  });

  it("keeps a current package generation independent of retained old leases", async (t) => {
    const entry = exampleProvider(t);
    const oldLease = main.consumeCodeLens(entry.payload);
    disposables.add(oldLease);
    await lumine.packages.deactivatePackage("code-lens");
    ({ mainModule: main } = await lumine.packages.activatePackage(path.join(__dirname, "../..")));
    latestFetch = trackFetch(t, main.manager, editor);
    provide(entry.payload);
    oldLease.dispose();
    await latestFetch();
    assert.equal(entry.listeners(), 1);
    assert.deepEqual(titles(), ["first"]);
  });

  it("reads changing grammar scopes and priorities without replacing shared subscriptions", async (t) => {
    const first = exampleProvider(t),
      second = exampleProvider(t);
    let scopes = [],
      priority = 1;
    Object.defineProperties(first.payload, {
      grammarScopes: { get: () => scopes },
      priority: { get: () => priority },
    });
    second.payload.priority = 2;
    provide(first.payload);
    provide(first.payload);
    provide(second.payload);
    second.invalidate("second");
    await latestFetch();
    assert.deepEqual(titles(), ["second"]);
    scopes = [editor.getGrammar().scopeName];
    first.invalidate("first");
    await latestFetch();
    assert.deepEqual(titles(), ["second", "first"]);
    priority = 3;
    first.invalidate("higher");
    await latestFetch();
    assert.deepEqual(titles(), ["higher", "second"]);
    assert.equal(first.listeners(), 1);
    assert.equal(second.listeners(), 1);
  });

  it("releases a subscription returned after its package was deactivated during registration", async (t) => {
    const entry = exampleProvider(t);
    const subscribe = entry.payload.onDidInvalidate;
    let deactivation;
    entry.payload.onDidInvalidate = (callback) => {
      const subscription = subscribe(callback);
      deactivation = lumine.packages.deactivatePackage("code-lens");
      return subscription;
    };
    provide(entry.payload);
    await deactivation;

    assert.equal(entry.listeners(), 0);
    assert.deepEqual(titles(), []);
  });

  it("rolls back a failed invalidation registration and allows a later retry", async (t) => {
    const entry = exampleProvider(t);
    const subscribe = entry.payload.onDidInvalidate;
    entry.payload.onDidInvalidate = () => {
      throw new Error("cannot subscribe");
    };
    assert.throws(
      () => main.consumeCodeLens(entry.payload),
      (error) => error instanceof Error && error.message === "cannot subscribe",
    );
    assert.deepEqual(main.manager.registry.getAllProvidersForEditor(editor), []);
    entry.payload.onDidInvalidate = subscribe;
    provide(entry.payload);
    await latestFetch();
    assert.equal(entry.listeners(), 1);
    assert.deepEqual(titles(), ["first"]);
  });

  it("does not retain a provider when its validation getter deactivates the package", async () => {
    const registry = main.manager.registry;
    const payload = {
      get codeLenses() {
        main.deactivate();
        return () => [];
      },
    };
    disposables.add(main.consumeCodeLens(payload));
    assert.deepEqual(registry.getAllProvidersForEditor(editor), []);
  });
});
