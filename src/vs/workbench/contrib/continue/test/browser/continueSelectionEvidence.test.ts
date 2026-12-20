/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import {
	formatAutoRoutingCard,
	formatEccPreflight,
	formatLiveCapabilityBadge,
	formatRoutingCandidates,
	formatSelectionEvidence,
	formatSelfEvolvedSkillBadge,
	SelectionEvidenceTracker,
	selectionEvidenceForTool,
	shouldShowEccPreflight,
} from '../../browser/continueSelectionEvidence.js';
import { extractAssistantHistoryText } from '../../browser/continueDeepSeekHarness.js';

suite('Continue selection evidence', () => {
	test('shows candidates separately and reports unused capabilities without claiming adoption', () => {
		assert.ok(formatRoutingCandidates(['review', 'review'], ['reviewer']).includes('suggested skills: review;'));
		const tracker = new SelectionEvidenceTracker();
		tracker.add({ kind: 'skill', name: 'broken', outcome: 'failure', tool: 'ecc_skill' });
		assert.ok(tracker.summary().includes('skills read/in context: none'));
		tracker.add({ kind: 'agent-profile', name: 'reviewer', outcome: 'success', tool: 'read_file' });
		assert.ok(tracker.summary().includes('agent profiles read: reviewer'));
		assert.ok(tracker.summary().includes('agents invoked successfully: none'));
	});
	ensureNoDisposablesAreLeakedInTestSuite();
	const cwd = URI.file('C:/workspace');
	const ecc = URI.file('C:/ecc');

	test('records a successful skill read with its resolved path', () => {
		const event = selectionEvidenceForTool('read_file', JSON.stringify({ filepath: 'skills/verification-loop/SKILL.md' }), true, cwd);
		assert.strictEqual(event?.kind, 'skill');
		assert.strictEqual(event?.name, 'verification-loop');
		assert.strictEqual(event?.outcome, 'success');
		assert.strictEqual(event?.path?.replace(/\\/g, '/'), URI.joinPath(cwd, 'skills/verification-loop/SKILL.md').fsPath.replace(/\\/g, '/'));
	});

	test('records failure and ignores unrelated files and missing paths', () => {
		assert.strictEqual(selectionEvidenceForTool('read_file_range', { filePath: 'skills/demo/SKILL.md' }, false, cwd)?.outcome, 'failure');
		assert.strictEqual(selectionEvidenceForTool('read_file', { path: 'README.md' }, true, cwd), undefined);
		assert.strictEqual(selectionEvidenceForTool('read_file', {}, true, cwd), undefined);
	});

	test('tracks ECC skill and its real root, without inventing a root', () => {
		const event = selectionEvidenceForTool('ecc_skill', { skill_name: 'verification-loop' }, true, cwd, ecc);
		assert.strictEqual(event?.path, URI.joinPath(ecc, 'skills', 'verification-loop', 'SKILL.md').fsPath);
		assert.strictEqual(selectionEvidenceForTool('ecc_skill', { skill_name: 'x' }, false)?.path, undefined);
		assert.strictEqual(selectionEvidenceForTool('ecc_skill', {}, true, cwd, ecc), undefined);
	});

	test('reports the requested agent only for an actual tool call', () => {
		const event = selectionEvidenceForTool('runSubagent', { agentName: 'code-reviewer', description: 'Review changes' }, true);
		assert.strictEqual(event?.kind, 'agent');
		assert.strictEqual(event?.name, 'code-reviewer');
		assert.strictEqual(event?.outcome, 'success');
		assert.strictEqual(selectionEvidenceForTool('runSubagent', {}, false)?.name, '');
		assert.strictEqual(selectionEvidenceForTool('ecc_consult', { query: 'code-reviewer' }, true), undefined);
	});

	test('distinguishes reading an ECC agent profile from invoking an agent', () => {
		const path = URI.joinPath(ecc, 'agents', 'code-reviewer.md').fsPath;
		const event = selectionEvidenceForTool('read_file', { path }, true, cwd, ecc);
		assert.strictEqual(event?.kind, 'agent-profile');
		assert.strictEqual(event?.name, 'code-reviewer');
		assert.strictEqual(event?.path, path);
		assert.strictEqual(selectionEvidenceForTool('read_file', { path: '/elsewhere/agents/code-reviewer.md' }, true, cwd, ecc), undefined);
		const tracker = new SelectionEvidenceTracker();
		assert.ok(tracker.add(event!));
		assert.ok(!tracker.has('agent'));
	});

	test('deduplicates within a request, but reports failure then success independently', () => {
		const tracker = new SelectionEvidenceTracker();
		const failed = selectionEvidenceForTool('ecc_skill', { skill_name: 'demo' }, false)!;
		const success = selectionEvidenceForTool('ecc_skill', { skill_name: 'demo' }, true)!;
		assert.ok(tracker.add(failed));
		assert.ok(!tracker.add(failed));
		assert.ok(tracker.add(success));
		assert.ok(tracker.has('skill'));
		assert.ok(!tracker.has('agent'));
		assert.ok(new SelectionEvidenceTracker().add(failed));
	});

	test('shows successful stack detection without prematurely emitting routing candidates', () => {
		assert.strictEqual(shouldShowEccPreflight(true), true);
		assert.strictEqual(shouldShowEccPreflight(false), true);
		const text = formatEccPreflight({ ok: true, summary: 'Active', matchedSkills: ['react-patterns'], matchedAgents: ['reviewer'], projectType: { primary: 'typescript', languages: ['typescript'], frameworks: ['react'] } });
		assert.ok(text.includes('detected stack: typescript, react'));
		assert.ok(!text.includes('suggested skills:'));
		assert.ok(!text.includes('ECC agent profiles:'));
		assert.ok(!text.includes('decides whether to use'));
		const candidates = formatRoutingCandidates(['frontend-design', 'react-patterns'], ['reviewer']);
		assert.ok(candidates.includes('suggested skills: frontend-design, react-patterns'));
		assert.ok(candidates.includes('ECC agent profiles: reviewer'));
	});

	test('formats concise, distinct selection outcomes and preserves paths', () => {
		const path = URI.joinPath(cwd, 'skills', 'demo', 'SKILL.md').fsPath;
		assert.strictEqual(formatSelectionEvidence({ kind: 'skill', outcome: 'success', name: 'demo', path, tool: 'explicit-context' }), `Skill in context: demo (${path})`);
		assert.strictEqual(formatSelectionEvidence({ kind: 'skill', outcome: 'success', name: 'demo', path, tool: 'read_file' }), `Skill read: demo (${path})`);
		assert.strictEqual(formatSelectionEvidence({ kind: 'skill', outcome: 'failure', name: 'demo', path, tool: 'read_file' }), `Skill read failed: demo (${path})`);
		assert.strictEqual(formatSelectionEvidence({ kind: 'agent-profile', outcome: 'success', name: 'reviewer', path, tool: 'read_file' }), `Agent profile read: reviewer (${path})`);
		assert.strictEqual(formatSelectionEvidence({ kind: 'agent', outcome: 'success', name: 'reviewer', tool: 'runSubagent' }), 'Agent tool completed: reviewer (runSubagent)');
		assert.strictEqual(formatSelectionEvidence({ kind: 'agent', outcome: 'failure', name: '', tool: 'runSubagent' }), 'Agent tool failed: not specified (runSubagent)');
		assert.strictEqual(formatSelectionEvidence({ kind: 'skill', outcome: 'success', name: 'demo', path, tool: 'auto-routed-context' }), `Skill auto-activated: demo (${path})`);
		assert.strictEqual(formatSelectionEvidence({ kind: 'agent-profile', outcome: 'success', name: 'security-reviewer', path, tool: 'auto-routed-agent' }), `Agent auto-activated: security-reviewer (${path})`);
	});

	test('recognizes use_skill, skill, use_agent, and *.agent.md tool invocations', () => {
		const skillEvt = selectionEvidenceForTool('use_skill', { skill_name: 'security-review' }, true, cwd, ecc);
		assert.strictEqual(skillEvt?.kind, 'skill');
		assert.strictEqual(skillEvt?.name, 'security-review');
		assert.strictEqual(skillEvt?.outcome, 'success');

		const aliasEvt = selectionEvidenceForTool('skill', { name: 'frontend-design' }, true, cwd, ecc);
		assert.strictEqual(aliasEvt?.kind, 'skill');
		assert.strictEqual(aliasEvt?.name, 'frontend-design');

		const agentEvt = selectionEvidenceForTool('use_agent', { agent_name: 'architect' }, true, cwd, ecc);
		assert.strictEqual(agentEvt?.kind, 'agent-profile');
		assert.strictEqual(agentEvt?.name, 'architect');

		const bundledAgentEvt = selectionEvidenceForTool('read_file', { path: 'agents/PPT.agent.md' }, true, cwd, ecc);
		assert.strictEqual(bundledAgentEvt?.kind, 'agent-profile');
		assert.strictEqual(bundledAgentEvt?.name, 'PPT');
	});

	test('formats rich front-end auto-routing card, live badges, and used capabilities summary', () => {
		const skillUri = URI.joinPath(ecc, 'skills', 'security-review', 'SKILL.md');
		const agentUri = URI.joinPath(ecc, 'agents', 'security-reviewer.md');
		const card = formatAutoRoutingCard({
			stack: ['typescript', 'react'],
			activeAgent: { name: 'security-reviewer', uri: agentUri, reason: 'security audit', activation: 'auto-activated' },
			activeSkills: [{ name: 'security-review', uri: skillUri, reason: 'security audit intent', activation: 'auto-activated' }],
			suggestedSkills: [{ name: 'verification-loop', reason: 'optional' }],
			candidateAgents: [{ name: 'code-reviewer' }],
		});
		assert.ok(card);
		assert.strictEqual(card.supportThemeIcons, true);
		assert.ok(card.value.includes('Mobius Auto-Routing'));
		assert.ok(card.value.includes('`security-reviewer`'));
		assert.ok(card.value.includes('`security-review`'));
		assert.ok(card.value.includes('`verification-loop`'));
		assert.ok(card.value.includes('`code-reviewer`'));
		assert.ok(card.value.includes('typescript, react'));

		const badge = formatLiveCapabilityBadge({ kind: 'skill', outcome: 'success', name: 'security-review', path: skillUri.fsPath, tool: 'use_skill' });
		assert.ok(badge.value.includes('`security-review`'));
		assert.ok(badge.value.includes('Using skill'));
		assert.ok(badge.value.includes('$(book)'));

		const tracker = new SelectionEvidenceTracker();
		assert.strictEqual(tracker.formatCapabilitiesUsedSummary(), undefined);
		tracker.add({ kind: 'agent-profile', outcome: 'success', name: 'security-reviewer', path: agentUri.fsPath, tool: 'auto-routed-agent' });
		tracker.add({ kind: 'skill', outcome: 'success', name: 'security-review', path: skillUri.fsPath, tool: 'auto-routed-context' });
		tracker.add({ kind: 'agent', outcome: 'success', name: 'code-reviewer', tool: 'runSubagent' });
		const summary = tracker.formatCapabilitiesUsedSummary();
		assert.ok(summary);
		assert.ok(summary.value.includes('Used in this turn'));
		assert.ok(summary.value.includes('`security-reviewer`'));
		assert.ok(summary.value.includes('`security-review`'));
		assert.ok(summary.value.includes('`code-reviewer`'));
	});

	test('reports none and unactivated suggested skills when routing ran without skill adoption', () => {
		const tracker = new SelectionEvidenceTracker();
		const stackOnly = tracker.formatCapabilitiesUsedSummary({ stack: ['python'] });
		assert.ok(stackOnly);
		assert.ok(stackOnly.value.includes('Used in this turn'));
		assert.ok(stackOnly.value.includes('none'));

		const unusedSuggested = tracker.formatCapabilitiesUsedSummary({
			stack: ['python'],
			suggestedSkills: [{ name: 'doc-writer' }, { name: 'pytest-helper' }],
		});
		assert.ok(unusedSuggested);
		assert.ok(unusedSuggested.value.includes('none'));
		assert.ok(unusedSuggested.value.includes('`doc-writer`'));
		assert.ok(unusedSuggested.value.includes('`pytest-helper`'));
		assert.ok(unusedSuggested.value.includes('not activated'));

		tracker.add({ kind: 'skill', outcome: 'success', name: 'doc-writer', tool: 'use_skill' });
		const partial = tracker.formatCapabilitiesUsedSummary({
			suggestedSkills: [{ name: 'doc-writer' }, { name: 'pytest-helper' }],
		});
		assert.ok(partial);
		assert.ok(partial.value.includes('`doc-writer`'));
		assert.ok(partial.value.includes('not activated: `pytest-helper`'));
	});

	test('formats self-evolved skill badge with clickable link and action label', () => {
		const created = formatSelfEvolvedSkillBadge({
			name: 'optical-disc-analysis',
			path: URI.joinPath(cwd, '.agents/skills/auto/optical-disc-analysis/SKILL.md').fsPath,
			created: true,
			description: 'Use when analyzing holographic storage tradeoffs',
		});
		assert.strictEqual(created.supportThemeIcons, true);
		assert.ok(created.value.includes('New Skill Learned'));
		assert.ok(created.value.includes('created'));
		assert.ok(created.value.includes('`optical-disc-analysis`'));

		const updated = formatSelfEvolvedSkillBadge({
			name: 'optical-disc-analysis',
			path: URI.joinPath(cwd, '.agents/skills/auto/optical-disc-analysis/SKILL.md').fsPath,
			created: false,
		});
		assert.ok(updated.value.includes('updated'));
	});

	test('extractAssistantHistoryText strips thinking traces and Mobius UI chrome', () => {
		const extracted = extractAssistantHistoryText([
			{ kind: 'markdownContent', content: { value: '> $(sparkle) **Mobius Auto-Routing** · Stack: `python`  \n> $(lightbulb) **Suggested Skills:** `python-patterns`\n\n' } },
			{ kind: 'markdownContent', content: { value: '> $(layers) **Mobius Workspace Stack:** `python`\n\n' } },
			{ kind: 'thinking', value: 'The user is asking who I am. I should answer simply.' },
			{ kind: 'markdownContent', content: { value: '$(book) **Using skill:** `python-patterns`\n\n' } },
			{ kind: 'markdownContent', content: { value: '我是 Mobius Agent。' } },
			{ kind: 'markdownContent', content: { value: '\n\n---\n$(info) **Used in this turn** — **Skills:** none\n' } },
			{ kind: 'markdownContent', content: { value: '\n\n$(sync~spin) **Generating new skill...**\n' } },
			{ kind: 'markdownContent', content: { value: '\n\n$(sparkle) **New Skill Learned** (created): `demo-skill`\n' } },
		]);
		assert.strictEqual(extracted, '我是 Mobius Agent。');
	});
});
