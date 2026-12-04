/*---------------------------------------------------------------------------------------------
 *  Mobius — unit tests for intent-based preset agent auto-router
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import {
	AgentRouteCandidateInput,
	rankPresetAgents,
	routePresetAgents,
} from '../../browser/continueAgentRouter.js';

function agent(name: string, description: string, instructions?: string): AgentRouteCandidateInput {
	return {
		name,
		description,
		uri: URI.file(`/app/resources/mobius-ecc/agents/${name}.md`),
		enabled: true,
		instructions,
	};
}

const SAMPLE_PRESET_AGENTS: readonly AgentRouteCandidateInput[] = [
	agent('security-reviewer', 'Security vulnerability detection and remediation specialist. Audits auth, OWASP, XSS, SQL injection, and secrets.'),
	agent('code-reviewer', 'Expert code review specialist. Reviews code for quality, security, and maintainability.'),
	agent('typescript-reviewer', 'TypeScript code review specialist for strict types, async patterns, and Node/TS best practices.'),
	agent('fsharp-reviewer', 'F# functional programming code review specialist.'),
	agent('architect', 'Software architecture specialist for system design, scalability, and technical decision-making.'),
	agent('planner', 'Expert planning specialist for complex features and refactoring roadmaps.'),
	agent('build-error-resolver', 'Build and TypeScript compile error resolution specialist.'),
	agent('tdd-guide', 'Test-Driven Development specialist enforcing write-tests-first and unit test coverage.'),
	agent('e2e-runner', 'End-to-end testing specialist using Playwright and full-feature verification.'),
	agent('refactor-cleaner', 'Refactoring and dead code cleanup specialist.'),
	agent('database-reviewer', 'PostgreSQL and SQL database schema, migration, index, and slow query specialist.'),
	agent('performance-optimizer', 'Performance profiling, latency reduction, and memory leak optimization specialist.'),
	agent('PPT', 'Create, generate, and beautify presentations and slide decks.'),
	agent('Chip', 'Design FPGA samplers with RTL, synth, and UART tokens.'),
	agent('Plan', 'Generate an implementation plan without making edits.'),
];

suite('ContinueAgentRouter', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('auto-activates security-reviewer for EN and ZH security audit prompts', () => {
		const en = rankPresetAgents('Please perform a security audit on our auth endpoints for XSS and SQL injection', SAMPLE_PRESET_AGENTS);
		assert.ok(en.length > 0);
		assert.strictEqual(en[0].name, 'security-reviewer');
		assert.strictEqual(en[0].activation, 'auto-activated');

		const zh = rankPresetAgents('帮我做一次代码安全审计，检查权限漏洞', SAMPLE_PRESET_AGENTS);
		assert.ok(zh.length > 0);
		assert.strictEqual(zh[0].name, 'security-reviewer');
		assert.strictEqual(zh[0].activation, 'auto-activated');
	});

	test('strict language gating prevents fsharp-reviewer from leaking into TypeScript reviews', () => {
		const ts = rankPresetAgents('帮我做一次TypeScript代码审查，检查类型和改动质量', SAMPLE_PRESET_AGENTS, {
			projectContext: { primary: 'typescript', languages: ['typescript'], frameworks: [] },
			eccHintAgents: ['fsharp-reviewer', 'code-reviewer'],
		});
		assert.ok(ts.length > 0);
		assert.ok(!ts.some(a => a.name === 'fsharp-reviewer'), `fsharp-reviewer must be gated out, got: ${ts.map(a => a.name).join(', ')}`);
		assert.ok(ts[0].name === 'typescript-reviewer' || ts[0].name === 'code-reviewer');
	});

	test('routes architecture, database, build error, and E2E prompts to matching preset agents', () => {
		const arch = rankPresetAgents('帮我设计这个微服务系统的整体技术架构方案', SAMPLE_PRESET_AGENTS);
		assert.strictEqual(arch[0]?.name, 'architect');
		assert.strictEqual(arch[0]?.activation, 'auto-activated');

		const db = rankPresetAgents('优化 PostgreSQL 数据库慢查询和表结构索引', SAMPLE_PRESET_AGENTS);
		assert.strictEqual(db[0]?.name, 'database-reviewer');
		assert.strictEqual(db[0]?.activation, 'auto-activated');

		const build = rankPresetAgents('修复这个项目的编译报错和构建失败问题', SAMPLE_PRESET_AGENTS);
		assert.strictEqual(build[0]?.name, 'build-error-resolver');
		assert.strictEqual(build[0]?.activation, 'auto-activated');

		const e2e = rankPresetAgents('帮我跑端到端测试并验证所有功能无误可用', SAMPLE_PRESET_AGENTS);
		assert.strictEqual(e2e[0]?.name, 'e2e-runner');
		assert.strictEqual(e2e[0]?.activation, 'auto-activated');
	});

	test('routes mode-coupled PPT and Chip agents accurately', () => {
		const ppt = rankPresetAgents('帮我做一份人工智能发展历程的PPT幻灯片', SAMPLE_PRESET_AGENTS, { routedMode: 'ppt' });
		assert.strictEqual(ppt[0]?.name, 'PPT');
		assert.strictEqual(ppt[0]?.activation, 'auto-activated');

		const chip = rankPresetAgents('在chip-design里检查FPGA Verilog RTL', SAMPLE_PRESET_AGENTS, { routedMode: 'chip' });
		assert.strictEqual(chip[0]?.name, 'Chip');
		assert.strictEqual(chip[0]?.activation, 'auto-activated');
	});

	test('explicit /agent or name mention takes highest priority', () => {
		const explicit = rankPresetAgents('/refactor-cleaner clean up dead imports in this module', SAMPLE_PRESET_AGENTS);
		assert.strictEqual(explicit[0]?.name, 'refactor-cleaner');
		assert.strictEqual(explicit[0]?.activation, 'explicit');
	});

	test('does not auto-activate specialist agents for greetings, status questions, or pure web search', () => {
		assert.deepStrictEqual(rankPresetAgents('hi', SAMPLE_PRESET_AGENTS), []);
		assert.deepStrictEqual(rankPresetAgents('你好', SAMPLE_PRESET_AGENTS), []);
		assert.deepStrictEqual(rankPresetAgents('进展如何，登录成功了吗？', SAMPLE_PRESET_AGENTS), []);
		assert.deepStrictEqual(rankPresetAgents('Please search the latest Node.js LTS release', SAMPLE_PRESET_AGENTS), []);
	});

	test('routePresetAgents loads active agent instructions and builds active + catalog prompt blocks', async () => {
		const result = await routePresetAgents(
			{ message: '帮我做一次安全审计并排查鉴权漏洞' },
			{
				getCustomAgents: async () => SAMPLE_PRESET_AGENTS.map(a => ({
					uri: a.uri,
					name: a.name,
					description: a.description,
					enabled: true,
					agentInstructions: { content: `You are ${a.name}. Apply strict checklists.`, toolReferences: [] },
				})),
			} as any,
			{ readFile: async () => ({ value: { toString: () => '' } }) } as any,
			new NullLogService(),
			CancellationToken.None,
		);

		assert.strictEqual(result.activeAgent?.name, 'security-reviewer');
		assert.ok(result.activeAgentPrompt?.includes('<active-agent name="security-reviewer"'));
		assert.ok(result.activeAgentPrompt?.includes('Apply strict checklists.'));
		assert.ok(result.agentsCatalogPrompt?.includes('<available-agents>'));
		assert.ok(result.agentsCatalogPrompt?.includes('security-reviewer [ACTIVE]'));
	});
});
