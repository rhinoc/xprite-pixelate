import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function recordWorkerEntry() {
  let entry: unknown;
  vi.stubEnv("XPRITE_AC_RL_WORKER", "1");
  vi.stubGlobal("__XPRITE_WORKER_THREADS__", {
    Worker: class {
      constructor(filename: unknown) {
        entry = filename;
      }
      on() {}
      postMessage() {}
    },
    MessageChannel: class {
      port1 = {};
      port2 = {};
    },
    receiveMessageOnPort: () => ({ message: { ok: true } }),
  });
  return () => entry;
}

it("passes the default worker's file URL to Node without converting its pathname", async () => {
  vi.stubEnv("XPRITE_AC_RL_WORKER_PATH", undefined);
  const entry = recordWorkerEntry();
  const { preloadWasm } = await import("./grid-ac-rl-consensus.ts");

  await preloadWasm();

  expect(entry()).toBeInstanceOf(URL);
  expect(entry()).toEqual(new URL("../wasm/ac-rl-detect-worker.mjs", import.meta.url));
});

it("preserves an explicit worker path override as a string", async () => {
  const override = "./known-worker.mjs";
  vi.stubEnv("XPRITE_AC_RL_WORKER_PATH", override);
  const entry = recordWorkerEntry();
  const { preloadWasm } = await import("./grid-ac-rl-consensus.ts");

  await preloadWasm();

  expect(entry()).toBe(override);
});
