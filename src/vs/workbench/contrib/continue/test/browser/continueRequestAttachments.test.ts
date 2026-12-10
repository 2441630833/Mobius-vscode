/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IFileContent, IFileService } from '../../../../../platform/files/common/files.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { OmittedState } from '../../../chat/common/attachments/chatVariableEntries.js';
import { collectContinueRequestAttachments } from '../../browser/continueOcrPreprocessor.js';

suite('Continue current request attachments', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const folder = URI.file('/outside workspace/reference/assets');
	const alternateFolder = URI.file('/project/assets');
	const selected = URI.joinPath(folder, 'selected.png');
	const otherImage = URI.joinPath(folder, 'other.png');
	const imageBytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

	test('passes exact folder paths and uses the selected image bytes without file reads', async () => {
		const fileService = new class extends mock<IFileService>() {
			override async readFile(uri: URI): Promise<IFileContent> {
				assert.fail(`Unexpected file read: ${uri.toString()}`);
			}
		};
		const result = await collectContinueRequestAttachments({ variables: { variables: [
			{ kind: 'directory', id: 'outside', name: 'assets', value: folder },
			{ kind: 'directory', id: 'inside', name: 'assets', value: alternateFolder },
			{ kind: 'image', id: 'selected', name: 'selected.png', mimeType: 'image/png', value: imageBytes, references: [{ kind: 'reference', reference: selected }] },
			{ kind: 'file', id: 'omitted', name: 'other.png', value: otherImage, omittedState: OmittedState.Full },
			{ kind: 'implicit', id: 'editor', name: 'other.png', value: otherImage, uri: otherImage, isFile: true, isSelection: false, enabled: true },
		] } }, fileService, disposables.add(new NullLogService()));
		assert.strictEqual(result.unresolved, 0);
		const [context, image] = result.parts;
		assert.ok(context.type === 'text');
		assert.ok(context.value.includes(JSON.stringify(folder.fsPath)));
		assert.ok(context.value.includes(JSON.stringify(alternateFolder.fsPath)));
		assert.ok(image.type === 'image_url');
		assert.deepStrictEqual(Array.from(image.value.data.buffer), Array.from(imageBytes));
		assert.strictEqual(result.parts.length, 2);
	});

	test('reads only explicit image references and reports failed reads', async () => {
		const missing = URI.joinPath(folder, 'missing.png');
		const reads: string[] = [];
		const fileService = new class extends mock<IFileService>() {
			override async readFile(uri: URI): Promise<IFileContent> {
				reads.push(uri.toString());
				if (uri.toString() === selected.toString()) {
					return { value: VSBuffer.wrap(imageBytes) } as IFileContent;
				}
				throw new Error('File missing');
			}
		};
		const result = await collectContinueRequestAttachments({ variables: { variables: [
			{ kind: 'image', id: 'selected', name: 'selected.png', value: undefined, references: [{ kind: 'reference', reference: selected }] },
			{ kind: 'file', id: 'missing', name: 'missing.png', value: missing },
			{ kind: 'file', id: 'omitted', name: 'other.png', value: otherImage, omittedState: OmittedState.ImageLimitExceeded },
		] } }, fileService, disposables.add(new NullLogService()));
		assert.deepStrictEqual(reads, [selected.toString(), missing.toString()]);
		assert.strictEqual(result.unresolved, 1);
		assert.strictEqual(result.parts.filter(part => part.type === 'image_url').length, 1);
	});
});
