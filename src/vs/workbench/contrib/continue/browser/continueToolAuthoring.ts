/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isAbsolute } from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import type { IFileService } from '../../../../platform/files/common/files.js';

export const MOBIUS_SOURCE_ROOT = 'mobius.agentHarness.sourceRoot';

export const TOOL_AUTHORING_HINT = 'When available tools cannot complete the user task, automatically check list_workspace_tools and inspect relevant helpers before reuse. If missing, use locate_mobius_source for implementation examples when useful, then create_workspace_tool to write a reusable Node.js CLI with a non-mutating --self-test and set runSelfTest to true. Check the result, fix failures, and use the CLI via run_in_terminal to finish the task. Follow existing permissions, including disabled tools. Do not modify the IDE installation or source checkout to extend the current session.';

const bridgePath = 'src/vs/workbench/contrib/continue/browser/continueAgentToolsBridge.ts';

export async function locateMobiusSource(
	files: Pick<IFileService, 'exists'>,
	configuredRoot: string,
	workspaceFolders: readonly URI[],
	appRoot?: string,
): Promise<string> {
	const candidates = [...workspaceFolders];
	if (appRoot && isAbsolute(appRoot)) {
		candidates.push(URI.file(appRoot));
	}
	if (configuredRoot) {
		if (!isAbsolute(configuredRoot)) {
			throw new Error(`${MOBIUS_SOURCE_ROOT} must be an absolute path.`);
		}
		candidates.unshift(URI.file(configuredRoot));
	}
	for (const root of candidates) {
		for (const editor of [URI.joinPath(root, 'vscode'), root]) {
			const bridge = URI.joinPath(editor, bridgePath);
			if (await files.exists(bridge)) {
				const parent = URI.joinPath(editor, '..');
				const hasParent = await files.exists(URI.joinPath(parent, 'scripts/compile-vscode.ps1'));
				return [
					...(hasParent ? [`Mobius checkout: ${parent.fsPath}`] : []),
					`Editor source: ${editor.fsPath}`,
					`Read tool schemas with read_file: ${bridge.fsPath}`,
					'In the same directory, see continueChatAgent.ts for execution and continueDeepSeekHarness.ts for the DeepSeek loop.',
				].join('\n');
			}
		}
	}
	return [
		`No local Mobius checkout found. Set ${MOBIUS_SOURCE_ROOT} to an absolute checkout path in user settings for local access.`,
		'Main repository: https://github.com/2441630833/Mobius',
		`Public editor source (main branch, may differ from the installed version): https://raw.githubusercontent.com/2441630833/Mobius-vscode/main/${bridgePath}`,
		'Use fetch_webpage if web access is enabled. Tool creation works without a checkout.',
	].join('\n');
}

export function workspaceToolPath(name: unknown): string {
	if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) {
		throw new Error('Use a lowercase tool name starting with a letter, up to 64 letters, digits, underscores or hyphens.');
	}
	return `.mobius-tool-${name}.mjs`;
}
