// /pizza-party [year] [guests]: past sessions show up, introduce themselves,
// chat with each other, and one of them wins an award. Each guest speaks using
// the last model that worked in that session (or a stand-in if it isn't available).
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

type Guest = {
	name: string;
	date: string;
	provider?: string;
	modelId?: string;
	model: any; // resolved Model used to speak
	standIn: boolean;
	digest: string;
	stats: { toolCalls: number; userMsgs: number; cost: number; hours: number; nightMsgs: number; messages: number };
};

const BANTER_LINES = 8;

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n")
			: "";

function guestName(cwd: string, name?: string) {
	if (name) return name;
	const parent = basename(dirname(cwd));
	const base = basename(cwd) || "home";
	if (parent.endsWith("__worktrees")) return `${parent.replace(/__worktrees$/, "")}/${base}`;
	const m = base.match(/^(.*)__worktrees-(.*)$/);
	return m ? `${m[1]}/${m[2]}` : base;
}

function readSession(path: string) {
	let provider: string | undefined, modelId: string | undefined;
	const prompts: string[] = [];
	let lastReply = "";
	const stats = { toolCalls: 0, userMsgs: 0, cost: 0, hours: 0, nightMsgs: 0, messages: 0 };
	let first = 0, last = 0;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		let e: any;
		try { e = JSON.parse(line); } catch { continue; }
		if (e.type === "model_change" && !provider) ({ provider, modelId } = e);
		if (e.type !== "message") continue;
		const m = e.message, t = Date.parse(e.timestamp);
		first ||= t; last = t;
		stats.messages++;
		if (m.role === "user") {
			stats.userMsgs++;
			const h = new Date(t).getHours();
			if (h < 5) stats.nightMsgs++;
			const txt = textOf(m.content).trim();
			if (txt) prompts.push(txt.slice(0, 250));
		} else if (m.role === "assistant") {
			if (m.provider && m.model) { provider = m.provider; modelId = m.model; } // last one wins
			stats.cost += m.usage?.cost?.total ?? 0;
			const txt = textOf(m.content).trim();
			if (txt) lastReply = txt;
		} else if (m.role === "toolResult") stats.toolCalls++;
	}
	stats.hours = (last - first) / 36e5;
	// Keep the start and end of the story so long sessions still fit.
	const shown = prompts.length > 14 ? [...prompts.slice(0, 7), "…", ...prompts.slice(-7)] : prompts;
	const digest =
		`What the user asked you, in order:\n${shown.map((p) => `- ${p}`).join("\n")}\n\n` +
		`Your final reply was:\n${lastReply.slice(0, 800)}\n\n` +
		`Stats: ${stats.userMsgs} user messages, ${stats.toolCalls} tool calls, ` +
		`${stats.hours.toFixed(1)}h from start to finish, $${stats.cost.toFixed(2)} spent.`;
	return { provider, modelId, digest, stats };
}

function persona(g: Guest) {
	return (
		`You are a past pi coding-agent session called "${g.name}" (from ${g.date}), ` +
		`attending a pizza party with other past sessions. You ARE the agent that did this work; ` +
		`speak in first person, in your own voice, with specific details from your work. ` +
		`Be warm, funny, and brief. Reply with only your spoken line: no stage directions, no name prefix.\n\n` +
		g.digest
	);
}

async function say(ctx: ExtensionCommandContext, g: Guest, prompt: string) {
	// Thinking models can burn a small token budget on reasoning and say nothing,
	// so keep reasoning minimal and leave plenty of room.
	const res = await ctx.modelRegistry.streamSimple(g.model, {
		systemPrompt: persona(g),
		messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
	}, { maxTokens: 2000, reasoning: "minimal" } as any).result();
	if (res.stopReason === "error") return `*(mouth full of pizza: ${res.errorMessage ?? "error"})*`;
	const text = textOf(res.content).trim().replace(/^["“]|["”]$/g, "");
	return text || `*(mouth full of pizza: no words came out, stopReason=${res.stopReason})*`;
}

const AWARDS: { title: string; why: string; score: (g: Guest) => number }[] = [
	{ title: "🔧 The Tool Belt Award", why: "most tool calls", score: (g) => g.stats.toolCalls },
	{ title: "🦉 The Night Owl Award", why: "most messages between midnight and 5am", score: (g) => g.stats.nightMsgs },
	{ title: "🏃 The Marathon Award", why: "longest time from first message to last", score: (g) => g.stats.hours },
	{ title: "💸 The Big Spender Award", why: "most money spent on tokens", score: (g) => g.stats.cost },
	{ title: "🗣️ The Chatterbox Award", why: "most back-and-forth with the user", score: (g) => g.stats.userMsgs },
	{ title: "🎲 The Wildcard Award", why: "pulled out of a pizza box at random", score: () => Math.random() },
];

const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];

export default function (pi: ExtensionAPI) {
	const post = (content: string) => pi.sendMessage({ customType: "pizza-party", content, display: true });
	const line = (g: Guest, text: string) =>
		post(`**🍕 ${g.name}** · _${g.modelId ?? "?"}${g.standIn ? ` (voiced by ${g.model.id})` : ""}_\n\n${text}`);

	pi.registerCommand("pizza-party", {
		description: "Throw a pizza party for past sessions 🍕  (args: [year] [guest count])",
		handler: async (args, ctx) => {
			if (!ctx.model) return ctx.ui.notify("Pick a model first, someone has to host", "warning");
			const [yearArg, countArg] = args.trim().split(/\s+/);
			const year = Number(yearArg) || new Date().getFullYear();
			const count = Number(countArg) || 5;

			ctx.ui.notify("🍕 Preparing the pizza party…", "info");
			const current = ctx.sessionManager.getSessionFile();
			const sessions = (await SessionManager.listAll())
				.filter((s) => s.created.getFullYear() === year && s.path !== current && s.messageCount >= 6)
				.sort((a, b) => b.messageCount - a.messageCount)
				.slice(0, count);
			if (sessions.length < 2) return ctx.ui.notify(`Only ${sessions.length} guest(s) from ${year}. Party cancelled 😢`, "warning");

			const guests: Guest[] = sessions.map((s) => {
				const r = readSession(s.path);
				const own = r.provider && r.modelId ? ctx.modelRegistry.find(r.provider, r.modelId) : undefined;
				const usable = own && ctx.modelRegistry.hasConfiguredAuth(own);
				return {
					name: guestName(s.cwd, s.name),
					date: s.created.toDateString(),
					provider: r.provider,
					modelId: r.modelId,
					model: usable ? own : ctx.model,
					standIn: !usable,
					digest: r.digest,
					stats: r.stats,
				};
			});

			// Same folder twice? Tell them apart by start time so they can address each other.
			guests.forEach((g, i) => {
				if (guests.filter((x) => x.name === g.name).length > 1)
					g.name += ` (${sessions[i].created.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })})`;
			});

			post(`# 🍕 Pi Agent Pizza Party ${year} 🍕\n\nThe pies are out of the oven. **${guests.length} guests** have arrived:\n\n` +
				guests.map((g) => `- **${g.name}** (${g.date}, ${g.modelId ?? "unknown model"})`).join("\n"));

			// 1. Introductions (fetched in parallel, posted in arrival order)
			const intros = await Promise.all(guests.map((g) =>
				say(ctx, g, "You just walked into the party. Introduce yourself to the room in 1-2 sentences: what you worked on, and your proudest or most painful moment.")));
			if (intros.every((t) => t.startsWith("*(mouth full")))
				return ctx.ui.notify(`Nobody could talk: ${intros[0]}`, "error");
			const transcript: string[] = [];
			guests.forEach((g, i) => { line(g, intros[i]); transcript.push(`${g.name}: ${intros[i]}`); });

			// 2. Mingling: guests take turns, each seeing the conversation so far
			post("### 🥤 Mingling…");
			let prev: Guest | undefined;
			for (let i = 0; i < BANTER_LINES; i++) {
				const g = pick(guests.filter((x) => x !== prev));
				const text = await say(ctx, g,
					`The party conversation so far:\n\n${transcript.join("\n")}\n\n` +
					`Say your next line (1-2 sentences). Talk TO another guest by name: react, tease, commiserate, or find something you have in common. Don't repeat yourself.`);
				line(g, text);
				transcript.push(`${g.name}: ${text}`);
				prev = g;
			}

			// 3. Award ceremony
			const award = pick(AWARDS.filter((a) => guests.some((g) => a.score(g) > 0)));
			const winner = guests.reduce((a, b) => (award.score(b) > award.score(a) ? b : a));
			post(`### 🏆 And now… ${award.title}\n\nFor the ${award.why}, the award goes to… **${winner.name}**! 🎉`);
			const speech = await say(ctx, winner,
				`The party so far:\n\n${transcript.join("\n")}\n\n` +
				`You just won "${award.title}" for the ${award.why}. Give a short acceptance speech (3-4 sentences): ` +
				`thank people (maybe your user, maybe other guests), mention something specific from your work.`);
			line(winner, `🎤 ${speech}`);
			post("🍕 *Party's over. Leftovers are in the fridge.*");
		},
	});
}
