import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { capturePacket, runCouncil } from "./review";
import { selectMembers } from "./roster";

// Unlike the dialog primitives, a custom TUI overlay is not mirrored to collab guests.
function approve(ctx: ExtensionContext, members: string[], packet: string, signal?: AbortSignal): Promise<boolean> {
	const lines = packet.replace(/[\\\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\u2028\u2029]/gu, char =>
		char === "\\" ? "\\\\" : char === "\t" ? "\\t" : `\\u{${char.codePointAt(0)!.toString(16)}}`,
	).split("\n");
	lines.unshift(`Recipients: ${members.join(", ")}`, "");
	const help = "y send · Enter/Esc cancel · ↑↓/PgUp/PgDn scroll";
	const minWidth = Bun.stringWidth(help);
	return ctx.ui.custom<boolean>((ui, _theme, _keys, done) => {
		let offset = 0;
		let width = 0;
		let page = 0;
		let rows: string[] = [];
		return {
			render(columns) {
				page = ui.size().rows - 2;
				if (columns < minWidth || page < 1) {
					page = 0;
					return ["Resize to review, or Esc to cancel."];
				}
				if (columns !== width) {
					width = columns;
					rows = [];
					for (const line of lines) {
						if (Bun.stringWidth(line) <= width) {
							rows.push(line);
							continue;
						}
						let start = 0, index = 0, cells = 0;
						for (const char of line) {
							const size = Bun.stringWidth(char);
							if (cells && cells + size > width) {
								rows.push(line.slice(start, index));
								start = index;
								cells = 0;
							}
							index += char.length;
							cells += size;
						}
						rows.push(line.slice(start));
					}
				}
				offset = Math.max(0, Math.min(offset, rows.length - page));
				return [`Council review ${offset + 1}–${Math.min(offset + page, rows.length)}/${rows.length}`,
					...rows.slice(offset, offset + page), help];
			},
			handleInput(key) {
				if (["\r", "\n", "\x1b", "\x03", "\x1b[13u", "\x1b[27u", "\x1b[99;5u"].includes(key)) return done(false);
				if (page < 1) return;
				// A paste arrives bracketed, not as the single affirmative key.
				if (key === "y" || key === "\x1b[121u") return done(true);
				if (key === "\x1b[A" || key === "k") offset--;
				else if (key === "\x1b[B" || key === "j") offset++;
				else if (key === "\x1b[5~" || key === "b") offset -= page;
				else if (key === "\x1b[6~" || key === "f") offset += page;
				else return;
				ui.requestRender();
			},
		};
	}, { signal, overlay: true, fullscreen: true });
}

function text(message: string) {
	return { content: [{ type: "text" as const, text: message }] };
}

export function registerReviewTool(pi: ExtensionAPI): void {
	const z = pi.zod;
	let active = false;
	pi.registerTool({
		name: "council_review",
		label: "Council review",
		description: "Show an exact review packet and recipients privately for operator approval. Send only the approved packet; return each reviewer's report or error.",
		parameters: z.object({
			brief: z.string(),
			context: z.array(z.object({ path: z.string(), start: z.number().int().positive(), end: z.number().int().positive() })),
			cabinet: z.string().optional().describe("Use a named cabinet instead of the default; omit when selecting members."),
			members: z.array(z.string()).optional().describe("Explicit rostered recipients; omit when selecting a cabinet."),
			base: z.string().optional().describe("Working tree: comparison base ref. PR: full base commit ID from the PR."),
			head: z.string().optional().describe("Review this exact PR head commit instead of the working tree. Requires the full PR base and head commit IDs."),
		}),
		async execute(_id, { brief, context, cabinet, members, base, head }, signal, _update, ctx) {
			if (ctx.mode !== "tui" || ctx.agent.kind !== "main" || !ctx.hasUI || !ctx.toolContext?.hasUI) {
				return text("Council review requires a main session with local interactive approval. Nothing was sent.");
			}
			if (active) return text("A council review is already in progress. Nothing was sent for this call.");
			const cancelled = () => text("Council review cancelled. Nothing was sent.");
			if (signal?.aborted) return cancelled();
			active = true;
			try {
				const recipients = await selectMembers(cabinet, members);
				if (signal?.aborted) return cancelled();
				const packet = await capturePacket(ctx.cwd, base, context, brief, head);
				if (signal?.aborted) return cancelled();
				if (!packet) return text("No tracked changes in the selected scope. Nothing was sent.");
				const approved = await approve(ctx, recipients, packet, signal);
				if (approved !== true || signal?.aborted) return cancelled();
				const current = await selectMembers(cabinet, members);
				if (signal?.aborted) return cancelled();
				if (current.length !== recipients.length || current.some((member, i) => member !== recipients[i])) {
					return text("Council recipients changed during approval. Nothing was sent.");
				}
				return text(JSON.stringify(await runCouncil(recipients, packet, signal)));
			} finally {
				active = false;
			}
		},
	});
}
