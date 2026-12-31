import { get } from 'svelte/store';
import {
	selected_wallet_ergo,
	connected_wallet_address,
	showNsfw,
	assetsInfos,
	showPleaseWaitModal
} from '$lib/store/store';
import axios from 'axios';
import { goto } from '$app/navigation';
import { SConstant } from '@fleet-sdk/serializer';
import { ErgoAddress } from '@fleet-sdk/core';
import { formatNumber, hexToBytes } from 'mew-shared-ui/helpers';
import {
	loadTokenIcons,
	nftUrl as formatNftUrl,
	placeholderImage as getPlaceholderImage,
	tokenIcons
} from 'mew-shared-ui/tokenImages';
import { getChangeAddress, isConnected } from 'mew-shared-ui/wallet';

export {
	clamp,
	getCommonBoxIds,
	getLocalStorage,
	hex2a,
	hexToBytes,
	setLocalStorage,
	sleep,
	truncateAddress
} from 'mew-shared-ui/helpers';
export {
	loadTokenIcons,
	nftUrl as formatNftUrl,
	setPlaceholderImage
} from 'mew-shared-ui/tokenImages';
export { showToast as showCustomToast } from 'mew-shared-ui/toast';

export const nFormatter = (num, useChar = true, noDeci = false) =>
	formatNumber(num, { shortFrom: useChar ? 1e6 : Infinity, trim: useChar, whole: noDeci });
export const isWalletConected = () => isConnected(get(selected_wallet_ergo));
export const getConnectedWalletAddress = () =>
	getChangeAddress(get(selected_wallet_ergo), get(connected_wallet_address));

// Token icons (id -> iconurl) from ErgExplorer, loaded once for the whole app.
if (typeof window !== 'undefined') loadTokenIcons();

export function getImageUrl(token) {
	try {
		let aInfo = get(assetsInfos);

		const assetInfoMap = new Map(aInfo.map((item) => [item.id, item]));
		let tokenInfo = assetInfoMap.get(token.tokenId);

		if (tokenInfo && !token.isUpdated) {
			token.isUpdated = true;
			token.name = tokenInfo.name;
			token.decimals = parseInt(tokenInfo.decimals);

			if (tokenInfo.additionalRegisters) {
				const r7SerializedValue = tokenInfo.additionalRegisters.R7?.serializedValue;
				if (r7SerializedValue === '0e020101') {
					token.isImage = true;
				}
				if (r7SerializedValue === '0e020102') {
					token.isAudio = true;
				}
				if (r7SerializedValue === '0e020103') {
					token.isVideo = true;
				}
			}

			if (tokenInfo.cachedurl && tokenInfo.cachedurl !== '') {
				token.imageLink = tokenInfo.cachedurl;
			} else if (tokenInfo.additionalRegisters.R9?.renderedValue) {
				token.imageLink = formatNftUrl(tokenInfo.additionalRegisters.R9.renderedValue);
			} else {
				token.imageLink = '';
			}

			token.nsfw = tokenInfo.nsfw;
			token.scam = tokenInfo.scam;
			token.mintTx = tokenInfo.transactionId;
		}
	} catch (e) {
		//
	}

	if (token.nsfw && !get(showNsfw)) {
		return getPlaceholderImage(token);
	}

	// The token's icon, else its own image, else the placeholder.
	return tokenIcons.get(token.tokenId) || token.imageLink || getPlaceholderImage(token);
}

export function destroy(e) {
	jQuery(e.currentTarget).remove();
}

export function destroyParent(e) {
	jQuery(e.currentTarget).parent().remove();
}

export function consumeClick(event) {
	event.stopPropagation();
}

export async function sendMessageToGroup(message, botToken, groupId) {
	const sendMessageEndpoint = `https://api.telegram.org/bot${botToken}/sendMessage?parse_mode=HTML&disable_web_page_preview=true`;

	const params = new URLSearchParams({
		chat_id: groupId,
		text: message
	});

	try {
		const response = await axios.post(sendMessageEndpoint, params);
		if (response.data && response.data.ok) {
			console.log('Message sent successfully!');
		} else {
			console.log('Failed to send the message.');
		}
	} catch (error) {
		console.error('Error sending message:', error);
	}
}

export function showPleaseWait() {
	showPleaseWaitModal.set(true);
}

export function hidePleaseWait() {
	showPleaseWaitModal.set(false);
}

export function updateSearchParams(param, value, page) {
	let changed = false;

	if (value && page.url.searchParams.get(param) !== value) {
		page.url.searchParams.set(param, value);
		changed = true;
	} else if (value === null && page.url.searchParams.get(param) !== null) {
		page.url.searchParams.delete(param);
		changed = true;
	}

	if (changed) {
		goto(page.url.toString(), { replaceState: true, keepFocus: true });

		const event = new CustomEvent('urlChanged', {
			detail: { params: page.url.searchParams }
		});
		window.dispatchEvent(event);
	}
}

export function parseMempoolBoxToOrder(box) {
	const pricenano = parseInt(SConstant.from(hexToBytes(box.additionalRegisters.R4)).data);

	const hexToUint8Array = (hex) =>
		new Uint8Array(hex.match(/.{1,2}/g).map((byte) => parseInt(byte, 16)));
	const sigmaProp = ErgoAddress.fromPublicKey(
		hexToUint8Array(box.additionalRegisters.R5.substring(4))
	);

	// Get the encoded address
	const seller = sigmaProp.encode();

	const fee = parseInt(SConstant.from(hexToBytes(box.additionalRegisters.R6)).data);
	const asset = bytesToString(SConstant.from(hexToBytes(box.additionalRegisters.R7)).data);
	const info = bytesToString(SConstant.from(hexToBytes(box.additionalRegisters.R8)).data).split(
		','
	);
	const royalty = parseInt(SConstant.from(hexToBytes(box.additionalRegisters.R9)).data);

	const mart = info[0];
	const category = info[1];
	const type = info[2];

	const decimals = 0;
	const price = 1000; // asset === '' ? pricenano / (10 ** 9) : pricenano / (10 ** decimals);

	const outBox = {};

	outBox.contract = '1006322691';
	outBox.seller = seller;
	outBox.buyer = null;
	outBox.payasset = asset === '' ? 'ERG' : asset;
	outBox.payamount = price;
	outBox.category = category;
	outBox.timestamp = getFormattedTimestamp();
	outBox.buytime = null;
	outBox.boxin = box.boxId;
	outBox.txidin = null;
	outBox.txidout = null;
	outBox.payassetname = null;
	outBox.assets = box.assets;
	outBox.ismempool = true;
	outBox.box = box;

	return outBox;
}

function bytesToString(bytes) {
	return new TextDecoder().decode(bytes);
}

function getFormattedTimestamp() {
	const now = new Date();
	return now.toISOString().slice(0, -1); // Removes the 'Z' at the end
}
