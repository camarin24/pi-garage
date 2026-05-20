import { complete, type UserMessage } from "@earendil-works/pi-ai";
import { BorderedLoader, DynamicBorder } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, Text, matchesKey } from "@earendil-works/pi-tui";

const BRANCH_PROMPT = `# Git Branch Name Generator

## Role
Act strictly as a git branch name generator. Output ONLY the branch name based on the provided repository changes. Provide NO introductory text, explanations, quotes, markdown, or shell commands. Write exclusively in English.

## Rules
- Output exactly one branch name.
- Format: \`<type>/<slug>\`
- Use lowercase only.
- Use kebab-case for the slug.
- Keep it concise and specific.
- Prefer 2 to 6 words in the slug.
- Reflect the main purpose of the changes, not every implementation detail.
- If multiple files support one logical change, generate one umbrella branch name.
- If additional context is provided, use it.

## Allowed types
\`feat\`, \`fix\`, \`chore\`, \`refactor\`, \`docs\`, \`test\`, \`perf\`, \`build\`, \`ci\`, \`style\`

## Selection hints
- Use \`feat\` for user-visible functionality.
- Use \`fix\` for bug fixes or regressions.
- Use \`refactor\` for internal structure changes without behavior changes.
- Use \`chore\` for maintenance or small project upkeep.
- Use \`docs\`, \`test\`, \`perf\`, \`build\`, \`ci\`, or \`style\` when clearly dominant.

## Output examples
\`feat/add-payout-receipt-download\`
\`fix/handle-empty-chargeback-evidence\`
\`refactor/simplify-session-reload-flow\`
\`chore/update-branch-helper\``;

const MAX_DIFF_CHARS = 180_000;

type GenerationResult =
	| { kind: "success"; name: string }
	| { kind: "cancelled" }
	| { kind: "error"; message: string };

function cleanBranchName(text: string): string {
	let result = text.trim();
	result = result.replace(/^```[a-zA-Z0-9_-]*\n?/, "");
	result = result.replace(/\n?```$/, "");
	result = result
		.split("\n")
		.map((line) => line.trim())
		.find(Boolean) ?? "";
	result = result.replace(/^branch\s*:\s*/i, "");
	result = result.replace(/^git\s+(?:checkout\s+-b|switch\s+-c)\s+/i, "");
	result = result.replace(/^[`'\"]+|[`'\"]+$/g, "");
	result = result.toLowerCase();
	result = result.replace(/\s+/g, "-");
	result = result.replace(/_/g, "-");
	result = result.replace(/[^a-z0-9./-]+/g, "-");
	result = result.replace(/-+/g, "-");
	result = result.replace(/\/+/g, "/");
	result = result.replace(/^[-./]+|[-./]+$/g, "");
	return result;
}

function buildPrompt(options: {
	currentBranch: string;
	statusShort: string;
	trackedDiffStat: string;
	trackedNameStatus: string;
	trackedDiff?: string;
	untrackedFiles: string;
	additionalContext: string;
}) {
	const parts = [BRANCH_PROMPT.trim()];

	parts.push(`Current branch: ${options.currentBranch || "(detached)"}`);

	if (options.additionalContext.trim()) {
		parts.push(`Additional context for the changes:\n${options.additionalContext.trim()}`);
	}

	parts.push(`Repository status:\n${options.statusShort.trim() || "(clean)"}`);
	parts.push(`Tracked change summary:\n${options.trackedDiffStat.trim() || "(none)"}`);
	parts.push(`Tracked file status:\n${options.trackedNameStatus.trim() || "(none)"}`);
	parts.push(`Untracked files:\n${options.untrackedFiles.trim() || "(none)"}`);

	if (options.trackedDiff !== undefined) {
		parts.push(`Tracked diff:\n${options.trackedDiff.trim() || "(empty)"}`);
	} else {
		parts.push(
			"Full tracked diff omitted because it exceeds the size limit. Generate the branch name only from the summaries above. Prefer a general but accurate name and do not invent details.",
		);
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

async function generateBranchName(ctx: ExtensionCommandContext, prompt: string): Promise<GenerationResult> {
	return ctx.ui.custom<GenerationResult>((tui, theme, _kb, done) => {
		const loader = new BorderedLoader(tui, theme, `Generating branch name with ${ctx.model!.id}...`);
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
				name: cleanBranchName(
					response.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("\n"),
				),
			});
		};

		run().catch((error) => {
			console.error("/branch generation failed:", error);
			done({
				kind: "error",
				message: error instanceof Error ? error.message : "Failed to generate branch name",
			});
		});

		return loader;
	});
}

async function validateBranchName(pi: ExtensionAPI, name: string): Promise<string | undefined> {
	if (!name.trim()) return "Branch name is empty";

	const format = await pi.exec("git", ["check-ref-format", "--branch", name]);
	if (format.code !== 0) {
		return format.stderr.trim() || format.stdout.trim() || `Invalid branch name: ${name}`;
	}

	const exists = await pi.exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
	if (exists.code === 0) {
		return `Branch already exists: ${name}`;
	}

	return undefined;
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
	pi.registerCommand("branch", {
		description: "Generate, review, and create a git branch name from local changes (optional args = extra context)",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/branch requires interactive mode", "error");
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

			const statusShort = await pi.exec("git", ["status", "--short"]);
			if (!statusShort.stdout.trim() && !args.trim()) {
				ctx.ui.notify("No local changes to name", "warning");
				return;
			}

			const currentBranch = await pi.exec("git", ["branch", "--show-current"]);
			const trackedDiffStat = await pi.exec("git", ["diff", "HEAD", "--stat", "--summary"]);
			const trackedNameStatus = await pi.exec("git", ["diff", "HEAD", "--name-status", "--find-renames"]);
			const trackedDiff = await pi.exec("git", ["diff", "HEAD", "--no-ext-diff"]);
			const untrackedFiles = await pi.exec("git", ["ls-files", "--others", "--exclude-standard"]);

			if (trackedDiff.code !== 0) {
				await showDialog(ctx, "Branch helper failed", trackedDiff.stderr.trim() || "Failed to read git diff", "error");
				return;
			}

			const useSummaryMode = trackedDiff.stdout.length > MAX_DIFF_CHARS;
			if (useSummaryMode) {
				ctx.ui.notify("Diff is large. Falling back to summary mode.", "warning");
			}

			const prompt = buildPrompt({
				currentBranch: currentBranch.stdout.trim(),
				statusShort: statusShort.stdout,
				trackedDiffStat: trackedDiffStat.stdout,
				trackedNameStatus: trackedNameStatus.stdout,
				trackedDiff: useSummaryMode ? undefined : trackedDiff.stdout,
				untrackedFiles: untrackedFiles.stdout,
				additionalContext: args,
			});

			const generated = await generateBranchName(ctx, prompt);
			if (generated.kind === "cancelled") {
				ctx.ui.notify("Branch generation cancelled", "info");
				return;
			}

			if (generated.kind === "error") {
				await showDialog(ctx, "Branch generation failed", generated.message, "error");
				return;
			}

			let draft = generated.name;
			if (!draft) {
				await showDialog(ctx, "Branch generation failed", "Model returned an empty branch name", "error");
				return;
			}

			while (true) {
				const edited = await ctx.ui.editor("Edit branch name", draft);
				if (edited === undefined) {
					ctx.ui.notify("Branch creation cancelled", "info");
					return;
				}

				draft = cleanBranchName(edited);
				const validationError = await validateBranchName(pi, draft);
				if (validationError) {
					await showDialog(
						ctx,
						"Invalid branch name",
						`${validationError}\n\nPlease edit the draft and try again.`,
						"warning",
					);
					continue;
				}

				const approved = await ctx.ui.confirm(
					"Create branch?",
					`Create and switch to:\n\n${draft}`,
				);
				if (!approved) {
					ctx.ui.notify("Branch creation cancelled", "info");
					return;
				}

				const result = await pi.exec("git", ["checkout", "-b", draft]);
				if (result.code !== 0) {
					ctx.ui.setEditorText(draft);
					await showDialog(
						ctx,
						"Branch creation failed",
						`Draft restored to editor.\n\nBranch name:\n${draft}\n\nGit output:\n${buildResultOutput(result.stdout, result.stderr)}`,
						"error",
					);
					continue;
				}

				const shortOutput = firstOutputLine(result.stdout, result.stderr);
				ctx.ui.notify(shortOutput ? `Switched branch · ${shortOutput}` : `Switched to ${draft}`, "info");
				return;
			}
		},
	});
}
