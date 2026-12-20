/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { normalizeToolArguments, resolveToolPath, toolPathArgument } from './continueToolPaths.js';

export interface SelectionEvidence {
	readonly kind: 'skill' | 'agent' | 'agent-profile';
	readonly outcome: 'success' | 'failure';
	readonly name: string;
	readonly path?: string;
	readonly tool: string;
}

export interface AutoRoutingCardItem {
	readonly name: string;
	readonly uri?: URI;
	readonly path?: string;
	readonly reason?: string;
	readonly description?: string;
	readonly activation?: 'explicit' | 'auto-activated' | 'suggested' | 'candidate';
}

export interface AutoRoutingCardInput {
	readonly activeAgent?: AutoRoutingCardItem;
	readonly activeSkills: readonly AutoRoutingCardItem[];
	readonly suggestedSkills?: readonly AutoRoutingCardItem[];
	readonly candidateAgents?: readonly AutoRoutingCardItem[];
	readonly stack?: readonly string[];
}

/** Preflight recommendations are visible for both foreground and background execution. */
export function shouldShowEccPreflight(_ok: boolean): boolean {
	return true;
}

export function formatEccPreflight(result: { ok: boolean; summary: string; matchedSkills?: readonly string[]; matchedAgents?: readonly string[]; projectType?: { primary?: string; languages?: readonly string[]; frameworks?: readonly string[] } }): string {
	if (!result.ok) { return result.summary; }
	const stack = extractStackLabels(result.projectType);
	return localize('continue.ecc.visiblePreflight', 'ECC preflight — detected stack: {0}.', stack.join(', ') || localize('continue.ecc.unknownStack', 'not identified'));
}

export function extractStackLabels(projectType?: { primary?: string; languages?: readonly string[]; frameworks?: readonly string[] }): string[] {
	if (!projectType) {
		return [];
	}
	return [...new Set(
		[projectType.primary, ...(projectType.languages ?? []), ...(projectType.frameworks ?? [])]
			.filter((s): s is string => !!s && s !== 'unknown'),
	)];
}

function formatCapabilityLink(item: AutoRoutingCardItem): string {
	const safeName = item.name.replace(/[[\]`<>]/g, '');
	const tooltipRaw = item.reason || item.description || item.path || '';
	const tooltip = tooltipRaw.replace(/["\r\n]/g, ' ').trim().slice(0, 140);
	const uri = item.uri ?? (item.path ? URI.file(item.path) : undefined);
	if (uri) {
		const titlePart = tooltip ? ` "${tooltip}"` : '';
		return `[\`${safeName}\`](${uri.toString()}${titlePart})`;
	}
	return `\`${safeName}\``;
}

/**
 * Format a compact, clickable front-end chat card displaying automatically matched
 * and activated Mobius preset skills and specialist agents for the current turn.
 */
export function formatAutoRoutingCard(input: AutoRoutingCardInput): MarkdownString | undefined {
	const stack = (input.stack ?? []).filter(Boolean);
	const activeSkills = dedupeCardItems(input.activeSkills);
	const activeSkillNames = new Set(activeSkills.map(s => s.name.toLowerCase()));
	const suggestedSkills = dedupeCardItems(input.suggestedSkills ?? [])
		.filter(s => !activeSkillNames.has(s.name.toLowerCase()));
	const activeAgent = input.activeAgent;
	const candidateAgents = dedupeCardItems(input.candidateAgents ?? [])
		.filter(a => !activeAgent || a.name.toLowerCase() !== activeAgent.name.toLowerCase());

	const hasAnyRouting = Boolean(activeAgent || activeSkills.length || suggestedSkills.length || candidateAgents.length);
	if (!hasAnyRouting && !stack.length) {
		return undefined;
	}

	const lines: string[] = [];
	const headerStack = stack.length
		? localize('continue.routing.headerWithStack', '$(sparkle) **Mobius Auto-Routing** · Stack: `{0}`', stack.join(', '))
		: localize('continue.routing.header', '$(sparkle) **Mobius Auto-Routing**');
	lines.push(`> ${headerStack}`);

	if (activeAgent) {
		const statusTag = activeAgent.activation === 'explicit'
			? localize('continue.routing.tagExplicit', 'explicit')
			: localize('continue.routing.tagAuto', 'auto-activated');
		const reasonSuffix = activeAgent.reason ? ` — ${activeAgent.reason}` : '';
		lines.push(`> $(hubot) **${localize('continue.routing.agentLabel', 'Agent')}:** ${formatCapabilityLink(activeAgent)} *(${statusTag}${reasonSuffix})*`);
	}

	if (activeSkills.length) {
		const badges = activeSkills.map(s => formatCapabilityLink(s)).join(', ');
		lines.push(`> $(book) **${localize('continue.routing.skillsActiveLabel', 'Skills Activated')}:** ${badges}`);
	}

	if (suggestedSkills.length) {
		const badges = suggestedSkills.map(s => formatCapabilityLink(s)).join(', ');
		lines.push(`> $(lightbulb) **${localize('continue.routing.skillsSuggestedLabel', 'Suggested Skills')}:** ${badges}`);
	}

	if (candidateAgents.length) {
		const badges = candidateAgents.slice(0, 3).map(a => formatCapabilityLink(a)).join(', ');
		lines.push(`> $(organization) **${localize('continue.routing.agentsAvailableLabel', 'Specialist Agents')}:** ${badges}`);
	}

	if (!hasAnyRouting && stack.length) {
		return new MarkdownString(`> $(layers) **${localize('continue.routing.stackOnly', 'Mobius Workspace Stack')}:** \`${stack.join(', ')}\`\n\n`, {
			isTrusted: true,
			supportThemeIcons: true,
		});
	}

	return new MarkdownString(`${lines.join('  \n')}\n\n`, {
		isTrusted: true,
		supportThemeIcons: true,
	});
}

function dedupeCardItems(items: readonly AutoRoutingCardItem[]): AutoRoutingCardItem[] {
	const seen = new Set<string>();
	const out: AutoRoutingCardItem[] = [];
	for (const item of items) {
		const key = item.name.trim().toLowerCase();
		if (!key || seen.has(key)) {
			continue;
		}
		seen.add(key);
		out.push(item);
	}
	return out;
}

/** User-facing facts, not an assertion that a model followed the instructions. */
export function formatSelectionEvidence(event: SelectionEvidence): string {
	const subject = event.path ? `${event.name} (${event.path})` : event.name;
	if (event.kind === 'skill') {
		if (event.outcome === 'failure') {
			return localize('continue.selection.skillFailed', 'Skill read failed: {0}', subject);
		}
		if (event.tool === 'auto-routed-context') {
			return localize('continue.selection.skillAutoActivated', 'Skill auto-activated: {0}', subject);
		}
		return event.tool === 'explicit-context' || event.tool === 'ppt-mode-context'
			? localize('continue.selection.skillIncluded', 'Skill in context: {0}', subject)
			: localize('continue.selection.skillRead', 'Skill read: {0}', subject);
	}
	if (event.kind === 'agent-profile') {
		if (event.outcome === 'failure') {
			return localize('continue.selection.profileFailed', 'Agent profile read failed: {0}', subject);
		}
		return event.tool === 'auto-routed-agent'
			? localize('continue.selection.profileAutoActivated', 'Agent auto-activated: {0}', subject)
			: localize('continue.selection.profileRead', 'Agent profile read: {0}', subject);
	}
	const agent = event.name || localize('continue.selection.agentUnspecified', 'not specified');
	return event.outcome === 'success'
		? localize('continue.selection.agentCompleted', 'Agent tool completed: {0} ({1})', agent, event.tool)
		: localize('continue.selection.agentFailed', 'Agent tool failed: {0} ({1})', agent, event.tool);
}

/** Compact rich inline badge for mid-turn skill/agent tool calls in the chat area. */
export function formatLiveCapabilityBadge(event: SelectionEvidence): MarkdownString {
	const link = formatCapabilityLink({ name: event.name || localize('continue.selection.agentUnspecified', 'not specified'), path: event.path });
	let text: string;
	if (event.kind === 'skill') {
		text = event.outcome === 'success'
			? `$(book) **${localize('continue.live.skillUsed', 'Skill called')}:** ${link}`
			: `$(warning) **${localize('continue.live.skillFailed', 'Skill load failed')}:** ${link}`;
	} else if (event.kind === 'agent-profile') {
		text = event.outcome === 'success'
			? `$(hubot) **${localize('continue.live.agentProfileUsed', 'Agent profile loaded')}:** ${link}`
			: `$(warning) **${localize('continue.live.agentProfileFailed', 'Agent profile failed')}:** ${link}`;
	} else {
		text = event.outcome === 'success'
			? `$(organization) **${localize('continue.live.subagentCompleted', 'Agent invoked')}:** ${link}`
			: `$(warning) **${localize('continue.live.subagentFailed', 'Agent call failed')}:** ${link}`;
	}
	return new MarkdownString(`${text}\n\n`, { isTrusted: true, supportThemeIcons: true });
}

/** Classify only observed tool invocations; recommendations are deliberately not evidence. */
export function selectionEvidenceForTool(name: string, parameters: unknown, ok: boolean, cwd?: URI, eccRoot?: URI): SelectionEvidence | undefined {
	const args = normalizeToolArguments(parameters);
	const normalized = name.toLowerCase().replace(/[_-]/g, '');
	const outcome = ok ? 'success' : 'failure';
	if (normalized === 'eccskill') {
		const skillName = typeof args.skill_name === 'string' ? args.skill_name.trim() : '';
		if (!skillName) { return undefined; }
		return { kind: 'skill', outcome, name: skillName, path: eccRoot ? URI.joinPath(eccRoot, 'skills', skillName, 'SKILL.md').fsPath : undefined, tool: name };
	}
	if (normalized === 'useskill' || normalized === 'skill' || normalized === 'readskill') {
		const rawSkill = args.skill_name ?? args.skillName ?? args.name ?? args.skill;
		const skillName = typeof rawSkill === 'string' ? rawSkill.trim() : '';
		if (!skillName) { return undefined; }
		return { kind: 'skill', outcome, name: skillName, tool: name };
	}
	if (normalized === 'useagent') {
		const rawAgent = args.agent_name ?? args.agentName ?? args.name ?? args.agent;
		const agentName = typeof rawAgent === 'string' ? rawAgent.trim() : '';
		if (!agentName) { return undefined; }
		return { kind: 'agent-profile', outcome, name: agentName, tool: name };
	}
	if (normalized === 'readfile' || normalized === 'readfilerange') {
		const rawPath = toolPathArgument(args);
		if (!rawPath) { return undefined; }
		let path = rawPath;
		try { path = resolveToolPath(cwd, rawPath).fsPath; } catch { /* Preserve the attempted path. */ }
		const parts = path.replace(/\\/g, '/').split('/');
		if (/(?:^|[\\/])SKILL\.md$/i.test(path)) {
			return { kind: 'skill', outcome, name: parts.at(-2) || 'SKILL.md', path, tool: name };
		}
		if (/\.agent\.md$/i.test(path)) {
			return { kind: 'agent-profile', outcome, name: (parts.at(-1) || '').replace(/\.agent\.md$/i, ''), path, tool: name };
		}
		if (eccRoot && /\.md$/i.test(path)) {
			const parent = parts.slice(0, -1).join('/').toLowerCase();
			const agentsDir = URI.joinPath(eccRoot, 'agents').fsPath.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
			if (parent === agentsDir) {
				return { kind: 'agent-profile', outcome, name: (parts.at(-1) || '').replace(/\.md$/i, ''), path, tool: name };
			}
		}
		return undefined;
	}
	if (['runsubagent', 'executionsubagent', 'searchsubagent', 'exploresubagent'].includes(normalized)) {
		const agentName = typeof args.agentName === 'string' && args.agentName.trim() ? args.agentName.trim() : '';
		return { kind: 'agent', outcome, name: agentName, tool: name };
	}
	return undefined;
}

/** Deduplicate repeated outcomes while still reporting a failure followed by success. */
export class SelectionEvidenceTracker {
	private readonly seen = new Set<string>();
	private readonly kinds = new Set<SelectionEvidence['kind']>();
	private readonly successful = new Map<SelectionEvidence['kind'], Map<string, string | undefined>>();

	add(event: SelectionEvidence): boolean {
		this.kinds.add(event.kind);
		if (event.outcome === 'success') {
			const entries = this.successful.get(event.kind) ?? new Map<string, string | undefined>();
			const label = event.name || event.tool;
			if (!entries.has(label) || (!entries.get(label) && event.path)) {
				entries.set(label, event.path);
			}
			this.successful.set(event.kind, entries);
		}
		const key = JSON.stringify([event.kind, event.outcome, event.name, event.path, event.tool]);
		if (this.seen.has(key)) { return false; }
		this.seen.add(key);
		return true;
	}

	has(kind: SelectionEvidence['kind']): boolean { return this.kinds.has(kind); }

	getSuccessful(kind: SelectionEvidence['kind']): readonly { readonly name: string; readonly path?: string }[] {
		const entries = this.successful.get(kind);
		if (!entries) {
			return [];
		}
		return [...entries.entries()].map(([name, path]) => ({ name, path }));
	}

	hasAnySuccessful(): boolean {
		return (this.successful.get('skill')?.size ?? 0) > 0
			|| (this.successful.get('agent-profile')?.size ?? 0) > 0
			|| (this.successful.get('agent')?.size ?? 0) > 0;
	}

	summary(): string {
		const names = (kind: SelectionEvidence['kind']) => [...(this.successful.get(kind)?.keys() ?? [])].join(', ') || localize('continue.selection.none', 'none');
		return localize('continue.selection.summary', 'Selection results — skills read/in context: {0}; agent profiles read: {1}; agents invoked successfully: {2}. Routing suggestions alone do not count as use.', names('skill'), names('agent-profile'), names('agent'));
	}

	/** Rich Markdown footer summarizing skills & agents actually activated/called in this turn. */
	formatCapabilitiesUsedSummary(options?: { readonly suggestedSkills?: readonly AutoRoutingCardItem[]; readonly stack?: readonly string[] }): MarkdownString | undefined {
		const skills = this.getSuccessful('skill');
		const profiles = this.getSuccessful('agent-profile');
		const subagents = this.getSuccessful('agent');
		const suggested = dedupeCardItems(options?.suggestedSkills ?? []);
		const stack = (options?.stack ?? []).filter(Boolean);
		const usedSkillNames = new Set(skills.map(s => s.name.trim().toLowerCase()));
		const unusedSuggested = suggested.filter(s => !usedSkillNames.has(s.name.trim().toLowerCase()));

		if (!skills.length && !profiles.length && !subagents.length) {
			if (!suggested.length && !stack.length) {
				return undefined;
			}
			const unusedNote = unusedSuggested.length
				? ` *(${localize('continue.summary.suggestedNotActivated', 'suggested: {0} — not activated', unusedSuggested.map(s => `\`${s.name.replace(/[[\]`<>]/g, '')}\``).join(', '))})*`
				: '';
			return new MarkdownString(
				`\n\n---\n$(info) **${localize('continue.summary.usedTitle', 'Used in this turn')}** — **${localize('continue.summary.skills', 'Skills')}:** ${localize('continue.selection.none', 'none')}${unusedNote}\n`,
				{ isTrusted: true, supportThemeIcons: true },
			);
		}
		const segments: string[] = [];
		if (profiles.length) {
			segments.push(`**${localize('continue.summary.agent', 'Agent')}:** ${profiles.map(p => formatCapabilityLink({ name: p.name, path: p.path })).join(', ')}`);
		}
		if (skills.length) {
			segments.push(`**${localize('continue.summary.skills', 'Skills')}:** ${skills.map(s => formatCapabilityLink({ name: s.name, path: s.path })).join(', ')}`);
		}
		if (subagents.length) {
			segments.push(`**${localize('continue.summary.subagents', 'Subagents')}:** ${subagents.map(a => `\`${a.name}\``).join(', ')}`);
		}
		const unusedSuffix = unusedSuggested.length
			? ` *(${localize('continue.summary.notActivated', 'not activated: {0}', unusedSuggested.map(s => `\`${s.name.replace(/[[\]`<>]/g, '')}\``).join(', '))})*`
			: '';
		return new MarkdownString(
			`\n\n---\n$(pass-filled) **${localize('continue.summary.usedTitle', 'Used in this turn')}** — ${segments.join(' · ')}${unusedSuffix}\n`,
			{ isTrusted: true, supportThemeIcons: true },
		);
	}
}

/** Rich Markdown card/badge shown when a background self-evolving skill is created or updated. */
export function formatSelfEvolvedSkillBadge(skill: { readonly name: string; readonly path: string; readonly created: boolean; readonly description?: string }): MarkdownString {
	const link = formatCapabilityLink({ name: skill.name, path: skill.path, description: skill.description });
	const action = skill.created
		? localize('continue.selfEvolved.created', 'created')
		: localize('continue.selfEvolved.updated', 'updated');
	return new MarkdownString(
		`\n\n$(sparkle) **${localize('continue.selfEvolved.title', 'New Skill Learned')}** (${action}): ${link} — ${localize('continue.selfEvolved.note', 'saved to auto-skills and will load on matching future tasks.')}\n`,
		{ isTrusted: true, supportThemeIcons: true },
	);
}

export function formatRoutingCandidates(skills: readonly string[], agents: readonly string[]): string {
	const none = localize('continue.selection.none', 'none');
	return localize('continue.selection.candidates', 'Automatic routing — suggested skills: {0}; ECC agent profiles: {1}.', [...new Set(skills)].join(', ') || none, [...new Set(agents)].join(', ') || none);
}
