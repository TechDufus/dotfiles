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

	// A registered /council command would hide the same-named skill in autocomplete.
	// Let the native picker own the entry; normalize literal submissions as well.
	pi.on("input", event => {
		const text = event.text.replace(/^\/council(?=\s|$)/, "/skill:council");
		if (text !== event.text) return { text };
	});
}
