/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as dom from '../../../../../base/browser/dom.js';
import { Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IMenu, IMenuService } from '../../../../../platform/actions/common/actions.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope } from '../../../../../platform/storage/common/storage.js';
import { IUserInteractionService, MockUserInteractionService } from '../../../../../platform/userInteraction/browser/userInteractionService.js';
import { IChatInputNotificationService } from '../../../../../workbench/contrib/chat/browser/widget/input/chatInputNotificationService.js';
import { IAICustomizationWorkspaceService } from '../../../../../workbench/contrib/chat/common/aiCustomizationWorkspaceService.js';
import { IChatModeService } from '../../../../../workbench/contrib/chat/common/chatModes.js';
import { IChatSessionsService } from '../../../../../workbench/contrib/chat/common/chatSessionsService.js';
import { ILanguageModelsService } from '../../../../../workbench/contrib/chat/common/languageModels.js';
import { IPromptsService } from '../../../../../workbench/contrib/chat/common/promptSyntax/service/promptsService.js';
import { Target } from '../../../../../workbench/contrib/chat/common/promptSyntax/promptTypes.js';
import { IChatWidgetHistoryService } from '../../../../../workbench/contrib/chat/common/widget/chatWidgetHistoryService.js';
import { MockChatModeService } from '../../../../../workbench/contrib/chat/test/common/mockChatModeService.js';
import { IHistoryService } from '../../../../../workbench/services/history/common/history.js';
import { ISearchService } from '../../../../../workbench/services/search/common/search.js';
import { workbenchInstantiationService } from '../../../../../workbench/test/browser/workbenchTestServices.js';
import { ISessionsProvidersService } from '../../../../services/sessions/browser/sessionsProvidersService.js';
import { ISessionsService } from '../../../../services/sessions/browser/sessionsService.js';
import { IActiveSession, ISessionsManagementService } from '../../../../services/sessions/common/sessionsManagement.js';
import { NewChatInputWidget } from '../../browser/newChatInput.js';

suite('Sessions NewChatInputWidget draft caching', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createServices() {
		const instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(IUserInteractionService, new MockUserInteractionService());
		instantiationService.stub(IMenuService, new class extends mock<IMenuService>() {
			override createMenu(): IMenu {
				return { onDidChange: Event.None, dispose() { }, getActions: () => [] };
			}
			override getMenuActions() { return []; }
		}());
		instantiationService.stub(IQuickInputService, new class extends mock<IQuickInputService>() {
			override readonly onShow = Event.None;
			override readonly onHide = Event.None;
		}());
		instantiationService.stub(ISearchService, new class extends mock<ISearchService>() { }());
		instantiationService.stub(IHistoryService, new class extends mock<IHistoryService>() { }());
		instantiationService.stub(ISessionsManagementService, new class extends mock<ISessionsManagementService>() {
			override readonly onDidChangeSessionTypes = Event.None;
			override getSessionTypesForFolder() { return []; }
		}());
		instantiationService.stub(ISessionsService, new class extends mock<ISessionsService>() {
			override readonly activeSession = observableValue<IActiveSession | undefined>('activeSession', undefined);
		}());
		instantiationService.stub(ISessionsProvidersService, new class extends mock<ISessionsProvidersService>() {
			override readonly onDidChangeProviders = Event.None;
			override getProviders() { return []; }
			override getProvider() { return undefined; }
		}());
		instantiationService.stub(IAICustomizationWorkspaceService, new class extends mock<IAICustomizationWorkspaceService>() {
			override async getFilteredPromptSlashCommands() { return []; }
		}());
		instantiationService.stub(IPromptsService, new class extends mock<IPromptsService>() {
			override readonly onDidChangeSlashCommands = Event.None;
		}());
		instantiationService.stub(IChatModeService, new MockChatModeService());
		instantiationService.stub(IChatSessionsService, new class extends mock<IChatSessionsService>() {
			override readonly onDidChangeSessionOptions = Event.None;
			override readonly onDidChangeOptionGroups = Event.None;
			override readonly onDidChangeAvailability = Event.None;
			override getAllChatSessionContributions() { return []; }
			override getOptionGroupsForSessionType() { return []; }
			override getCustomAgentTargetForSessionType() { return Target.Undefined; }
			override requiresCustomModelsForSessionType() { return false; }
			override supportsAutoModelForSessionType() { return false; }
		}());
		instantiationService.stub(ILanguageModelsService, new class extends mock<ILanguageModelsService>() {
			override readonly onDidChangeLanguageModels = Event.None;
			override readonly onDidChangeModelVisibility = Event.None;
			override getLanguageModelIds() { return []; }
			override getVendors() { return []; }
			override hasResolvedVendor() { return false; }
		}());
		instantiationService.stub(IChatWidgetHistoryService, new class extends mock<IChatWidgetHistoryService>() {
			override readonly onDidChangeHistory = Event.None;
			override getHistory() { return []; }
			override append() { }
			override clearHistory() { }
		}());
		instantiationService.stub(IChatInputNotificationService, new class extends mock<IChatInputNotificationService>() {
			override readonly onDidChange = Event.None;
			override getActiveNotification() { return undefined; }
			override handleMessageSent() { }
		}());

		return instantiationService;
	}

	function mountWidget(
		instantiationService: ReturnType<typeof createServices>,
		options?: {
			draftStorageKey?: string | ReturnType<typeof observableValue<string | undefined>>;
			sendRequest?: (req: { query: string }) => Promise<void>;
		}
	) {
		const hostDisposables = new DisposableStore();
		const root = dom.$('.test-sessions-new-chat-root');
		document.body.appendChild(root);
		hostDisposables.add({ dispose: () => root.remove() });

		const session = observableValue<IActiveSession | undefined>('session', undefined);
		const widget = hostDisposables.add(instantiationService.createInstance(NewChatInputWidget, {
			session,
			getContextFolderUri: () => undefined,
			sendRequest: options?.sendRequest ?? (async () => { }),
			canSendRequest: observableValue('canSendRequest', true),
			loading: observableValue('loading', false),
			draftStorageKey: options?.draftStorageKey,
		}));
		widget.render(root, root);
		return { widget, disposeHost: () => hostDisposables.dispose() };
	}

	test('caches prompt across switching away (widget dispose) and jumping back to New Chat', () => {
		const instantiationService = createServices();

		// 1. Open New Chat and type a prompt
		const first = mountWidget(instantiationService);
		first.widget.inputEditor?.getModel()?.setValue('Design an auto-routing pipeline for preset skills');

		// 2. Jump to another session immediately (disposes NewChatView / NewChatInputWidget before debounce fires)
		first.disposeHost();

		// 3. Jump back to New Chat (mounts a fresh NewChatInputWidget)
		const second = mountWidget(instantiationService);
		try {
			assert.strictEqual(
				second.widget.inputEditor?.getModel()?.getValue(),
				'Design an auto-routing pipeline for preset skills',
				'typed prompt must survive jumping to another chat and jumping back'
			);
		} finally {
			second.disposeHost();
		}
	});

	test('isolates and caches independent drafts per dynamic draftStorageKey', () => {
		const instantiationService = createServices();
		const keyObs = observableValue<string | undefined>('draftKey', 'sessions.draftState.chat:chat-a');

		// Seed top-level new-chat draft separately
		const topLevel = mountWidget(instantiationService);
		topLevel.widget.inputEditor?.getModel()?.setValue('Top-level new chat draft');
		topLevel.disposeHost();

		// Open in-session new-chat tab A and type draft A
		const inSession = mountWidget(instantiationService, { draftStorageKey: keyObs });
		try {
			assert.strictEqual(inSession.widget.inputEditor?.getModel()?.getValue(), '');
			inSession.widget.inputEditor?.getModel()?.setValue('Draft for tab A');

			// Switch to untitled tab B
			keyObs.set('sessions.draftState.chat:chat-b', undefined);
			assert.strictEqual(inSession.widget.inputEditor?.getModel()?.getValue(), '');
			inSession.widget.inputEditor?.getModel()?.setValue('Draft for tab B');

			// Switch back to tab A
			keyObs.set('sessions.draftState.chat:chat-a', undefined);
			assert.strictEqual(inSession.widget.inputEditor?.getModel()?.getValue(), 'Draft for tab A');
		} finally {
			inSession.disposeHost();
		}

		// Top-level new chat draft must remain untouched
		const topLevelAgain = mountWidget(instantiationService);
		try {
			assert.strictEqual(topLevelAgain.widget.inputEditor?.getModel()?.getValue(), 'Top-level new chat draft');
		} finally {
			topLevelAgain.disposeHost();
		}
	});

	test('clears cached draft on send even when widget is disposed during sendRequest', async () => {
		const instantiationService = createServices();
		const storageService = instantiationService.get(IStorageService);

		let disposeDuringSend: (() => void) | undefined;
		const sent: string[] = [];
		const first = mountWidget(instantiationService, {
			sendRequest: async ({ query }) => {
				sent.push(query);
				// Simulate SessionView replacing NewChatView with ChatView while sendRequest resolves
				disposeDuringSend?.();
			},
		});
		disposeDuringSend = first.disposeHost;

		first.widget.sendQuery('Ship this message');
		await new Promise(r => setTimeout(r, 10));

		assert.deepStrictEqual(sent, ['Ship this message']);
		assert.strictEqual(storageService.get('sessions.draftState', StorageScope.WORKSPACE), undefined);

		const next = mountWidget(instantiationService);
		try {
			assert.strictEqual(next.widget.inputEditor?.getModel()?.getValue(), '');
		} finally {
			next.disposeHost();
		}
	});

	test('preserves draft attachments across dispose and remount', () => {
		const instantiationService = createServices();

		const first = mountWidget(instantiationService);
		first.widget.inputEditor?.getModel()?.setValue('Check this file');
		first.widget.attach([URI.file('/workspace/src/app.ts')]);
		first.disposeHost();

		const second = mountWidget(instantiationService);
		try {
			assert.strictEqual(second.widget.inputEditor?.getModel()?.getValue(), 'Check this file');
		} finally {
			second.disposeHost();
		}
	});

	test('re-caches draft if sendRequest fails', async () => {
		const instantiationService = createServices();
		const first = mountWidget(instantiationService, {
			sendRequest: async () => {
				throw new Error('network error');
			},
		});
		first.widget.sendQuery('Retryable prompt');
		await new Promise(r => setTimeout(r, 10));
		first.disposeHost();

		const second = mountWidget(instantiationService);
		try {
			assert.strictEqual(second.widget.inputEditor?.getModel()?.getValue(), 'Retryable prompt');
		} finally {
			second.disposeHost();
		}
	});
});
