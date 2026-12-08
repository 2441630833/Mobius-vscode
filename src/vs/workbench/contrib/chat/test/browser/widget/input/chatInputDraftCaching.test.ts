/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as dom from '../../../../../../../base/browser/dom.js';
import { Event } from '../../../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../../../../base/common/observable.js';
import { URI } from '../../../../../../../base/common/uri.js';
import { mock } from '../../../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../../../base/test/common/utils.js';
import { IMenu, IMenuService, MenuId } from '../../../../../../../platform/actions/common/actions.js';
import { IActionWidgetService } from '../../../../../../../platform/actionWidget/browser/actionWidget.js';
import { IFileDialogService } from '../../../../../../../platform/dialogs/common/dialogs.js';
import { IListService, ListService } from '../../../../../../../platform/list/browser/listService.js';
import { IStorageService, StorageScope } from '../../../../../../../platform/storage/common/storage.js';
import { IUserInteractionService, MockUserInteractionService } from '../../../../../../../platform/userInteraction/browser/userInteractionService.js';
import { ISharedWebContentExtractorService } from '../../../../../../../platform/webContentExtractor/common/webContentExtractor.js';
import { IChatEntitlementService } from '../../../../../../services/chat/common/chatEntitlementService.js';
import { workbenchInstantiationService } from '../../../../../../test/browser/workbenchTestServices.js';
import { ISCMService } from '../../../../../scm/common/scm.js';
import { IChatAttachmentResolveService } from '../../../../browser/attachments/chatAttachmentResolveService.js';
import { IChatAttachmentWidgetRegistry } from '../../../../browser/attachments/chatAttachmentWidgetRegistry.js';
import { IChatContextPickService } from '../../../../browser/attachments/chatContextPickService.js';
import { IAgentHostNewSessionFolderService } from '../../../../browser/agentSessions/agentHost/agentHostNewSessionFolderService.js';
import { IAgentHostSessionWorkingDirectoryResolver } from '../../../../browser/agentSessions/agentHost/agentHostSessionWorkingDirectoryResolver.js';
import { IAgentHostUntitledProvisionalSessionService } from '../../../../browser/agentSessions/agentHost/agentHostUntitledProvisionalSessionService.js';
import { IAgentSessionsService } from '../../../../browser/agentSessions/agentSessionsService.js';
import { IChatWidget } from '../../../../browser/chat.js';
import { IChatContextService } from '../../../../browser/contextContrib/chatContextService.js';
import { IChatInputNotificationService } from '../../../../browser/widget/input/chatInputNotificationService.js';
import { ChatInputPart } from '../../../../browser/widget/input/chatInputPart.js';
import { IChatPhoneInputPresenter } from '../../../../browser/widget/input/chatPhoneInputPresenter.js';
import { IChatModeService } from '../../../../common/chatModes.js';
import { IChatService } from '../../../../common/chatService/chatService.js';
import { IChatSessionsService } from '../../../../common/chatSessionsService.js';
import { ChatAgentLocation, ChatModeKind } from '../../../../common/constants.js';
import { ILanguageModelsService } from '../../../../common/languageModels.js';
import { IChatModelInputState, IInputModel } from '../../../../common/model/chatModel.js';
import { LocalChatSessionUri } from '../../../../common/model/chatUri.js';
import { IChatAgentService } from '../../../../common/participants/chatAgents.js';
import { Target } from '../../../../common/promptSyntax/promptTypes.js';
import { IChatArtifacts, IChatArtifactsService } from '../../../../common/tools/chatArtifactsService.js';
import { IChatTodoListService } from '../../../../common/tools/chatTodoListService.js';
import { ILanguageModelToolsService } from '../../../../common/tools/languageModelToolsService.js';
import { IChatWidgetHistoryService } from '../../../../common/widget/chatWidgetHistoryService.js';
import { MockChatService } from '../../../common/chatService/mockChatService.js';
import { MockChatModeService } from '../../../common/mockChatModeService.js';

function createTestInputModel(initial?: IChatModelInputState): IInputModel {
	const stateObs = observableValue<IChatModelInputState | undefined>('testInputModelState', initial);
	return {
		state: stateObs,
		setState(partial: Partial<IChatModelInputState>): void {
			const current = stateObs.get();
			stateObs.set({
				attachments: [],
				mode: { id: 'agent', kind: ChatModeKind.Agent },
				selectedModel: undefined,
				inputText: '',
				selections: [],
				contrib: {},
				...current,
				...partial,
			}, undefined);
		},
		clearState(): void {
			stateObs.set(undefined, undefined);
		},
		toJSON: () => undefined,
	};
}

suite('ChatInputPart new-chat draft caching', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createChatInputPart(sharedStorageService?: IStorageService): { inputPart: ChatInputPart; storageService: IStorageService; container: HTMLElement; disposeHost: () => void } {
		const hostDisposables = new DisposableStore();
		const instantiationService = workbenchInstantiationService(undefined, hostDisposables);
		if (sharedStorageService) {
			instantiationService.stub(IStorageService, sharedStorageService);
		}

		instantiationService.stub(IMenuService, new class extends mock<IMenuService>() {
			override createMenu(): IMenu {
				return { onDidChange: Event.None, dispose() { }, getActions: () => [] };
			}
			override getMenuActions() { return []; }
		}());
		instantiationService.stub(IListService, hostDisposables.add(instantiationService.createInstance(ListService)));
		instantiationService.stub(ISCMService, new class extends mock<ISCMService>() {
			override readonly onDidAddRepository = Event.None;
			override readonly onDidRemoveRepository = Event.None;
			override readonly repositories = [];
			override readonly repositoryCount = 0;
		}());
		instantiationService.stub(IFileDialogService, new class extends mock<IFileDialogService>() { }());
		instantiationService.stub(IActionWidgetService, new class extends mock<IActionWidgetService>() {
			override show() { }
			override hide() { }
			override get isVisible() { return false; }
		}());
		instantiationService.stub(ISharedWebContentExtractorService, new class extends mock<ISharedWebContentExtractorService>() { }());
		instantiationService.stub(IChatAgentService, new class extends mock<IChatAgentService>() {
			override readonly onDidChangeAgents = Event.None;
			override readonly hasToolsAgent = true;
			override getAgents() { return []; }
			override getDefaultAgent() { return undefined; }
		}());
		instantiationService.stub(IChatService, new MockChatService());
		instantiationService.stub(IChatSessionsService, new class extends mock<IChatSessionsService>() {
			override readonly onDidChangeSessionOptions = Event.None;
			override readonly onDidChangeOptionGroups = Event.None;
			override readonly onDidChangeAvailability = Event.None;
			override getAllChatSessionContributions() { return []; }
			override getOptionGroupsForSessionType() { return []; }
			override getCustomAgentTargetForSessionType() { return Target.Undefined; }
			override requiresCustomModelsForSessionType() { return false; }
			override supportsAutoModelForSessionType() { return false; }
			override setSessionOption() { return true; }
		}());
		instantiationService.stub(IChatEntitlementService, new class extends mock<IChatEntitlementService>() {
			override readonly anonymous = false;
			override readonly quotas = {};
			override readonly onDidChangeQuotaRemaining = Event.None;
			override readonly onDidChangeUsageBasedBilling = Event.None;
		}());
		instantiationService.stub(IChatModeService, new MockChatModeService());
		instantiationService.stub(ILanguageModelsService, new class extends mock<ILanguageModelsService>() {
			override readonly onDidChangeLanguageModels = Event.None;
			override readonly onDidChangeModelVisibility = Event.None;
			override getLanguageModelIds() { return []; }
			override getVendors() { return []; }
			override hasResolvedVendor() { return false; }
		}());
		instantiationService.stub(ILanguageModelToolsService, new class extends mock<ILanguageModelToolsService>() {
			override readonly onDidChangeTools = Event.None;
			override readonly onDidPrepareToolCallBecomeUnresponsive = Event.None;
			override getTools() { return []; }
		}());
		instantiationService.stub(IChatContextService, new class extends mock<IChatContextService>() { }());
		instantiationService.stub(IChatContextPickService, new class extends mock<IChatContextPickService>() { }());
		instantiationService.stub(IChatAttachmentWidgetRegistry, new class extends mock<IChatAttachmentWidgetRegistry>() { }());
		instantiationService.stub(IChatAttachmentResolveService, new class extends mock<IChatAttachmentResolveService>() { }());
		instantiationService.stub(IChatWidgetHistoryService, new class extends mock<IChatWidgetHistoryService>() {
			override readonly onDidChangeHistory = Event.None;
			override getHistory() { return []; }
			override append() { }
			override clearHistory() { }
		}());
		instantiationService.stub(IAgentHostUntitledProvisionalSessionService, new class extends mock<IAgentHostUntitledProvisionalSessionService>() {
			override readonly onDidChange = Event.None;
			override get() { return undefined; }
		}());
		instantiationService.stub(IAgentHostSessionWorkingDirectoryResolver, new class extends mock<IAgentHostSessionWorkingDirectoryResolver>() {
			override resolve() { return undefined; }
		}());
		instantiationService.stub(IAgentHostNewSessionFolderService, new class extends mock<IAgentHostNewSessionFolderService>() {
			override readonly onDidChangeFolder = Event.None;
			override getFolder() { return undefined; }
		}());
		instantiationService.stub(IChatInputNotificationService, new class extends mock<IChatInputNotificationService>() {
			override readonly onDidChange = Event.None;
			override getActiveNotification() { return undefined; }
			override handleMessageSent() { }
		}());
		instantiationService.stub(IAgentSessionsService, new class extends mock<IAgentSessionsService>() {
			override readonly model = new class extends mock<IAgentSessionsService['model']>() {
				override readonly onDidChangeSessions = Event.None;
			}();
		}());
		instantiationService.stub(IChatArtifactsService, new class extends mock<IChatArtifactsService>() {
			override getArtifacts(): IChatArtifacts {
				return new class extends mock<IChatArtifacts>() {
					override readonly artifactGroups = observableValue('artifactGroups', []);
				}();
			}
		}());
		instantiationService.stub(IChatTodoListService, new class extends mock<IChatTodoListService>() {
			override readonly onDidUpdateTodos = Event.None;
			override getTodos() { return []; }
		}());
		instantiationService.stub(IUserInteractionService, new MockUserInteractionService());
		instantiationService.stub(IChatPhoneInputPresenter, {
			_serviceBrand: undefined,
			enabled: observableValue('enabled', false),
			summaryLabel: observableValue('summaryLabel', ''),
			open() { },
		} as unknown as IChatPhoneInputPresenter);

		const container = dom.$('.test-chat-input-part-container');
		document.body.appendChild(container);
		hostDisposables.add({ dispose: () => container.remove() });

		const inputPart = hostDisposables.add(instantiationService.createInstance(
			ChatInputPart,
			ChatAgentLocation.Chat,
			{
				renderFollowups: false,
				renderInputToolbarBelowInput: false,
				renderWorkingSet: false,
				widgetViewKindTag: 'test',
				menus: { executeToolbar: MenuId.ChatExecute, telemetrySource: 'test' },
				editorOverflowWidgetsDomNode: container,
				supportsChangingModes: true,
			},
			{
				overlayBackground: '',
				listForeground: '',
				listBackground: '',
			},
			false,
		));

		const fakeWidget = {
			location: ChatAgentLocation.Chat,
			viewContext: {},
			viewModel: undefined,
			contribs: [],
			onDidChangeViewModel: Event.None,
			onDidChangeParsedInput: Event.None,
			parsedInput: { parts: [] },
			hasInputFocus: () => false,
		} as unknown as IChatWidget;

		inputPart.render(container, '', fakeWidget);
		const storageService = instantiationService.get(IStorageService);
		store.add(hostDisposables);
		return { inputPart, storageService, container, disposeHost: () => hostDisposables.dispose() };
	}

	test('preserves typed new-chat prompt when switching to another chat and jumping back to a fresh new chat', () => {
		const { inputPart } = createChatInputPart();

		const newChat1Uri = LocalChatSessionUri.forSession('new-chat-1');
		const existingChatUri = LocalChatSessionUri.forSession('existing-chat-2');
		const newChat2Uri = LocalChatSessionUri.forSession('new-chat-3');

		const newChat1Model = createTestInputModel();
		const existingChatModel = createTestInputModel({
			attachments: [],
			mode: { id: ChatModeKind.Agent, kind: ChatModeKind.Agent },
			selectedModel: undefined,
			inputText: '',
			selections: [],
			contrib: {},
		});
		const newChat2Model = createTestInputModel();

		// 1. Open new chat and type prompt (immediately, before 150ms debounce fires)
		inputPart.setInputModel(newChat1Model, true, newChat1Uri);
		inputPart.inputEditor.setValue('Refactor the authentication middleware with unit tests');

		// 2. Jump to another existing chat
		inputPart.setInputModel(existingChatModel, false, existingChatUri);
		assert.strictEqual(inputPart.inputEditor.getValue(), '', 'existing chat should show its own empty input');

		// 3. Jump back to a fresh new chat (new empty session with undefined model.state)
		inputPart.setInputModel(newChat2Model, true, newChat2Uri);
		assert.strictEqual(
			inputPart.inputEditor.getValue(),
			'Refactor the authentication middleware with unit tests',
			'typed prompt from new chat must be cached and restored when jumping back'
		);
	});

	test('preserves typed prompt on an open empty chat editor tab when switching tabs and returning', () => {
		const { inputPart } = createChatInputPart();

		const tab1Uri = LocalChatSessionUri.forSession('editor-tab-1');
		const tab2Uri = LocalChatSessionUri.forSession('editor-tab-2');

		const tab1Model = createTestInputModel();
		const tab2Model = createTestInputModel({
			attachments: [],
			mode: { id: ChatModeKind.Agent, kind: ChatModeKind.Agent },
			selectedModel: undefined,
			inputText: 'Second tab prompt',
			selections: [],
			contrib: {},
		});

		// 1. Open empty Tab 1 and type a prompt
		inputPart.setInputModel(tab1Model, true, tab1Uri);
		inputPart.inputEditor.setValue('First tab draft prompt');

		// 2. Switch to Tab 2 (existing chat)
		inputPart.setInputModel(tab2Model, false, tab2Uri);
		assert.strictEqual(inputPart.inputEditor.getValue(), 'Second tab prompt');
		assert.strictEqual(tab1Model.state.get()?.inputText, 'First tab draft prompt');

		// 3. Jump back to Tab 1 (still empty: chatSessionIsEmpty = true)
		inputPart.setInputModel(tab1Model, true, tab1Uri);
		assert.strictEqual(
			inputPart.inputEditor.getValue(),
			'First tab draft prompt',
			'empty tab draft must not be overwritten by _setEmptyModelState'
		);
	});

	test('clears cached new-chat draft once the prompt is submitted via acceptInput', async () => {
		const { inputPart, storageService } = createChatInputPart();

		const newChat1Uri = LocalChatSessionUri.forSession('submit-chat-1');
		const newChat2Uri = LocalChatSessionUri.forSession('submit-chat-2');

		const newChat1Model = createTestInputModel();
		const newChat2Model = createTestInputModel();

		inputPart.setInputModel(newChat1Model, true, newChat1Uri);
		inputPart.inputEditor.setValue('Prompt to be sent');
		inputPart.flushInputStateToModel();
		assert.ok(storageService.get('chat.untitledInputState', StorageScope.WORKSPACE));

		await inputPart.acceptInput(true, true);
		assert.strictEqual(inputPart.inputEditor.getValue(), '');

		// Opening a brand-new chat afterwards must start clean
		inputPart.setInputModel(newChat2Model, true, newChat2Uri);
		assert.strictEqual(inputPart.inputEditor.getValue(), '');
	});

	test('flushes draft on dispose so reopening a new chat restores text and attachments', () => {
		const first = createChatInputPart();
		const sharedStorage = first.storageService;
		const uri1 = LocalChatSessionUri.forSession('dispose-chat-1');
		const model1 = createTestInputModel();
		const fileUri = URI.file('/workspace/src/service.ts');

		first.inputPart.setInputModel(model1, true, uri1);
		first.inputPart.inputEditor.setValue('Draft saved on immediate dispose');
		first.inputPart.attachmentModel.addFile(fileUri);

		// Dispose immediately (before 150ms debounce fires)
		first.disposeHost();

		// Reopen in a brand-new ChatInputPart backed by the same storage
		const second = createChatInputPart(sharedStorage);
		const uri2 = LocalChatSessionUri.forSession('dispose-chat-2');
		const model2 = createTestInputModel();
		second.inputPart.setInputModel(model2, true, uri2);

		assert.strictEqual(second.inputPart.inputEditor.getValue(), 'Draft saved on immediate dispose');
		assert.strictEqual(second.inputPart.attachmentModel.attachments.length, 1);
		assert.ok(URI.isUri(second.inputPart.attachmentModel.attachments[0].value), 'revived attachment URI must be a URI instance');
	});
});
