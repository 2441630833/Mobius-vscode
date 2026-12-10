/*---------------------------------------------------------------------------------------------
 *  Mobius — local GLM-OCR ONNX preprocess before cloud/agent chat
 *--------------------------------------------------------------------------------------------*/

import { decodeBase64, encodeBase64, VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { getMediaMime } from '../../../../base/common/mime.js';
import { URI } from '../../../../base/common/uri.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import {
	ChatImageMimeType,
	IChatMessageImagePart,
	IChatMessagePart,
} from '../../chat/common/languageModels.js';
import {
	IChatRequestVariableEntry,
	isChatRequestFileEntry,
	isImageVariableEntry,
	isNotebookOutputVariableEntry,
	OmittedState,
} from '../../chat/common/attachments/chatVariableEntries.js';
import { coerceImageBuffer } from '../../chat/common/chatImageExtraction.js';
import { CHAT_ATTACHABLE_IMAGE_MIME_TYPES } from '../../chat/common/model/chatModel.js';
import { IChatAgentRequest } from '../../chat/common/participants/chatAgents.js';
import { BUNDLED_ONNX_OCR, CONTINUE_CANCEL_GLM_OCR, CONTINUE_RUN_GLM_OCR } from './continueModelConfig.js';

/** CPU-only hosts often need >60s for cold ONNX load + vision encode. */
const OCR_REQUEST_TIMEOUT_MS = 180_000;
const OCR_MAX_IMAGES = 4;
const OCR_MAX_MEDIA_ITEMS = 6;
const OCR_MAX_CHARS_PER_IMAGE = 12_000;
/** Cap generation — GLM-OCR on CPU otherwise burns the whole timeout emitting empty fences. */
const OCR_MAX_NEW_TOKENS = 512;

const IMAGE_EXT_RE = new RegExp(
	`\\.(${Object.keys(CHAT_ATTACHABLE_IMAGE_MIME_TYPES).join('|')}|bmp)$`,
	'i',
);

export const VIDEO_EXT_RE = /\.(mp4|webm|mov|mkv|avi|mpg|mpeg|m4v)$/i;

const OCR_PROMPT = `Text Recognition: Extract all readable text from this image in reading order.
Preserve simple table structure with plain text or a single markdown table when helpful.
Return ONLY the extracted text. Do not wrap in markdown code fences. Do not repeat blank lines or fences.
If there is no text, reply exactly: (no text found)`;

export interface ContinueOcrImageInput {
	readonly name: string;
	readonly mimeType: string;
	readonly base64: string;
}

export interface ContinueOcrResult {
	readonly extractBlock: string | undefined;
	readonly imageCount: number;
	readonly successCount: number;
	/** True when request had image-like attachments but bytes could not be read. */
	readonly unresolvedAttachments: number;
	/** Last per-image OCR failure message (e.g. model missing). */
	readonly lastError?: string;
}

interface GlmOcrCommandResult {
	ok?: boolean;
	text?: string;
	error?: string;
}

/**
 * Extract attached images from an agent request and run local GLM-OCR ONNX.
 * Returns a text block to inject into the user message for the cloud/agent model.
 */
export async function preprocessAgentRequestOcr(
	request: IChatAgentRequest,
	commandService: ICommandService,
	fileService: IFileService,
	logService: ILogService,
	token: CancellationToken,
): Promise<ContinueOcrResult> {
	const variables = request.variables?.variables ?? [];
	if (variables.length) {
		const summary = variables.map(v => `${v.kind}:${v.name}`).join(', ');
		logService.info(`[Continue][OCR] request variables (${variables.length}): ${summary}`);
	}

	const { images, unresolved } = await collectAgentRequestImages(request, fileService, logService);
	if (!images.length) {
		return { extractBlock: undefined, imageCount: 0, successCount: 0, unresolvedAttachments: unresolved };
	}

	const limited = images.slice(0, OCR_MAX_IMAGES);
	const parts: string[] = [];
	let successCount = 0;
	let lastError: string | undefined;

	for (let i = 0; i < limited.length; i++) {
		if (token.isCancellationRequested) {
			break;
		}
		const image = limited[i];
		try {
			const text = await runLocalOcr(image, commandService, token);
			const trimmed = text?.trim();
			if (!trimmed || trimmed === '(no text found)') {
				logService.info(`[Continue][OCR] No text from image ${i + 1}/${limited.length}: ${image.name}`);
				continue;
			}
			successCount++;
			const clipped = trimmed.length > OCR_MAX_CHARS_PER_IMAGE
				? `${trimmed.slice(0, OCR_MAX_CHARS_PER_IMAGE)}\n…(truncated)`
				: trimmed;
			parts.push(`<image name="${escapeAttr(image.name)}">\n${clipped}\n</image>`);
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
			logService.warn(`[Continue][OCR] Failed for ${image.name}: ${lastError}`);
		}
	}

	if (!parts.length) {
		return { extractBlock: undefined, imageCount: limited.length, successCount: 0, unresolvedAttachments: unresolved, lastError };
	}

	const extractBlock = `<ocr-extract model="${BUNDLED_ONNX_OCR.model}">\n${parts.join('\n\n')}\n</ocr-extract>`;
	return { extractBlock, imageCount: limited.length, successCount, unresolvedAttachments: unresolved, lastError };
}

export interface ContinueMediaInput {
	readonly name: string;
	readonly mimeType: string;
	readonly base64: string;
	readonly isVideo: boolean;
}

/** Build the attachment content shared by both Mobius agent harnesses. */
export async function collectContinueRequestAttachments(
	request: Pick<IChatAgentRequest, 'variables'>,
	fileService: IFileService,
	logService: ILogService,
): Promise<{ parts: IChatMessagePart[]; unresolved: number }> {
	const entries = request.variables.variables;
	const resources = entries.flatMap(entry => {
		if ((entry.kind !== 'directory' && entry.kind !== 'file') || entry.omittedState === OmittedState.Full
			|| entry.omittedState === OmittedState.ImageLimitExceeded || isLikelyMediaAttachment(entry)) {
			return [];
		}
		const uri = entryUri(entry);
		return uri ? [{ type: entry.kind, name: entry.name, path: uri.scheme === 'file' ? uri.fsPath : uri.toString() }] : [];
	});
	const media = await collectAgentRequestMediaParts(request, fileService, logService);
	const instructions: string[] = [];
	if (resources.length) {
		instructions.push(`Use the exact paths for the files and folders attached to this message. Resolve references to an attached file or folder from this list before searching the workspace. A folder attachment refers to the directory itself.\n${JSON.stringify(resources)}`);
	}
	if (media.parts.length) {
		instructions.push('The media in this message is the current selection. Use the supplied media directly when asked about an attachment.');
	}
	if (media.unresolved) {
		instructions.push(`${media.unresolved} selected media attachment(s) could not be loaded. Tell the user about the missing media if it is needed and do not search the workspace for replacement images.`);
	}
	const parts: IChatMessagePart[] = instructions.length ? [{ type: 'text', value: instructions.join('\n\n') }] : [];
	parts.push(...media.parts);
	return { parts, unresolved: media.unresolved };
}

/**
 * Collect attached images and videos as {@link IChatMessagePart} for direct multimodal
 * delivery to cloud API providers (skips local OCR).
 */
export async function collectAgentRequestMediaParts(
	request: Pick<IChatAgentRequest, 'variables'>,
	fileService: IFileService,
	logService: ILogService,
): Promise<{ parts: IChatMessagePart[]; unresolved: number; imageCount: number; videoCount: number; mediaCount: number }> {
	const { items, unresolved } = await collectAgentRequestMediaItems(request, fileService, logService);
	const limited = items.slice(0, OCR_MAX_MEDIA_ITEMS);
	const parts: IChatMessagePart[] = [];
	let imageCount = 0;
	let videoCount = 0;

	for (const item of limited) {
		let bytes: Uint8Array;
		try {
			bytes = decodeBase64(item.base64).buffer;
		} catch {
			logService.warn(`[Continue][Media] Could not decode base64 for ${item.name}`);
			continue;
		}

		if (item.isVideo || item.mimeType.toLowerCase().startsWith('video/')) {
			videoCount++;
			parts.push({
				type: 'data',
				mimeType: item.mimeType || 'video/mp4',
				data: VSBuffer.wrap(bytes),
			});
		} else {
			imageCount++;
			const chatImageMime = toChatImageMimeType(item.mimeType);
			if (chatImageMime) {
				parts.push({
					type: 'image_url',
					value: { mimeType: chatImageMime, data: VSBuffer.wrap(bytes) },
				});
			} else {
				parts.push({
					type: 'data',
					mimeType: item.mimeType || 'image/png',
					data: VSBuffer.wrap(bytes),
				});
			}
		}
	}

	return { parts, unresolved, imageCount, videoCount, mediaCount: limited.length };
}

/**
 * Backward-compatible helper: collects attached images as {@link IChatMessageImagePart}.
 */
export async function collectAgentRequestImageParts(
	request: IChatAgentRequest,
	fileService: IFileService,
	logService: ILogService,
): Promise<{ parts: IChatMessageImagePart[]; unresolved: number; imageCount: number }> {
	const collected = await collectAgentRequestMediaParts(request, fileService, logService);
	const imageParts = collected.parts.filter((p): p is IChatMessageImagePart => p.type === 'image_url');
	return { parts: imageParts, unresolved: collected.unresolved, imageCount: collected.imageCount };
}

function toChatImageMimeType(mime: string | undefined): ChatImageMimeType | undefined {
	switch (mime?.toLowerCase()) {
		case 'image/png': return ChatImageMimeType.PNG;
		case 'image/jpeg':
		case 'image/jpg': return ChatImageMimeType.JPEG;
		case 'image/gif': return ChatImageMimeType.GIF;
		case 'image/webp': return ChatImageMimeType.WEBP;
		case 'image/bmp':
		case 'image/x-ms-bmp': return ChatImageMimeType.BMP;
		default: return undefined;
	}
}

async function collectAgentRequestMediaItems(
	request: Pick<IChatAgentRequest, 'variables'>,
	fileService: IFileService,
	logService: ILogService,
): Promise<{ items: ContinueMediaInput[]; unresolved: number }> {
	const out: ContinueMediaInput[] = [];
	let unresolved = 0;
	const variables = request.variables?.variables ?? [];

	for (const entry of variables) {
		const isImg = isLikelyImageAttachment(entry);
		const isVid = isLikelyVideoAttachment(entry);
		if (!isImg && !isVid) {
			continue;
		}

		const resolved = await resolveMediaBytes(entry, fileService, logService, isVid);
		if (!resolved) {
			unresolved++;
			continue;
		}

		out.push({
			name: entry.name || (isVid ? `video-${out.length + 1}` : `image-${out.length + 1}`),
			mimeType: resolved.mimeType,
			base64: encodeBase64(VSBuffer.wrap(resolved.bytes)),
			isVideo: isVid || resolved.mimeType.toLowerCase().startsWith('video/'),
		});
	}

	return { items: out, unresolved };
}

async function collectAgentRequestImages(
	request: IChatAgentRequest,
	fileService: IFileService,
	logService: ILogService,
): Promise<{ images: ContinueOcrImageInput[]; unresolved: number }> {
	const out: ContinueOcrImageInput[] = [];
	let unresolved = 0;
	const variables = request.variables?.variables ?? [];

	for (const entry of variables) {
		if (!isLikelyImageAttachment(entry)) {
			continue;
		}

		const resolved = await resolveMediaBytes(entry, fileService, logService, false);
		if (!resolved) {
			unresolved++;
			continue;
		}

		out.push({
			name: entry.name || `image-${out.length + 1}`,
			mimeType: resolved.mimeType,
			base64: encodeBase64(VSBuffer.wrap(resolved.bytes)),
		});
	}

	return { images: out, unresolved };
}

export function isLikelyImageAttachment(entry: IChatRequestVariableEntry): boolean {
	if (!isSelectedMediaCandidate(entry)) {
		return false;
	}
	if (isImageVariableEntry(entry)) {
		return true;
	}
	if (isNotebookOutputVariableEntry(entry) && typeof entry.mimeType === 'string' && entry.mimeType.startsWith('image/')) {
		return true;
	}
	const uri = entryUri(entry);
	if (!uri) {
		return typeof entry.name === 'string' && IMAGE_EXT_RE.test(entry.name);
	}
	if (isChatRequestFileEntry(entry)) {
		return IMAGE_EXT_RE.test(uri.path) || !!getMediaMime(uri.path)?.startsWith('image/');
	}
	return false;
}

export function isLikelyVideoAttachment(entry: IChatRequestVariableEntry): boolean {
	if (!isSelectedMediaCandidate(entry)) {
		return false;
	}
	const entryMime = (entry as { mimeType?: unknown }).mimeType;
	if (typeof entryMime === 'string' && entryMime.toLowerCase().startsWith('video/')) {
		return true;
	}
	const uri = entryUri(entry);
	if (!uri) {
		return typeof entry.name === 'string' && VIDEO_EXT_RE.test(entry.name);
	}
	if (isChatRequestFileEntry(entry)) {
		return VIDEO_EXT_RE.test(uri.path) || !!getMediaMime(uri.path)?.startsWith('video/');
	}
	return false;
}

export function isLikelyMediaAttachment(entry: IChatRequestVariableEntry): boolean {
	return isLikelyImageAttachment(entry) || isLikelyVideoAttachment(entry);
}

function isSelectedMediaCandidate(entry: IChatRequestVariableEntry): boolean {
	return entry.kind !== 'implicit' && entry.kind !== 'directory'
		&& entry.omittedState !== OmittedState.Full && entry.omittedState !== OmittedState.ImageLimitExceeded;
}

function entryUri(entry: IChatRequestVariableEntry): URI | undefined {
	if (URI.isUri(entry.value)) {
		return entry.value;
	}
	if (entry.value && typeof entry.value === 'object' && 'uri' in entry.value) {
		const nested = (entry.value as { uri?: unknown }).uri;
		if (URI.isUri(nested)) {
			return nested;
		}
	}
	const ref = entry.references?.find(r => URI.isUri(r.reference))?.reference;
	return URI.isUri(ref) ? ref : undefined;
}

async function resolveMediaBytes(
	entry: IChatRequestVariableEntry,
	fileService: IFileService,
	logService: ILogService,
	preferVideo = false,
): Promise<{ bytes: Uint8Array; mimeType: string } | undefined> {
	const value = entry.value;
	let bytes: Uint8Array | undefined;
	if (value instanceof VSBuffer) {
		bytes = value.buffer;
	} else if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
		bytes = coerceImageBuffer(value);
	} else if (value && typeof value === 'object' && '$base64' in value && typeof value.$base64 === 'string') {
		try {
			bytes = decodeBase64(value.$base64).buffer;
		} catch {
			// A restored attachment can still be recovered from its exact URI.
		}
	} else if (value && typeof value === 'object' && Object.keys(value).every(key => /^\d+$/.test(key))) {
		bytes = coerceImageBuffer(value);
	}

	const uri = entryUri(entry);
	if ((!bytes || bytes.byteLength === 0) && uri) {
		try {
			const file = await fileService.readFile(uri);
			bytes = file.value.buffer;
		} catch (err) {
			logService.warn(`[Continue][Media] Could not read media URI ${uri.toString()}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	if (!bytes || bytes.byteLength === 0) {
		logService.warn(`[Continue][Media] No bytes for attachment kind=${entry.kind} name=${entry.name}`);
		return undefined;
	}

	const explicitMime = isImageVariableEntry(entry)
		? entry.mimeType
		: (isNotebookOutputVariableEntry(entry) ? entry.mimeType : undefined);
	const mimeType =
		explicitMime
		?? (uri ? getMediaMime(uri.path) : undefined)
		?? (preferVideo ? 'video/mp4' : 'image/png');

	return { bytes, mimeType };
}

async function runLocalOcr(
	image: ContinueOcrImageInput,
	commandService: ICommandService,
	token: CancellationToken,
): Promise<string | undefined> {
	let settled = false;
	const clearPending = async (reason: string) => {
		if (settled) {
			return;
		}
		settled = true;
		// Kill the forked OCR process so a hung ORT session cannot stick around.
		try {
			await commandService.executeCommand(CONTINUE_CANCEL_GLM_OCR, { reason });
		} catch {
			/* command may be unavailable during shutdown */
		}
	};

	const timeoutPromise = new Promise<never>((_, reject) => {
		const handle = setTimeout(() => {
			const reason = `GLM-OCR timed out after ${OCR_REQUEST_TIMEOUT_MS}ms`;
			void clearPending(reason);
			reject(new Error(reason));
		}, OCR_REQUEST_TIMEOUT_MS);
		token.onCancellationRequested(() => {
			clearTimeout(handle);
			const reason = 'GLM-OCR canceled';
			void clearPending(reason);
			reject(new Error(reason));
		});
	});

	const invokePromise = commandService.executeCommand<GlmOcrCommandResult>(
		CONTINUE_RUN_GLM_OCR,
		{
			base64: image.base64,
			mimeType: image.mimeType,
			prompt: OCR_PROMPT,
			maxNewTokens: OCR_MAX_NEW_TOKENS,
		},
	).then((result) => {
		settled = true;
		return result;
	});

	const result = await Promise.race([invokePromise, timeoutPromise]);
	if (!result?.ok || typeof result.text !== 'string') {
		throw new Error(result?.error ?? 'GLM-OCR returned no text');
	}
	return sanitizeOcrContent(result.text);
}

/** Drop runaway empty fences / repetition that GLM-OCR sometimes emits on CPU. */
function sanitizeOcrContent(content: string): string | undefined {
	let text = content.replace(/(?:```(?:\w*)?\s*\n?){2,}/g, '\n').trim();
	text = text.replace(/(?:^```\s*\n?){2,}/gm, '```\n').trim();
	const lines = text.split(/\r?\n/);
	const kept: string[] = [];
	let emptyFenceStreak = 0;
	for (const line of lines) {
		if (/^\s*```\s*$/.test(line)) {
			emptyFenceStreak++;
			if (emptyFenceStreak > 1) {
				continue;
			}
		} else {
			emptyFenceStreak = 0;
		}
		kept.push(line);
	}
	text = kept.join('\n').trim();
	return text || undefined;
}

function escapeAttr(value: string): string {
	return value.replace(/[<>&"']/g, ch => {
		switch (ch) {
			case '<': return '&lt;';
			case '>': return '&gt;';
			case '&': return '&amp;';
			case '"': return '&quot;';
			case '\'': return '&apos;';
			default: return ch;
		}
	});
}
