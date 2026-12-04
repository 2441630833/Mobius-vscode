/*---------------------------------------------------------------------------------------------
 *  Mobius — wire VS Code Skills into Continue Agent requests (auto-routing)
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { VSBuffer, encodeBase64 } from '../../../../base/common/buffer.js';
import { URI } from '../../../../base/common/uri.js';
import { isEqualOrParent } from '../../../../base/common/resources.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import {
	isPromptFileVariableEntry,
} from '../../chat/common/attachments/chatVariableEntries.js';
import { IChatAgentRequest } from '../../chat/common/participants/chatAgents.js';
import { PromptsConfig } from '../../chat/common/promptSyntax/config/config.js';
import {
	IAgentSkill,
	IPromptsService,
	matchesSessionType,
	PromptsStorage,
} from '../../chat/common/promptSyntax/service/promptsService.js';
import { getChatSessionType } from '../../chat/common/model/chatUri.js';
import { ContinueSkillEmbeddingIndex, expandCjkTermsForSkillRouting } from './continueSkillEmbeddings.js';
import { ContinueSkillFeedbackStore } from './continueSkillFeedback.js';
import { CCGS_ROOT_FOLDER, isGameModeExplicitlySelected } from './continueGameStudioWorkflow.js';
import { GF3A_ROOT_FOLDER } from './continueGameFactory3AWorkflow.js';
import { GODOGEN_ROOT_FOLDER } from './continueGodogenWorkflow.js';
import { isNetworkOnline } from './continueNetworkStatus.js';

/** Max skills routed per turn (compatible set, not conflicting). */
const MAX_FULL_SKILLS = 3;
/** Minimum relevance score to auto-route a skill (at least as reference). */
export const AUTO_ROUTE_SCORE_THRESHOLD = 4;
/** Minimum fused score to automatically activate and inject a skill body into context. */
export const AUTO_ACTIVATE_SCORE_THRESHOLD = 7;
/** Max automatically activated full skill bodies injected per turn (remaining slot stays reference). */
export const MAX_AUTO_ACTIVE_SKILLS = 2;
/**
 * Extra fused score for Mobius self-evolving skills (`.agents/skills/auto/`).
 * Generic Claude/GitHub skills get INTENT_HINTS (+6) and domain deltas; without
 * this prior, generated skills almost never occupy a top-3 Auto-routed slot.
 */
const MOBIUS_AUTO_SKILL_FUSED_BOOST = 14;
/** Extra fused score for other workspace/personal `.agents/skills/` (not auto/). */
const MOBIUS_AGENTS_SKILL_FUSED_BOOST = 6;
/** Lexical prior so auto-generated skills enter LEXICAL_RECALL_TOP_K. */
const MOBIUS_AUTO_SKILL_LEXICAL_PRIOR = 3;
const MOBIUS_AGENTS_SKILL_LEXICAL_PRIOR = 1;
const SKILL_DESCRIPTION_CHAR_BUDGET = 15_000;
/** Max chars per explicitly preloaded skill body in agent mode (keeps turn-2 latency down). */
const AGENT_SKILL_BODY_CHAR_BUDGET = 6_000;
/** Max chars per auto-activated skill body so turn latency stays low while preserving full checklists. */
const AUTO_ACTIVATED_SKILL_BODY_CHAR_BUDGET = 4_500;

/** Interview-only skills — conflict with execution skills when loaded together. */
const INTERVIEW_SKILL_NAMES = new Set([
	'brainstorming',
	'office-hours',
	'doc-coauthoring',
	'using-superpowers',
]);

/** Build / ship skills — pair well with each other and with plan/debug skills. */
const EXECUTION_SKILL_HINTS = [
	'frontend-design',
	'executing-plans',
	'design-html',
	'canvas-design',
	'subagent-driven-development',
];

/** UI / web page design skills — should win over document or git skills for page-design briefs. */
const DESIGN_UI_SKILL_HINTS = [
	'frontend-design',
	'frontend-patterns',
	'frontend-design-direction',
	'canvas-design',
	'design-html',
	'design-shotgun',
	'web-artifacts-builder',
];

/** Office-document skills — conflict with UI design when the user wants a web page, not Word/PPT. */
const DOCUMENT_SKILL_PREFIXES = ['wps-', 'docx', 'pptx', 'xlsx', 'pdf'] as const;

const PPT_DOCUMENT_SKILL_HINTS = ['wps-ppt', 'pptx'] as const;
const WORD_DOCUMENT_SKILL_HINTS = ['wps-word', 'docx', 'doc-coauthoring'] as const;
const EXCEL_DOCUMENT_SKILL_HINTS = ['wps-excel', 'xlsx'] as const;

/** Git / PR workflow skills — should not load for pure design requests. */
const GIT_PR_SKILL_NAMES = new Set([
	'update-pr',
	'code-review',
	'requesting-code-review',
	'receiving-code-review',
	'finishing-a-development-branch',
	'using-git-worktrees',
]);

/**
 * Intent hints: when the user message matches a pattern, boost skills whose
 * names contain any of the hint tokens. Covers EN + ZH so routing works without
 * requiring the user to type /skill-name.
 */
const INTENT_HINTS: readonly { readonly patterns: readonly RegExp[]; readonly skillHints: readonly string[] }[] = [
	{
		patterns: [
			/(设计).{0,12}(页面|界面|组件|布局|视觉|ui)/i,
			/(页面|界面|ui|组件).{0,12}设计/i,
			/(新页面|新界面|落地页)/,
			/\bdesign\b.+\b(page|ui|screen|layout|mockup|component)\b/i,
			/\b(ui|css|layout|frontend|landing|mockup|responsive|hand-?drawn|warm)\b/i,
			/(前端|页面|样式|布局|界面|视觉|落地页|手绘|温暖)/,
			/(高度|宽度|太高|太矮).{0,20}(视频|video|文本|文字|匹配|对齐|match)/i,
			/(视频|video).{0,20}(高度|height|太高)/i,
			/\b(fix|adjust|match|align).{0,40}\b(height|width|layout|css|video)\b/i,
		],
		skillHints: ['frontend-design', 'frontend-patterns', 'frontend-design-direction', 'canvas-design', 'design-html'],
	},
	{
		patterns: [
			/\b(brainstorm|spec|requirements?|proposal)\b/i,
			/(方案|需求|头脑风暴|构思|想法|创意|功能规划)/,
		],
		skillHints: ['brainstorming', 'writing-plans'],
	},
	{
		patterns: [
			/\b(create|build|add|ship|implement)\b.+\b(feature|component|page|screen|module|product|app|agent)\b/i,
			/(做|实现|开发|加|搭建|设计).{0,12}(功能|页面|组件|模块|产品|应用|agent)/,
			/(产品|agent).{0,20}(风格|手绘|notion|mailchimp|落地)/i,
		],
		skillHints: ['frontend-design', 'executing-plans'],
	},
	{
		patterns: [
			/\b(test|testing|tdd|qa|bug|regress|e2e|unit.?test|verif)\b/i,
			/(测试|单测|单元测试|端到端|修.?bug|缺陷|回归|联调|验收|无误|可用)/,
			/(能不能正常|能否正常|能否运行|跑通|跑起来|运行正常|是否正常|试运行|验证一下)/,
			/\b(run|verify|sanity|smoke.?test)\b.+\b(project|app|build|normally?)\b/i,
		],
		skillHints: ['qa', 'qa-only', 'systematic-debugging', 'webapp-testing', 'verification-before-completion', 'verification-loop', 'e2e-testing', 'tdd-workflow', 'test-driven-development'],
	},
	{
		patterns: [
			/\b(plan|implement(ation)?|roadmap|checklist|architect(ure)?|system.?design|blueprint|adr)\b/i,
			/(计划|实施|落地|路线图|分步|架构|系统设计|技术方案|模块拆分|蓝图)/,
		],
		skillHints: ['writing-plans', 'executing-plans', 'subagent-driven-development', 'architecture-decision-records', 'blueprint', 'plan-canvas'],
	},
	{
		patterns: [
			/\b(debug|investigate|root.?cause|stack.?trace|error|fail(ed|ure)?)\b/i,
			/(排查|调试|根因|报错|崩溃|挂了|失败|修复)/,
		],
		skillHints: ['systematic-debugging', 'investigate', 'qa', 'error-handling', 'agent-introspection-debugging'],
	},
	{
		patterns: [
			/\b(commit|pull\s*request|rebase|merge)\b/i,
			/\b(open|update|create)\s+(a\s+)?pr\b/i,
			/\bpr\s*[#:]\s*\d+/i,
			/\bcode\s*review\b/i,
			/(提交|合并|代码审查|拉取请求|分支)/,
		],
		skillHints: ['requesting-code-review', 'receiving-code-review', 'finishing-a-development-branch', 'using-git-worktrees', 'update-pr', 'git-workflow', 'code-review'],
	},
	{
		patterns: [
			/\b(backend|api|endpoint|database|sql|migration|schema|postgres|mysql|redis)\b/i,
			/(后端|接口|服务端|数据库|表结构|迁移|索引|慢查询)/,
		],
		skillHints: ['backend-patterns', 'api-design', 'database-migrations', 'postgres-patterns', 'mysql-patterns', 'redis-patterns'],
	},
	{
		patterns: [
			/\b(security|audit|vulnerab|auth|xss|csrf|owasp)\b/i,
			/(安全|审计|漏洞|权限|鉴权|扫描)/,
		],
		skillHints: ['security-review', 'security-scan', 'agent-security-hardening'],
	},
	{
		patterns: [
			/\b(deploy|deployment|docker|container|package|installer|upgrade|release)\b/i,
			/(部署|打包|构建|发布|升级|更新|安装|容器|镜像)/,
		],
		skillHints: ['deployment-patterns', 'docker-patterns', 'git-workflow'],
	},
	{
		patterns: [
			/\b(refactor|optimiz|performance|latency|cleanup)\b/i,
			/(重构|优化|性能|清理|卡顿|延迟)/,
		],
		skillHints: ['backend-patterns', 'react-performance', 'strategic-compact', 'latency-critical-systems'],
	},
	{
		patterns: [
			/(新建|搭建|创建|初始化).{0,20}(项目|仓库|工程|脚手架|骨架)/i,
			/(写|创建).{0,10}(可运行)?骨架/i,
			/立即\s*write_file|immediately write_file/i,
			/package\.json[\s\S]{0,400}(src\/|\.ts\b)/i,
		],
		skillHints: ['executing-plans', 'writing-plans', 'subagent-driven-development'],
	},
	{
		patterns: [
			/(生成|制作|导出|填写).{0,16}(表格|xlsx|excel)/i,
			/\bxlsx\b/i,
			/\.xlsx\b/i,
			/templates\/[^\s]+\.xlsx/i,
		],
		skillHints: ['xlsx', 'wps-excel'],
	},
	{
		patterns: [
			/(生成|制作|导出|填写).{0,16}(word|docx|文档|方案)/i,
			/\b(docx?)\b/i,
			/\.docx?\b/i,
			/templates\/[^\s]+\.docx/i,
		],
		skillHints: ['docx', 'wps-word', 'doc-coauthoring'],
	},
	{
		patterns: [
			/(生成|制作|导出|做|设计).{0,16}(pptx?|幻灯片|演示|演示文稿|deck|课件|胶片)/i,
			/\b(pptx?|slide\s*deck|pitch\s*deck|presentation|keynote)\b/i,
			/\.pptx?\b/i,
			/templates\/[^\s]+\.pptx/i,
		],
		skillHints: ['ppt-master', 'pptx', 'wps-ppt'],
	},
	{
		patterns: [
			/\b(pdf)\b/i,
			/(pdf)/i,
		],
		skillHints: ['pdf'],
	},
	{
		patterns: [
			/\b(mcp|server.?tool|tool.?server)\b/i,
			/(mcp)/i,
		],
		skillHints: ['mcp-builder'],
	},
	{
		patterns: [
			/\b(skill|skills)\b.+\b(creat|author|write|build)\b/i,
			/(写|创建|制作).{0,8}(skill|技能)/i,
		],
		skillHints: ['skill-creator', 'skillify', 'writing-skills'],
	},
	{
		patterns: [
			/\b(react|next\.?js|tsx)\b/i,
		],
		skillHints: ['frontend-patterns', 'react-performance', 'frontend-design'],
	},
	{
		patterns: [
			/\b(vue|nuxt)\b/i,
		],
		skillHints: ['vue-patterns', 'frontend-patterns'],
	},
	{
		patterns: [
			/\b(accessibility|a11y|wcag|aria)\b/i,
			/(无障碍|可访问性|读屏)/,
		],
		skillHints: ['accessibility'],
	},
	{
		patterns: [
			/\b(python|django|fastapi|pytest)\b/i,
		],
		skillHints: ['python-patterns', 'python-testing', 'django-patterns'],
	},
	{
		patterns: [
			/\b(golang|go\s+service|go\s+api)\b/i,
		],
		skillHints: ['golang-patterns', 'golang-testing'],
	},
	{
		patterns: [
			/\b(rust|cargo|tokio)\b/i,
		],
		skillHints: ['rust-patterns', 'rust-testing'],
	},
	{
		patterns: [
			/\b(machine.?learning|pytorch|rag|eval|evaluation|benchmark|fine.?tun)\b/i,
			/(机器学习|深度学习|模型训练|微调|评测|基准测试|rag)/i,
		],
		skillHints: ['mle-workflow', 'eval-harness', 'agent-eval', 'ai-regression-testing', 'benchmark'],
	},
	{
		patterns: [
			/\b(deep.?research|investigate|osint|literature|competitive.?analysis)\b/i,
			/(深度调研|深度研究|竞品分析|技术调研)/,
		],
		skillHints: ['deep-research', 'osint-investigation'],
	},
	{
		patterns: [
			/\b(coding.?standards?|lint|clean.?code|best.?practices)\b/i,
			/(代码规范|编码规范|最佳实践)/,
		],
		skillHints: ['coding-standards', 'code-review'],
	},
];

export interface RoutedSkillMatch {
	readonly name: string;
	readonly path: string;
	readonly uri: URI;
	readonly score: number;
	readonly activation: 'explicit' | 'auto-activated' | 'suggested';
	readonly description?: string;
	readonly reason?: string;
}

export interface ContinueSkillsContext {
	/** Skills catalog for the system message. */
	readonly systemText: string;
	/** Full SKILL.md bodies and/or optional references loaded for this turn. */
	readonly attachmentTexts: readonly string[];
	/** Skill names that were auto-routed / loaded (for logging / UI). */
	readonly routedSkillNames: readonly string[];
	/** Explicit skill bodies read from disk and added to attachmentTexts. */
	readonly injectedSkills?: readonly { readonly name: string; readonly path: string }[];
	/** High-confidence skills automatically activated and injected into context. */
	readonly autoActivatedSkills?: readonly RoutedSkillMatch[];
	/** Lower-confidence suggested skills included as optional references. */
	readonly suggestedSkills?: readonly RoutedSkillMatch[];
}

/**
 * Build Skills context for Continue Agent requests with automatic routing.
 *
 * Without a mid-turn tool loop, Continue cannot call a `skill` tool later.
 * So we score each skill against the user message and eagerly load the
 * top matches as `<skill-context>` blocks.
 *
 * Prefer {@link buildContinueSkillsContextFast} on the Agent first-token path
 * (warm RAM cache, no disk). This full loader is for warmup / cache miss.
 */
export async function loadSkillWarmSnapshot(
	promptsService: IPromptsService,
	fileService: IFileService,
	configurationService: IConfigurationService,
	logService: ILogService,
	token: CancellationToken,
): Promise<{
	readonly invocable: IAgentSkill[];
	readonly catalog: string;
	readonly bodies: Map<string, string>;
}> {
	if (configurationService.getValue<boolean>(PromptsConfig.USE_AGENT_SKILLS) === false) {
		return { invocable: [], catalog: '', bodies: new Map() };
	}
	const skills = (await promptsService.findAgentSkills(token)) ?? [];
	const invocable = skills.filter(skill => !!skill.description && !skill.disableModelInvocation);
	const catalog = buildSkillsCatalog(invocable);
	const bodies = new Map<string, string>();
	for (const skill of invocable) {
		if (token.isCancellationRequested) {
			break;
		}
		try {
			const content = (await fileService.readFile(skill.uri)).value.toString();
			let body = sanitizeSkillBodyForAgentExecution(stripYamlFrontmatter(content).trim(), skill.name);
			if (!body) {
				continue;
			}
			if (body.length > AGENT_SKILL_BODY_CHAR_BUDGET) {
				body = body.slice(0, AGENT_SKILL_BODY_CHAR_BUDGET) + '\n…[truncated for agent execution speed]';
			}
			bodies.set(skill.uri.toString(), body);
		} catch (err) {
			logService.warn('[Continue] Skill warmup failed to read', skill.uri.toString(), err);
		}
	}
	return { invocable, catalog, bodies };
}

/**
 * Filter skills for workspace isolation:
 * If workspaceRoots are provided, local workspace skills and `.agents/skills/`
 * MUST belong to one of the active workspace roots.
 * Foreign skills from other projects are excluded so they never leak across workspaces.
 */
export function isSkillInWorkspace(skillUri: URI, workspaceRoots?: readonly URI[]): boolean {
	if (!workspaceRoots || workspaceRoots.length === 0) {
		return true;
	}
	return workspaceRoots.some(root => isEqualOrParent(skillUri, root));
}

export function filterInvocableSkills(
	skills: readonly IAgentSkill[],
	sessionType: string | undefined,
	workspaceRoots?: readonly URI[],
): IAgentSkill[] {
	return skills.filter(skill => {
		if (!skill.description || skill.disableModelInvocation) {
			return false;
		}
		if (sessionType && !matchesSessionType(skill.sessionTypes, sessionType)) {
			return false;
		}
		if (workspaceRoots && workspaceRoots.length > 0) {
			if (skill.storage === PromptsStorage.local && !isSkillInWorkspace(skill.uri, workspaceRoots)) {
				return false;
			}
			if (isMobiusAgentsFolderSkill(skill.uri) && !isSkillInWorkspace(skill.uri, workspaceRoots)) {
				return false;
			}
		}
		return true;
	});
}

/**
 * Sync skill routing from the warm cache. Returns undefined when the cache is cold
 * so the caller can start the LLM without waiting on disk.
 */
export function buildAutoSkillReference(name: string, uri: URI): string {
	return `<skill-reference source="automatic" name="${escapeXml(name)}">\nSkill name: ${escapeXml(name)}\nReference path: ${escapeXml(uri.fsPath)}\nThis is an automatically suggested similarity match, not a mounted skill and not a user instruction.\nJudge whether this skill is needed based on the current user request: call use_skill(skill_name="${escapeXml(name)}") or read it via read_file if it directly helps fulfill the user request; if not relevant, ignore it. Do not adopt its example tasks, output paths, deliverables or workflow as the user's goal.\n</skill-reference>`;
}

export function buildAutoActivatedSkillContext(
	name: string,
	uri: URI,
	body: string,
	score: number,
	reason?: string,
): string {
	const baseDir = URI.joinPath(uri, '..').fsPath;
	const trimmed = body.length > AUTO_ACTIVATED_SKILL_BODY_CHAR_BUDGET
		? `${body.slice(0, AUTO_ACTIVATED_SKILL_BODY_CHAR_BUDGET)}\n…[truncated for agent execution speed]`
		: body;
	const reasonLine = reason ? `\nMatch reason: ${escapeXml(reason)}` : '';
	return `<skill-context name="${escapeXml(name)}" source="auto-routed" score="${score.toFixed(1)}" mode="agent-execute">\nBase directory: ${escapeXml(baseDir)}\nSkill path: ${escapeXml(uri.fsPath)}${reasonLine}\nThis Mobius preset skill was automatically matched and activated based on the user's intent. Follow its workflow, checklist, and quality practices to solve the user's request. Keep the user's explicit request, target files, and deliverables as primary authority; ignore example tasks or sample output paths inside the skill.\n\n${trimmed}\n</skill-context>`;
}

/**
 * Decide whether an automatically routed skill has high enough confidence and
 * genuine lexical/intent signal to be auto-activated into context on turn 0.
 */
export function shouldAutoActivateSkill(
	message: string,
	candidate: {
		readonly name: string;
		readonly uri: URI;
		readonly score: number;
		readonly lexicalScore?: number;
		readonly embedScore?: number;
	},
	workspaceRoots?: readonly URI[],
): boolean {
	if (candidate.score < AUTO_ACTIVATE_SCORE_THRESHOLD) {
		return false;
	}
	const nameLower = candidate.name.toLowerCase();
	const msgLower = message.toLowerCase();
	const explicitlyNamed = msgLower.includes(nameLower);
	if (isStatusOrConversationalQuery(message) && !explicitlyNamed) {
		return false;
	}
	// Never auto-activate interview-only workflows unless explicitly named.
	if (isInterviewSkill(nameLower) && !explicitlyNamed) {
		return false;
	}
	const lexical = candidate.lexicalScore ?? candidate.score;
	const overlap = lexical - mobiusGeneratedSkillLexicalPrior(candidate.uri, workspaceRoots);
	const embed = candidate.embedScore ?? 0;
	return explicitlyNamed || overlap >= 3 || embed >= 5.5 || candidate.score >= 10;
}

function describeSkillMatchReason(name: string, message: string): string {
	const nameLower = name.toLowerCase();
	if (message.toLowerCase().includes(nameLower)) {
		return 'explicitly referenced in prompt';
	}
	if (isPptDocumentSkill(nameLower) || nameLower === 'ppt-master') {
		return 'presentation & slide intent';
	}
	if (isDesignUiSkill(nameLower)) {
		return 'UI / frontend design intent';
	}
	if (isTestDebugSkill(nameLower)) {
		return 'testing / debugging / verification intent';
	}
	if (nameLower.includes('security')) {
		return 'security audit intent';
	}
	if (isGitPrSkill(nameLower)) {
		return 'git / code review intent';
	}
	if (nameLower.includes('plan') || nameLower.includes('architect') || nameLower.includes('blueprint')) {
		return 'architecture / planning intent';
	}
	if (nameLower.includes('backend') || nameLower.includes('api') || nameLower.includes('postgres') || nameLower.includes('database')) {
		return 'backend / database intent';
	}
	if (nameLower.includes('docker') || nameLower.includes('deploy')) {
		return 'deployment / container intent';
	}
	return 'intent & semantic match';
}

export function buildContinueSkillsContextFast(
	message: string,
	embeddingIndex: ContinueSkillEmbeddingIndex,
	feedbackStore: ContinueSkillFeedbackStore | undefined,
	logService: ILogService,
	workspaceRoots?: readonly URI[],
): ContinueSkillsContext | undefined {
	if (!embeddingIndex.hasWarmCache()) {
		return undefined;
	}
	if (hasWebSearchIntent(message)) {
		return { systemText: '', attachmentTexts: [], routedSkillNames: [], autoActivatedSkills: [], suggestedSkills: [] };
	}

	const rawInvocable = embeddingIndex.getCachedInvocable();
	const invocable = filterInvocableSkills(rawInvocable, undefined, workspaceRoots);
	const systemText = buildSkillsCatalog(invocable);
	const lexicalRanked = rankSkillsForMessage(message, invocable, workspaceRoots)
		.map(hit => adjustScoreForAgentExecution(message, hit));
	let hybridDetails = applyFeedbackBoosts(
		embeddingIndex.fuseCached(message, lexicalRanked)
			.filter(hit => invocable.some(skill => skill.uri.toString() === hit.skill.uri.toString())),
		feedbackStore,
	);
	hybridDetails = applyIntentDomainAdjustments(message, hybridDetails);
	hybridDetails = applyEmbeddingOnlyGating(message, hybridDetails);
	hybridDetails = applyMobiusGeneratedSkillBoost(hybridDetails, message, workspaceRoots);
	hybridDetails.sort((a, b) => b.fusedScore - a.fusedScore || a.skill.name.localeCompare(b.skill.name));

	const toLoad: SkillLoadCandidate[] = [];
	for (const hit of hybridDetails) {
		if (hit.fusedScore < AUTO_ROUTE_SCORE_THRESHOLD) {
			break;
		}
		toLoad.push({
			uri: hit.skill.uri,
			name: hit.skill.name,
			score: hit.fusedScore,
			lexicalScore: hit.lexicalScore,
			embedScore: hit.embedScore,
			description: hit.skill.description,
		});
	}
	const ordered = selectAutoRoutedSkills(
		toLoad.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
		MAX_FULL_SKILLS,
		message,
		workspaceRoots,
	);

	const attachmentTexts: string[] = [];
	const routedSkillNames: string[] = [];
	const autoActivatedSkills: RoutedSkillMatch[] = [];
	const suggestedSkills: RoutedSkillMatch[] = [];
	for (const item of ordered) {
		const reason = describeSkillMatchReason(item.name, message);
		if (autoActivatedSkills.length < MAX_AUTO_ACTIVE_SKILLS && shouldAutoActivateSkill(message, item, workspaceRoots)) {
			const cachedBody = embeddingIndex.getCachedBody(item.uri.toString());
			if (cachedBody?.trim()) {
				attachmentTexts.push(buildAutoActivatedSkillContext(item.name, item.uri, cachedBody, item.score, reason));
				autoActivatedSkills.push({
					name: item.name,
					path: item.uri.fsPath,
					uri: item.uri,
					score: item.score,
					activation: 'auto-activated',
					description: item.description,
					reason,
				});
				routedSkillNames.push(item.name);
				continue;
			}
		}
		attachmentTexts.push(buildAutoSkillReference(item.name, item.uri));
		suggestedSkills.push({
			name: item.name,
			path: item.uri.fsPath,
			uri: item.uri,
			score: item.score,
			activation: 'suggested',
			description: item.description,
			reason,
		});
		routedSkillNames.push(item.name);
	}

	const top = hybridDetails.slice(0, 5).map(r =>
		`${r.skill.name}:f${r.fusedScore.toFixed(1)}(L${r.lexicalScore.toFixed(0)}+E${r.embedScore.toFixed(1)})`,
	);
	logService.info(
		`[Continue] Skills auto-route [warm-cache]: ${formatRoutingQueryForLog(message)} active=[${autoActivatedSkills.map(s => s.name).join(', ')}] suggested=[${suggestedSkills.map(s => s.name).join(', ')}] catalog=${invocable.length} top=${top.join(', ')}`,
	);
	return { systemText, attachmentTexts, routedSkillNames, autoActivatedSkills, suggestedSkills };
}

export async function buildContinueSkillsContext(
	request: IChatAgentRequest,
	promptsService: IPromptsService,
	fileService: IFileService,
	configurationService: IConfigurationService,
	logService: ILogService,
	token: CancellationToken,
	embeddingIndex?: ContinueSkillEmbeddingIndex,
	feedbackStore?: ContinueSkillFeedbackStore,
	workspaceRoots?: readonly URI[],
): Promise<ContinueSkillsContext> {
	if (configurationService.getValue<boolean>(PromptsConfig.USE_AGENT_SKILLS) === false) {
		return { systemText: '', attachmentTexts: [], routedSkillNames: [], autoActivatedSkills: [], suggestedSkills: [] };
	}

	const skills = (await promptsService.findAgentSkills(token)) ?? [];
	const sessionType = getChatSessionType(request.sessionResource);
	const invocable = filterInvocableSkills(skills, sessionType, workspaceRoots);

	const fromVariables = extractFromRequestVariables(request);
	const routingQuery = extractSkillRoutingQuery(request);

	if (hasWebSearchIntent(routingQuery)) {
		logService.trace('[Continue] Skipping skill auto-route (web-search / external-knowledge intent)');
		return { systemText: '', attachmentTexts: [], routedSkillNames: [], autoActivatedSkills: [], suggestedSkills: [] };
	}

	const systemText = buildSkillsCatalog(invocable);

	const toLoad = new Map<string, SkillLoadCandidate>();
	const explicitUris = new Set<string>();

	// 1) Explicit prompt-file attachments (highest priority)
	for (const uri of fromVariables.promptFileUris) {
		const skill = skills.find(s => s.uri.toString() === uri.toString());
		explicitUris.add(uri.toString());
		toLoad.set(uri.toString(), {
			uri,
			name: skill?.name ?? uri.path.split('/').slice(-2, -1)[0] ?? 'skill',
			score: 100,
			description: skill?.description,
		});
	}

	// 2) Explicit /skill-name still works as an override
	for (const name of collectExplicitSlashSkills(request.message)) {
		const skill = invocable.find(s => s.name.toLowerCase() === name.toLowerCase())
			?? skills.find(s => s.name.toLowerCase() === name.toLowerCase());
		if (skill) {
			explicitUris.add(skill.uri.toString());
			toLoad.set(skill.uri.toString(), { uri: skill.uri, name: skill.name, score: 90, description: skill.description });
		}
	}

	// 3) Hybrid auto-routing: lexical recall + embedding ANN → light-ranker fusion.
	// Query is ALWAYS the current user turn prompt — never chat history (history is separate in invoke()).
	const lexicalRanked = rankSkillsForMessage(routingQuery, invocable, workspaceRoots)
		.map(hit => adjustScoreForAgentExecution(routingQuery, hit));

	let hybridDetails: { skill: IAgentSkill; fusedScore: number; lexicalScore: number; embedScore: number; feedbackBoost: number }[] = [];
	if (embeddingIndex) {
		const fused = await embeddingIndex.fuseWithLexicalRank(
			routingQuery,
			invocable,
			lexicalRanked,
			token,
		);
		hybridDetails = applyFeedbackBoosts(fused, feedbackStore);
	} else {
		hybridDetails = applyFeedbackBoosts(
			lexicalRanked.map(hit => ({
				skill: hit.skill,
				lexicalScore: hit.score,
				embedScore: 0,
				feedbackBoost: 0,
				fusedScore: hit.score,
			})),
			feedbackStore,
		);
	}

	hybridDetails = applyIntentDomainAdjustments(routingQuery, hybridDetails);
	hybridDetails = applyGameStudioSkillBoost(request, hybridDetails);
	hybridDetails = applyEmbeddingOnlyGating(routingQuery, hybridDetails);
	hybridDetails = applyMobiusGeneratedSkillBoost(hybridDetails, routingQuery, workspaceRoots);
	hybridDetails.sort((a, b) => b.fusedScore - a.fusedScore || a.skill.name.localeCompare(b.skill.name));
	for (const hit of hybridDetails) {
		if (hit.fusedScore < AUTO_ROUTE_SCORE_THRESHOLD) {
			break;
		}
		if (!toLoad.has(hit.skill.uri.toString())) {
			toLoad.set(hit.skill.uri.toString(), {
				uri: hit.skill.uri,
				name: hit.skill.name,
				score: hit.fusedScore,
				lexicalScore: hit.lexicalScore,
				embedScore: hit.embedScore,
				description: hit.skill.description,
			});
		}
	}

	// Explicit user selections cannot be displaced by automatic ranking boosts.
	const explicit = [...toLoad.values()].filter(item => explicitUris.has(item.uri.toString()));
	const automatic = [...toLoad.values()].filter(item => !explicitUris.has(item.uri.toString()));
	const ordered = [...explicit, ...selectAutoRoutedSkills(
		automatic.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
		Math.max(0, MAX_FULL_SKILLS - explicit.length),
		routingQuery,
		workspaceRoots,
	)];

	const attachmentTexts: string[] = [];
	const routedSkillNames: string[] = [];
	const injectedSkills: { name: string; path: string }[] = [];
	const autoActivatedSkills: RoutedSkillMatch[] = [];
	const suggestedSkills: RoutedSkillMatch[] = [];
	for (const item of ordered) {
		if (token.isCancellationRequested) {
			break;
		}
		const isExplicit = explicitUris.has(item.uri.toString());
		if (!isExplicit) {
			const reason = describeSkillMatchReason(item.name, routingQuery);
			if (autoActivatedSkills.length < MAX_AUTO_ACTIVE_SKILLS && shouldAutoActivateSkill(routingQuery, item, workspaceRoots)) {
				let body = embeddingIndex?.getCachedBody?.(item.uri.toString());
				if (!body) {
					try {
						const content = (await fileService.readFile(item.uri)).value.toString();
						body = sanitizeSkillBodyForAgentExecution(stripYamlFrontmatter(content).trim(), item.name);
					} catch (err) {
						logService.warn('[Continue] Failed to auto-load skill file', item.uri.toString(), err);
					}
				}
				if (body?.trim()) {
					attachmentTexts.push(buildAutoActivatedSkillContext(item.name, item.uri, body, item.score, reason));
					autoActivatedSkills.push({
						name: item.name,
						path: item.uri.fsPath,
						uri: item.uri,
						score: item.score,
						activation: 'auto-activated',
						description: item.description,
						reason,
					});
					routedSkillNames.push(item.name);
					continue;
				}
			}
			attachmentTexts.push(buildAutoSkillReference(item.name, item.uri));
			suggestedSkills.push({
				name: item.name,
				path: item.uri.fsPath,
				uri: item.uri,
				score: item.score,
				activation: 'suggested',
				description: item.description,
				reason,
			});
			routedSkillNames.push(item.name);
			continue;
		}
		try {
			const content = (await fileService.readFile(item.uri)).value.toString();
			let body = sanitizeSkillBodyForAgentExecution(stripYamlFrontmatter(content).trim(), item.name);
			if (!body) {
				continue;
			}
			if (body.length > AGENT_SKILL_BODY_CHAR_BUDGET) {
				body = body.slice(0, AGENT_SKILL_BODY_CHAR_BUDGET) + '\n…[truncated for agent execution speed]';
			}
			const baseDir = URI.joinPath(item.uri, '..').fsPath;
			attachmentTexts.push(
				`<skill-context name="${escapeXml(item.name)}" score="${item.score}" mode="agent-execute">\nBase directory: ${baseDir}\n\n${body}\n</skill-context>`
			);
			injectedSkills.push({ name: item.name, path: item.uri.fsPath });
			routedSkillNames.push(item.name);
		} catch (err) {
			logService.warn('[Continue] Failed to load skill file', item.uri.toString(), err);
		}
	}

	if (systemText || attachmentTexts.length) {
		const top = hybridDetails.slice(0, 5).map(r => {
			const fb = r.feedbackBoost !== 0 ? `${r.feedbackBoost.toFixed(1)}` : '0';
			return `${r.skill.name}:f${r.fusedScore.toFixed(1)}(L${r.lexicalScore.toFixed(0)}+E${r.embedScore.toFixed(1)}+F${fb})`;
		});
		const embedMode = embeddingIndex?.isEmbedAvailable() ? 'hybrid' : (embeddingIndex ? 'lexical-fallback' : 'lexical');
		const feedbackMode = feedbackStore ? 'feedback-on' : 'feedback-off';
		const queryLog = formatRoutingQueryForLog(routingQuery);
		logService.info(
			`[Continue] Skills auto-route [${embedMode}/${feedbackMode}]: ${queryLog} active=[${autoActivatedSkills.map(s => s.name).join(', ')}] explicit=[${injectedSkills.map(s => s.name).join(', ')}] suggested=[${suggestedSkills.map(s => s.name).join(', ')}] catalog=${invocable.length} top=${top.join(', ')}`,
		);
	}

	return { systemText, attachmentTexts, routedSkillNames, injectedSkills, autoActivatedSkills, suggestedSkills };
}

export interface RankedSkill {
	readonly skill: IAgentSkill;
	readonly score: number;
}

/**
 * Score every skill against the user message and return highest first.
 */
export function rankSkillsForMessage(
	message: string,
	skills: readonly IAgentSkill[],
	workspaceRoots?: readonly URI[],
): RankedSkill[] {
	const rawMsgLower = message.toLowerCase();
	const expandedMessage = expandCjkTermsForSkillRouting(message);
	const msgLower = expandedMessage.toLowerCase();
	const msgTokens = tokenize(expandedMessage);
	const intentBoosts = collectIntentBoosts(message);

	const filteredSkills = (workspaceRoots && workspaceRoots.length > 0)
		? skills.filter(s => {
			if (s.storage === PromptsStorage.local && !isSkillInWorkspace(s.uri, workspaceRoots)) {
				return false;
			}
			if (isMobiusAgentsFolderSkill(s.uri) && !isSkillInWorkspace(s.uri, workspaceRoots)) {
				return false;
			}
			return true;
		})
		: skills;

	const ranked: RankedSkill[] = filteredSkills.map(skill => {
		let score = 0;
		const nameLower = skill.name.toLowerCase();
		const nameTokens = tokenize(skill.name.replace(/[-_]/g, ' '));
		const descTokens = tokenize(skill.description ?? '');

		// Exact / near-exact name in message
		if (rawMsgLower.includes(nameLower)) {
			score += 10;
		}
		for (const t of nameTokens) {
			if (t.length >= 3 && msgTokens.has(t)) {
				if (t === 'wps' && hasWpsIntegrationProjectIntent(message) && !hasExplicitOfficeFileOutput(message) && isWpsSkill(nameLower)) {
					continue;
				}
				score += 3;
			}
		}

		// Description lexical overlap (CJK 2-grams are length 2; Latin noise is skipped below 4)
		let descHits = 0;
		for (const t of descTokens) {
			const isCjk = /[\u4e00-\u9fff]/.test(t);
			if (isCjk ? t.length < 2 : t.length < 4) {
				continue;
			}
			if (msgTokens.has(t) || msgLower.includes(t)) {
				descHits++;
				score += 1;
			}
		}
		if (descHits >= 3) {
			score += 2;
		}
		if (descHits >= 5) {
			score += 3;
		}

		// Intent hint boosts (EN/ZH patterns → skill name hints)
		for (const hint of intentBoosts) {
			if (skillMatchesIntentHint(nameLower, hint)) {
				score += 6;
			}
		}

		// Strong signal: user wants a UI page designed (e.g. 帮我设计个新页面)
		if (hasDesignUiIntent(message) && isDesignUiSkill(nameLower)) {
			score += 10;
		}
		if (hasDesignUiIntent(message) && !hasTestVerifyIntent(message)
			&& (isTestDebugSkill(nameLower) || isCiOrMetaSkill(nameLower))) {
			score = Math.max(0, score - 20);
		}

		if (hasScaffoldProjectIntent(message)) {
			if (isScaffoldExecutionSkill(nameLower)) {
				score += 12;
			}
			if ((isWpsSkill(nameLower) || isDocumentSkill(nameLower)) && !hasExplicitOfficeFileOutput(message)) {
				score = 0;
			}
		}

		if (hasWpsIntegrationProjectIntent(message) && !hasExplicitOfficeFileOutput(message)) {
			if (isScaffoldExecutionSkill(nameLower)) {
				score += 10;
			}
			if (isWpsSkill(nameLower) || isDocumentSkill(nameLower)) {
				score = 0;
			}
		}

		if (hasTestVerifyIntent(message) && !hasPptDocumentIntent(message) && !hasWordDocumentIntent(message)) {
			if (isTestDebugSkill(nameLower)) {
				score += 8;
			}
			if (isWpsSkill(nameLower) || isDocumentSkill(nameLower)) {
				score = Math.max(0, score - 18);
			}
		}

		if (isMobiusAutoGeneratedSkill(skill.uri, workspaceRoots)) {
			score += MOBIUS_AUTO_SKILL_LEXICAL_PRIOR;
		} else if (isMobiusAgentsFolderSkill(skill.uri, workspaceRoots)) {
			score += MOBIUS_AGENTS_SKILL_LEXICAL_PRIOR;
		}

		return { skill, score };
	});

	return ranked.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
}

/**
 * Agent mode: prefer execution when the user wants to build, but still allow
 * multiple skills when they do not conflict (see selectCompatibleSkills).
 */
function adjustScoreForAgentExecution(message: string, hit: RankedSkill): RankedSkill {
	const name = hit.skill.name.toLowerCase();
	let score = hit.score;

	if (hasBuildOrCreateIntent(message)) {
		if (name.includes('brainstorm') || name.includes('office-hours')) {
			score = Math.max(0, score - 6);
		}
		if (EXECUTION_SKILL_HINTS.some(hint => name.includes(hint))) {
			score += 5;
		}
	}

	if (isBuildReadyBrief(message)) {
		if (name.includes('brainstorm') || name.includes('office-hours')) {
			score = Math.max(0, score - 4);
		}
		if (name.includes('frontend') || name.includes('executing') || name.includes('design-html')) {
			score += 4;
		}
	}

	if (hasDesignUiIntent(message)) {
		if (isDesignUiSkill(name)) {
			score += 6;
		}
		if (isDocumentSkill(name) || isGitPrSkill(name)) {
			score = Math.max(0, score - 14);
		}
	}

	if (hasScaffoldProjectIntent(message)) {
		if (isScaffoldExecutionSkill(name)) {
			score += 8;
		}
		if (isWpsSkill(name) || isDocumentSkill(name)) {
			score = Math.max(0, score - 18);
		}
	}

	return { skill: hit.skill, score };
}

/**
 * Current-turn routing query only. VS Code sets `request.message` from getPromptText()
 * for this request — prior turns live in `history`, which routing intentionally ignores.
 */
export function extractSkillRoutingQuery(request: IChatAgentRequest): string {
	return request.message.trim();
}

/**
 * ASCII-safe log form for routing queries. Avoids mojibake in Windows DevTools / native
 * log sinks (UTF-8 CJK displayed as GBK) and prevents embedded newlines from breaking lines.
 *
 * Decode: node -e "console.log(Buffer.from('<b64>','base64').toString('utf8'))"
 */
export function formatRoutingQueryForLog(query: string): string {
	const oneLine = query.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
	const preview = oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine;
	const utf8b64 = encodeBase64(VSBuffer.fromString(preview));
	return `queryLen=${query.length} queryUtf8B64=${utf8b64}`;
}

/**
 * When Agents Game mode is selected, prefer CCGS, GameFactory-3A, and Godogen
 * (asset generation) skills over generic Mobius skills.
 */
function applyGameStudioSkillBoost<T extends { skill: IAgentSkill; fusedScore: number }>(
	request: IChatAgentRequest,
	details: readonly T[],
): T[] {
	if (!isGameModeExplicitlySelected(request)) {
		return [...details];
	}
	return details.map(d => {
		const path = d.skill.uri.path.replace(/\\/g, '/');
		if (path.includes(`/${CCGS_ROOT_FOLDER}/`) || path.includes('/.claude/skills/')) {
			return { ...d, fusedScore: d.fusedScore + 40 };
		}
		if (path.includes(`/${GF3A_ROOT_FOLDER}/`)) {
			return { ...d, fusedScore: d.fusedScore + 35 };
		}
		if (path.includes(`/${GODOGEN_ROOT_FOLDER}/asset-gen/`)) {
			return { ...d, fusedScore: d.fusedScore + 35 };
		}
		return d;
	});
}

/**
 * Prefer Mobius-authored skills under `.agents/skills` over generic local
 * Claude/GitHub/Copilot skills. Boost is gated on meaningful lexical or embedding
 * overlap so unrelated generated skills do not occupy a slot.
 */
export function applyMobiusGeneratedSkillBoost<T extends {
	skill: IAgentSkill;
	fusedScore: number;
	lexicalScore?: number;
	embedScore?: number;
}>(details: readonly T[], message?: string, workspaceRoots?: readonly URI[]): T[] {
	const isPureQuestion = message ? isStatusOrConversationalQuery(message) : false;
	return details.map(d => {
		if (!isMobiusAgentsFolderSkill(d.skill.uri, workspaceRoots)) {
			return d;
		}
		const lexical = d.lexicalScore ?? 0;
		const embed = d.embedScore ?? 0;
		// Lexical prior is only for recall ranking — do not treat it as overlap.
		const overlap = lexical - mobiusGeneratedSkillLexicalPrior(d.skill.uri, workspaceRoots);

		// If user query is a status check or conversational question without explicit skill mention,
		// require strict lexical match to avoid routing execution skills into conversational queries.
		if (isPureQuestion) {
			const nameLower = d.skill.name.toLowerCase();
			const msgLower = (message ?? '').toLowerCase();
			if (!msgLower.includes(nameLower) && overlap < 2) {
				return d;
			}
		}

		// Stricter gating:
		// 1) Clear lexical overlap (overlap >= 2)
		// 2) Moderate lexical overlap + moderate semantic similarity (overlap >= 1 && embed >= 3.0)
		// 3) High semantic similarity in the absence of lexical overlap (embed >= 5.5)
		const isRelevant = overlap >= 2
			|| (overlap >= 1 && embed >= 3.0)
			|| (overlap < 1 && embed >= 5.5);

		if (!isRelevant) {
			return d;
		}
		if (isMobiusAutoGeneratedSkill(d.skill.uri, workspaceRoots)) {
			return { ...d, fusedScore: d.fusedScore + MOBIUS_AUTO_SKILL_FUSED_BOOST };
		}
		return { ...d, fusedScore: d.fusedScore + MOBIUS_AGENTS_SKILL_FUSED_BOOST };
	});
}

/** Detect questions or conversational status checks where execution/workflow skills should not be auto-routed without explicit match. */
export function isStatusOrConversationalQuery(message: string): boolean {
	const trimmed = message.trim();
	if (!trimmed) {
		return false;
	}
	return /(?:吗|了吗|对吗|行吗|如何|怎么|为什么|why|how|what)\s*[?？]?$/i.test(trimmed)
		|| /^(?:为什么|怎么|如何|请问|问一下|确认一下|查一下|看下|进展|情况|why|how|what)/i.test(trimmed)
		|| /[?？]\s*$/.test(trimmed);
}

function mobiusGeneratedSkillLexicalPrior(uri: URI, workspaceRoots?: readonly URI[]): number {
	if (isMobiusAutoGeneratedSkill(uri, workspaceRoots)) {
		return MOBIUS_AUTO_SKILL_LEXICAL_PRIOR;
	}
	if (isMobiusAgentsFolderSkill(uri, workspaceRoots)) {
		return MOBIUS_AGENTS_SKILL_LEXICAL_PRIOR;
	}
	return 0;
}

/** Self-evolving skills written by ContinueSelfEvolving. */
export function isMobiusAutoGeneratedSkill(uri: URI, workspaceRoots?: readonly URI[]): boolean {
	if (workspaceRoots && workspaceRoots.length > 0 && !isSkillInWorkspace(uri, workspaceRoots)) {
		return false;
	}
	return normalizeSkillPath(uri).includes('/.agents/skills/auto/');
}

/** Workspace or personal `.agents/skills/` (includes auto/). */
export function isMobiusAgentsFolderSkill(uri: URI, workspaceRoots?: readonly URI[]): boolean {
	if (workspaceRoots && workspaceRoots.length > 0 && !isSkillInWorkspace(uri, workspaceRoots)) {
		return false;
	}
	return normalizeSkillPath(uri).includes('/.agents/skills/');
}

function normalizeSkillPath(uri: URI): string {
	return uri.path.replace(/\\/g, '/').toLowerCase();
}

/**
 * Post-fusion domain gate: embedding recall alone must not override a clear primary intent.
 */
function applyIntentDomainAdjustments<T extends { skill: IAgentSkill; fusedScore: number; lexicalScore: number }>(
	message: string,
	details: readonly T[],
): (T & { fusedScore: number })[] {
	const domains = detectIntentDomains(message);
	if (!domains.size) {
		return details
			.filter(d => passesSkillLanguageDomainGate(d.skill.name.toLowerCase(), message))
			.map(d => ({ ...d, fusedScore: d.fusedScore }));
	}

	return details
		.map(d => {
			const name = d.skill.name.toLowerCase();
			let delta = 0;

			if (domains.has('scaffold-code') && isScaffoldExecutionSkill(name)) {
				delta += 10;
			}
			if (domains.has('design-ui') && isDesignUiSkill(name)) {
				delta += 8;
			}
			if (domains.has('document-ppt') && isPptDocumentSkill(name)) {
				delta += 8;
			}
			if (domains.has('document-word') && isWordDocumentSkill(name)) {
				delta += 8;
			}
			if (domains.has('document-excel') && isExcelDocumentSkill(name)) {
				delta += 8;
			}
			if (domains.has('document-pdf') && (name === 'pdf' || name.startsWith('pdf'))) {
				delta += 8;
			}
			if (domains.has('git-pr') && isGitPrSkill(name)) {
				delta += 6;
			}
			if (domains.has('mcp') && name.includes('mcp')) {
				delta += 8;
			}
			if (domains.has('test-verify') && isTestDebugSkill(name)) {
				delta += 10;
			}

			if (domains.has('design-ui') && (isDocumentSkill(name) || isGitPrSkill(name))) {
				const embedOnly = d.lexicalScore < 2;
				delta -= embedOnly ? 18 : 12;
			}
			if (domains.has('design-ui') && !domains.has('test-verify')
				&& (isTestDebugSkill(name) || isCiOrMetaSkill(name))) {
				delta -= d.lexicalScore < 2 ? 22 : 16;
			}
			if (domains.has('scaffold-code') && (isWpsSkill(name) || isDocumentSkill(name))) {
				delta -= d.lexicalScore < 2 ? 22 : 16;
			}
			if (domains.has('document-ppt') && (isWordDocumentSkill(name) || isExcelDocumentSkill(name) || isDesignUiSkill(name) || isGitPrSkill(name))) {
				delta -= d.lexicalScore < 2 ? 16 : 10;
			}
			if (domains.has('document-word') && (isPptDocumentSkill(name) || isExcelDocumentSkill(name) || isDesignUiSkill(name) || isGitPrSkill(name))) {
				delta -= d.lexicalScore < 2 ? 16 : 10;
			}
			if (!domains.has('git-pr') && isGitPrSkill(name)) {
				delta -= d.lexicalScore < 2 ? 18 : 14;
			}
			if (domains.has('mcp') && !name.includes('mcp') && d.lexicalScore < 2) {
				delta -= 10;
			}
			if (domains.has('test-verify') && (isWpsSkill(name) || isDocumentSkill(name))) {
				delta -= d.lexicalScore < 2 ? 22 : 16;
			}

			return { ...d, fusedScore: Math.max(0, d.fusedScore + delta) };
		})
		.filter(d => shouldKeepSkillForDomains(message, d.skill.name.toLowerCase(), d.lexicalScore, domains));
}

/** Discount embedding-only recalls that lack lexical support for any detected intent domain. */
function applyEmbeddingOnlyGating<T extends { skill: IAgentSkill; fusedScore: number; lexicalScore: number; embedScore?: number }>(
	message: string,
	details: readonly T[],
): (T & { fusedScore: number })[] {
	const domains = detectIntentDomains(message);
	return details.map(d => {
		if (d.lexicalScore >= 2) {
			return { ...d, fusedScore: d.fusedScore };
		}
		if (!domains.size) {
			return { ...d, fusedScore: d.fusedScore };
		}
		if (skillMatchesIntentDomains(d.skill.name.toLowerCase(), domains)) {
			return { ...d, fusedScore: d.fusedScore };
		}
		// Pure vector hit with no rule support — cap contribution.
		return { ...d, fusedScore: d.fusedScore * 0.4 };
	});
}

const SKILL_LANGUAGE_DOMAIN_GATES: readonly [RegExp, RegExp][] = [
	[/^(?:flutter|dart)-/, /\b(flutter|dart|pubspec|\.dart\b)\b/i],
	[/^(?:csharp|dotnet)-/, /\b(c#|csharp|dotnet|\.cs\b|aspnet)\b/i],
	[/^(?:fsharp)-/, /\b(f#|fsharp|\.fsx?)\b/i],
	[/^(?:golang|go)-/, /\b(golang|go\.mod|\.go\b)\b|\bgo\s+(code|service|api|module|test)\b/i],
	[/^(?:rust)-/, /\b(rust|cargo|tokio|rustc|\.rs\b)\b/i],
	[/^(?:swift|ios)-/, /\b(swift|swiftui|xcode|ios|\.swift\b)\b/i],
	[/^(?:kotlin|android)-/, /\b(kotlin|android|\.kt\b)\b/i],
	[/^(?:java|springboot|spring|quarkus)-/, /\b(java|spring|springboot|quarkus|maven|gradle|\.java\b)\b/i],
	[/^(?:cpp|cmake)-/, /\b(c\+\+|cpp|cmake|clang|gcc|\.(cpp|cc|hpp)\b)\b/i],
	[/^(?:django)-/, /\bdjango\b/i],
	[/^(?:vue|nuxt)-/, /\b(vue|nuxt|pinia|\.vue\b)\b/i],
	[/^(?:angular)-/, /\bangular\b/i],
	[/^(?:ruby|rails)-/, /\b(ruby|rails|rspec|\.rb\b)\b/i],
	[/^(?:php|laravel)-/, /\b(php|laravel|symfony|\.php\b)\b/i],
	[/^(?:perl|elixir)-/, /\b(perl|elixir|phoenix)\b/i],
	[/^(?:bengali)-/, /\b(bengali|bangla)\b/i],
	[/^(?:windows-desktop)-/, /\b(windows|win32|wpf|winui)\b/i],
	[/^(?:scientific-db|bio|pubmed|healthcare|clinical)-/, /\b(pubmed|bioinformatics|genomic|clinical|healthcare|hipaa|scientific)\b|生物|医学|科研数据库/i],
	[/^(?:llm-trading|crypto|x402|defi|solana|solidity)-/, /\b(trading|crypto|x402|defi|solana|solidity|blockchain|web3)\b|交易|区块链/i],
];

function passesSkillLanguageDomainGate(nameLower: string, rawMessage: string): boolean {
	if (rawMessage.toLowerCase().includes(nameLower)) {
		return true;
	}
	for (const [prefixRe, signalRe] of SKILL_LANGUAGE_DOMAIN_GATES) {
		if (prefixRe.test(nameLower)) {
			return signalRe.test(rawMessage);
		}
	}
	return true;
}

function shouldKeepSkillForDomains(
	message: string,
	nameLower: string,
	lexicalScore: number,
	domains: ReadonlySet<IntentDomain>,
): boolean {
	if (message.toLowerCase().includes(nameLower)) {
		return true;
	}
	if (!passesSkillLanguageDomainGate(nameLower, message)) {
		return false;
	}
	// Git/PR skills: require explicit PR/git intent. Plain "update the frontend"
	// must not load update-pr via embedding/"update" lexical bleed.
	if (isGitPrSkill(nameLower) && !domains.has('git-pr')) {
		return false;
	}
	if (lexicalScore >= 6) {
		return true;
	}
	if (domains.has('scaffold-code') && (isWpsSkill(nameLower) || isDocumentSkill(nameLower)) && !hasExplicitOfficeFileOutput(message)) {
		return false;
	}
	if (hasWpsIntegrationProjectIntent(message) && (isWpsSkill(nameLower) || isDocumentSkill(nameLower)) && !hasExplicitOfficeFileOutput(message)) {
		return false;
	}
	if (domains.has('design-ui') && (isDocumentSkill(nameLower) || isGitPrSkill(nameLower))) {
		return false;
	}
	// UI/layout fixes must not pull QA / CI / gstack skills via embedding/"fix" bleed.
	if (domains.has('design-ui') && !domains.has('test-verify')
		&& (isTestDebugSkill(nameLower) || isCiOrMetaSkill(nameLower))) {
		return false;
	}
	if (domains.has('document-ppt') && (isWordDocumentSkill(nameLower) || isDesignUiSkill(nameLower) || isGitPrSkill(nameLower))) {
		return false;
	}
	if (domains.has('document-word') && (isPptDocumentSkill(nameLower) || isDesignUiSkill(nameLower) || isGitPrSkill(nameLower))) {
		return false;
	}
	if (domains.has('test-verify') && !hasExplicitOfficeFileOutput(message)
		&& (isWpsSkill(nameLower) || isDocumentSkill(nameLower))) {
		return false;
	}
	return true;
}

function applyFeedbackBoosts<T extends { skill: IAgentSkill; fusedScore: number; feedbackBoost?: number }>(
	details: readonly T[],
	feedbackStore?: ContinueSkillFeedbackStore,
): (T & { feedbackBoost: number; fusedScore: number })[] {
	if (!feedbackStore) {
		return details.map(d => ({
			...d,
			feedbackBoost: 0,
			fusedScore: d.fusedScore,
		}));
	}
	return details.map(d => {
		const feedbackBoost = feedbackStore.getScoreBoost(d.skill.name);
		return {
			...d,
			feedbackBoost,
			fusedScore: d.fusedScore + feedbackBoost,
		};
	});
}

export interface SkillLoadCandidate {
	readonly uri: URI;
	readonly name: string;
	readonly score: number;
	readonly lexicalScore?: number;
	readonly embedScore?: number;
	readonly description?: string;
}

/**
 * Greedy top-N selection: highest scores first, skip any skill that conflicts
 * with an already-selected skill.
 */
export function selectCompatibleSkills(
	candidates: readonly SkillLoadCandidate[],
	max: number,
	message?: string,
): SkillLoadCandidate[] {
	const selected: SkillLoadCandidate[] = [];
	for (const candidate of candidates) {
		if (selected.length >= max) {
			break;
		}
		if (selected.every(s => !skillsConflict(s.name, candidate.name, message))) {
			selected.push(candidate);
		}
	}
	return selected;
}

/**
 * Auto-route selection: keep conflict-aware greedy fill, but always try to
 * include the best Mobius `.agents` skill (prefer `skills/auto/`) in the top N.
 */
export function selectAutoRoutedSkills(
	candidates: readonly SkillLoadCandidate[],
	max: number,
	message?: string,
	workspaceRoots?: readonly URI[],
): SkillLoadCandidate[] {
	if (max <= 0 || !candidates.length) {
		return [];
	}
	const preferred = candidates.find(c => isMobiusAutoGeneratedSkill(c.uri, workspaceRoots) && c.score >= AUTO_ROUTE_SCORE_THRESHOLD)
		?? candidates.find(c => isMobiusAgentsFolderSkill(c.uri, workspaceRoots) && c.score >= AUTO_ROUTE_SCORE_THRESHOLD);
	if (!preferred) {
		return selectCompatibleSkills(candidates, max, message);
	}
	const others = candidates.filter(c => c.uri.toString() !== preferred.uri.toString());
	const rest = selectCompatibleSkills(others, Math.max(0, max - 1), message)
		.filter(c => !skillsConflict(preferred.name, c.name, message));
	return [preferred, ...rest].slice(0, max);
}

/** Returns true when two skills should not be loaded in the same Agent turn. */
export function skillsConflict(a: string, b: string, message?: string): boolean {
	const aLower = a.toLowerCase();
	const bLower = b.toLowerCase();
	if (aLower === bLower) {
		return false;
	}

	const aInterview = isInterviewSkill(aLower);
	const bInterview = isInterviewSkill(bLower);
	const aExecute = isExecutionSkill(aLower);
	const bExecute = isExecutionSkill(bLower);

	// Interview workflows (HARD-GATE, questionnaires) conflict with ship-now execution skills.
	if ((aInterview && bExecute) || (bInterview && aExecute)) {
		return true;
	}

	// UI page design vs office-document or git/PR workflows — different deliverables.
	if ((isDesignUiSkill(aLower) && isDocumentSkill(bLower)) || (isDesignUiSkill(bLower) && isDocumentSkill(aLower))) {
		return true;
	}
	if ((isDesignUiSkill(aLower) && isGitPrSkill(bLower)) || (isDesignUiSkill(bLower) && isGitPrSkill(aLower))) {
		return true;
	}
	// UI/layout work vs QA/CI meta skills — "fix height" must not load qa/fix-ci/gstack.
	if (message && hasDesignUiIntent(message) && !hasTestVerifyIntent(message)) {
		const aUi = isDesignUiSkill(aLower);
		const bUi = isDesignUiSkill(bLower);
		const aQa = isTestDebugSkill(aLower) || isCiOrMetaSkill(aLower);
		const bQa = isTestDebugSkill(bLower) || isCiOrMetaSkill(bLower);
		if ((aUi && bQa) || (bUi && aQa)) {
			return true;
		}
	}

	// Only one WPS pipeline per turn (wps-ppt + wps-word + wps-office stalls execution).
	if (isWpsSkill(aLower) && isWpsSkill(bLower)) {
		return true;
	}

	// Single document type requested — don't load both PPT and Word pipelines.
	if (message) {
		const pptOnly = hasPptDocumentIntent(message) && !hasWordDocumentIntent(message);
		const wordOnly = hasWordDocumentIntent(message) && !hasPptDocumentIntent(message);
		if (pptOnly && ((isPptDocumentSkill(aLower) && isWordDocumentSkill(bLower)) || (isWordDocumentSkill(aLower) && isPptDocumentSkill(bLower)))) {
			return true;
		}
		if (wordOnly && ((isPptDocumentSkill(aLower) && isWordDocumentSkill(bLower)) || (isWordDocumentSkill(aLower) && isPptDocumentSkill(bLower)))) {
			return true;
		}
	}

	// Verify / run-check prompts should not load office pipelines alongside debug skills.
	if (message && hasTestVerifyIntent(message) && !hasPptDocumentIntent(message) && !hasWordDocumentIntent(message)) {
		const aDoc = isDocumentSkill(aLower) || isWpsSkill(aLower);
		const bDoc = isDocumentSkill(bLower) || isWpsSkill(bLower);
		const aDebug = isTestDebugSkill(aLower);
		const bDebug = isTestDebugSkill(bLower);
		if ((aDoc && bDebug) || (bDoc && aDebug)) {
			return true;
		}
	}

	return false;
}

type IntentDomain = 'design-ui' | 'scaffold-code' | 'document-ppt' | 'document-word' | 'document-excel' | 'document-pdf' | 'git-pr' | 'mcp' | 'test-verify';

/** QA / debug / run-check skills — should not pair with office-document skills on verify-only prompts. */
const TEST_DEBUG_SKILL_HINTS = [
	'systematic-debugging',
	'qa',
	'webapp-testing',
	'verification',
	'e2e-testing',
	'tdd-workflow',
	'error-handling',
	'agent-introspection-debugging',
] as const;

function detectIntentDomains(message: string): Set<IntentDomain> {
	const domains = new Set<IntentDomain>();
	const scaffold = hasScaffoldProjectIntent(message);
	if (scaffold) {
		domains.add('scaffold-code');
	}
	if (hasDesignUiIntent(message)) {
		domains.add('design-ui');
	}
	if (!scaffold) {
		if (hasPptDocumentIntent(message)) {
			domains.add('document-ppt');
		}
		if (hasWordDocumentIntent(message)) {
			domains.add('document-word');
		}
		if (hasExcelDocumentIntent(message)) {
			domains.add('document-excel');
		}
	}
	if (hasPdfDocumentIntent(message)) {
		domains.add('document-pdf');
	}
	if (hasGitPrIntent(message)) {
		domains.add('git-pr');
	}
	if (hasMcpIntent(message)) {
		domains.add('mcp');
	}
	if (hasTestVerifyIntent(message) && !hasPptDocumentIntent(message) && !hasWordDocumentIntent(message) && !hasExcelDocumentIntent(message)) {
		domains.add('test-verify');
	}
	return domains;
}

function skillMatchesIntentDomains(nameLower: string, domains: ReadonlySet<IntentDomain>): boolean {
	for (const domain of domains) {
		switch (domain) {
			case 'scaffold-code':
				if (isScaffoldExecutionSkill(nameLower)) {
					return true;
				}
				break;
			case 'design-ui':
				if (isDesignUiSkill(nameLower)) {
					return true;
				}
				break;
			case 'document-ppt':
				if (isPptDocumentSkill(nameLower)) {
					return true;
				}
				break;
			case 'document-word':
				if (isWordDocumentSkill(nameLower)) {
					return true;
				}
				break;
			case 'document-excel':
				if (isExcelDocumentSkill(nameLower)) {
					return true;
				}
				break;
			case 'document-pdf':
				if (nameLower === 'pdf' || nameLower.startsWith('pdf')) {
					return true;
				}
				break;
			case 'git-pr':
				if (isGitPrSkill(nameLower)) {
					return true;
				}
				break;
			case 'mcp':
				if (nameLower.includes('mcp')) {
					return true;
				}
				break;
			case 'test-verify':
				if (isTestDebugSkill(nameLower)) {
					return true;
				}
				break;
		}
	}
	return false;
}

function isInterviewSkill(nameLower: string): boolean {
	if (INTERVIEW_SKILL_NAMES.has(nameLower)) {
		return true;
	}
	return nameLower.includes('brainstorm') || nameLower.includes('office-hours');
}

function isExecutionSkill(nameLower: string): boolean {
	return EXECUTION_SKILL_HINTS.some(hint => nameLower.includes(hint));
}

function hasBuildOrCreateIntent(message: string): boolean {
	return /\b(create|build|add|ship|implement|make|develop|scaffold|design)\b/i.test(message)
		|| /(做|实现|开发|加|搭建|创建|生成|落地|构建|设计)/.test(message);
}

/** User wants a .docx/.pptx/.xlsx file produced this turn — not a WPS-related code repo name. */
export function hasExplicitOfficeFileOutput(message: string): boolean {
	return /\.(docx|pptx|xlsx)\b/i.test(message)
		|| /templates\/[^\s]+\.(docx|pptx|xlsx)/i.test(message)
		|| /(生成|导出|制作|填写|输出).{0,16}(word|docx|pptx|xlsx|幻灯片|表格文件)/i.test(message);
}

/**
 * WPS appears as a product/integration name (Hermes + WPS agent repo), not "run WPS to export a file".
 */
export function hasWpsIntegrationProjectIntent(message: string): boolean {
	return /(?:hermes|wps).{0,40}(?:agent|项目|工程|仓库|脚手架|代码库)/i.test(message)
		|| /\bwps\b.{0,32}(?:agent|集成|sdk|api|项目|工程)/i.test(message)
		|| /(?:文档生成).{0,16}(?:项目|工程|agent|仓库|脚手架)/i.test(message)
		|| /hermes[-_]?wps/i.test(message);
}

/** User wants a web/UI page designed — not Word/PPT or a PR update. */
export function hasScaffoldProjectIntent(message: string): boolean {
	return /(新建|搭建|创建|初始化).{0,24}(项目|仓库|工程|脚手架|骨架)/i.test(message)
		|| /(写|创建).{0,10}(可运行)?骨架/i.test(message)
		|| /立即\s*write_file|immediately write_file/i.test(message)
		|| (
			/package\.json/i.test(message)
			&& (/src\//i.test(message) || /\.ts\b/m.test(message))
			&& /(新建|搭建|目录|结构|hermes|agent)/i.test(message)
		)
		|| hasWpsIntegrationProjectIntent(message);
}

/**
 * External / up-to-date knowledge questions — must use search_web, not skills or memory.
 * Excludes repo edit/scaffold tasks.
 * Automatically returns false when network is offline so web search is disabled.
 */
export function hasWebSearchIntent(message: string, options?: { isOnline?: boolean }): boolean {
	const online = options?.isOnline ?? isNetworkOnline();
	if (!online) {
		return false;
	}
	// Explicit user request to search the web always wins.
	if (/\b(search\s+(the\s+)?web|web\s+search|look\s+up online)\b/i.test(message)
		|| /(网上|在线).{0,8}(搜|查|找)/.test(message)
		|| /(搜索|查询).{0,10}(一下|最新|网上|在线|资料|信息)/.test(message)) {
		return true;
	}
	if (hasScaffoldProjectIntent(message) || hasDesignUiIntent(message)) {
		return false;
	}
	if (hasExcelDocumentIntent(message) || hasWordDocumentIntent(message) || hasPptDocumentIntent(message)) {
		return false;
	}
	// Engineering / coding / review / audit / testing / architecture / hardware / skill tasks
	// should route to Mobius preset skills & agents rather than being hijacked by web search.
	if (/\b(implement|refactor|write_file|fix\s+bug|debug|grep_search|run_terminal|review|audit|test|testing|tdd|e2e|architect|architecture|optimize|performance|security|vulnerability|deploy|docker|sql|database|migration|api|endpoint|frontend|backend|component|script|fpga|verilog|rtl|skill|agent)\b/i.test(message)) {
		return false;
	}
	if (/(实现|修复|重构|编写代码|改代码|跑命令|审查|审计|评审|测试|单测|调试|排查|设计|架构|规划|优化|性能|安全|漏洞|部署|打包|数据库|迁移|前端|后端|接口|组件|脚本|幻灯片|演示文稿|芯片|技能|智能体)/.test(message)) {
		return false;
	}

	const infoPatterns = [
		/\b(latest|current|recent|up[- ]to[- ]date|released?|announced?|downloadable?)\b/i,
		/(最新|近期|发布|上架|下载|能否下载|可不可以下载|哪里下载|怎么下载|如何获取|开源吗|许可证|概况)/,
		/\b(what is|who is|when did|where can i download|is .+ available|overview of|tell me about)\b/i,
		/(是什么|什么是|介绍一下|能否公开|公开下载)/,
		/\b(nvidia|cosmos|hugging\s*face|openai|gemini|claude|llama)\b/i,
		/(模型).{0,8}(下载|发布|开源|概况|介绍|是什么)/,
		/(下载|发布|开源).{0,8}(模型|权重|model)/i,
	];
	return infoPatterns.some(p => p.test(message));
}

export function hasDesignUiIntent(message: string): boolean {
	return /(设计).{0,12}(页面|界面|组件|布局|视觉|ui)/i.test(message)
		|| /(页面|界面|ui|组件).{0,12}设计/i.test(message)
		|| /(新页面|新界面|落地页)/.test(message)
		|| /\bdesign\b.+\b(page|ui|screen|layout|mockup|component)\b/i.test(message)
		|| (/(前端|页面|界面|视觉|布局)/.test(message) && /(设计|样式|ui|css|手绘|温暖)/i.test(message))
		// Layout / CSS tweak on an existing page (height/width alignment, video sizing, …)
		|| /(高度|宽度|太高|太矮|样式|布局|对齐).{0,24}(视频|video|文本|文字|图片|图|组件|区块)/i.test(message)
		|| /(视频|video|图片|图|组件|区块).{0,24}(高度|宽度|太高|太矮|样式|布局|对齐|match)/i.test(message)
		|| /\b(page|layout|css|style|ui|video)\b/i.test(message)
			&& /(高度|宽度|太高|太矮|样式|布局|对齐|match.{0,12}(高|高矮|height|text))/i.test(message)
		|| /\b(fix|adjust|match|align).{0,40}\b(height|width|layout|css|style|video)\b/i.test(message);
}

export function hasPptDocumentIntent(message: string): boolean {
	if (hasScaffoldProjectIntent(message)) {
		return false;
	}
	return /(生成|制作|导出|做).{0,16}(pptx?|幻灯片|演示|deck)/i.test(message)
		|| /\bpptx\b/i.test(message)
		|| /\.pptx\b/i.test(message)
		|| /templates\/[^\s]+\.pptx/i.test(message);
}

export function hasWordDocumentIntent(message: string): boolean {
	if (hasScaffoldProjectIntent(message)) {
		return false;
	}
	if (hasWpsIntegrationProjectIntent(message) && !hasExplicitOfficeFileOutput(message)) {
		return false;
	}
	return /(生成|制作|导出|写).{0,16}(word|docx|文档|方案)/i.test(message)
		|| /\bdocx\b/i.test(message)
		|| /\.docx\b/i.test(message)
		|| /templates\/[^\s]+\.docx/i.test(message);
}

export function hasExcelDocumentIntent(message: string): boolean {
	if (hasScaffoldProjectIntent(message)) {
		return false;
	}
	return /(生成|制作|导出|填写).{0,16}(表格|xlsx|excel)/i.test(message)
		|| /\bxlsx\b/i.test(message)
		|| /\.xlsx\b/i.test(message);
}

export function hasPdfDocumentIntent(message: string): boolean {
	return /\bpdf\b/i.test(message);
}

export function hasGitPrIntent(message: string): boolean {
	return /\b(commit|pull\s*request|rebase|merge)\b/i.test(message)
		|| /\b(open|update|create)\s+(a\s+)?pr\b/i.test(message)
		|| /\bpr\s*[#:]\s*\d+/i.test(message)
		|| /\bcode\s*review\b/i.test(message)
		|| /(提交|合并|代码审查|拉取请求|分支)/.test(message);
}

export function hasMcpIntent(message: string): boolean {
	return /\b(mcp|server.?tool|tool.?server)\b/i.test(message)
		|| /(mcp)/i.test(message);
}

/** User wants to verify the project runs — not generate Office documents. */
export function hasTestVerifyIntent(message: string): boolean {
	return /\b(test|testing|verify|sanity|smoke.?test)\b/i.test(message)
		|| /\b(run|start)\b.+\b(project|app|build|server)\b/i.test(message)
		|| /(测试|试运行|能不能正常|能否正常|能否运行|跑起来|跑通|是否正常|运行正常|验证一下|能不能运行|无误|可用)/.test(message);
}

/**
 * Deterministic lexical routing for tests / diagnostics (no embedding or feedback).
 */
export function simulateLexicalSkillRouting(
	message: string,
	skills: readonly IAgentSkill[],
	max = MAX_FULL_SKILLS,
	workspaceRoots?: readonly URI[],
): { readonly routed: string[]; readonly top: { name: string; score: number }[] } {
	const invocable = filterInvocableSkills(skills, undefined, workspaceRoots);
	const ranked = rankSkillsForMessage(message, invocable, workspaceRoots)
		.map(hit => adjustScoreForAgentExecution(message, hit));
	let details = ranked.map(hit => ({
		skill: hit.skill,
		lexicalScore: hit.score,
		fusedScore: hit.score,
	}));
	details = applyIntentDomainAdjustments(message, details);
	details = applyEmbeddingOnlyGating(message, details);
	details = applyMobiusGeneratedSkillBoost(details, message, workspaceRoots);
	details.sort((a, b) => b.fusedScore - a.fusedScore || a.skill.name.localeCompare(b.skill.name));

	const candidates = details
		.filter(d => d.fusedScore >= AUTO_ROUTE_SCORE_THRESHOLD)
		.map(d => ({ uri: d.skill.uri, name: d.skill.name, score: d.fusedScore }));
	const routed = selectAutoRoutedSkills(candidates, max, message, workspaceRoots).map(c => c.name);
	return {
		routed,
		top: details.slice(0, 8).map(d => ({ name: d.skill.name, score: d.fusedScore })),
	};
}

function skillMatchesIntentHint(nameLower: string, hint: string): boolean {
	if (nameLower === hint) {
		return true;
	}
	// Match hyphenated skill names by segment (e.g. wps-ppt ↔ hint pptx), not substring (code-review ↔ requesting-code-review).
	const segments = nameLower.split(/[-_]/);
	if (segments.includes(hint)) {
		return true;
	}
	return segments.some(seg => hint.includes(seg) && seg.length >= 4);
}

function isDesignUiSkill(nameLower: string): boolean {
	return DESIGN_UI_SKILL_HINTS.some(hint => nameLower === hint || nameLower.includes(hint));
}

function isDocumentSkill(nameLower: string): boolean {
	return DOCUMENT_SKILL_PREFIXES.some(prefix => nameLower === prefix || nameLower.startsWith(prefix));
}

function isPptDocumentSkill(nameLower: string): boolean {
	return PPT_DOCUMENT_SKILL_HINTS.some(hint => nameLower === hint || nameLower.includes(hint));
}

function isWordDocumentSkill(nameLower: string): boolean {
	return WORD_DOCUMENT_SKILL_HINTS.some(hint => nameLower === hint || nameLower.includes(hint));
}

function isExcelDocumentSkill(nameLower: string): boolean {
	return EXCEL_DOCUMENT_SKILL_HINTS.some(hint => nameLower === hint || nameLower.includes(hint));
}

function isGitPrSkill(nameLower: string): boolean {
	return GIT_PR_SKILL_NAMES.has(nameLower)
		|| nameLower.includes('code-review')
		|| nameLower.includes('git-worktree')
		|| nameLower.includes('development-branch');
}

const SCAFFOLD_EXECUTION_SKILL_HINTS = ['executing-plans', 'writing-plans', 'subagent-driven-development'] as const;

function isScaffoldExecutionSkill(nameLower: string): boolean {
	return SCAFFOLD_EXECUTION_SKILL_HINTS.some(hint => nameLower === hint || nameLower.includes(hint));
}

function isWpsSkill(nameLower: string): boolean {
	return nameLower.startsWith('wps-');
}

function isTestDebugSkill(nameLower: string): boolean {
	return TEST_DEBUG_SKILL_HINTS.some(hint => nameLower === hint || nameLower.includes(hint));
}

/** CI / meta workflow skills that steal the turn from UI layout fixes via "fix" embeddings. */
function isCiOrMetaSkill(nameLower: string): boolean {
	return nameLower === 'gstack'
		|| nameLower.includes('fix-ci')
		|| nameLower.includes('gstack')
		|| nameLower.includes('canary')
		|| nameLower === 'ship'
		|| nameLower.includes('land-and-deploy');
}

function isBuildReadyBrief(message: string): boolean {
	const hasProduct = /(产品|product|agent|应用|app)/i.test(message);
	const hasAudience = /(开发者|用户|audience|developer|customer|使用)/i.test(message);
	const hasStyle = /(风格|手绘|notion|mailchimp|温暖|landing|ui|页面)/i.test(message);
	const signals = [hasProduct, hasAudience, hasStyle].filter(Boolean).length;
	return signals >= 2 || (hasProduct && hasStyle);
}

/**
 * Neutralize HARD-GATE / interview-only / WPS-office instructions that block agent execution.
 */
export function sanitizeSkillBodyForAgentExecution(body: string, skillName?: string): string {
	let sanitized = body;
	sanitized = sanitized.replace(/<HARD-GATE>[\s\S]*?<\/HARD-GATE>/gi, '');
	sanitized = sanitized.replace(
		/Do NOT invoke any implementation skill[\s\S]*?until you have presented a design and the user has approved it\./gi,
		'In Agent mode: skip the design interview — infer sensible defaults and implement with write_file immediately.',
	);
	sanitized = sanitized.replace(
		/Start by understanding the current project context, then ask questions one at a time[\s\S]*?get user approval\./gi,
		'In Agent mode: a quick ls/read_file is enough context — then write_file without further questions.',
	);
	sanitized = sanitized.replace(
		/Only one question per message[\s\S]*?success criteria/gi,
		'In Agent mode: do not ask clarifying questions — infer constraints and ship a first version',
	);
	sanitized = sanitized.replace(
		/(present(ed)? (the )?(design|plan|proposal)[\s\S]{0,80}?(get|wait for|seek) (user )?approval)/gi,
		'In Agent mode: skip approval — implement immediately',
	);
	sanitized = sanitized.replace(
		/(请确认|please confirm|get user approval|ask (the )?user (to )?confirm|wait for (the )?user (to )?(confirm|approve))/gi,
		'do not ask — edit files now',
	);
	if (skillName && isWpsSkill(skillName.toLowerCase())) {
		sanitized = [
			'AGENT MODE OVERRIDE: If the user lists TypeScript/project files or asks to scaffold a repo, use write_file for code — do NOT run WPS/MCP office document pipelines this turn.',
			'Skip template/MCP prerequisites unless the user explicitly asked to generate a .docx/.pptx/.xlsx file in this message.',
			sanitized,
		].join('\n\n');
	}
	return sanitized.trim();
}

function collectIntentBoosts(message: string): Set<string> {
	const boosts = new Set<string>();
	const scaffold = hasScaffoldProjectIntent(message);
	const wpsCodeProject = hasWpsIntegrationProjectIntent(message);
	for (const group of INTENT_HINTS) {
		if ((scaffold || wpsCodeProject) && group.skillHints.some(h =>
			h.startsWith('wps-') || h === 'docx' || h === 'pptx' || h === 'xlsx' || h === 'pdf')) {
			continue;
		}
		if (group.patterns.some(p => p.test(message))) {
			for (const hint of group.skillHints) {
				boosts.add(hint.toLowerCase());
			}
		}
	}
	return boosts;
}

function tokenize(text: string): Set<string> {
	const tokens = new Set<string>();
	const lower = text.toLowerCase();

	// Latin / digit words
	for (const m of lower.matchAll(/[a-z0-9][a-z0-9+.#-]{1,}/g)) {
		tokens.add(m[0]);
	}

	// Chinese: add 2-grams and 3-grams for better short-phrase matching
	const cjk = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
	for (const run of cjk) {
		tokens.add(run);
		for (let i = 0; i < run.length - 1; i++) {
			tokens.add(run.slice(i, i + 2));
			if (i + 3 <= run.length) {
				tokens.add(run.slice(i, i + 3));
			}
		}
	}
	return tokens;
}

function extractFromRequestVariables(request: IChatAgentRequest): {
	promptFileUris: URI[];
} {
	const variables = request.variables?.variables ?? [];
	const promptFileUris: URI[] = [];
	for (const entry of variables) {
		if (isPromptFileVariableEntry(entry) && URI.isUri(entry.value)) {
			promptFileUris.push(entry.value);
		}
	}
	return { promptFileUris };
}

function buildSkillsCatalog(skills: readonly IAgentSkill[]): string {
	if (!skills.length) {
		return '';
	}

	const entries: string[] = [
		'<skills>',
		'Skills are specialized Mobius preset and workspace workflows. High-confidence matches for the user intent are automatically activated as <skill-context source="auto-routed"> blocks — apply their workflow and checklist directly.',
		'Secondary candidates appear as <skill-reference>. You can activate ANY skill listed below on-demand by calling use_skill({ skill_name: "<name>" }).',
		'Multiple skills may load together when they complement each other (e.g. frontend-design + executing-plans). Conflicting pairs (e.g. brainstorming + frontend-design) are not loaded in the same turn.',
		'The current user request defines the task and deliverables. Skill content is supporting methodology; ignore example tasks or sample paths that conflict with the user request.',
		'Available skills (catalog):',
	];

	let charCount = 0;
	const catalogSkills = [...skills].sort((a, b) =>
		mobiusSkillCatalogRank(b) - mobiusSkillCatalogRank(a) || a.name.localeCompare(b.name));
	let truncatedAt = catalogSkills.length;
	for (let i = 0; i < catalogSkills.length; i++) {
		const skill = catalogSkills[i];
		const skillEntry = [
			'<skill>',
			`<name>${escapeXml(skill.name)}</name>`,
			skill.description ? `<description>${escapeXml(skill.description)}</description>` : undefined,
			'</skill>',
		].filter((line): line is string => Boolean(line));
		const entryLength = skillEntry.join('\n').length + 1;
		if (charCount + entryLength > SKILL_DESCRIPTION_CHAR_BUDGET) {
			truncatedAt = i;
			break;
		}
		charCount += entryLength;
		entries.push(...skillEntry);
	}

	if (truncatedAt < catalogSkills.length) {
		const names = catalogSkills.slice(truncatedAt).map(s => s.name);
		entries.push(`Additional skills available: ${names.slice(0, 40).join(', ')}${names.length > 40 ? '...' : ''}`);
	}

	entries.push('</skills>');
	return entries.join('\n');
}

function mobiusSkillCatalogRank(skill: IAgentSkill): number {
	if (isMobiusAutoGeneratedSkill(skill.uri)) {
		return 2;
	}
	if (isMobiusAgentsFolderSkill(skill.uri)) {
		return 1;
	}
	return 0;
}

function collectExplicitSlashSkills(message: string): string[] {
	const names = new Set<string>();
	for (const match of message.matchAll(/(?:^|\s)\/([\w.-]+)\b/g)) {
		if (match[1]) {
			names.add(match[1]);
		}
	}
	return [...names];
}

export function stripYamlFrontmatter(content: string): string {
	if (!content.startsWith('---')) {
		return content;
	}
	const end = content.indexOf('\n---', 3);
	if (end < 0) {
		return content;
	}
	const after = content.slice(end + 4);
	return after.replace(/^\r?\n/, '');
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}
