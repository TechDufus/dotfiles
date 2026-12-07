import { readFile } from "node:fs/promises";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { rosterText } from "../../skills/council/roster";
import { registerReviewTool } from "../../skills/council/tool";

export default function council(pi: ExtensionAPI): void {
	registerReviewTool(pi);
	pi.on("before_agent_start", async event => {
		if (event.reason === "revive") return;
		const roster = await rosterText().catch(() => "Council roster unavailable.");
		return { systemPrompt: [...event.systemPrompt, roster] };
	});

	pi.registerCommand("council", {
		description: "Show the live cabinet or invoke the council review skill",
		handler: async (raw, ctx) => {
			try {
				const roster = await rosterText();
				const request = raw.trim();
				if (!request || request === "list") return ctx.ui.notify(roster, "info");
				if (["help", "--help", "-h"].includes(request)) {
					return ctx.ui.notify("/council [cabinet] review [pr://N | --base REF | --working-tree] [--with A,B] [focus]", "info");
				}
				if (!ctx.hasUI) throw new Error("Council review requires interactive packet approval.");
				// sendUserMessage does not expand slash commands. Load the same shipped
				// skill as /skill:council rather than duplicating its policy here.
				const skill = await readFile(new URL("../../skills/council/SKILL.md", import.meta.url), "utf8");
				await pi.sendUserMessage(`${skill}\n\nCouncil request: ${request}`, { deliverAs: "followUp" });
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Council unavailable.", "error");
			}
		},
	});
}
