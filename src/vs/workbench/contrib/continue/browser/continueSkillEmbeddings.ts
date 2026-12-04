/*---------------------------------------------------------------------------------------------
 *  Mobius — hybrid skill recall: embedding ANN + lexical fusion (Phase 1)
 *
 *  Embeddings are computed in-process (hashed n-gram vectors). They must not
 *  call bundled Ollama: concurrent agents previously flooded nomic-embed-text
 *  and stalled chat streaming / the workbench.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IAgentSkill } from '../../chat/common/promptSyntax/service/promptsService.js';
import type { RankedSkill } from './continueSkillsContext.js';
import { formatRoutingQueryForLog } from './continueSkillsContext.js';

/** In-process embedder id — not an Ollama model. Kept for log / debug stability. */
export const BUNDLED_EMBED_MODEL = 'all-MiniLM-L6-v2-hash';

const SKILL_BODY_PREVIEW_CHARS = 500;
const EMBED_DIMS = 384;

/** Stage-1 recall width per channel (X-style multi-source funnel). */
export const EMBEDDING_RECALL_TOP_K = 8;
export const LEXICAL_RECALL_TOP_K = 8;

/** Light-ranker fusion weights (sum = 1.0). */
export const FUSION_EMBED_WEIGHT = 0.45;
export const FUSION_LEXICAL_WEIGHT = 0.55;

/** Scale cosine similarity (0–1) into lexical score range (~0–20). */
const EMBED_SCORE_SCALE = 20;

interface CachedSkillVector {
	readonly textHash: string;
	readonly vector: readonly number[];
}

export interface HybridSkillScoreDetail {
	readonly skill: IAgentSkill;
	readonly lexicalScore: number;
	readonly embedScore: number;
	readonly feedbackBoost: number;
	readonly fusedScore: number;
}

/**
 * Precomputes / caches skill embeddings and fuses vector recall with lexical scores.
 * Uses an in-process hashing embedder so multi-agent turns never contend on Ollama.
 */
export class ContinueSkillEmbeddingIndex {
	private readonly _vectors = new Map<string, CachedSkillVector>();
	private _embedAvailable: boolean | undefined = true;
	private _warm = false;
	private _invocable: IAgentSkill[] = [];
	private _catalog = '';
	private readonly _bodies = new Map<string, string>();
	private _warmupInFlight: Promise<void> | undefined;

	constructor(
		private readonly _fileService: IFileService,
		private readonly _logService: ILogService,
	) { }

	async fuseWithLexicalRank(
		/** Current user turn prompt only — not chat history. */
		message: string,
		skills: readonly IAgentSkill[],
		lexicalRanked: readonly RankedSkill[],
		token: CancellationToken,
	): Promise<HybridSkillScoreDetail[]> {
		if (!skills.length || !lexicalRanked.length) {
			return lexicalRanked.map(hit => ({
				skill: hit.skill,
				lexicalScore: hit.score,
				embedScore: 0,
				feedbackBoost: 0,
				fusedScore: hit.score,
			}));
		}

		const lexicalByUri = new Map(lexicalRanked.map(hit => [hit.skill.uri.toString(), hit.score]));
		const lexicalTop = [...lexicalRanked]
			.sort((a, b) => b.score - a.score)
			.slice(0, LEXICAL_RECALL_TOP_K);

		let embedByUri = new Map<string, number>();
		try {
			const expandedQuery = expandCjkTermsForSkillRouting(message);
			const queryVector = embedTextLocal(expandedQuery);
			if (queryVector) {
				this._logService.info(
					`[MobiusEmbed] skill-in-process hash queryChars=${message.length} (not Ollama)`,
				);
				this._logService.trace(
					`[Continue] Skill embed query (current turn only): ${formatRoutingQueryForLog(message)}`,
				);
				await this._ensureSkillVectors(skills, token);
				const sims: { uri: string; sim: number }[] = [];
				for (const skill of skills) {
					const cached = this._vectors.get(skill.uri.toString());
					if (!cached) {
						continue;
					}
					sims.push({ uri: skill.uri.toString(), sim: cosineSimilarity(queryVector, cached.vector) });
				}
				sims.sort((a, b) => b.sim - a.sim);
				embedByUri = new Map(sims.slice(0, EMBEDDING_RECALL_TOP_K).map(s => [s.uri, s.sim]));
				this._embedAvailable = true;
			}
		} catch (err) {
			this._embedAvailable = false;
			this._logService.warn('[Continue] Skill embedding recall unavailable, lexical-only routing', err);
		}

		if (!embedByUri.size) {
			return lexicalRanked.map(hit => ({
				skill: hit.skill,
				lexicalScore: hit.score,
				embedScore: 0,
				feedbackBoost: 0,
				fusedScore: hit.score,
			}));
		}

		const recallUris = new Set<string>([
			...lexicalTop.map(h => h.skill.uri.toString()),
			...embedByUri.keys(),
		]);

		const details: HybridSkillScoreDetail[] = [];
		for (const uri of recallUris) {
			const skill = skills.find(s => s.uri.toString() === uri);
			if (!skill) {
				continue;
			}
			const lexicalScore = lexicalByUri.get(uri) ?? 0;
			const embedScore = (embedByUri.get(uri) ?? 0) * EMBED_SCORE_SCALE;
			const fusedScore = FUSION_EMBED_WEIGHT * embedScore + FUSION_LEXICAL_WEIGHT * lexicalScore;
			details.push({ skill, lexicalScore, embedScore, feedbackBoost: 0, fusedScore });
		}

		for (const hit of lexicalRanked) {
			const uri = hit.skill.uri.toString();
			if (recallUris.has(uri)) {
				continue;
			}
			details.push({
				skill: hit.skill,
				lexicalScore: hit.score,
				embedScore: 0,
				feedbackBoost: 0,
				fusedScore: FUSION_LEXICAL_WEIGHT * hit.score,
			});
		}

		return details.sort((a, b) =>
			b.fusedScore - a.fusedScore || a.skill.name.localeCompare(b.skill.name));
	}

	hasWarmCache(): boolean {
		return this._warm && this._invocable.length > 0;
	}

	invalidate(): void {
		this._warm = false;
		this._invocable = [];
		this._catalog = '';
		this._bodies.clear();
		this._vectors.clear();
	}

	getCachedInvocable(): readonly IAgentSkill[] {
		return this._invocable;
	}

	getCachedCatalog(): string {
		return this._catalog;
	}

	getCachedBody(uri: string): string | undefined {
		return this._bodies.get(uri);
	}

	/**
	 * Sync fusion using vectors already in RAM. Does not read the disk.
	 */
	fuseCached(
		message: string,
		lexicalRanked: readonly RankedSkill[],
	): HybridSkillScoreDetail[] {
		if (!this._invocable.length || !lexicalRanked.length) {
			return lexicalRanked.map(hit => ({
				skill: hit.skill,
				lexicalScore: hit.score,
				embedScore: 0,
				feedbackBoost: 0,
				fusedScore: hit.score,
			}));
		}

		const lexicalByUri = new Map(lexicalRanked.map(hit => [hit.skill.uri.toString(), hit.score]));
		const lexicalTop = [...lexicalRanked]
			.sort((a, b) => b.score - a.score)
			.slice(0, LEXICAL_RECALL_TOP_K);

		const expandedQuery = expandCjkTermsForSkillRouting(message);
		const queryVector = embedTextLocal(expandedQuery);
		const embedByUri = new Map<string, number>();
		if (queryVector) {
			const sims: { uri: string; sim: number }[] = [];
			for (const skill of this._invocable) {
				const cached = this._vectors.get(skill.uri.toString());
				if (!cached) {
					continue;
				}
				sims.push({ uri: skill.uri.toString(), sim: cosineSimilarity(queryVector, cached.vector) });
			}
			sims.sort((a, b) => b.sim - a.sim);
			for (const s of sims.slice(0, EMBEDDING_RECALL_TOP_K)) {
				embedByUri.set(s.uri, s.sim);
			}
		}

		if (!embedByUri.size) {
			return lexicalRanked.map(hit => ({
				skill: hit.skill,
				lexicalScore: hit.score,
				embedScore: 0,
				feedbackBoost: 0,
				fusedScore: hit.score,
			}));
		}

		const recallUris = new Set<string>([
			...lexicalTop.map(h => h.skill.uri.toString()),
			...embedByUri.keys(),
		]);

		const details: HybridSkillScoreDetail[] = [];
		for (const uri of recallUris) {
			const skill = this._invocable.find(s => s.uri.toString() === uri);
			if (!skill) {
				continue;
			}
			const lexicalScore = lexicalByUri.get(uri) ?? 0;
			const embedScore = (embedByUri.get(uri) ?? 0) * EMBED_SCORE_SCALE;
			const fusedScore = FUSION_EMBED_WEIGHT * embedScore + FUSION_LEXICAL_WEIGHT * lexicalScore;
			details.push({ skill, lexicalScore, embedScore, feedbackBoost: 0, fusedScore });
		}

		for (const hit of lexicalRanked) {
			const uri = hit.skill.uri.toString();
			if (recallUris.has(uri)) {
				continue;
			}
			details.push({
				skill: hit.skill,
				lexicalScore: hit.score,
				embedScore: 0,
				feedbackBoost: 0,
				fusedScore: FUSION_LEXICAL_WEIGHT * hit.score,
			});
		}

		return details.sort((a, b) =>
			b.fusedScore - a.fusedScore || a.skill.name.localeCompare(b.skill.name));
	}

	async warmup(
		load: () => Promise<{
			invocable: readonly IAgentSkill[];
			catalog: string;
			bodies: ReadonlyMap<string, string>;
		}>,
	): Promise<void> {
		if (this._warmupInFlight) {
			return this._warmupInFlight;
		}
		this._warmupInFlight = (async () => {
			try {
				const loaded = await load();
				this._invocable = [...loaded.invocable];
				this._catalog = loaded.catalog;
				this._bodies.clear();
				for (const [uri, body] of loaded.bodies) {
					this._bodies.set(uri, body);
				}
				for (const skill of this._invocable) {
					const body = this._bodies.get(skill.uri.toString()) ?? '';
					const text = [skill.name, skill.description ?? '', body.slice(0, SKILL_BODY_PREVIEW_CHARS)]
						.filter(Boolean).join('\n');
					const vector = embedTextLocal(text);
					if (vector) {
						this._vectors.set(skill.uri.toString(), { textHash: hashText(text), vector });
					}
				}
				this._warm = this._invocable.length > 0;
				this._logService.info(
					`[Continue] Skill warm-cache ready catalog=${this._invocable.length} bodies=${this._bodies.size} (no disk on next Agent turn)`,
				);
			} catch (err) {
				this._logService.warn('[Continue] Skill warm-cache failed', err);
			} finally {
				this._warmupInFlight = undefined;
			}
		})();
		return this._warmupInFlight;
	}

	isEmbedAvailable(): boolean | undefined {
		return this._embedAvailable;
	}

	private async _ensureSkillVectors(skills: readonly IAgentSkill[], token: CancellationToken): Promise<void> {
		for (const skill of skills) {
			if (token.isCancellationRequested) {
				return;
			}
			const text = await buildSkillEmbedText(skill, this._fileService);
			const textHash = hashText(text);
			const key = skill.uri.toString();
			const cached = this._vectors.get(key);
			if (cached?.textHash === textHash) {
				continue;
			}
			const vector = embedTextLocal(text);
			if (!vector) {
				continue;
			}
			this._vectors.set(key, { textHash, vector });
		}
	}
}

const CJK_SKILL_ROUTING_GLOSSARY: readonly [RegExp, string][] = [
	[/测试|单测|单元测试|集成测试|端到端|联调|回归|验收|验证|可用|无误|跑通|试运行|全功能|所有功能/, 'test testing tdd verification e2e qa'],
	[/修复|修\s*bug|调试|排查|诊断|故障|报错|错误|失败|崩溃|异常|定位/i, 'debug debugging fix error troubleshooting root-cause'],
	[/编译|构建|打包|类型错误|构建失败|编译报错/, 'build compile error resolver typescript'],
	[/更新|升级|安装|部署|发布|容器|镜像|脚本|流水线|\bci\b/i, 'update upgrade deployment build docker ci release'],
	[/前端|页面|界面|组件|样式|布局|视觉|交互|设计|网页|响应式/, 'frontend ui design layout component page react vue css'],
	[/无障碍|可访问性|读屏|\ba11y\b|\baria\b/i, 'accessibility a11y aria wcag'],
	[/后端|接口|服务端|微服务|路由|鉴权|权限|\bapi\b/i, 'backend api endpoint routing auth server'],
	[/数据库|迁移|索引|慢查询|表结构|\bsql\b(?!\s*injection)|\b(?:postgres|postgresql|mysql|redis)\b/i, 'database sql migration postgres mysql redis schema query'],
	[/安全|审计|漏洞|扫描|加密|防护|渗透|鉴权/, 'security audit review scan vulnerability hardening'],
	[/重构|清理|冗余|死代码|简化|优化|性能|加速|延迟|卡顿|内存泄漏/, 'refactor cleanup performance optimization latency memory'],
	[/审查|评审|检视|走查|代码质量|\bcode\s*review\b/i, 'code review quality pr commit'],
	[/架构|方案|系统设计|技术方案|规划|计划|路线图|拆分|蓝图/, 'architect architecture plan planning roadmap blueprint design spec'],
	[/文档|说明|注释|手册|指南|文章|写作|\breadme\b/i, 'documentation docs readme guide article writing'],
	[/技能|自动路由|路由|工作流/, 'skill skills routing workflow'],
	[/智能体|子代理|代理|多代理|\bagent\b/i, 'agent subagent multi-agent workflow'],
	[/机器学习|深度学习|模型训练|推理|大模型|微调|评测|基准|\brag\b/i, 'machine-learning ml pytorch rag eval evaluation benchmark'],
	[/幻灯片|演示文稿|课件|胶片|述职|路演|\bpptx?\b/i, 'ppt pptx presentation slides deck keynote ppt-master'],
	[/芯片|硬件|比特流|烧录|综合|\b(?:fpga|verilog|rtl)\b/i, 'fpga verilog rtl chip hardware bitstream'],
	[/调研|研究|深度分析|调查|竞品/, 'research investigation analysis deep-research'],
	[/网络|代理|超时|证书|\b(?:dns|tls|http)\b/i, 'network troubleshoot proxy tls dns'],
	[/记忆|上下文/, 'memory context'],
	[/视频|动画|剪辑/, 'video animation'],
];

/**
 * Append English equivalents for common CJK engineering terms so cross-lingual
 * queries match English skill names, descriptions, and hashed embeddings.
 * Pure English queries are returned untouched so English words are not diluted.
 */
export function expandCjkTermsForSkillRouting(text: string): string {
	if (!/[\u4e00-\u9fff]/.test(text)) {
		return text;
	}
	const extras: string[] = [];
	for (const [pattern, keywords] of CJK_SKILL_ROUTING_GLOSSARY) {
		if (pattern.test(text)) {
			extras.push(keywords);
		}
	}
	return extras.length ? `${text} ${extras.join(' ')}` : text;
}

/**
 * Signed-hashing n-gram embedding (HashingVectorizer-style).
 * Fast, deterministic, CJK-safe via character 3-grams. No GPU / HTTP.
 */
export function embedTextLocal(text: string): number[] | undefined {
	const trimmed = text.trim();
	if (!trimmed) {
		return undefined;
	}

	const vec = new Float64Array(EMBED_DIMS);
	let nonempty = false;
	for (const token of tokenizeForEmbed(trimmed)) {
		const h1 = fnv1a(token);
		const h2 = fnv1a(token + '\u0001');
		vec[h1 % EMBED_DIMS] += (h1 & 0x80000000) ? -1 : 1;
		vec[h2 % EMBED_DIMS] += (h2 & 0x80000000) ? -1 : 1;
		nonempty = true;
	}
	if (!nonempty) {
		return undefined;
	}

	let norm = 0;
	for (let i = 0; i < EMBED_DIMS; i++) {
		norm += vec[i] * vec[i];
	}
	norm = Math.sqrt(norm);
	if (norm === 0) {
		return undefined;
	}

	const out = new Array<number>(EMBED_DIMS);
	for (let i = 0; i < EMBED_DIMS; i++) {
		out[i] = vec[i] / norm;
	}
	return out;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
	if (!a.length || a.length !== b.length) {
		return 0;
	}
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		normA += a[i] * a[i];
		normB += b[i] * b[i];
	}
	if (normA === 0 || normB === 0) {
		return 0;
	}
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const EMBED_STOPWORDS = new Set([
	'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'with', 'for', 'to', 'from',
	'in', 'on', 'at', 'by', 'of', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
	'have', 'has', 'had', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
	'this', 'that', 'these', 'those', 'it', 'its', 'they', 'them', 'their', 'we', 'us', 'our',
	'you', 'your', 'my', 'me',
	'的', '了', '和', '是', '在', '我', '有', '这', '个', '也', '就', '并', '与', '及', '向', '把', '到', '等'
]);

function tokenizeForEmbed(text: string): string[] {
	const lower = text.toLowerCase();
	const tokens: string[] = [];
	const words = lower.split(/[^\p{L}\p{N}_]+/u).filter(t => t.length > 1 && !EMBED_STOPWORDS.has(t));
	tokens.push(...words);
	const compact = lower.replace(/\s+/g, '');
	for (let i = 0; i < compact.length - 2; i++) {
		const tri = compact.slice(i, i + 3);
		if (!EMBED_STOPWORDS.has(tri)) {
			tokens.push(tri);
		}
	}
	return tokens;
}

function fnv1a(text: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

async function buildSkillEmbedText(skill: IAgentSkill, fileService: IFileService): Promise<string> {
	const parts = [skill.name, skill.description ?? ''];
	try {
		const content = (await fileService.readFile(skill.uri)).value.toString();
		const body = stripYamlFrontmatter(content).trim();
		if (body) {
			parts.push(body.slice(0, SKILL_BODY_PREVIEW_CHARS));
		}
	} catch {
		// description-only fallback
	}
	return parts.filter(Boolean).join('\n');
}

function stripYamlFrontmatter(content: string): string {
	if (!content.startsWith('---')) {
		return content;
	}
	const end = content.indexOf('\n---', 3);
	if (end < 0) {
		return content;
	}
	return content.slice(end + 4).replace(/^\r?\n/, '');
}

function hashText(text: string): string {
	let hash = 5381;
	for (let i = 0; i < text.length; i++) {
		hash = ((hash << 5) + hash) ^ text.charCodeAt(i);
	}
	return (hash >>> 0).toString(16);
}
