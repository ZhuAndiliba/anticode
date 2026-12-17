import assert from "node:assert/strict";
import test from "node:test";
import { createEffect, createRoot, createSignal } from "solid-js";
import { createStore, unwrap } from "solid-js/store";
import { createQueueDispatcher } from "./queueDispatch.ts";

function setup(items = [], canDispatch) {
  const [queues, setQueues] = createStore({ chat: items });
  const dispatch = createQueueDispatcher((key) => queues[key], (key, update) => setQueues(key, update), canDispatch);
  return { queues, setQueues, dispatch };
}

test("an empty queue does not send", async () => {
  const { queues, dispatch } = setup();
  let calls = 0;
  await dispatch("chat", async () => {
    calls++;
    return true;
  });
  assert.equal(calls, 0);
  assert.deepEqual(unwrap(queues.chat), []);
});

test("success removes only the head and permits the next dispatch", async () => {
  const first = { id: "first", text: "first" };
  const second = { id: "second", text: "second" };
  const { queues, dispatch } = setup([first, second]);

  const sent = [];
  const send = async (item) => {
    sent.push(unwrap(item));
    return true;
  };
  await dispatch("chat", send);
  assert.deepEqual(unwrap(queues.chat), [second]);
  await dispatch("chat", send);
  assert.deepEqual(unwrap(queues.chat), []);
  assert.deepEqual(sent, [first, second]);
});

test("an editing queue head is not sent or skipped; only the saved version is sent after release", async () => {
  const first = { id: "first", text: "original" };
  const second = { id: "second", text: "second" };
  const [lock, setLock] = createSignal("first");
  const { queues, setQueues, dispatch } = setup([first, second], (_key, item) => lock() !== item.id);
  const sent = [];
  const send = async (item) => {
    sent.push(unwrap(item));
    return true;
  };
  await Promise.all([dispatch("chat", send), dispatch("chat", send)]);
  assert.deepEqual(sent, []);
  assert.deepEqual(unwrap(queues.chat), [first, second]);

  const updated = { ...first, text: "new\ntext" };
  setQueues("chat", [updated, second]);
  await dispatch("chat", send);
  assert.deepEqual(sent, []);
  setLock(undefined);
  await Promise.all([dispatch("chat", send), dispatch("chat", send)]);
  assert.deepEqual(sent, [updated]);
  assert.deepEqual(unwrap(queues.chat), [second]);
});

for (const failure of ["false", "reject"]) {
  test(`dispatch returning ${failure} retains the text and images without resending`, async () => {
    const first = {
      id: "first",
      text: "with attached image",
      images: [{ id: "image", name: "attachment.png", mimeType: "image/png", base64: "AA==" }],
    };
    const second = { id: "second", text: "second" };
    const { queues, setQueues, dispatch } = setup([first]);
    const { promise, resolve, reject } = Promise.withResolvers();
    const sent = [];
    const send = (item) => {
      sent.push(unwrap(item));
      return item.id === first.id ? promise : Promise.resolve(true);
    };

    const [idleTick, setIdleTick] = createSignal(0);
    const dispose = createRoot((dispose) => {
      createEffect(() => {
        idleTick();
        void dispatch("chat", send);
      });
      return dispose;
    });
    try {
      setQueues("chat", [second]);
      const overlappingDispatch = dispatch("chat", send);
      setIdleTick(1);
      await Promise.resolve();
      assert.deepEqual(sent, [first]);

      if (failure === "reject") reject(new Error("lost the dispatch response"));
      else resolve(false);
      await overlappingDispatch;
      await new Promise(setImmediate);

      assert.deepEqual(unwrap(queues.chat), [{ ...first, dispatchFailed: true }, second]);
      setIdleTick(2);
      await dispatch("chat", send);
      assert.deepEqual(sent, [first]);
      assert.deepEqual(unwrap(queues.chat), [{ ...first, dispatchFailed: true }, second]);

      setQueues("chat", (queue) => queue.filter((item) => item.id !== first.id));
      await new Promise(setImmediate);
      assert.deepEqual(sent, [first, second]);
      assert.deepEqual(unwrap(queues.chat), []);
    } finally {
      dispose();
    }
  });
}
