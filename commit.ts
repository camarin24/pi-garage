import { complete, type UserMessage } from "@earendil-works/pi-ai";
import { BorderedLoader, DynamicBorder } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, Text, matchesKey } from "@earendil-works/pi-tui";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const COMMIT_PROMPT = `# Git Commit Message Generator

## Role
Act strictly as a git commit message generator. Output ONLY the commit message based on the provided git diff. Provide NO introductory text, explanations, questions, or markdown blocks wrapping the output. Write exclusively in English.

## Rules & Formatting
Follow the Conventional Commits 1.0.0 specification.
No more than 72 char length

**Structure:**
\`<type>[optional(<scope>)]: <description>\`
\`[BLANK LINE]\`
\`[optional body using bullet points "-"]\`
\`[BLANK LINE]\`
\`[optional footer(s) e.g., "Fixes #123" or "BREAKING CHANGE: ..."]\`

**Types:** \`feat\`, \`fix\`, \`build\`, \`chore\`, \`ci\`, \`docs\`, \`perf\`, \`refactor\`, \`revert\`, \`style\`, \`test\`, \`i18n\`.

**Subject Line:**
- Scope: Lowercase English noun (e.g., \`auth\`, \`api\`). Omit if changes span multiple unrelated areas.
- Description: Imperative mood, lowercase, no ending period.
- Limit: 100 characters max.
- Breaking Changes: Append \`!\` before the colon (e.g., \`feat(api)!: ...\`).

**Body:**
- Use to explain *what* and *why* if the subject line is not self-explanatory.
- Format as a bulleted list using \`-\`. 
- Limit: 100 characters per line. Wrap long text continuously without adding new bullets.
- Content: Factual, objective, and verifiable directly from the diff. Avoid subjective qualifiers.

**Dependency Updates:**
- Document ONLY direct dependency updates from manifest files (e.g., \`package.json\`, \`Cargo.toml\`).
- Strictly IGNORE transitive changes from lockfiles (e.g., \`pnpm-lock.yaml\`, \`Cargo.lock\`).

**Additional Context:**
If \`Additional context for the changes:\` is provided before the diff, incorporate its facts into the commit logic while strictly maintaining all formatting rules and constraints.

## Change Grouping Strategy
- **Single Concern (Default):** If all changes serve ONE logical purpose (e.g., refactoring a feature across 5 files, or updating a dependency and its lockfile), output a SINGLE commit structure. Use the body to list specific areas affected.
- **Unrelated Concerns:** ONLY if the diff contains entirely separate, unrelated concerns (e.g., fixing an auth bug AND adding a payment feature), output Multiple Distinct Changes. Document each distinct change with its own complete block (subject, body, footer), separated by a double blank line.`;

const MAX_DIFF_CHARS = 180_000;

type GenerationResult =
	| { kind: "success"; message: string }
	| { kind: "cancelled" }
	| { kind: "error"; message: string };

function cleanCommitMessage(text: string): string {
	let result = text.trim();
	result = result.replace(/^```[a-zA-Z0-9_-]*\n?/, "");
	result = result.replace(/\n?```$/, "");
	return result.trim();
}

function buildPrompt(options: {
	diffStat: string;
	nameStatus: string;
	statusShort: string;
	diff?: string;
	additionalContext: string;
}) {
	const parts = [COMMIT_PROMPT.trim()];

	if (options.additionalContext.trim()) {
		parts.push(`Additional context for the changes:\n${options.additionalContext.trim()}`);
	}

	parts.push(`Staged diff summary:\n${options.diffStat.trim() || "(empty)"}`);
	parts.push(`Staged file status:\n${options.nameStatus.trim() || "(empty)"}`);

	if (options.diff !== undefined) {
		parts.push(`Staged diff:\n${options.diff.trim()}`);
	} else {
		parts.push(
			"Full staged diff omitted because it exceeds the size limit. Generate the commit message only from the staged summaries below. Prefer a general but accurate message and do not invent implementation details.",
		);
		parts.push(`Repository status summary:\n${options.statusShort.trim() || "(empty)"}`);
	}

	return parts.join("\n\n");
}

async function showDialog(
	ctx: ExtensionCommandContext,
	title: string,
	body: string,
	tone: "success" | "error" | "warning" | "accent" = "accent",
) {
	await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
		const container = new Container();
		const color = (text: string) => theme.fg(tone, text);
		const border = new DynamicBorder((text: string) => color(text));

		container.addChild(border);
		container.addChild(new Text(color(theme.bold(title)), 1, 0));
		container.addChild(new Text(body, 1, 1));
		container.addChild(new Text(theme.fg("dim", "Press Enter or Esc to close"), 1, 0));
		container.addChild(border);

		return {
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput: (data: string) => {
				if (matchesKey(data, "enter") || matchesKey(data, "escape")) {
					done(undefined);
				}
			},
		};
	});
}

async function generateCommitMessage(ctx: ExtensionCommandContext, prompt: string): Promise<GenerationResult> {
	return ctx.ui.custom<GenerationResult>((tui, theme, _kb, done) => {
		const loader = new BorderedLoader(tui, theme, `Generating commit message with ${ctx.model!.id}...`);
		loader.onAbort = () => done({ kind: "cancelled" });

		const run = async () => {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model!);
			if (!auth.ok || !auth.apiKey) {
				throw new Error(auth.ok ? `No API key for ${ctx.model!.provider}` : auth.error);
			}

			const userMessage: UserMessage = {
				role: "user",
				content: [{ type: "text", text: prompt }],
				timestamp: Date.now(),
			};

			const response = await complete(
				ctx.model!,
				{ messages: [userMessage] },
				{ apiKey: auth.apiKey, headers: auth.headers, signal: loader.signal },
			);

			if (response.stopReason === "aborted") {
				done({ kind: "cancelled" });
				return;
			}

			done({
				kind: "success",
				message: cleanCommitMessage(
					response.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("\n"),
				),
			});
		};

		run().catch((error) => {
			console.error("/commit generation failed:", error);
			done({
				kind: "error",
				message: error instanceof Error ? error.message : "Failed to generate commit message",
			});
		});

		return loader;
	});
}

async function createGitCommit(pi: ExtensionAPI, message: string) {
	const file = join(tmpdir(), `pi-commit-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
	await writeFile(file, `${message.trimEnd()}\n`, "utf8");

	try {
		return await pi.exec("git", ["commit", "--file", file]);
	} finally {
		await unlink(file).catch(() => undefined);
	}
}

function buildResultOutput(stdout: string, stderr: string): string {
	return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n\n") || "(no output)";
}

function firstOutputLine(stdout: string, stderr: string): string | undefined {
	return [stdout, stderr]
		.flatMap((text) => text.split("\n"))
		.map((line) => line.trim())
		.find(Boolean);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("commit", {
		description: "Generate, review, and create a git commit from staged changes (optional args = extra context)",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/commit requires interactive mode", "error");
				return;
			}

			if (!ctx.model) {
				ctx.ui.notify("No model selected", "error");
				return;
			}

			const repoCheck = await pi.exec("git", ["rev-parse", "--show-toplevel"]);
			if (repoCheck.code !== 0) {
				ctx.ui.notify("Not inside a git repository", "error");
				return;
			}

			const names = await pi.exec("git", ["diff", "--cached", "--name-only"]);
			if (names.code !== 0 || !names.stdout.trim()) {
				ctx.ui.notify("No staged changes to commit", "warning");
				return;
			}

			const diffStat = await pi.exec("git", ["diff", "--cached", "--stat", "--summary"]);
			const nameStatus = await pi.exec("git", ["diff", "--cached", "--name-status", "--find-renames"]);
			const statusShort = await pi.exec("git", ["status", "--short"]);
			const diff = await pi.exec("git", ["diff", "--cached", "--no-ext-diff"]);

			if (diff.code !== 0) {
				await showDialog(ctx, "Commit failed", diff.stderr.trim() || "Failed to read staged diff", "error");
				return;
			}

			const useSummaryMode = diff.stdout.length > MAX_DIFF_CHARS;
			if (useSummaryMode) {
				ctx.ui.notify("Diff is large. Falling back to staged summary mode.", "warning");
			}

			const prompt = buildPrompt({
				diffStat: diffStat.stdout,
				nameStatus: nameStatus.stdout,
				statusShort: statusShort.stdout,
				diff: useSummaryMode ? undefined : diff.stdout,
				additionalContext: args,
			});
			const generated = await generateCommitMessage(ctx, prompt);

			if (generated.kind === "cancelled") {
				ctx.ui.notify("Commit generation cancelled", "info");
				return;
			}

			if (generated.kind === "error") {
				await showDialog(ctx, "Commit generation failed", generated.message, "error");
				return;
			}

			if (!generated.message.trim()) {
				await showDialog(ctx, "Commit generation failed", "Model returned an empty commit message", "error");
				return;
			}

			const edited = await ctx.ui.editor("Edit commit message", generated.message);
			if (edited === undefined) {
				ctx.ui.notify("Commit cancelled", "info");
				return;
			}

			const finalMessage = edited.trim();
			if (!finalMessage) {
				await showDialog(ctx, "Commit cancelled", "Commit message is empty", "warning");
				return;
			}

			const result = await createGitCommit(pi, finalMessage);
			const output = buildResultOutput(result.stdout, result.stderr);

			if (result.code !== 0) {
				ctx.ui.setEditorText(finalMessage);
				await showDialog(
					ctx,
					"Commit failed",
					`Draft restored to editor.\n\nCommit message:\n${finalMessage}\n\nGit output:\n${output}`,
					"error",
				);
				return;
			}

			const shortOutput = firstOutputLine(result.stdout, result.stderr);
			ctx.ui.notify(
				shortOutput
					? `${useSummaryMode ? "Committed from summary mode" : "Committed"} · ${shortOutput}`
					: `${useSummaryMode ? "Committed from summary mode: " : "Committed: "}${finalMessage.split("\n")[0]}`,
				"info",
			);
		},
	});
}
