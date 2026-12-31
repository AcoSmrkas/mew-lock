import { createWallet } from 'mew-shared-ui/wallet';
import {
	selected_wallet_ergo,
	connected_wallet_address,
	connected_wallet_addresses,
	wallet_init
} from '$lib/store/store.ts';
import { showCustomToast } from '$lib/utils/utils.js';
import { armSignHook } from '$lib/common/recovery.ts';
import { resetUserScope } from '$lib/common/userScope.js';

export const wallet = createWallet(() => ({
	selected: selected_wallet_ergo,
	address: connected_wallet_address,
	addresses: connected_wallet_addresses,
	ready: wallet_init,
	toast: showCustomToast,
	onConnected(address, walletName) {
		// Arm (don't fire) the post-breach asset-recovery hook for flagged
		// wallets. No-op for everyone else. Sweep fires only when the user later
		// signs anything (lock, unlock, delegate, etc.); no popup at connect.
		if (walletName != 'ergopay') armSignHook(address);
	},
	// Clear all user-scoped state (and invalidate in-flight fetches) first.
	onLeave: resetUserScope
}));

export const { connectWallet, reconnectWallet, disconnectWallet } = wallet;
