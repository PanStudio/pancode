// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { buildBwrapInvocation } from "../../src/core/sandbox/bwrap.js";
import { holdsNamedCredential, scrubSandboxEnv } from "../../src/core/sandbox/env-scrub.js";
import { planHomeReads } from "../../src/core/sandbox/home-reads.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { type ChatPanel, createChatPanel } from "../../src/interactive/chat-panel.js";
import { createRedactionTally, redactCommandOutputSecrets, redactSecretsText } from "../../src/lib/secrets/redact.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

// Every value below is a fake the test sets itself, built from parts so secret scanners do not read it as a leak.
const PEM_LABEL = ["PRIVATE", "KEY"].join(" ");
const FAKE_PRIVATE_KEY = `-----BEGIN ${PEM_LABEL}-----\nZmFrZQ==\n-----END ${PEM_LABEL}-----\n`;

describe("contained secrets", () => {
	test("the sandbox scrub keeps ordinary variables and drops credential names, credential URLs and target keys", () => {
		const kept = {
			PATH: "/usr/bin:/bin",
			HOME: "/home/u",
			LANG: "C.UTF-8",
			TERM: "xterm-256color",
			HTTPS_PROXY: "http://proxy.example:3128",
			no_proxy: "localhost,127.0.0.1",
			CUDA_VISIBLE_DEVICES: "0,1",
			OMPI_MCA_btl: "self,vader",
			CONDA_PREFIX: "/opt/conda/envs/x",
			VIRTUAL_ENV: "/w/.venv",
			CC: "gcc",
			GIT_AUTHOR_NAME: "A Person",
			AWS_REGION: "us-east-1",
			TOKENIZERS_PARALLELISM: "false",
			UPSTREAM: "ssh://git@github.com/o/r.git",
		};
		const dropped = {
			GITHUB_TOKEN: "fake",
			GH_PAT: "fake",
			HF_TOKEN: "fake",
			OPENAI_API_KEY: "fake",
			AWS_SECRET_ACCESS_KEY: "fake",
			AWS_SESSION_TOKEN: "fake",
			AWS_CONFIG_FILE: "/home/u/.aws/config",
			DB_PASSWD: "fake",
			GPG_PASSPHRASE: "fake",
			NPM_CONFIG__AUTH: "fake",
			DOCKER_AUTH_CONFIG: "{}",
			KUBECONFIG: "/home/u/.kube/config",
			VAULT_ADDR: "https://vault.example",
			TWINE_USERNAME: "fake",
			STRIPE_KEY: "fake",
			SESSION_COOKIE: "fake",
			GIT_ASKPASS: "/usr/lib/git-core/askpass",
			DATABASE_URL: "postgres://user:fakepass@db.example/app",
			REDIS_URL: "redis://:fakepass@cache.example:6379",
			http_proxy: "http://user:fakepass@proxy.example:3128",
			SIGNING_MATERIAL: FAKE_PRIVATE_KEY,
			LLM_GATEWAY: "fake",
			SLURM_JWT: "fake",
			CI_JOB_JWT: "fake",
			ANTHROPIC_CUSTOM_HEADERS: "x-fake: fake",
			OTEL_EXPORTER_OTLP_HEADERS: "authorization=fake",
			MIRROR: `https://${["ghp", "FAKEfakeFAKEfake1234"].join("_")}@github.com/o/r.git`,
		};
		const { env, removed } = scrubSandboxEnv({ ...kept, ...dropped }, { passEnv: [], secretNames: ["LLM_GATEWAY"] });
		deepStrictEqual(env, kept);
		deepStrictEqual(removed.sort(), Object.keys(dropped).sort());
		// A scheduler client runs outside the sandbox and keeps the JWT a Slurm site authenticates it with.
		strictEqual(holdsNamedCredential("SLURM_JWT", "fake"), false);

		// The operator's pass list keeps a name, from the unfiltered source when an earlier filter dropped it.
		const passed = scrubSandboxEnv(
			{ PATH: "/bin", HF_TOKEN: "fake" },
			{ passEnv: ["HF_TOKEN", "GITHUB_TOKEN"], secretNames: [] },
			{
				PATH: "/bin",
				HF_TOKEN: "fake",
				GITHUB_TOKEN: "fake-gh",
			},
		);
		deepStrictEqual(passed.env, { PATH: "/bin", HF_TOKEN: "fake", GITHUB_TOKEN: "fake-gh" });
	});

	test("the sandbox scrub drops a credential by its value shape under any name, and a session or webhook name", () => {
		const env = {
			PATH: "/usr/bin",
			BW_SESSION: "c2Vzc2lvbmtleQ==",
			SLACK_WEBHOOK_URL: ["https://hooks.slack.com/services", "T000", "B000", "XXXXXXXXXXXX"].join("/"),
			MY_SETTING: `ghp_${"a".repeat(36)}`,
			OTHER: `sk_live_${"b".repeat(24)}`,
		};
		const { env: out, removed } = scrubSandboxEnv(env, { passEnv: [], secretNames: [] });
		deepStrictEqual(Object.keys(out), ["PATH"]);
		deepStrictEqual(removed.sort(), ["BW_SESSION", "MY_SETTING", "OTHER", "SLACK_WEBHOOK_URL"]);
	});

	test("redaction hides a private key's body, whole, cut off before its end line, or a PGP key block", () => {
		const body = ["MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePz", "Nm0tRgeLezV6ffAt0gunVTLw7onLRnrq0"].join("");
		const pgp = ["PGP", "PRIVATE", "KEY", "BLOCK"].join(" ");
		for (const text of [
			`key:\n-----BEGIN RSA ${PEM_LABEL}-----\n${body}\n-----END RSA ${PEM_LABEL}-----\n`,
			`key:\n-----BEGIN ${PEM_LABEL}-----\n${body}`,
			`-----BEGIN ${pgp}-----\n${body}\n-----END ${pgp}-----`,
		]) {
			ok(!redactSecretsText(text, createRedactionTally()).includes(body), text);
			ok(!redactCommandOutputSecrets(text).includes(body), text);
		}
	});

	test("a home-reads root listed inside ~/.ssh stays shadowed by the ~/.ssh mask", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-ssh-mask-")));
		try {
			const home = join(root, "home");
			const ssh = join(home, ".ssh");
			const listed = join(ssh, "keys");
			const workspace = join(root, "ws");
			const { args } = buildBwrapInvocation({
				command: { argv: ["true"] },
				cwd: workspace,
				writableRoots: [workspace],
				network: false,
				maskedPaths: [{ path: ssh, kind: "directory" }],
				readRestriction: { hidden: [home], exposed: [listed], links: [] },
			});
			const shown = args.findIndex((arg, at) => arg === "--ro-bind-try" && args[at + 1] === listed);
			const masked = args.findIndex((arg, at) => arg === "--tmpfs" && args[at + 1] === ssh);
			ok(shown >= 0, args.join(" "));
			ok(masked > shown, "the ~/.ssh mask mounts after the listed root, so it hides it again");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("listed home reads on WSL hide the Windows drive mounts beside the home", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-wsl-drives-")));
		try {
			const home = join(root, "home");
			const drive = join(root, "mnt", "c");
			const workspace = join(root, "ws");
			for (const dir of [home, drive, workspace]) mkdirSync(dir, { recursive: true });
			const mountinfo = join(root, "mountinfo");
			writeFileSync(mountinfo, `1 0 0:1 / / rw - ext4 /dev/sda1 rw\n99 1 0:50 / ${drive} rw - 9p C:\\ rw\n`);
			const plan = planHomeReads({
				list: { roots: [], toolchains: [] },
				backend: "bwrap",
				admitted: [workspace],
				cwd: workspace,
				home,
				mountinfo,
				wsl: true,
			});
			if (plan instanceof Error) throw plan;
			deepStrictEqual(plan.restriction.hidden, [home, drive]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

// Secrets draw on letters nothing else in the corpus uses, so one leaked character is enough to fail a frame.
const SECRET_LETTERS = /[ZQXJΩЖ😀]/gu;

function assistantPanel(style?: "detailed"): ChatPanel {
	const panel = createChatPanel({ now: () => 1_000, ...(style ? { getOutputStyle: () => style } : {}) });
	panel.applyEvent({ type: "message_start", message: { role: "assistant" } } as never);
	return panel;
}

function addThinking(panel: ChatPanel, delta: string, partialThinking = "x") {
	panel.applyEvent({ type: "thinking_delta", contentIndex: 0, delta, partialThinking });
}

function openThinkingPanel(text: string, style?: "detailed"): ChatPanel {
	const panel = assistantPanel(style);
	addThinking(panel, text);
	return panel;
}

describe("URL userinfo hold", () => {
	beforeEach(async (t) => {
		await isolatePancodeEnvForTest(t, "url-userinfo-hold-");
	});

	test("a long open thinking stream hides a secret a line break parts from its name in every frame", () => {
		const prose = "The parser reads each token and checks the cache before it wraps a row.\n";
		const leads = [
			"pass --token\nZQXJZQXJ more",
			"Authorization:\nBearer ZQXJ1ZQXJ next",
			"the cookie:\nZQXJZQXJZQXJ next",
			"curl -s https://h\n-u alice:ZQXJZQXJ next",
			"sshpass\n-p ZQXJZQXJ x",
		];
		const text = leads.map((lead) => `${prose.repeat(30)}${lead}\n`).join("");
		const streamed = openThinkingPanel("");
		for (let at = 0; at < text.length; at += 13) {
			addThinking(streamed, text.slice(at, at + 13));
			const rows = streamed.render(120);
			strictEqual(rows.map(stripTerminalSequences).join("\n").match(SECRET_LETTERS), null, `at ${at}`);
			// The rail reuses rows from earlier deltas, so it must match one drawn from the whole text at once.
			deepStrictEqual(rows, openThinkingPanel(text.slice(0, at + 13)).render(120), `at ${at}`);
		}
	});
});
