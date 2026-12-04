/*---------------------------------------------------------------------------------------------
 *  Mobius — bundled Chip and PPT custom agents for the Agents mode picker
 *
 *  The Game (Godot) agent was retired: the Agents window only surfaces the
 *  general agent, so a bundled Game entry could still be picked up by restored
 *  chats and launch a Godot preview nobody asked for.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { FileAccess } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IWorkbenchContribution, WorkbenchPhase, registerWorkbenchContribution2 } from '../../../common/contributions.js';
import { AGENTS_SOURCE_FOLDER } from '../../chat/common/promptSyntax/config/promptFileLocations.js';
import { PromptsType } from '../../chat/common/promptSyntax/promptTypes.js';
import { IPromptsService, IPromptFileResource } from '../../chat/common/promptSyntax/service/promptsService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { LocalSessionType } from '../../../../sessions/contrib/providers/localChatSessions/browser/localChatSessionsProvider.js';
import { CONTINUE_EXTENSION_IDENTIFIER, isContinuePhysicalAiIde } from './continueProduct.js';

const MOBIUS_BUNDLED_AGENT_NAMES = ['Chip', 'PPT', 'Plan'] as const;

const mobiusBundledExtension = {
	identifier: CONTINUE_EXTENSION_IDENTIFIER,
	enabledApiProposals: ['chatParticipantPrivate'],
} as unknown as IExtensionDescription;

function mobiusBundledAgentCandidates(name: typeof MOBIUS_BUNDLED_AGENT_NAMES[number], appRoot: string): URI[] {
	const fileName = `${name}.agent.md`;
	return [
		FileAccess.asFileUri(`vs/workbench/contrib/continue/mobius/agents/${fileName}`),
		URI.joinPath(URI.file(appRoot), 'mobius', 'agents', fileName),
		URI.joinPath(URI.file(appRoot), '..', '..', '..', '..', 'src', 'vs', 'workbench', 'contrib', 'continue', 'mobius', 'agents', fileName),
	];
}

function mobiusBundledSkillRootCandidates(appRoot: string | undefined): { readonly sessionsSkills: URI[]; readonly pptMasterSkill: URI[] } {
	const sessionsSkills: URI[] = [FileAccess.asFileUri('vs/sessions/skills')];
	const pptMasterSkill: URI[] = [FileAccess.asFileUri('vs/workbench/contrib/continue/mobius/skills/ppt-master/SKILL.md')];
	if (appRoot) {
		const appRootUri = URI.file(appRoot);
		sessionsSkills.push(
			URI.joinPath(appRootUri, 'out', 'vs', 'sessions', 'skills'),
			URI.joinPath(appRootUri, '..', '..', '..', '..', 'src', 'vs', 'sessions', 'skills'),
		);
		pptMasterSkill.push(
			URI.joinPath(appRootUri, 'out', 'vs', 'workbench', 'contrib', 'continue', 'mobius', 'skills', 'ppt-master', 'SKILL.md'),
			URI.joinPath(appRootUri, 'mobius', 'skills', 'ppt-master', 'SKILL.md'),
		);
	}
	return { sessionsSkills, pptMasterSkill };
}

async function listBundledMobiusSkills(
	fileService: IFileService,
	appRoot: string | undefined,
): Promise<IPromptFileResource[]> {
	const { sessionsSkills, pptMasterSkill } = mobiusBundledSkillRootCandidates(appRoot);
	const resources: IPromptFileResource[] = [];
	const seenUris = new Set<string>();

	for (const pptCandidate of pptMasterSkill) {
		try {
			if (await fileService.exists(pptCandidate)) {
				const key = pptCandidate.toString();
				if (!seenUris.has(key)) {
					seenUris.add(key);
					resources.push({ uri: pptCandidate, name: 'ppt-master' });
				}
				break;
			}
		} catch {
			// try next candidate
		}
	}

	for (const rootCandidate of sessionsSkills) {
		let stat;
		try {
			stat = await fileService.resolve(rootCandidate);
		} catch {
			continue;
		}
		if (!stat.children?.length) {
			continue;
		}
		let foundInRoot = false;
		for (const child of stat.children) {
			if (!child.isDirectory) {
				continue;
			}
			const skillMd = URI.joinPath(child.resource, 'SKILL.md');
			try {
				if (await fileService.exists(skillMd)) {
					const key = skillMd.toString();
					if (!seenUris.has(key)) {
						seenUris.add(key);
						resources.push({ uri: skillMd });
					}
					foundInRoot = true;
				}
			} catch {
				// skip unreadable entry
			}
		}
		if (foundInRoot) {
			break;
		}
	}

	return resources;
}

async function resolveMobiusBundledAgentUri(
	name: typeof MOBIUS_BUNDLED_AGENT_NAMES[number],
	fileService: IFileService,
	appRoot: string,
): Promise<URI | undefined> {
	for (const candidate of mobiusBundledAgentCandidates(name, appRoot)) {
		try {
			if (await fileService.exists(candidate)) {
				return candidate;
			}
		} catch {
			// try next candidate
		}
	}
	return undefined;
}

class ContinueMobiusBundledAgentsContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contributions.continueMobiusBundledAgents';

	constructor(
		@IPromptsService promptsService: IPromptsService,
		@IFileService private readonly fileService: IFileService,
		@IWorkbenchEnvironmentService private readonly environmentService: IWorkbenchEnvironmentService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
	) {
		super();

		this._register(promptsService.registerPromptFileProvider(
			mobiusBundledExtension,
			PromptsType.agent,
			{
				providePromptFiles: async (_context, _token: CancellationToken) => {
					const appRoot = (this.environmentService as IWorkbenchEnvironmentService & { appRoot?: string }).appRoot;
					if (typeof appRoot !== 'string') {
						return [];
					}
					const resources: IPromptFileResource[] = [];
					for (const name of MOBIUS_BUNDLED_AGENT_NAMES) {
						if (await this._workspaceHasNamedAgent(name)) {
							continue;
						}
						const uri = await resolveMobiusBundledAgentUri(name, this.fileService, appRoot);
						if (uri) {
							resources.push({
								uri,
								name,
								sessionTypes: [LocalSessionType.id],
							});
						}
					}
					return resources;
				},
			},
		));

		// Register bundled Mobius preset skills (ppt-master + built-in workflow skills)
		// so both classic workbench and Agents window discover them uniformly.
		this._register(promptsService.registerPromptFileProvider(
			mobiusBundledExtension,
			PromptsType.skill,
			{
				providePromptFiles: async (_context, _token: CancellationToken) => {
					const appRoot = (this.environmentService as IWorkbenchEnvironmentService & { appRoot?: string }).appRoot;
					return listBundledMobiusSkills(this.fileService, typeof appRoot === 'string' ? appRoot : undefined);
				},
			},
		));
	}

	private async _workspaceHasNamedAgent(name: string): Promise<boolean> {
		for (const folder of this.workspaceContextService.getWorkspace().folders) {
			const uri = URI.joinPath(folder.uri, AGENTS_SOURCE_FOLDER, `${name}.agent.md`);
			try {
				if (await this.fileService.exists(uri)) {
					return true;
				}
			} catch {
				// try next folder
			}
		}
		return false;
	}
}

export function registerContinueMobiusBundledAgentsContribution(): void {
	if (isContinuePhysicalAiIde()) {
		registerWorkbenchContribution2(
			ContinueMobiusBundledAgentsContribution.ID,
			ContinueMobiusBundledAgentsContribution,
			WorkbenchPhase.BlockStartup,
		);
	}
}
