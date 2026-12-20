/*---------------------------------------------------------------------------------------------
 *  Mobius — DeepSeek Agent Harness Engine
 *  Modular agent harness implementation inspired by deepseek-harness (@deepseek-ai/dsh).
 *  Features:
 *  - Event-driven turn and step lifecycle (turn/start, step/start, tool/call, step/end, turn/end)
 *  - Loop hygiene guards (AntiRepetitionGuard, StepBudgetGuard)
 *  - Modular System Prompt & Working Memory assembly
 *  - Seamless tool execution via Mobius tool capability seams
 *--------------------------------------------------------------------------------------------*/

import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { localize } from '../../../../nls.js';
import { URI } from '../../../../base/common/uri.js';
import {
	ChatMessageRole,
	IChatMessage,
	IChatMessagePart,
	IChatResponseToolUsePart,
} from '../../chat/common/languageModels.js';
import { IChatAgentResult } from '../../chat/common/participants/chatAgents.js';
import { formatSupersetToolDisplayName, loadAgentToolSuperset } from './continueCopilotToolsBridge.js';
import {
	IMobiusAgentHarness,
	IMobiusHarnessTurnContext,
	MODEL_LED_SETTING,
} from './continueAgentHarness.js';
import { ContinueAgentToolSchema } from './continueAgentToolsBridge.js';
import { TOOL_AUTHORING_HINT } from './continueToolAuthoring.js';
import { isFpgaTool } from './continueFpgaTools.js';
import { isGodotTool, isGameDevProjectUri } from './continueGodotTools.js';
import { hasChipDesignIntent } from './continueChipDesign.js';

// ==========================================
// 1. Loop Hygiene Guards (from deepseek-harness/packages/guard)
// ==========================================

export class AntiRepetitionGuard {
	private readonly _history: Array<{ toolName: string; signature: string }> = [];
	private readonly _maxHistory = 10;

	private _computeSignature(toolName: string, parameters?: Record<string, unknown>): string {
		try {
			return `${toolName}:${JSON.stringify(parameters || {})}`;
		} catch {
			return `${toolName}:unserializable`;
		}
	}

	recordAndCheck(toolName: string, parameters?: Record<string, unknown>): { isRepeat: boolean; warning?: string } {
		const sig = this._computeSignature(toolName, parameters);
		const repeatCount = this._history.filter(h => h.signature === sig).length;

		this._history.push({ toolName, signature: sig });
		if (this._history.length > this._maxHistory) {
			this._history.shift();
		}

		if (repeatCount >= 2) {
			return {
				isRepeat: true,
				warning: `[DeepSeek Guard Warning]: Tool '${toolName}' has been executed with identical arguments ${repeatCount + 1} times. If previous outputs did not yield new information, analyze prior results or switch strategy.`,
			};
		}
		return { isRepeat: false };
	}

	reset(): void {
		this._history.length = 0;
	}
}

export class StepBudgetGuard {
	private _currentStep = 0;

	constructor(readonly maxSteps: number = 30) { }

	incrementStep(): { allowed: boolean; warning?: string } {
		this._currentStep++;
		if (this._currentStep > this.maxSteps) {
			return {
				allowed: false,
				warning: `[DeepSeek Guard]: Step budget exhausted (${this._currentStep}/${this.maxSteps}). Concluding turn immediately.`,
			};
		}
		if (this._currentStep === Math.floor(this.maxSteps * 0.8)) {
			return {
				allowed: true,
				warning: `[DeepSeek Guard]: Approaching step budget (${this._currentStep}/${this.maxSteps}). Please finalize deliverables and wrap up the task.`,
			};
		}
		return { allowed: true };
	}

	get step(): number {
		return this._currentStep;
	}

	reset(): void {
		this._currentStep = 0;
	}
}

// ==========================================
// 2. Working Memory & Deliverables Tracking
// ==========================================

export interface WorkingMemoryState {
	goal: string;
	activeSubGoals: string[];
	completedSubGoals: string[];
	deliverables: string[];
	observations: string[];
}

export function createWorkingMemory(goal: string): WorkingMemoryState {
	return {
		goal,
		activeSubGoals: [],
		completedSubGoals: [],
		deliverables: [],
		observations: [],
	};
}

// ==========================================
const MOBIUS_UI_CHROME_LINE = /^\s*(?:>\s*)?(?:\$\([a-z0-9~-]+\)\s*)?(?:\*\*(?:Mobius Auto-Routing|Mobius Workspace Stack|Used in this turn|Skill called|Using skill|Skill load failed|Agent profile loaded|Agent profile failed|Agent invoked|Agent call failed|Mobius Self-Evolving|Generating new skill(?:\.\.\.)?|New Skill Learned|Suggested Skills|Skills Activated|Specialist Agents|Agent):?\*\*|\*(?:No new reusable skill needed|Skill generation timed out)|⚡\s*\*\*DeepSeek Agent Harness|🔒\s*_RSI:|🧠\s*_Self-evolved skill:)/i;
const MOBIUS_UI_CHROME_WHOLE = /^\s*(?:---\s*\r?\n)?(?:>\s*)?(?:\$\([a-z0-9~-]+\)\s*)?\*\*(?:Used in this turn|Mobius Auto-Routing|Mobius Workspace Stack|Generating new skill(?:\.\.\.)?|Mobius Self-Evolving|New Skill Learned|Using skill|Skill called|Skill load failed|Agent profile loaded|Agent profile failed|Agent invoked|Agent call failed):?\*\*/i;

/** Returns true if a markdown progress chunk is Mobius UI chrome that should never be fed back to the LLM as assistant history. */
export function isMobiusUiChromeMarkdown(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) {
		return true;
	}
	if (MOBIUS_UI_CHROME_WHOLE.test(trimmed)) {
		return true;
	}
	const nonEmptyLines = trimmed.split(/\r?\n/).filter(l => l.trim() && l.trim() !== '---');
	if (nonEmptyLines.length > 0 && nonEmptyLines.every(l =>
		MOBIUS_UI_CHROME_LINE.test(l)
		|| /^\s*>\s*\$\([a-z0-9~-]+\)\s+\*\*/.test(l)
		|| /^\s*⚡\s*\*\*DeepSeek Agent Harness/i.test(l)
	)) {
		return true;
	}
	return false;
}

/**
 * Strips Mobius UI chrome lines from mixed markdown text so the model never echoes
 * `$(layers) Mobius Workspace Stack`, `$(info) Used in this turn`, etc.
 */
function stripMobiusUiChrome(text: string): string {
	if (isMobiusUiChromeMarkdown(text)) {
		return '';
	}
	const lines = text.split(/\r?\n/);
	const kept = lines.filter(line => !MOBIUS_UI_CHROME_LINE.test(line));
	return kept.join('\n').trim();
}

/**
 * Robustly extracts plain assistant answer text from VS Code IChatProgressHistoryResponseContent parts.
 * Excludes thinking/reasoning traces, tool progress metadata, and Mobius UI chrome cards/footers
 * so the model never echoes internal headers, footers, or chain-of-thought into its next reply.
 */
export function extractAssistantHistoryText(response: ReadonlyArray<unknown> | undefined): string {
	if (!response || !response.length) {
		return '';
	}
	const chunks: string[] = [];
	for (const part of response) {
		if (!part || typeof part !== 'object') {
			continue;
		}
		const p = part as Record<string, unknown>;
		const kind = typeof p.kind === 'string' ? p.kind : '';
		// Never feed thinking traces or non-answer progress items back as assistant prose.
		if (kind === 'thinking'
			|| kind === 'toolInvocation'
			|| kind === 'toolInvocationSerialized'
			|| kind === 'externalToolInvocationUpdate'
			|| kind === 'reference'
			|| kind === 'inlineReference'
			|| kind === 'progressMessage'
			|| kind === 'progressTask'
			|| kind === 'progressTaskSerialized'
			|| kind === 'confirmation'
			|| kind === 'codeblockUri'
			|| kind === 'textEditGroup'
			|| kind === 'notebookEditGroup'
			|| kind === 'workspaceEdit'
			|| kind === 'treeData'
			|| kind === 'command'
			|| kind === 'warning'
			|| kind === 'info'
			|| kind === 'task'
			|| kind === 'taskSerialized') {
			continue;
		}
		let raw = '';
		if (kind === 'markdownContent' || kind === 'agentMarkdownContentWithVulnerability') {
			const content = p.content;
			if (typeof content === 'string') {
				raw = content;
			} else if (content && typeof content === 'object' && typeof (content as { value?: unknown }).value === 'string') {
				raw = (content as { value: string }).value;
			}
		} else if (!kind && typeof p.value === 'string' && p.value) {
			raw = p.value;
		}
		if (raw) {
			const cleaned = stripMobiusUiChrome(raw);
			if (cleaned) {
				chunks.push(cleaned);
			}
		}
	}
	return chunks.join('\n').trim();
}

// 3. DeepSeek Agent Harness Implementation
// ==========================================

export class DeepSeekAgentHarness implements IMobiusAgentHarness {
	readonly id = 'deepseek';
	readonly name = 'DeepSeek Agent Harness';
	readonly description = 'Modular agent harness inspired by deepseek-harness: event-driven turn/step lifecycle, loop-hygiene anti-repetition guards, and capability seams.';
	readonly version = '0.2.1';

	readonly capabilities = {
		supportsLoopGuards: true,
		supportsEventLifecycle: true,
		supportsModularPrompts: true,
		supportsWorkingMemory: true,
	};

	async executeTurn(context: IMobiusHarnessTurnContext): Promise<IChatAgentResult> {
		const {
			request,
			progress,
			history,
			token,
			modelId,
			cwd,
			services,
			executeTool,
		} = context;

		const logService = services.logService;
		logService.info(`[DeepSeek Harness] turn/start - query: "${request.message.slice(0, 80)}"`);

		progress([{
			kind: 'markdownContent',
			content: new MarkdownString(
				localize('mobius.deepseekHarness.active', "⚡ **DeepSeek Agent Harness (dsh)** active · Event lifecycle & Loop hygiene enabled\n\n"),
			),
		}]);

		// Initialize guards and working memory
		const antiRepetitionGuard = new AntiRepetitionGuard();
		const modelLed = services.configurationService.getValue<boolean>(MODEL_LED_SETTING) !== false;
		const stepBudgetGuard = new StepBudgetGuard(modelLed ? 100000 : 25);
		const memory = createWorkingMemory(request.message);

		// Load tools superset (capability seams)
		const isChip = hasChipDesignIntent(request.message);
		const isGame = isGameDevProjectUri(cwd?.toString() ?? '') || /\b(godot|game)\b/i.test(request.message);
		const tools: readonly ContinueAgentToolSchema[] = (await loadAgentToolSuperset(
			services.languageModelToolsService,
			services.commandService,
			services.logService,
			services.configurationService,
			{ includeFpgaTools: isChip, includeGodotTools: isGame },
		)).filter(t => {
			if (!isChip && isFpgaTool(t.function.name)) { return false; }
			if (!isGame && isGodotTool(t.function.name)) { return false; }
			return true;
		});

		// Prepare conversation messages
		const messages: IChatMessage[] = [];

		// Modular System Prompt assembly (DeepSeek Harness style) + Mobius auto-routed skills & agents
		const systemParts: string[] = [this._assembleSystemPrompt(cwd, memory), TOOL_AUTHORING_HINT];
		if (context.routingContext?.activeAgentPrompt) {
			systemParts.push(context.routingContext.activeAgentPrompt);
		}
		if (context.routingContext?.agentsCatalogPrompt) {
			systemParts.push(context.routingContext.agentsCatalogPrompt);
		}
		if (context.routingContext?.skillCatalog) {
			systemParts.push(context.routingContext.skillCatalog);
		}
		messages.push({
			role: ChatMessageRole.System,
			content: [{ type: 'text', value: systemParts.join('\n\n') }],
		});

		// Append existing relevant history (only include complete User+Assistant turn pairs)
		for (const h of modelLed ? history : history.slice(-6)) {
			const userText = h.request?.message?.trim();
			const responseText = extractAssistantHistoryText(h.response);
			if (userText && responseText) {
				messages.push({
					role: ChatMessageRole.User,
					content: [{ type: 'text', value: userText }],
				});
				messages.push({
					role: ChatMessageRole.Assistant,
					content: [{ type: 'text', value: responseText }],
				});
			}
		}

		// Append current user message (with auto-activated skill contexts if any)
		const currentUserParts: string[] = [];
		if (context.routingContext?.skillAttachments?.length) {
			currentUserParts.push(...context.routingContext.skillAttachments);
		}
		currentUserParts.push(request.message);
		messages.push({
			role: ChatMessageRole.User,
			content: [{ type: 'text', value: currentUserParts.join('\n\n') }, ...(context.requestAttachmentParts ?? [])],
		});

		let guardIntervention: string | undefined = undefined;

		let previousResult: string | undefined;
		let consecutiveMatches = 0;
		// Turn loop
		while (!token.isCancellationRequested) {
			const budgetCheck = stepBudgetGuard.incrementStep();
			if (!budgetCheck.allowed) {
				progress([{
					kind: 'markdownContent',
					content: new MarkdownString(`\n\n> ⚠️ ${budgetCheck.warning}\n`),
				}]);
				break;
			}
			if (budgetCheck.warning) {
				guardIntervention = (guardIntervention ? `${guardIntervention}\n` : '') + budgetCheck.warning;
			}

			// If guard generated a warning, inject into messages as steering reminder
			if (guardIntervention) {
				messages.push({
					role: ChatMessageRole.User,
					content: [{ type: 'text', value: guardIntervention }],
				});
				guardIntervention = undefined;
			}

			logService.info(`[DeepSeek Harness] step/start - step ${stepBudgetGuard.step}`);

			// Send model request
			let assistantText = '';
			let reasoning = '';
			const toolUses: IChatResponseToolUsePart[] = [];

			try {
				const response = await services.languageModelsService.sendChatRequest(
					modelId,
					undefined,
					context.fitContext?.(messages) ?? messages,
					{
						tools: [...tools, ...(context.pluginTools ?? [])],
						tool_choice: 'auto',
					},
					token,
				);

				for await (const part of response.stream) {
					if (token.isCancellationRequested) {
						break;
					}
					const parts = Array.isArray(part) ? part : [part];
					for (const item of parts) {
						if (item.type === 'text' && item.value) {
							assistantText += item.value;
							progress([{ kind: 'markdownContent', content: new MarkdownString(item.value) }]);
						} else if (item.type === 'thinking') {
							reasoning += typeof item.value === 'string' ? item.value : item.value.join('');
						} else if (item.type === 'tool_use') {
							toolUses.push(item);
						}
					}
				}
				await response.result;
			} catch (err: unknown) {
				const errMsg = err instanceof Error ? err.message : String(err);
				logService.error(`[DeepSeek Harness] LLM call failed: ${errMsg}`);
				progress([{
					kind: 'markdownContent',
					content: new MarkdownString(`\n\n❌ Error communicating with model: ${errMsg}\n`),
				}]);
				break;
			}

			if (token.isCancellationRequested) {
				break;
			}

			// Commit assistant message to conversation log
			if (assistantText.trim() || toolUses.length > 0) {
				const contentParts: IChatMessagePart[] = [];
				if (reasoning) {
					contentParts.push({ type: 'thinking', value: reasoning });
				}
				if (assistantText.trim()) {
					contentParts.push({ type: 'text', value: assistantText });
				}
				for (const tu of toolUses) {
					contentParts.push(tu);
				}
				messages.push({
					role: ChatMessageRole.Assistant,
					content: contentParts,
				});
			} else {
				messages.push({
					role: ChatMessageRole.Assistant,
					content: [{ type: 'text', value: '(Executing tools)' }],
				});
			}

			// If no tools were invoked, evaluate turn completion
			if (toolUses.length === 0) {
				logService.info('[DeepSeek Harness] No tool calls requested. Turn complete.');
				break;
			}

			// Execute tool calls with loop hygiene checks
			for (const call of toolUses) {
				if (token.isCancellationRequested) {
					break;
				}

				// 1. Anti-repetition guard check
				const repetition = antiRepetitionGuard.recordAndCheck(call.name, call.parameters as Record<string, unknown>);
				if (repetition.isRepeat && repetition.warning) {
					guardIntervention = repetition.warning;
					logService.warn(`[DeepSeek Harness][AntiRepetitionGuard] ${repetition.warning}`);
					progress([{
						kind: 'markdownContent',
						content: new MarkdownString(`\n> 🛡️ ${repetition.warning}\n`),
					}]);
				}

				// 2. Announce tool execution
				const displayName = formatSupersetToolDisplayName(call.name);
				progress([{
					kind: 'externalToolInvocationUpdate',
					toolCallId: call.toolCallId,
					toolName: call.name,
					isComplete: false,
					invocationMessage: `${displayName}…`,
				}]);

				// 3. Execute tool via capability seam
				logService.info(`[DeepSeek Harness] tool/call -> ${call.name}`);
				const outcome = await executeTool(
					call,
					cwd,
					request.sessionResource,
					request.requestId,
					token,
				);

				if (outcome.editUri) {
					memory.deliverables.push(outcome.editUri.toString());
				}

				progress([{
					kind: 'externalToolInvocationUpdate',
					toolCallId: call.toolCallId,
					toolName: call.name,
					isComplete: true,
					pastTenseMessage: outcome.ok ? `${displayName} done` : `${displayName} failed`,
				}]);

				const signature = JSON.stringify([call.name, call.parameters, outcome.ok, outcome.text]);
				consecutiveMatches = signature === previousResult ? consecutiveMatches + 1 : 1;
				previousResult = signature;
				if (modelLed && consecutiveMatches >= 8) {
					progress([{ kind: 'markdownContent', content: new MarkdownString('Stopped after eight identical tool calls with unchanged results.') }]);
					return {};
				}

				// 4. Feed tool result back to model messages
				messages.push({
					role: ChatMessageRole.User,
					content: [{
						type: 'tool_result',
						toolCallId: call.toolCallId,
						isError: !outcome.ok,
						value: [{ type: 'text', value: outcome.text }],
					}],
				});
			}

			logService.info(`[DeepSeek Harness] step/end - step ${stepBudgetGuard.step}`);
		}

		logService.info(`[DeepSeek Harness] turn/end - completed in ${stepBudgetGuard.step} steps`);
		return {};
	}

	private _assembleSystemPrompt(cwd: URI | undefined, memory: WorkingMemoryState): string {
		const workspacePath = cwd?.fsPath ?? 'workspace';
		return `# DeepSeek Agent Harness (dsh) System Spine

You are an autonomous engineering agent running in the Mobius platform under the DeepSeek Harness runtime.
You plan tasks methodically, invoke tools accurately, and verify results before completing.

## Working Context
- Workspace: \`${workspacePath}\`
- Goal: "${memory.goal}"

## Operational Principles
1. **Action-Oriented Execution**: When user requests modifications or inspection, use the appropriate tools immediately. Do not ask for redundant permission.
2. **Deterministic Verification**: Verify code, build, or tests after changes.
3. **Loop Hygiene**: Avoid repeating identical searches or operations that previously failed or produced no results. If an approach encounters a blocker, formulate an alternative hypothesis.
4. **Deliverables Integrity**: Ensure all created or modified files are complete and functional without leaving half-done drafts.
5. **Clear Finality**: When the user request is accomplished, provide a concise summary of results and deliverables.
`;
	}
}
