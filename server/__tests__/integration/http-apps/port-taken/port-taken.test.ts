/**
 * HTTP WASM Runner - a dynamic port taken before fastedge-run binds it
 *
 * PortManager checks a port is free, then fastedge-run binds it a moment later.
 * Every process (each test worker, each debugger) has its own PortManager, so
 * another process can take the port in between; fastedge-run then exits with
 * an address-in-use error. The runner must move to another port, and when it
 * cannot start, its error must say what fastedge-run reported.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, Server } from 'net';
import { HttpWasmRunner } from '../../../../runner/HttpWasmRunner';
import { PortManager } from '../../../../runner/PortManager';
import { runHttpRequest } from '../../../../test-framework/suite-runner';
import { assertHttpStatus } from '../../../../test-framework/assertions';
import { HTTP_APP_VARIANTS, resolveWasmPath, wasmExists } from '../shared/variants';

// Outside the dynamic pool (8100-8199) and the port-pin tests (8250, 8251).
const TAKEN_PORT = 8252;

/** Hands out a port that another process already holds, as a lost race would. */
class RacingPortManager extends PortManager {
  constructor(private racesLeft: number) {
    super();
  }

  override async allocate(): Promise<number> {
    if (this.racesLeft > 0) {
      this.racesLeft--;
      return TAKEN_PORT;
    }
    return super.allocate();
  }
}

const jsVariant = HTTP_APP_VARIANTS.find(v => v.name === 'js')!;
const wasmPath = resolveWasmPath(jsVariant, 'hello-world');
const describeFn = wasmExists(jsVariant, 'hello-world') ? describe : describe.skip;

describeFn('HTTP WASM - dynamic port taken before fastedge-run binds it', () => {
  let runner: HttpWasmRunner | null = null;
  let holder: Server | null = null;

  async function takePort(): Promise<void> {
    holder = createServer();
    await new Promise<void>(resolve => holder!.listen(TAKEN_PORT, '127.0.0.1', resolve));
  }

  afterEach(async () => {
    await runner?.cleanup();
    runner = null;
    if (holder) await new Promise<void>(resolve => holder!.close(() => resolve()));
    holder = null;
  });

  it('starts on another port and serves requests', async () => {
    await takePort();
    runner = new HttpWasmRunner(new RacingPortManager(1), false);

    await runner.load(wasmPath);

    expect(runner.getPort()).not.toBe(TAKEN_PORT);
    assertHttpStatus(await runHttpRequest(runner, { path: '/' }), 200);
  }, 60000);

  it("reports fastedge-run's error when every attempt loses the race", async () => {
    await takePort();
    runner = new HttpWasmRunner(new RacingPortManager(Infinity), false);

    await expect(runner.load(wasmPath)).rejects.toThrow(/Address already in use|os error 10048/);
  }, 60000);
});
