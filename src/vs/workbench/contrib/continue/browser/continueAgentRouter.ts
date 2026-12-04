/*---------------------------------------------------------------------------------------------
 *  Mobius — Intent-based Auto-Router for Preset Agents (ECC + Mobius Bundled + Workspace)
 *
 *  Matches user prompts against all enabled custom agents using:
 *   1. Explicit /agent-name or direct name mentions
 *   2. Mode-coupled bundled agents (PPT, Chip, Plan)
 *   3. Bilingual (EN + ZH) intent rules + strict language/domain gating
 *   4. In-process hashed n-gram embedding similarity (< 2ms, zero network)
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { URI } from '../../../../base/common/uri.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IChatAgentRequest } from '../../chat/common/participants/chatAgents.js';
import { ICustomAgent, IPromptsService } from '../../chat/common/promptSyntax/service/promptsService.js';
import { cosineSimilarity, embedTextLocal, expandCjkTermsForSkillRouting } from './continueSkillEmbeddings.js';
import { hasWebSearchIntent, isStatusOrConversationalQuery, sanitizeSkillBodyForAgentExecution, stripYamlFrontmatter } from './continueSkillsContext.js';
import type { MobiusRoutableMode } from './continueMobiusModeRouting.js';

/** Minimum score required to automatically activate a specialist preset agent. */
export const AGENT_AUTO_ACTIVATE_THRESHOLD = 9;
/** Minimum score for an agent to appear in the top candidate delegation catalog. */
export const AGENT_CANDIDATE_THRESHOLD = 4.5;
/** Max candidate agents advertised for optional runSubagent / use_agent delegation. */
const MAX_CANDIDATE_AGENTS = 4;
/** Max chars of an auto-activated agent profile body injected into context. */
const ACTIVE_AGENT_BODY_CHAR_BUDGET = 4_500;

export interface AgentProjectContext {
	readonly primary?: string;
	readonly languages?: readonly string[];
	readonly frameworks?: readonly string[];
}

export interface AgentRouteCandidateInput {
	readonly name: string;
	readonly description: string;
	readonly uri: URI;
	readonly enabled?: boolean;
	readonly instructions?: string;
}

export interface RoutedAgentMatch {
	readonly name: string;
	readonly description: string;
	readonly uri: URI;
	readonly path: string;
	readonly score: number;
	readonly reason: string;
	readonly activation: 'explicit' | 'auto-activated' | 'candidate';
	readonly instructions?: string;
}

export interface ContinueAgentRoutingResult {
	/** Primary preset agent automatically activated for this turn. */
	readonly activeAgent?: RoutedAgentMatch;
	/** Top ranked preset agents (including activeAgent) available for delegation. */
	readonly candidateAgents: readonly RoutedAgentMatch[];
	/** Formatted `<active-agent>` block for system/user prompt injection. */
	readonly activeAgentPrompt?: string;
	/** Concise `<available-agents>` catalog so the agent can call runSubagent or use_agent. */
	readonly agentsCatalogPrompt?: string;
}

export interface AgentRoutingOptions {
	readonly routedMode?: MobiusRoutableMode;
	readonly projectContext?: AgentProjectContext;
	readonly eccHintAgents?: readonly string[];
}

/**
 * Strict gating rules: language-specific or niche domain agents MUST NOT match
 * unless the prompt or detected project stack mentions their required signal.
 */
const AGENT_REQUIRED_SIGNALS: Readonly<Record<string, { readonly promptOrStack?: RegExp; readonly promptOnly?: RegExp }>> = {
	'fsharp-reviewer': { promptOrStack: /\b(f#|fsharp|\.fsx?)\b/i },
	'csharp-reviewer': { promptOrStack: /\b(c#|csharp|dotnet|\.cs\b|aspnet)\b/i },
	'ruby-reviewer': { promptOrStack: /\b(ruby|rails|rspec|\.rb\b|gemfile)\b/i },
	'php-reviewer': { promptOrStack: /\b(php|laravel|symfony|composer|\.php\b)\b/i },
	'swift-reviewer': { promptOrStack: /\b(swift|swiftui|xcode|ios|\.swift\b)\b/i },
	'swift-build-resolver': { promptOrStack: /\b(swift|swiftui|xcode|ios|\.swift\b)\b/i },
	'kotlin-reviewer': { promptOrStack: /\b(kotlin|android|\.kt\b)\b/i },
	'kotlin-build-resolver': { promptOrStack: /\b(kotlin|android|\.kt\b)\b/i },
	'java-reviewer': { promptOrStack: /\b(java|spring|maven|gradle|\.java\b)\b/i },
	'java-build-resolver': { promptOrStack: /\b(java|spring|maven|gradle|\.java\b)\b/i },
	'cpp-reviewer': { promptOrStack: /\b(c\+\+|cpp|cmake|clang|gcc|\.(cpp|cc|hpp|cxx)\b)\b/i },
	'cpp-build-resolver': { promptOrStack: /\b(c\+\+|cpp|cmake|clang|gcc|\.(cpp|cc|hpp|cxx)\b)\b/i },
	'go-reviewer': { promptOrStack: /\b(golang|go\.mod|\.go\b)\b|\bgo\s+(code|service|api|module|package|build|test)\b/i },
	'go-build-resolver': { promptOrStack: /\b(golang|go\.mod|\.go\b)\b|\bgo\s+(code|service|api|module|package|build|test)\b/i },
	'rust-reviewer': { promptOrStack: /\b(rust|cargo|tokio|rustc|\.rs\b)\b/i },
	'rust-build-resolver': { promptOrStack: /\b(rust|cargo|tokio|rustc|\.rs\b)\b/i },
	'python-reviewer': { promptOrStack: /\b(python|pytest|pip|poetry|pyproject|\.py\b)\b/i },
	'django-reviewer': { promptOrStack: /\bdjango\b/i },
	'django-build-resolver': { promptOrStack: /\bdjango\b/i },
	'fastapi-reviewer': { promptOrStack: /\b(fastapi|uvicorn|pydantic)\b/i },
	'pytorch-build-resolver': { promptOrStack: /\b(pytorch|torch|cuda)\b/i },
	'dart-build-resolver': { promptOrStack: /\b(dart|flutter|pubspec|\.dart\b)\b/i },
	'flutter-reviewer': { promptOrStack: /\b(dart|flutter|pubspec|\.dart\b)\b/i },
	'harmonyos-app-resolver': { promptOrStack: /\b(harmonyos|arkts|ohos)\b|鸿蒙/i },
	'vue-reviewer': { promptOrStack: /\b(vue|nuxt|pinia|\.vue\b)\b/i },
	'react-reviewer': { promptOrStack: /\b(react|next\.?js|jsx|tsx)\b/i },
	'react-build-resolver': { promptOrStack: /\b(react|next\.?js|jsx|tsx)\b/i },
	'typescript-reviewer': { promptOrStack: /\b(typescript|tsconfig|\.tsx?\b)\b/i },
	'bengali-reviewer': { promptOnly: /\b(bengali|bangla)\b|বাংলা/i },
	'healthcare-reviewer': { promptOnly: /\b(hipaa|fhir|hl7|healthcare|clinical|medical)\b|医疗|临床/i },
	'homelab-architect': { promptOnly: /\b(homelab|proxmox|unraid|truenas|self-?host)\b/i },
	'seo-specialist': { promptOnly: /\b(seo|search\s+engine\s+optimization|sitemap|meta\s+tags)\b|搜索引擎优化/i },
	'marketing-agent': { promptOnly: /\b(marketing|campaign|growth|copywriting|go-to-market)\b|营销|推广/i },
	'opensource-forker': { promptOnly: /\b(open.?source|fork\s+repo)\b|开源分叉/i },
	'opensource-packager': { promptOnly: /\b(open.?source\s+packag|publish\s+package)\b/i },
	'opensource-sanitizer': { promptOnly: /\b(sanitize\s+repo|open.?source\s+sanitiz|secret\s+scrub)\b|开源脱敏/i },
	'gan-evaluator': { promptOnly: /\b(gan|adversarial\s+eval)\b/i },
	'gan-generator': { promptOnly: /\b(gan|adversarial\s+gen)\b/i },
	'gan-planner': { promptOnly: /\b(gan|adversarial\s+plan)\b/i },
	'chip': { promptOnly: /\b(fpga|verilog|rtl|yosys|verilator|arty\s*a7|openxc7|openfpgaloader|chip[\s-]?design)\b|芯片|比特流|烧录/i },
	'ppt': { promptOnly: /\b(ppt|pptx|powerpoint|slide\s*deck|pitch\s*deck|keynote|presentation)\b|幻灯片|演示文稿|课件|胶片/i },
	'chief-of-staff': { promptOnly: /\b(chief\s+of\s+staff|triage\s+inbox|executive\s+brief)\b/i },
	'loop-operator': { promptOnly: /\b(autonomous\s+loop|loop\s+operator)\b/i },
};

interface AgentIntentRule {
	readonly patterns: readonly RegExp[];
	readonly agents: readonly string[];
	readonly reason: string;
	readonly boost: number;
}

const AGENT_INTENT_RULES: readonly AgentIntentRule[] = [
	{
		patterns: [
			/\b(security\s+(audit|review|scan|check|hardening)|vulnerabilit(y|ies)|owasp|xss|csrf|sql\s*injection|pentest|auth\s+bypass|secret\s+leak)\b/i,
			/(安全审计|安全审查|漏洞扫描|漏洞排查|安全检查|安全加固|权限漏洞|鉴权安全)/,
		],
		agents: ['security-reviewer', 'code-reviewer'],
		reason: 'security audit & vulnerability review',
		boost: 12,
	},
	{
		patterns: [
			/\b(code\s*review|review\s+(my|the|this|recent)?\s*(code|changes|diff|pr|pull\s*request)|audit\s+(the\s+)?code)\b/i,
			/(代码审查|代码评审|代码走查|审查.{0,8}(代码|改动|提交|pr)|评审.{0,8}(代码|改动))/i,
		],
		agents: ['code-reviewer', 'typescript-reviewer', 'python-reviewer', 'react-reviewer', 'go-reviewer', 'rust-reviewer', 'java-reviewer', 'vue-reviewer', 'cpp-reviewer'],
		reason: 'code review & quality check',
		boost: 11,
	},
	{
		patterns: [
			/\b(commit\s+review|review\s+commit|pre-?commit\s+review)\b/i,
			/(提交审查|审查提交|检查\s*commit)/i,
		],
		agents: ['commit-reviewer', 'code-reviewer'],
		reason: 'commit quality review',
		boost: 11,
	},
	{
		patterns: [
			/\b(system\s+design|architect(ure|ural)?\s+(design|review|decision|plan)|scalability|high-?level\s+design|technical\s+design|rfc|adr)\b/i,
			/(系统架构|技术架构|微服务架构|整体架构|架构设计|架构评审|架构方案|技术方案|系统设计|模块拆分|可扩展性)/,
		],
		agents: ['architect', 'code-architect', 'planner'],
		reason: 'system architecture & technical design',
		boost: 11,
	},
	{
		patterns: [
			/^\/plan\b/i,
			/\b(implementation\s+plan|execution\s+plan|step-?by-?step\s+plan|roadmap|break\s+down\s+(this|the)\s+task|plan\s+without\s+editing)\b/i,
			/(制定.{0,6}(计划|方案|路线图)|实施计划|任务拆解|分步规划|只规划不改代码)/,
		],
		agents: ['planner', 'plan', 'architect'],
		reason: 'implementation planning & breakdown',
		boost: 10,
	},
	{
		patterns: [
			/\b(build\s+(error|fail|broken)|compile\s+(error|fail)|typecheck\s+fail|tsc\s+error|fix\s+(the\s+)?(build|compile|type)\s+errors?)\b/i,
			/(编译失败|编译报错|构建失败|构建报错|类型错误|打包失败|修复.{0,8}(编译|构建|类型))/,
		],
		agents: ['build-error-resolver', 'react-build-resolver', 'go-build-resolver', 'rust-build-resolver', 'cpp-build-resolver', 'java-build-resolver', 'kotlin-build-resolver', 'swift-build-resolver', 'django-build-resolver', 'pytorch-build-resolver'],
		reason: 'build & compile error resolution',
		boost: 12,
	},
	{
		patterns: [
			/\b(tdd|test-?driven|unit\s*tests?|write\s+tests?\s+for|add\s+test\s+coverage|test\s+suite)\b/i,
			/(测试驱动|单元测试|补全单测|写.{0,6}(单测|单元测试|测试用例)|提高测试覆盖率)/,
		],
		agents: ['tdd-guide', 'pr-test-analyzer'],
		reason: 'TDD & unit test coverage',
		boost: 11,
	},
	{
		patterns: [
			/\b(e2e|end-?to-?end|playwright|smoke\s*test|integration\s*test|browser\s+test|verify\s+all\s+features)\b/i,
			/(端到端测试|冒烟测试|集成测试|全功能测试|测试所有功能|验证.{0,8}功能无误)/,
		],
		agents: ['e2e-runner', 'tdd-guide'],
		reason: 'E2E & verification testing',
		boost: 11,
	},
	{
		patterns: [
			/\b(refactor|dead\s+code|clean\s*up|simplify\s+(this|the)?\s*code|de-?duplicate|remove\s+unused)\b/i,
			/(重构|清理.{0,8}(代码|冗余|死代码)|代码简化|去重|消除重复代码)/,
		],
		agents: ['refactor-cleaner', 'code-simplifier'],
		reason: 'code refactoring & cleanup',
		boost: 10,
	},
	{
		patterns: [
			/\b(performance|optimi[sz]e|latency|bottleneck|profil(e|ing)|memory\s+leak|slow\s+(render|query|startup|response))\b/i,
			/(性能优化|优化性能|卡顿|耗时|瓶颈|内存泄漏|响应慢|加速)/,
		],
		agents: ['performance-optimizer', 'database-reviewer'],
		reason: 'performance optimization & profiling',
		boost: 11,
	},
	{
		patterns: [
			/\b(database|sql(?!\s*injection)|postgres|postgresql|mysql|redis|schema|migration|slow\s+query|index\s+optimization|n\+1)\b/i,
			/(数据库|慢查询|表结构|索引优化|数据库迁移|sql优化)/i,
		],
		agents: ['database-reviewer'],
		reason: 'database & SQL optimization',
		boost: 11,
	},
	{
		patterns: [
			/\b(update\s+(the\s+)?(docs|documentation|readme)|write\s+(api\s+)?docs|changelog|document\s+(this|the))\b/i,
			/(更新文档|写\s*readme|补齐文档|同步文档|编写说明文档)/i,
		],
		agents: ['doc-updater'],
		reason: 'documentation maintenance',
		boost: 10,
	},
	{
		patterns: [
			/\b(explore\s+(the\s+)?codebase|trace\s+(the\s+)?(call|flow|path)|how\s+does\s+.+\s+work\s+in\s+this\s+repo|analyze\s+project\s+structure)\b/i,
			/(梳理.{0,8}(代码|调用链|逻辑|架构)|追踪调用链|分析项目结构|定位.{0,8}源码)/,
		],
		agents: ['code-explorer'],
		reason: 'codebase exploration & tracing',
		boost: 10,
	},
	{
		patterns: [
			/\b(silent\s+failure|swallowed\s+error|empty\s+catch|error\s+handling\s+audit)\b/i,
			/(静默失败|吞异常|错误处理排查|异常被吞)/,
		],
		agents: ['silent-failure-hunter'],
		reason: 'silent failure & error handling audit',
		boost: 12,
	},
	{
		patterns: [
			/\b(type\s+design|typescript\s+types|type\s+safety|strict\s+typing|generic\s+types)\b/i,
			/(类型设计|类型安全|类型收窄|泛型设计)/,
		],
		agents: ['type-design-analyzer', 'typescript-reviewer'],
		reason: 'type design & safety analysis',
		boost: 11,
	},
	{
		patterns: [
			/\b(accessibility|a11y|wcag|aria|screen\s+reader|keyboard\s+navigation)\b/i,
			/(无障碍|可访问性|读屏|键盘导航)/,
		],
		agents: ['a11y-architect'],
		reason: 'accessibility & ARIA architecture',
		boost: 12,
	},
	{
		patterns: [
			/\b(network\s+(error|timeout|troubleshoot|proxy|dns|tls)|curl\s+fail|ssl\s+certificate|connection\s+reset)\b/i,
			/(网络排查|连接超时|代理配置|证书错误|下载中断|网络故障)/,
		],
		agents: ['network-troubleshooter', 'network-architect'],
		reason: 'network troubleshooting & diagnostics',
		boost: 11,
	},
	{
		patterns: [
			/\b(rag\s+pipeline|retrieval\s+augmented|embedding\s+pipeline|vector\s+search\s+review)\b/i,
			/(rag.{0,8}(流水线|检索|优化|审查)|向量检索)/i,
		],
		agents: ['rag-pipeline-reviewer', 'mle-reviewer'],
		reason: 'RAG & retrieval pipeline review',
		boost: 11,
	},
	{
		patterns: [
			/\b(machine\s+learning|pytorch|training\s+loop|model\s+serving|mlops|fine-?tuning|eval\s+harness)\b/i,
			/(机器学习|模型训练|推理优化|微调|模型评测)/,
		],
		agents: ['mle-reviewer', 'agent-evaluator'],
		reason: 'ML engineering & evaluation',
		boost: 11,
	},
	{
		patterns: [
			/\b(agent\s+harness|prompt\s+optimization|skill\s+routing|auto\s*rout(e|ing)|agent\s+evaluat)\b/i,
			/(技能.{0,6}(路由|自动调用)|智能体.{0,6}(路由|优化|评测)|自动路由)/,
		],
		agents: ['harness-optimizer', 'agent-evaluator', 'architect'],
		reason: 'agent harness & routing optimization',
		boost: 11,
	},
];

const TRIVIAL_GREETING_RE = /^(?:hi|hello|hey|yo|thanks|thank\s+you|ok|okay|yes|no|你好|您好|嗨|在吗|谢谢|好的|收到)[!！.。?？\s]*$/i;

function isTrivialOrNonSpecialistQuery(message: string): boolean {
	const trimmed = message.trim();
	if (!trimmed || trimmed.length < 4) {
		return true;
	}
	return TRIVIAL_GREETING_RE.test(trimmed);
}

function buildStackSignalText(projectContext?: AgentProjectContext): string {
	if (!projectContext) {
		return '';
	}
	return [
		projectContext.primary,
		...(projectContext.languages ?? []),
		...(projectContext.frameworks ?? []),
	]
		.filter((s): s is string => typeof s === 'string' && s.trim().length > 0 && s !== 'unknown')
		.join(' ');
}

function passesAgentGate(agentNameLower: string, rawMessage: string, stackText: string): boolean {
	const gate = AGENT_REQUIRED_SIGNALS[agentNameLower];
	if (!gate) {
		return true;
	}
	if (gate.promptOnly) {
		return gate.promptOnly.test(rawMessage);
	}
	if (gate.promptOrStack) {
		return gate.promptOrStack.test(rawMessage) || gate.promptOrStack.test(stackText);
	}
	return true;
}

function collectExplicitAgentNames(message: string): Set<string> {
	const found = new Set<string>();
	for (const match of message.matchAll(/(?:^|\s)[/@]([a-zA-Z][\w-]{1,40})\b/g)) {
		if (match[1]) {
			found.add(match[1].toLowerCase());
		}
	}
	return found;
}

function hasStandaloneAgentName(message: string, agentNameLower: string): boolean {
	const escaped = agentNameLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`(?:^|[^a-z0-9-])${escaped}(?:$|[^a-z0-9-])`, 'i').test(message);
}

function tokenizeSimple(text: string): Set<string> {
	const tokens = new Set<string>();
	const lower = text.toLowerCase();
	for (const m of lower.matchAll(/[a-z0-9][a-z0-9+.#-]{1,}/g)) {
		tokens.add(m[0]);
	}
	const cjk = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
	for (const run of cjk) {
		tokens.add(run);
		for (let i = 0; i < run.length - 1; i++) {
			tokens.add(run.slice(i, i + 2));
		}
	}
	return tokens;
}

/**
 * Pure deterministic ranking of preset agents for a user message.
 * Safe for fast unit testing and zero-latency runtime routing.
 */
export function rankPresetAgents(
	message: string,
	agents: readonly AgentRouteCandidateInput[],
	options?: AgentRoutingOptions,
): RoutedAgentMatch[] {
	const trimmed = message.trim();
	if (!trimmed || !agents.length) {
		return [];
	}

	const enabledAgents = agents.filter(a => a.enabled !== false && a.name.trim().length > 0);
	if (!enabledAgents.length) {
		return [];
	}

	const explicitNames = collectExplicitAgentNames(trimmed);
	const stackText = buildStackSignalText(options?.projectContext);
	const routedMode = options?.routedMode;
	const eccHints = new Set((options?.eccHintAgents ?? []).map(a => a.toLowerCase()));

	if (
		isTrivialOrNonSpecialistQuery(trimmed)
		&& !explicitNames.size
		&& routedMode !== 'ppt'
		&& routedMode !== 'chip'
	) {
		return [];
	}

	if (
		hasWebSearchIntent(trimmed)
		&& !explicitNames.size
		&& routedMode !== 'ppt'
		&& routedMode !== 'chip'
	) {
		return [];
	}

	const conversational = isStatusOrConversationalQuery(trimmed);
	const expanded = expandCjkTermsForSkillRouting(trimmed);
	const queryTokens = tokenizeSimple(expanded);
	const queryVec = embedTextLocal(expanded);

	const results: RoutedAgentMatch[] = [];

	for (const agent of enabledAgents) {
		const nameLower = agent.name.trim().toLowerCase();
		const isExplicit = explicitNames.has(nameLower)
			|| (nameLower.includes('-') && hasStandaloneAgentName(trimmed, nameLower));

		// Mode-coupled agents (PPT / Chip) always pass when mode matched
		const isModeForced = (routedMode === 'ppt' && nameLower === 'ppt')
			|| (routedMode === 'chip' && nameLower === 'chip');

		if (!isExplicit && !isModeForced && !passesAgentGate(nameLower, trimmed, stackText)) {
			continue;
		}

		// Suppress automatic specialist activation on pure conversational questions unless explicitly named.
		if (conversational && !isExplicit && !isModeForced) {
			continue;
		}

		let score = 0;
		let reason = 'semantic & intent match';

		if (isExplicit) {
			score += 50;
			reason = 'explicitly requested agent';
		}

		if (isModeForced) {
			score += 35;
			reason = routedMode === 'ppt' ? 'presentation & slide deck intent' : 'FPGA & chip design intent';
		}

		// Intent rule scoring
		for (const rule of AGENT_INTENT_RULES) {
			if (!rule.patterns.some(p => p.test(trimmed))) {
				continue;
			}
			const idx = rule.agents.indexOf(nameLower);
			if (idx >= 0) {
				// Primary agent in rule gets full boost; secondary gets slightly less;
				// stack-matched language specialist gets a specificity bonus!
				let ruleScore = idx === 0 ? rule.boost : Math.max(rule.boost - 2, 6);
				const gate = AGENT_REQUIRED_SIGNALS[nameLower];
				if (gate?.promptOrStack && gate.promptOrStack.test(trimmed)) {
					// User explicitly named the language/framework (e.g. "TypeScript", "Python", "React")
					ruleScore += 4;
				} else if (gate?.promptOrStack && gate.promptOrStack.test(stackText)) {
					// Workspace stack matches this language specialist
					ruleScore += 1.5;
				}
				if (ruleScore > 0) {
					score += ruleScore;
					if (!isExplicit && !isModeForced) {
						reason = rule.reason;
					}
				}
			}
		}

		// Name token overlap
		const nameTokens = tokenizeSimple(agent.name.replace(/[-_]/g, ' '));
		for (const token of nameTokens) {
			if (token.length >= 3 && queryTokens.has(token)) {
				score += 2.5;
			}
		}

		// Description lexical overlap
		const descTokens = tokenizeSimple(agent.description || '');
		let descHits = 0;
		for (const token of descTokens) {
			if (token.length >= 4 && queryTokens.has(token)) {
				descHits++;
				score += 0.7;
			}
		}
		if (descHits >= 3) {
			score += 1.5;
		}

		// Hashed n-gram semantic similarity
		if (queryVec) {
			const agentVec = embedTextLocal(`${agent.name} ${agent.description || ''}`);
			if (agentVec) {
				const sim = cosineSimilarity(queryVec, agentVec);
				if (sim > 0.15) {
					score += sim * 10;
				}
			}
		}

		// Modest corroboration bonus when ECC preflight also suggested this gated agent
		if (eccHints.has(nameLower) && score >= 2) {
			score += 2.5;
		}

		if (score >= AGENT_CANDIDATE_THRESHOLD) {
			const activation: RoutedAgentMatch['activation'] = isExplicit
				? 'explicit'
				: (score >= AGENT_AUTO_ACTIVATE_THRESHOLD ? 'auto-activated' : 'candidate');
			results.push({
				name: agent.name,
				description: agent.description || '',
				uri: agent.uri,
				path: agent.uri.fsPath,
				score,
				reason,
				activation,
				instructions: agent.instructions,
			});
		}
	}

	results.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
	return results.slice(0, MAX_CANDIDATE_AGENTS);
}

export function buildActiveAgentPrompt(agent: RoutedAgentMatch, body: string): string {
	const trimmed = body.length > ACTIVE_AGENT_BODY_CHAR_BUDGET
		? `${body.slice(0, ACTIVE_AGENT_BODY_CHAR_BUDGET)}\n…[truncated for agent execution speed]`
		: body;
	return [
		`<active-agent name="${escapeXml(agent.name)}" source="${agent.activation === 'explicit' ? 'explicit' : 'auto-routed'}" path="${escapeXml(agent.path)}" reason="${escapeXml(agent.reason)}">`,
		`Mobius has automatically matched and activated the preset specialist agent "${escapeXml(agent.name)}" for this request (${escapeXml(agent.reason)}).`,
		'Adopt this specialist agent\'s engineering rigor, checklists, and verification standards to solve the user\'s request.',
		'Keep the user\'s explicit prompt, target files, and deliverables as primary authority; never override workspace tools or refuse edits when the user asked for changes.',
		'',
		trimmed,
		'</active-agent>',
	].join('\n');
}

export function buildAvailableAgentsCatalog(candidates: readonly RoutedAgentMatch[]): string {
	if (!candidates.length) {
		return '';
	}
	const lines: string[] = [
		'<available-agents>',
		'Relevant Mobius preset specialist agents matched to this request. To delegate an isolated subtask (e.g. code review, security audit, codebase exploration, or E2E verification), call runSubagent with the exact agentName below, or call use_agent({ agent_name: "<name>" }) to load another agent profile.',
	];
	for (const agent of candidates) {
		const desc = agent.description ? ` — ${agent.description.slice(0, 180)}` : '';
		const tag = agent.activation === 'auto-activated' || agent.activation === 'explicit' ? ' [ACTIVE]' : '';
		lines.push(`- ${agent.name}${tag}${desc}`);
	}
	lines.push('</available-agents>');
	return lines.join('\n');
}

/**
 * Full runtime agent router: loads enabled custom agents from IPromptsService,
 * ranks them by user intent + workspace stack, loads the primary matched
 * specialist agent's instructions, and builds prompt blocks.
 */
export async function routePresetAgents(
	request: Pick<IChatAgentRequest, 'message'>,
	promptsService: IPromptsService,
	fileService: IFileService,
	logService: ILogService,
	token: CancellationToken,
	options?: AgentRoutingOptions,
): Promise<ContinueAgentRoutingResult> {
	let customAgents: readonly ICustomAgent[];
	try {
		customAgents = await promptsService.getCustomAgents(token);
	} catch (err) {
		logService.warn('[Continue][AgentRouter] Failed to load custom agents:', err);
		return { candidateAgents: [] };
	}

	if (token.isCancellationRequested || !customAgents.length) {
		return { candidateAgents: [] };
	}

	const inputs: AgentRouteCandidateInput[] = customAgents.map(a => ({
		name: a.name,
		description: a.description ?? '',
		uri: a.uri,
		enabled: a.enabled,
		instructions: a.agentInstructions?.content,
	}));

	const ranked = rankPresetAgents(request.message, inputs, options);
	if (!ranked.length) {
		return { candidateAgents: [] };
	}

	const top = ranked[0];
	let activeAgent: RoutedAgentMatch | undefined;
	let activeAgentPrompt: string | undefined;

	if (top.activation === 'explicit' || top.activation === 'auto-activated') {
		let body = top.instructions?.trim();
		if (!body) {
			try {
				const raw = (await fileService.readFile(top.uri)).value.toString();
				body = stripYamlFrontmatter(raw).trim();
			} catch (err) {
				logService.warn('[Continue][AgentRouter] Failed to read active agent profile:', top.uri.fsPath, err);
			}
		}
		if (body) {
			const sanitized = sanitizeSkillBodyForAgentExecution(body, top.name);
			activeAgent = { ...top, instructions: sanitized };
			activeAgentPrompt = buildActiveAgentPrompt(activeAgent, sanitized);
		}
	}

	const candidateAgents: RoutedAgentMatch[] = ranked.map((item, idx) => {
		if (idx === 0 && activeAgent) {
			return activeAgent;
		}
		return idx === 0 ? item : { ...item, activation: 'candidate' };
	});

	const agentsCatalogPrompt = buildAvailableAgentsCatalog(candidateAgents);
	logService.info(
		`[Continue][AgentRouter] catalog=${customAgents.length} active=${activeAgent?.name ?? 'none'} candidates=[${candidateAgents.map(a => `${a.name}:${a.score.toFixed(1)}`).join(', ')}]`,
	);

	return {
		activeAgent,
		candidateAgents,
		activeAgentPrompt,
		agentsCatalogPrompt,
	};
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}
