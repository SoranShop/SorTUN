import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { goTo, signIn } from "./helpers";
import { exe, freePort, readStack } from "./stack";

function listen(server: net.Server, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

function connect(port: number, host = "127.0.0.1"): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    socket.setTimeout(3000, () => socket.destroy(new Error("loopback timed out")));
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.setTimeout(0);
      // Keep the rejection handler until callers attach their data listener or destroy the socket.
      resolve(socket);
    });
  });
}

async function reachable(port: number, host?: string): Promise<boolean> {
  try {
    (await connect(port, host)).destroy();
    return true;
  } catch {
    return false;
  }
}

function exchange(socket: net.Socket, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const clean = () => {
      clearTimeout(timer);
      socket.off("data", data);
      socket.off("end", ended);
      socket.off("error", failed);
    };
    const failed = (error: Error) => { clean(); reject(error); };
    const ended = () => failed(new Error("user connection closed"));
    const data = (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= Buffer.byteLength(message)) {
        clean();
        resolve(Buffer.concat(chunks).toString());
      }
    };
    const timer = setTimeout(() => failed(new Error("no reply on the user connection")), 2000);
    socket.on("data", data);
    socket.once("end", ended);
    socket.once("error", failed);
    socket.write(message);
  });
}

test("the real panel tests standby safely, then new traffic fails over after primary loss", async ({ page }) => {
  test.skip(process.platform !== "linux", "the isolated fixture uses distinct Linux loopback addresses");
  const stack = readStack();
  const bin = path.join(path.dirname(stack.bin), `sortun${exe}`);
  const name = "backup-live-e2e";
  const config = path.join(stack.root, "sortun", `${name}.toml`);
  const dir = fs.mkdtempSync(path.join(stack.root, "backup-live-"));
  const children: ChildProcess[] = [];
  let user: net.Socket | undefined;
  const service = net.createServer((s) => s.pipe(s));
  try {
    const servicePort = await listen(service);
    const picked = new Set([servicePort]);
    const unusedPort = async () => {
      for (let i = 0; i < 20; i++) {
        const port = await freePort();
        if (!picked.has(port)) {
          picked.add(port);
          return port;
        }
      }
      throw new Error("could not reserve distinct fixture ports");
    };
    const primaryPort = await unusedPort();
    const standbyPort = await unusedPort();
    const closedPort = await unusedPort();
    const front = await unusedPort();
    const closedFront = await unusedPort();
    const primary = `127.0.0.1:${primaryPort}`;
    const standby = `127.0.0.2:${standbyPort}`;
    const closedTarget = `127.0.0.1:${closedPort}`;
    const shared = `127.0.0.1:${standbyPort}`;
    const token = randomBytes(32).toString("hex");
    const launch = (file: string, text: string) => {
      fs.writeFileSync(file, text, { mode: 0o600 });
      const child = spawn(bin, ["run", "-c", file], { stdio: "ignore" });
      children.push(child);
      return child;
    };
    const launchExit = (label: string, listenAt: string) => launch(path.join(dir, `${label}.toml`), `
role = "exit"
mode = "direct"
[tunnel]
transport = "tcpmux"
listen = "${listenAt}"
token = "${token}"
`);
    const main = launchExit("primary", primary);
    const backup = launchExit("standby", standby);
    await expect.poll(() => reachable(primaryPort)).toBe(true);
    await expect.poll(() => reachable(standbyPort, "127.0.0.2")).toBe(true);
    const input = launch(config, `
role = "entry"
mode = "direct"
[tunnel]
transport = "tcpmux"
remote = "${primary}"
fallback = ["${standby}", "${shared}"]
token = "${token}"
[[forward]]
listen = "127.0.0.1:${front}"
target = "127.0.0.1:${servicePort}"
protocol = "tcp"
[[forward]]
listen = "127.0.0.1:${closedFront}"
target = "${closedTarget}"
protocol = "tcp"
`);
    await expect.poll(async () => {
      let socket: net.Socket | undefined;
      try {
        socket = await connect(front);
        return (await exchange(socket, "ready")) === "ready";
      } catch {
        return false;
      } finally {
        socket?.destroy();
      }
    }).toBe(true);
    user = await connect(front);
    expect(await exchange(user, "before")).toBe("before");

    // No routes are mocked: this goes from Chromium, to the panel, to the actual TCP service.
    await signIn(page);
    await goTo(page, "tunnels");
    await page.getByRole("button", { name, exact: true }).click();
    await page.locator("#td-tab-tools").click();
    const run = page.getByRole("button", { name: "Test backup", exact: true });
    const result = page.locator(".backup-check-result");
    await run.click();
    await expect(result).toHaveClass(/is-ready/);
    await expect(result).toContainText(standby);
    expect(await exchange(user, "after successful check")).toBe("after successful check");

    const target = page.getByLabel("TCP service to check");
    await target.selectOption(closedTarget);
    await run.click();
    await expect(result).toContainText("the service port did not accept a connection");
    await expect(result).not.toHaveClass(/is-ready/);

    const endpoints = page.getByLabel("Backup address");
    await endpoints.selectOption(shared);
    await run.click();
    await expect(result).toContainText("The addresses share an IP");
    await expect(result).not.toHaveClass(/is-ready/);

    await endpoints.selectOption(standby);
    await target.selectOption(`127.0.0.1:${servicePort}`);
    const stopped = once(backup, "exit");
    backup.kill();
    await stopped;
    await run.click();
    await expect(result).toContainText("Could not establish an authenticated TCPMux link to the backup");
    await expect(result).not.toHaveClass(/is-ready/);
    expect(await exchange(user, "same user connection")).toBe("same user connection");
    expect(main.exitCode).toBeNull();
    expect(input.exitCode).toBeNull();

    // The safe panel check above is not a switch. Now lose the actual primary
    // process and prove a new connection can carry data with only the standby up.
    const replacement = launchExit("standby", standby);
    await expect.poll(() => reachable(standbyPort, "127.0.0.2")).toBe(true);
    const primaryExit = once(main, "exit");
    main.kill("SIGKILL");
    await primaryExit;
    const userTrafficWorks = async () => {
      let socket: net.Socket | undefined;
      try {
        socket = await connect(front);
        return (await exchange(socket, "new user traffic")) === "new user traffic";
      } catch {
        return false;
      } finally {
        socket?.destroy();
      }
    };
    await expect.poll(userTrafficWorks, { timeout: 20_000 }).toBe(true);
    expect(await reachable(primaryPort)).toBe(false);

    // A real outage must not pass simply because the entry is still listening.
    const standbyExit = once(replacement, "exit");
    replacement.kill("SIGKILL");
    await standbyExit;
    expect(await reachable(standbyPort, "127.0.0.2")).toBe(false);
    expect(await userTrafficWorks()).toBe(false);
    expect(input.exitCode).toBeNull();

    // Recovery also needs a fresh user exchange, not just a listener check.
    launchExit("primary", primary);
    await expect.poll(userTrafficWorks, { timeout: 20_000 }).toBe(true);
  } finally {
    user?.destroy();
    for (const child of children) if (child.exitCode === null && !child.killed) child.kill();
    service.close();
    fs.rmSync(config, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
