/**
 * 回归测试（issue #1）：首次 /qqbot-start 误报"QQ 网关已在运行"
 *
 * 修复前：守卫 `getRuntime()?.gateway.getState().state !== "disconnected"` 在
 * runtime 不存在时恒为真（undefined !== "disconnected"），manual 模式下首次
 * 启动提前返回，永远无法创建 runtime。
 *
 * 扩展入口从 HOME 读取 ~/.pi/agent/pi-qq-bridge.json，测试注入临时 HOME 隔离
 * 配置与锁文件位置。网关连接走真实 QQ 端点（假凭据必然失败），连接结果不属于
 * 断言范围——只验证"进入启动流程"的可观察副作用（runtime 创建 + 锁文件生成），
 * 这些都发生在任何网络调用之前，测试结论不依赖网络。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import piQQBridge from "../src/index.ts";

const RUNTIME_SYMBOL = Symbol.for("pi-qq-bridge.runtime.v1");
const sleep = (ms: number): Promise<void> =>
	new Promise((r) => setTimeout(r, ms));

interface Notified {
	msg: string;
	level?: string;
}

interface NotifiedCtx {
	ui: {
		notify: (msg: string, level?: string) => void;
		setWidget: (id: string, lines: string[]) => void;
	};
}

const getRuntimeSymbol = (): unknown =>
	(globalThis as Record<symbol, unknown>)[RUNTIME_SYMBOL];

const deleteRuntime = (): void => {
	delete (globalThis as Record<symbol, unknown>)[RUNTIME_SYMBOL];
};

/**
 * 销毁残留的 keep-alive 网络连接：真实端点的 fetch 失败后 undici 连接仍挂住
 * 事件循环（等对端关连接，实测 ~20s）。只销毁有远端地址的网络 socket，
 * stdio 管道（无 remoteAddress）不受影响。
 */
function destroyNetworkSockets(): void {
	const handles = (
		process as unknown as { _getActiveHandles(): unknown[] }
	)._getActiveHandles();
	for (const handle of handles) {
		const socket = handle as { destroy?: () => void; remoteAddress?: string };
		if (typeof socket.destroy === "function" && socket.remoteAddress) {
			socket.destroy();
		}
	}
}

/** 临时 HOME：注入合法配置（manual 模式），隔离配置与锁文件 */
function setTempHome(): string {
	const home = mkdtempSync(join(tmpdir(), "pi-qq-bridge-issue1-"));
	const agentDir = join(home, ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "pi-qq-bridge.json"),
		JSON.stringify({
			schemaVersion: 4,
			enabled: true,
			startup: { mode: "manual" },
			appId: "test-app",
			clientSecret: "test-secret",
		}),
	);
	return home;
}

function swapHome(home: string): string | undefined {
	const saved = process.env.HOME;
	process.env.HOME = home;
	return saved;
}

function restoreHome(saved: string | undefined): void {
	if (saved === undefined) delete process.env.HOME;
	else process.env.HOME = saved;
}

/** 加载扩展，捕获注册命令与全部 notify（stub 最小 pi API） */
function loadExtension(): {
	commands: Map<string, (args: string, ctx: NotifiedCtx) => Promise<void>>;
	notified: Notified[];
} {
	const commands = new Map<
		string,
		(args: string, ctx: NotifiedCtx) => Promise<void>
	>();
	const notified: Notified[] = [];
	piQQBridge({
		registerCommand: (name: string, def: { handler: (args: string, ctx: NotifiedCtx) => Promise<void> }) =>
			commands.set(name, (args, ctx) => def.handler(args, ctx)),
		on: () => {},
	} as never);
	return { commands, notified };
}

const makeCtx = (notified: Notified[]): NotifiedCtx => ({
	ui: {
		notify: (msg, level) => notified.push({ msg, level }),
		setWidget: () => {},
	},
});

/** 轮询等待条件成立（首次启动的副作用在守卫之后、网络调用之前同步发生） */
async function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (cond()) return;
		await sleep(25);
	}
	throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

test("runtime 已存在且非 disconnected → /qqbot-start 提示已在运行（防重入守卫仍有效）", async () => {
	const home = setTempHome();
	const savedHome = swapHome(home);
	try {
		const { commands, notified } = loadExtension();
		const fakeRuntime = {
			gateway: { getState: () => ({ state: "connected", info: "测试" }) },
		};
		(globalThis as Record<symbol, unknown>)[RUNTIME_SYMBOL] = fakeRuntime;

		await commands.get("qqbot-start")!("", makeCtx(notified));

		assert.ok(
			notified.some((n) => n.msg.includes("已在运行")),
			"已有运行时且已连接时必须提示已在运行",
		);
		assert.equal(
			getRuntimeSymbol(),
			fakeRuntime,
			"提示已在运行时不得重建 runtime",
		);
	} finally {
		deleteRuntime();
		restoreHome(savedHome);
		rmSync(home, { recursive: true, force: true });
	}
});

test("runtime 不存在（manual 首次启动）→ /qqbot-start 进入启动流程，不误报已在运行", async () => {
	const home = setTempHome();
	const savedHome = swapHome(home);
	try {
		const { commands, notified } = loadExtension();
		assert.equal(getRuntimeSymbol(), undefined, "前置：runtime 不存在");

		// handler 内部会等真实网关连接失败（假凭据），不在调用处 await
		const done = commands.get("qqbot-start")!("", makeCtx(notified));
		done.catch(() => {});

		// 越过守卫的副作用：runtime 创建 + 实例锁获取（均在网络调用之前）
		await waitFor(() => getRuntimeSymbol() !== undefined, 3000);
		const lockPath = join(home, ".pi", "agent", "pi-qq-bridge.lock");
		assert.ok(existsSync(lockPath), "应已获取单实例锁（进入启动流程）");
		assert.ok(
			!notified.some((n) => n.msg.includes("已在运行")),
			"runtime 不存在时不得提示已在运行",
		);

		// 给 handler 失败路径留出收尾时间（token 请求自身 15s 超时兜底）；
		// done 先完成时必须清掉兜底定时器，否则 ref 状态的 setTimeout 挂住事件循环
		let settleTimer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			done,
			new Promise<void>((r) => {
				settleTimer = setTimeout(r, 18_000);
			}),
		]);
		if (settleTimer) clearTimeout(settleTimer);
		assert.ok(
			!notified.some((n) => n.msg.includes("已在运行")),
			"整个启动流程不得误报已在运行",
		);

		// 清理：停网关、清锁校验定时器、摘 runtime、断开 keep-alive 连接
		const rt = getRuntimeSymbol() as
			| { gateway: { stop(): Promise<void> }; lockCheckTimer?: unknown }
			| undefined;
		if (rt?.lockCheckTimer) clearInterval(rt.lockCheckTimer as never);
		await rt?.gateway.stop();
		destroyNetworkSockets();
	} finally {
		deleteRuntime();
		destroyNetworkSockets();
		restoreHome(savedHome);
		rmSync(home, { recursive: true, force: true });
	}
});
