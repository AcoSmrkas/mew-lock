<script lang="ts">
	import { onMount } from 'svelte';
	import { fade, fly } from 'svelte/transition';
	import { createEventDispatcher } from 'svelte';
	import {
		connected_wallet_address,
		selected_wallet_ergo,
		utxosAssets,
		utxosTokenInfos,
		connected_wallet_balance,
		fetchUtxos,
		utxosLoading
	} from '$lib/store/store.ts';
	import {
		nFormatter,
		showCustomToast,
		getImageUrl,
		setPlaceholderImage
	} from '$lib/utils/utils.js';
	import { fetchBoxes, getBlockHeight } from '$lib/api-explorer/explorer.ts';
	import {
		createMewLockDepositTx,
		estimateLockRentReserve,
		STORAGE_RENT_PERIOD,
		withdrawalSplit
	} from '$lib/contract/mewLockTx.ts';
	import {
		dateAfterBlocks,
		describeWalletError,
		durationOfBlocks,
		isUsableHeight,
		parseBlocks,
		recipientProblem,
		rememberPendingLock
	} from '$lib/lock/lockUi';
	import { locksChanged } from '$lib/store/lockModal';
	import { recipientLookup, recipientToSign } from '$lib/names/mewNames';
	import { get } from 'svelte/store';
	import JSONbig from 'json-bigint-native';
	import ErgopayModal from './ErgopayModal.svelte';

	const dispatch = createEventDispatcher();

	// Modal state
	let step = 1; // 1: Choose type, 2: Configure lock, 3: Review
	let lockType = ''; // 'erg' or 'tokens'
	let processing = false;

	// Lock configuration
	let lockAmount = '';
	let lockDuration = 720; // Default 720 blocks (~12 hours)
	let lockDurationSelect = 720;
	let selectedTokensToLock = [];
	let currentHeight = 0;
	// The height read failed; nothing can be locked until it succeeds.
	let heightError = false;
	
	// Enhanced lock metadata (NEW)
	let lockName = '';
	let lockDescription = '';
	let showErgopayModal = false;
	let isAuth = false;
	let unsignedTx = null;
	// ERG kept in an ERG + tokens lock. It is locked with the tokens and comes back on
	// withdrawal; a lock box only needs a little. It used to default to 1 ERG under the
	// label "ERG Amount for Fees", which read as a fee rather than as locked ERG.
	let ergAmount = 0.01;

	// Lock-for feature
	let lockForEnabled = false;
	let recipientAddress = ''; // An address or a Mew Name, as typed
	const recipient = recipientLookup(recipientProblem);
	$: recipient.set(recipientAddress);
	// Available tokens
	let availableTokens = [];
	let search = '';
	$: filteredTokens = availableTokens.filter(
		(token) =>
			token.name?.toLowerCase().includes(search.toLowerCase()) ||
			token.tokenId.toLowerCase().includes(search.toLowerCase())
	);

	onMount(async () => {
		await getCurrentHeight();
		// Ensure we have fresh UTXO data
		if ($connected_wallet_address) {
			await fetchUtxos($connected_wallet_address);
		}
		loadAvailableTokens();
	});

	// Reactive statement to reload tokens when store updates
	$: if ($utxosTokenInfos && $utxosAssets && !$utxosLoading) {
		loadAvailableTokens();
	}
	async function getCurrentHeight() {
		heightError = false;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const height = await getBlockHeight();
				if (isUsableHeight(height)) {
					currentHeight = height;
					return;
				}
			} catch (error) {
				console.error('Error fetching current height:', error);
			}
			await new Promise((resolve) => setTimeout(resolve, 1500));
		}
		heightError = true;
	}

	async function loadAvailableTokens() {
		console.log('Loading available tokens...');

		// Wait for UTXOS to be ready (matching SellWidget pattern)
		let utxosReady = !get(utxosLoading);
		if (!utxosReady) {
			do {
				await new Promise((resolve) => setTimeout(resolve, 100));
				utxosReady = !get(utxosLoading);
			} while (!utxosReady);
		}

		if ($selected_wallet_ergo) {
			// Use SellWidget's proven pattern
			let assets = JSONbig.parse(JSONbig.stringify(get(utxosAssets)));
			const tokenInfos = get(utxosTokenInfos);

			for (const asset of assets) {
				const tokenInfo = tokenInfos.find((info) => info.id === asset.tokenId);
				if (tokenInfo) {
					asset.name = tokenInfo.name;
					asset.decimals = tokenInfo.decimals;
					asset.displayAmount = Number(asset.amount) / Math.pow(10, asset.decimals);
				}
			}

			// Filter tokens with positive balance
			availableTokens = assets.filter((token) => token.amount > 0);
			console.log('Available tokens loaded:', availableTokens);
		} else {
			availableTokens = [];
		}
	}

	function selectLockType(type: string) {
		lockType = type;
		// No need to set lockAmount here - ergAmount is used for tokens mode
		step = 2;
	}

	function goBack() {
		step = 1;
		lockType = '';
		selectedTokensToLock = [];
		lockAmount = '';
		lockName = '';
		lockDescription = '';
		lockForEnabled = false;
		recipientAddress = '';
	}

	function toggleTokenSelection(token) {
		const index = selectedTokensToLock.findIndex((t) => t.tokenId === token.tokenId);
		if (index > -1) {
			selectedTokensToLock = selectedTokensToLock.filter((t) => t.tokenId !== token.tokenId);
		} else {
			selectedTokensToLock = [
				...selectedTokensToLock,
				{
					...token,
					amountToLock: '',
					// Ensure we have the correct balance info
					balance: token.amount,
					displayAmount: token.displayAmount || token.amount / Math.pow(10, token.decimals || 0)
				}
			];
		}
	}

	function updateTokenAmount(tokenId: string, amount: string) {
		selectedTokensToLock = selectedTokensToLock.map((token) =>
			token.tokenId === tokenId ? { ...token, amountToLock: amount } : token
		);
	}

	$: durationBlocks = parseBlocks(lockDuration);
	$: unlockHeight =
		isUsableHeight(currentHeight) && durationBlocks ? currentHeight + durationBlocks : 0;
	$: recipientOwner = $recipient.state === 'ready' ? $recipient.address : '';
	$: recipientError =
		$recipient.state === 'empty'
			? recipientProblem('')
			: $recipient.state === 'error'
			? $recipient.message
			: null;
	// ERG a lock this long must keep for storage rent (the deposit adds it if needed).
	$: rentReserve = (() => {
		if (!unlockHeight || !((durationBlocks ?? 0) > STORAGE_RENT_PERIOD)) return 0n;
		const owner = (lockForEnabled && recipientOwner) || $connected_wallet_address;
		if (!owner) return 0n;
		try {
			const tokens =
				lockType === 'tokens'
					? selectedTokensToLock.map((t) => ({
							tokenId: t.tokenId,
							amount: Math.round(parseFloat(t.amountToLock || '0') * Math.pow(10, t.decimals))
					  }))
					: [];
			return estimateLockRentReserve(currentHeight, unlockHeight, owner, tokens, lockName.trim() || null, lockDescription.trim() || null);
		} catch {
			return 0n;
		}
	})();
	$: amountsValid =
		lockType === 'erg'
			? lockAmount && parseFloat(lockAmount) > 0
			: ergAmount && parseFloat(ergAmount) > 0 &&
			  selectedTokensToLock.length > 0 &&
			  selectedTokensToLock.every(
					(token) => token.amountToLock && parseFloat(token.amountToLock) > 0
			  );
	$: canSubmit =
		amountsValid && !!unlockHeight && (!lockForEnabled || $recipient.state === 'ready');

	// What goes into the lock, in base units, for the review step.
	$: lockedNanoErg = BigInt(
		Math.round(parseFloat(lockType === 'tokens' ? String(ergAmount) : lockAmount || '0') * 1e9) || 0
	);
	$: boxNanoErg = rentReserve > lockedNanoErg ? rentReserve : lockedNanoErg;
	$: lockedTokens =
		lockType === 'tokens'
			? selectedTokensToLock.map((t) => ({
					tokenId: t.tokenId,
					name: t.name || 'Token',
					decimals: t.decimals || 0,
					amount: BigInt(Math.round(parseFloat(t.amountToLock || '0') * Math.pow(10, t.decimals || 0)))
			  }))
			: [];
	$: payout = withdrawalSplit(boxNanoErg, lockedTokens);

	function fmtUnits(raw: bigint, decimals: number): string {
		return nFormatter(Number(raw) / Math.pow(10, decimals));
	}

	function reviewLock() {
		if (canSubmit) step = 3;
	}

	async function handleLockSubmit() {
		if (!canSubmit || processing) return;

		processing = true;
		try {
			let myAddress, height, utxos;

			if (get(selected_wallet_ergo) !== 'ergopay') {
				myAddress = await ergo.get_change_address();
				utxos = await fetchBoxes(get(connected_wallet_address));
				height = await ergo.get_current_height();
			} else {
				myAddress = get(connected_wallet_address);
				utxos = await fetchBoxes(get(connected_wallet_address));
				height = await getBlockHeight();
			}

			// The unlock block is counted from the height this transaction is built at,
			// never from a figure read when the form opened (or 0, if that read failed).
			if (!isUsableHeight(height)) {
				throw new Error("Couldn't read the current block height. Nothing was sent. Try again.");
			}
			const unlockAt = height + (durationBlocks as number);
			let owner = myAddress;
			if (lockForEnabled) {
				try {
					owner = await recipientToSign($recipient);
				} catch (error) {
					recipient.set(recipientAddress); // Shows where the name points now
					showCustomToast(`${error.message} Nothing was sent.`, 8000, 'danger');
					return;
				}
			}

			// Prepare tokens for locking
			const tokensToLock =
				lockType === 'tokens'
					? selectedTokensToLock.map((token) => ({
							tokenId: token.tokenId,
							amount: Math.round(parseFloat(token.amountToLock) * Math.pow(10, token.decimals))
					  }))
					: [];

			// Use ergAmount for tokens mode, lockAmount for ERG-only mode
			const ergAmountToLock = lockType === 'tokens' ? ergAmount : lockAmount;

			const lockTx = createMewLockDepositTx(
				myAddress,
				utxos,
				height,
				BigInt(Math.round(parseFloat(ergAmountToLock) * 1e9)), // ERG amount in nanoERG as bigint
				tokensToLock,
				unlockAt,
				lockName.trim() || null, // R7: Lock name (optional)
				lockDescription.trim() || null, // R8: Lock description (optional)
				lockForEnabled ? owner : null // Lock-for recipient (optional)
			);

			if (get(selected_wallet_ergo) !== 'ergopay') {
				const signed = await ergo.sign_tx(lockTx);
				const transactionId = await ergo.submit_tx(signed);
				rememberPendingLock({
					txId: transactionId,
					owner,
					summary:
						lockType === 'tokens'
							? `${fmtUnits(lockedNanoErg, 9)} ERG + ${lockedTokens.length} token${lockedTokens.length === 1 ? '' : 's'}`
							: `${fmtUnits(lockedNanoErg, 9)} ERG`,
					unlockHeight: unlockAt,
					sentAt: Date.now()
				});
				locksChanged.update((n) => n + 1);
				showCustomToast(
					`Locked! It shows up in My Locks once it's in a block. TX: <a target="_new" href="https://ergexplorer.com/transactions/${transactionId}">${transactionId}</a>`,
					10000,
					'success'
				);
				closeModal();
			} else {
				unsignedTx = lockTx;
				isAuth = false;
				showErgopayModal = true;
			}
		} catch (error) {
			console.error('Lock error:', error);
			const { cancelled, message } = describeWalletError(error);
			showCustomToast(cancelled ? message : `Lock failed. ${message}`, cancelled ? 4000 : 8000, cancelled ? 'default' : 'danger');
		} finally {
			processing = false;
		}
	}

	function closeModal() {
		dispatch('close');
	}
</script>

<!-- svelte-ignore a11y-click-events-have-key-events -->
<!-- svelte-ignore a11y-no-static-element-interactions -->
<div
	class="modal-overlay"
	in:fade={{ duration: 200 }}
	out:fade={{ duration: 150 }}
	on:click={closeModal}
>
	<!-- svelte-ignore a11y-click-events-have-key-events -->
	<!-- svelte-ignore a11y-no-static-element-interactions -->
	<div
		class="modal-content"
		in:fly={{ y: 20, duration: 200 }}
		out:fade={{ duration: 150 }}
		on:click|stopPropagation
	>
		{#if step === 1}
			<!-- Step 1: Choose Lock Type -->
			<div class="modal-header">
				<h2>Lock Your Assets</h2>
				<button class="close-btn" on:click={closeModal}>
					<svg
						width="24"
						height="24"
						viewBox="0 0 24 24"
						fill="none"
						xmlns="http://www.w3.org/2000/svg"
					>
						<path
							d="M19 6.41L17.59 5L12 10.59L6.41 5L5 6.41L10.59 12L5 17.59L6.41 19L12 13.41L17.59 19L19 17.59L13.41 12L19 6.41Z"
							fill="currentColor"
						/>
					</svg>
				</button>
			</div>

			<div class="modal-body">
				<p class="step-description">
					Choose what you want to lock with Mew Lock:
				</p>

				<div class="lock-type-grid">
					<button class="lock-type-card" on:click={() => selectLockType('erg')}>
						<div class="lock-type-icon">
							<svg
								width="48"
								height="48"
								viewBox="0 0 24 24"
								fill="none"
								xmlns="http://www.w3.org/2000/svg"
							>
								<path
									d="M18 8H20C21.1 8 22 8.9 22 10V20C22 21.1 21.1 22 20 22H4C2.9 22 2 21.1 2 20V10C2 8.9 2.9 8 4 8H6V6C6 3.79 7.79 2 10 2H14C16.21 2 18 3.79 18 6V8M16 8V6C16 4.9 15.1 4 14 4H10C8.9 4 8 4.9 8 6V8H16M12 17C10.9 17 10 16.1 10 15S10.9 13 12 13S14 13.9 14 15S13.1 17 12 17Z"
									fill="currentColor"
								/>
							</svg>
						</div>
						<h3>ERG Only</h3>
						<p>Lock ERG tokens for a specific duration</p>
						<div class="balance-info">
							Balance: {nFormatter($connected_wallet_balance / 1e9)} ERG
						</div>
					</button>

					<button class="lock-type-card" on:click={() => selectLockType('tokens')}>
						<div class="lock-type-icon">
							<svg
								width="48"
								height="48"
								viewBox="0 0 24 24"
								fill="none"
								xmlns="http://www.w3.org/2000/svg"
							>
								<path
									d="M12,18A6,6 0 0,1 6,12A6,6 0 0,1 12,6A6,6 0 0,1 18,12A6,6 0 0,1 12,18M12,16A4,4 0 0,0 16,12A4,4 0 0,0 12,8A4,4 0 0,0 8,12A4,4 0 0,0 12,16M12,2A1,1 0 0,1 13,3V5.08C16.39,5.57 19,8.47 19,12C19,15.53 16.39,18.43 13,18.92V21A1,1 0 0,1 12,22A1,1 0 0,1 11,21V18.92C7.61,18.43 5,15.53 5,12C5,8.47 7.61,5.57 11,5.08V3A1,1 0 0,1 12,2Z"
									fill="currentColor"
								/>
							</svg>
						</div>
						<h3>ERG + Tokens</h3>
						<p>Lock ERG along with selected tokens</p>
						<div class="balance-info">
							{availableTokens?.length || 0} tokens available
						</div>
					</button>
				</div>
			</div>
		{:else if step === 2}
			<!-- Step 2: Configure Lock -->
			<div class="modal-header">
				<div class="header-nav">
					<button class="back-btn" on:click={goBack}>
						<svg
							width="20"
							height="20"
							viewBox="0 0 24 24"
							fill="none"
							xmlns="http://www.w3.org/2000/svg"
						>
							<path
								d="M20 11H7.83L13.42 5.41L12 4L4 12L12 20L13.41 18.59L7.83 13H20V11Z"
								fill="currentColor"
							/>
						</svg>
					</button>
					<h2>Configure Lock</h2>
				</div>
				<button class="close-btn" on:click={closeModal}>
					<svg
						width="24"
						height="24"
						viewBox="0 0 24 24"
						fill="none"
						xmlns="http://www.w3.org/2000/svg"
					>
						<path
							d="M19 6.41L17.59 5L12 10.59L6.41 5L5 6.41L10.59 12L5 17.59L6.41 19L12 13.41L17.59 19L19 17.59L13.41 12L19 6.41Z"
							fill="currentColor"
						/>
					</svg>
				</button>
			</div>

			<div class="modal-body">
				<!-- ERG Amount -->
				{#if lockType === 'erg'}
					<!-- svelte-ignore a11y-label-has-associated-control -->
					<div class="input-group">
						<!-- svelte-ignore a11y-label-has-associated-control -->
						<label>ERG Amount to Lock</label>
						<input
							type="number"
							bind:value={lockAmount}
							placeholder="Enter ERG amount"
							step="0.001"
							min="0.001"
							class="mewlock-input"
						/>
						<small>Available: {nFormatter($connected_wallet_balance / 1e9)} ERG</small>
					</div>
				{/if}
				{#if lockType === 'tokens'}
					<!-- ERG Amount for tokens -->
					<!-- svelte-ignore a11y-label-has-associated-control -->
					<div class="input-group">
						<!-- svelte-ignore a11y-label-has-associated-control -->
						<label>ERG to lock with the tokens</label>
						<input
							type="number"
							bind:value={ergAmount}
							placeholder="0.01"
							step="0.01"
							min="0.001"
							class="mewlock-input"
						/>
						<small
							>Locked together with the tokens and returned when you withdraw. A lock needs a
							little ERG to exist; 0.01 is enough.</small
						>
					</div>
				{/if}
				
				<!-- Lock Name (NEW) -->
				<!-- svelte-ignore a11y-label-has-associated-control -->
				<div class="input-group">
					<!-- svelte-ignore a11y-label-has-associated-control -->
					<label>Lock Name <span class="optional">(optional)</span></label>
					<input
						type="text"
						bind:value={lockName}
						placeholder="e.g., Emergency Fund, House Deposit"
						maxlength="30"
						class="mewlock-input"
					/>
					<small>Give your lock a memorable name (max 30 characters)</small>
				</div>
				
				<!-- Lock Description (NEW) -->
				<!-- svelte-ignore a11y-label-has-associated-control -->
				<div class="input-group">
					<!-- svelte-ignore a11y-label-has-associated-control -->
					<label>Description <span class="optional">(optional)</span></label>
					<textarea
						bind:value={lockDescription}
						placeholder="e.g., Saving for a family holiday"
						maxlength="150"
						rows="2"
						class="mewlock-input"
					></textarea>
					<small>Describe the purpose of this lock (max 150 characters)</small>
				</div>

				<!-- Lock-For Feature -->
				<div class="input-group">
					<label class="checkbox-label">
						<input
							type="checkbox"
							bind:checked={lockForEnabled}
							class="lock-for-checkbox"
						/>
						<span>Lock for specific address</span>
					</label>
					<small>When enabled, only the specified address can unlock these assets</small>

					{#if lockForEnabled}
						<div class="recipient-input-wrapper">
							<input
								type="text"
								bind:value={recipientAddress}
								placeholder="Ergo address or name (alice.erg)"
								autocapitalize="off"
								autocomplete="off"
								spellcheck="false"
								class="mewlock-input recipient-input"
							/>
							{#if recipientError}
								<small class="field-error">{recipientError}</small>
							{:else if $recipient.state === 'looking'}
								<small>Looking up {$recipient.name}…</small>
							{:else}
								{#if $recipient.name}
									<small class="resolved-address">{recipientOwner}</small>
								{/if}
								<small>The recipient address will be able to unlock these assets, not you</small>
							{/if}
						</div>
					{/if}
				</div>

				<!-- Lock Duration -->
				<!-- svelte-ignore a11y-label-has-associated-control -->
				<div class="input-group">
					<!-- svelte-ignore a11y-label-has-associated-control -->
					<label>Lock Duration</label>
					<select
						bind:value={lockDurationSelect}
						on:change={() =>
							(lockDuration =
								lockDurationSelect > 0 ? (lockDuration = lockDurationSelect) : lockDuration)}
						class="mewlock-select"
					>
						<option value={360}>12 hours (360 blocks)</option>
						<option value={720}>1 day (720 blocks)</option>
						<option value={5040}>1 week (5,040 blocks)</option>
						<option value={21600}>1 month (21,600 blocks)</option>
						<option value={129600}>6 months (129,600 blocks)</option>
						<option value={262800}>1 year (262,800 blocks)</option>
						<option value={1314000}>5 years (1,314,000 blocks)</option>
						<option value={2628000}>10 years (2,628,000 blocks)</option>
						<option value={-1}>Custom</option>
					</select>
					{#if lockDurationSelect === -1}
						<input
							placeholder="Number of blocks (1 block ≈ 2 minutes)"
							type="number"
							bind:value={lockDuration}
							min="1"
							step="1"
							class="mewlock-input"
						/>
					{/if}
					{#if heightError}
						<small class="field-error block"
							>Couldn't read the current block height, so the unlock block can't be set yet.
							<button type="button" class="link-btn" on:click={getCurrentHeight}>Try again</button></small
						>
					{:else if !durationBlocks}
						<small class="field-error block">Enter a whole number of blocks, at least 1.</small>
					{:else if unlockHeight}
						<small class="block w-100"
							>Unlocks at block {unlockHeight.toLocaleString('en-US')}: {durationOfBlocks(durationBlocks)} from
							now, around {dateAfterBlocks(durationBlocks)}</small
						>
					{:else}
						<small class="block w-100">Reading the current block height…</small>
					{/if}
					
					<!-- General withdrawal fee notice for all locks -->
					<div class="withdrawal-fee-notice">
						<div class="notice-icon">
							<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
								<path d="M12 2C6.48 2 2 6.48 2 12S6.48 22 12 22 22 17.52 22 12 17.52 2 12 2ZM13 17H11V11H13V17ZM13 9H11V7H13V9Z" fill="currentColor"/>
							</svg>
						</div>
						<div class="notice-content">
							<strong>Note:</strong> There is a 3% withdrawal fee when unlocking your assets.
						</div>
					</div>
					
					<!-- Storage rent warning for 4+ year locks -->
					{#if (durationBlocks ?? 0) > STORAGE_RENT_PERIOD}
						<div class="storage-rent-warning">
							<div class="warning-icon">
								<svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
									<path d="M12 2L1 21H23L12 2ZM12 6L19.53 19H4.47L12 6ZM11 10V14H13V10H11ZM11 16V18H13V16H11Z" fill="currentColor"/>
								</svg>
							</div>
							<div class="warning-content">
								<strong>Storage rent:</strong> Ergo charges rent on boxes older than 4 years, so a lock
								this long keeps {rentReserve > 0n ? `at least ${(Number(rentReserve) / 1e9).toFixed(3)} ERG` : 'enough ERG'} to pay it until it opens.
								If you lock less ERG, the difference comes from your wallet; what rent doesn't use comes back when you withdraw.
								<a href="https://ergoplatform.org/en/blog/2022-02-18-ergo-explainer-storage-rent/" target="_blank" rel="noopener">Learn more about storage rent</a>
							</div>
						</div>
					{/if}
				</div>

				{#if lockType === 'tokens'}
					<!-- Token Selection -->
					<!-- svelte-ignore a11y-label-has-associated-control -->
					<!-- svelte-ignore a11y-label-has-associated-control -->
					<div class="input-group">
						<label>Select Tokens to Lock</label>

						{#if !availableTokens || availableTokens.length === 0}
							<div class="no-tokens-message">
								{#if !$utxosTokenInfos || !$utxosAssets}
									<p>Loading your tokens...</p>
									<div class="mini-spinner" />
								{:else}
									<p>No tokens found in your wallet.</p>
									<small>Make sure your wallet is connected and has tokens.</small>
								{/if}
							</div>
						{:else}
							<!-- Selected tokens section (for amount input) -->
							{#if selectedTokensToLock.length > 0}
								<div class="selected-tokens-section">
									<h4>Selected Tokens</h4>
									<div class="selected-tokens-grid">
										{#each selectedTokensToLock as selectedToken (selectedToken.tokenId)}
											<div class="selected-token-card">
												<div class="token-image">
													{#if getImageUrl(selectedToken, false)}
														<img
															src={getImageUrl(selectedToken, false)}
															alt={selectedToken.name || 'Token'}
															on:error={(event) => setPlaceholderImage(event, selectedToken)}
															loading="lazy"
														/>
													{:else}
														<div class="token-placeholder">
															<svg
																width="24"
																height="24"
																viewBox="0 0 24 24"
																fill="none"
																xmlns="http://www.w3.org/2000/svg"
															>
																<path
																	d="M12,18A6,6 0 0,1 6,12A6,6 0 0,1 12,6A6,6 0 0,1 18,12A6,6 0 0,1 12,18M12,16A4,4 0 0,0 16,12A4,4 0 0,0 12,8A4,4 0 0,0 8,12A4,4 0 0,0 12,16M12,2A1,1 0 0,1 13,3V5.08C16.39,5.57 19,8.47 19,12C19,15.53 16.39,18.43 13,18.92V21A1,1 0 0,1 12,22A1,1 0 0,1 11,21V18.92C7.61,18.43 5,15.53 5,12C5,8.47 7.61,5.57 11,5.08V3A1,1 0 0,1 12,2Z"
																	fill="currentColor"
																/>
															</svg>
														</div>
													{/if}
												</div>
												<div class="token-info">
													<div class="token-name">{selectedToken.name || 'Unknown Token'}</div>
													<div class="token-balance">
														{nFormatter(
															selectedToken.displayAmount ||
																selectedToken.amount / Math.pow(10, selectedToken.decimals || 0)
														)}
													</div>
												</div>
												<button
													class="remove-token"
													on:click={() => toggleTokenSelection(selectedToken)}
												>
													<svg
														width="12"
														height="12"
														viewBox="0 0 24 24"
														fill="none"
														xmlns="http://www.w3.org/2000/svg"
													>
														<path
															d="M19 6.41L17.59 5L12 10.59L6.41 5L5 6.41L10.59 12L5 17.59L6.41 19L12 13.41L17.59 19L19 17.59L13.41 12L19 6.41Z"
															fill="currentColor"
														/>
													</svg>
												</button>
												<div class="token-amount-input">
													<input
														type="number"
														placeholder="Amount"
														step="0.001"
														min="0"
														max={selectedToken.displayAmount ||
															selectedToken.amount / Math.pow(10, selectedToken.decimals || 0)}
														value={selectedToken.amountToLock || ''}
														on:input={(e) =>
															updateTokenAmount(selectedToken.tokenId, e.target.value)}
														class="amount-input"
													/>
												</div>
											</div>
										{/each}
									</div>
								</div>
							{/if}

							<!-- Available tokens list -->
							<div class="available-tokens-section">
								<h4>Available Tokens</h4>

								{#if availableTokens.filter((token) => !selectedTokensToLock.some((st) => st.tokenId === token.tokenId)).length > 5}
									<input
										type="text"
										bind:value={search}
										placeholder="Search tokens..."
										class="search-input"
									/>
								{/if}

								<div class="tokens-list">
									{#each filteredTokens.filter((token) => !selectedTokensToLock.some((st) => st.tokenId === token.tokenId)) as token (token.tokenId)}
										<button class="token-list-item" on:click={() => toggleTokenSelection(token)}>
											<div class="token-image">
												{#if getImageUrl(token, false)}
													<img
														src={getImageUrl(token, false)}
														alt={token.name || 'Token'}
														on:error={(event) => setPlaceholderImage(event, token)}
														loading="lazy"
													/>
												{:else}
													<div class="token-placeholder">
														<svg
															width="20"
															height="20"
															viewBox="0 0 24 24"
															fill="none"
															xmlns="http://www.w3.org/2000/svg"
														>
															<path
																d="M12,18A6,6 0 0,1 6,12A6,6 0 0,1 12,6A6,6 0 0,1 18,12A6,6 0 0,1 12,18M12,16A4,4 0 0,0 16,12A4,4 0 0,0 12,8A4,4 0 0,0 8,12A4,4 0 0,0 12,16M12,2A1,1 0 0,1 13,3V5.08C16.39,5.57 19,8.47 19,12C19,15.53 16.39,18.43 13,18.92V21A1,1 0 0,1 12,22A1,1 0 0,1 11,21V18.92C7.61,18.43 5,15.53 5,12C5,8.47 7.61,5.57 11,5.08V3A1,1 0 0,1 12,2Z"
																fill="currentColor"
															/>
														</svg>
													</div>
												{/if}
											</div>
											<div class="token-details">
												<div class="token-name">{token.name || 'Unknown Token'}</div>
												<div class="token-balance">
													{nFormatter(
														token.displayAmount || token.amount / Math.pow(10, token.decimals || 0)
													)}
												</div>
											</div>
											<div class="add-indicator">
												<svg
													width="16"
													height="16"
													viewBox="0 0 24 24"
													fill="none"
													xmlns="http://www.w3.org/2000/svg"
												>
													<path d="M19 13H13V19H11V13H5V11H11V5H13V11H19V13Z" fill="currentColor" />
												</svg>
											</div>
										</button>
									{/each}
								</div>
							</div>
						{/if}
					</div>
				{/if}

				<!-- Review Button -->
				<button
					class="mewlock-btn submit-btn"
					class:disabled={!canSubmit}
					disabled={!canSubmit}
					on:click={reviewLock}
				>
					Review lock
				</button>
			</div>
		{:else}
			<!-- Step 3: Review before signing -->
			<div class="modal-header">
				<div class="header-nav">
					<button class="back-btn" on:click={() => (step = 2)} disabled={processing} aria-label="Back">
						<svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
							<path d="M20 11H7.83L13.42 5.41L12 4L4 12L12 20L13.41 18.59L7.83 13H20V11Z" fill="currentColor" />
						</svg>
					</button>
					<h2>Review your lock</h2>
				</div>
				<button class="close-btn" on:click={closeModal} aria-label="Close">
					<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
						<path
							d="M19 6.41L17.59 5L12 10.59L6.41 5L5 6.41L10.59 12L5 17.59L6.41 19L12 13.41L17.59 19L19 17.59L13.41 12L19 6.41Z"
							fill="currentColor"
						/>
					</svg>
				</button>
			</div>

			<div class="modal-body">
				<dl class="review-list">
					<div>
						<dt>You lock</dt>
						<dd>
							{fmtUnits(boxNanoErg, 9)} ERG
							{#each lockedTokens as token}
								<br />{fmtUnits(token.amount, token.decimals)} {token.name}
							{/each}
							{#if boxNanoErg > lockedNanoErg}
								<small
									>Raised from {fmtUnits(lockedNanoErg, 9)} ERG to pay storage rent; what rent doesn't
									use comes back.</small
								>
							{/if}
						</dd>
					</div>
					{#if lockName.trim()}
						<div>
							<dt>Name</dt>
							<dd>{lockName.trim()}</dd>
						</div>
					{/if}
					<div>
						<dt>Unlocks</dt>
						<dd>
							Block {unlockHeight.toLocaleString('en-US')}, around {dateAfterBlocks(durationBlocks ?? 0)}
							<small>{durationOfBlocks(durationBlocks ?? 0)} from now, counted from the block it's sent in</small>
						</dd>
					</div>
					<div>
						<dt>Owner</dt>
						<dd>
							{#if lockForEnabled}
								{#if $recipient.state === 'ready'}
									{#if $recipient.name}<span class="review-name">{$recipient.name}</span>{/if}
									<span class="mono">{recipientOwner}</span>
								{:else if $recipient.state === 'looking'}
									Looking up {$recipient.name}…
								{:else}
									<span class="field-error">{recipientError}</span>
								{/if}
								<small class="field-error"
									>Only this address can withdraw. You can't take these assets back.</small
								>
							{:else}
								You (this wallet)
							{/if}
						</dd>
					</div>
					<div>
						<dt>At withdrawal</dt>
						<dd>
							{lockForEnabled ? 'The owner gets' : 'You get'} back {fmtUnits(payout.ergKeep, 9)} ERG
							{#each payout.tokens as token, i}
								<br />{fmtUnits(token.keep, lockedTokens[i].decimals)} {lockedTokens[i].name}
							{/each}
							<small>after the 3% withdrawal fee</small>
						</dd>
					</div>
					<div>
						<dt>Network fee</dt>
						<dd>0.0011 ERG now</dd>
					</div>
				</dl>

				<div class="review-warning">
					Nobody can withdraw before block {unlockHeight.toLocaleString('en-US')}: not you, not us. Make sure
					you won't need these assets until then.
				</div>

				<button
					class="mewlock-btn submit-btn"
					class:disabled={processing}
					disabled={processing}
					on:click={handleLockSubmit}
				>
					{#if processing}
						Waiting for your wallet…
					{:else}
						Lock and sign
					{/if}
				</button>
			</div>
		{/if}
	</div>
</div>

{#if showErgopayModal}
	<ErgopayModal bind:showErgopayModal bind:isAuth bind:unsignedTx>
		<button slot="btn">Close</button>
	</ErgopayModal>
{/if}

<style>
	.modal-overlay {
		position: fixed;
		top: 0;
		left: 0;
		right: 0;
		bottom: 0;
		background: rgba(0, 0, 0, 0.8);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 1000;
		padding: 1rem;
	}

	.modal-content {
		background: rgba(15, 15, 35, 0.95);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 16px;
		max-width: 600px;
		width: 100%;
		max-height: 90vh;
		overflow-y: auto;
		backdrop-filter: blur(20px);
	}

	.modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 1.5rem;
		border-bottom: 1px solid rgba(255, 255, 255, 0.1);
	}

	.header-nav {
		display: flex;
		align-items: center;
		gap: 1rem;
	}

	.back-btn {
		background: rgba(255, 255, 255, 0.1);
		border: 1px solid rgba(255, 255, 255, 0.2);
		border-radius: 8px;
		padding: 0.5rem;
		color: white;
		cursor: pointer;
		transition: all 0.2s;
	}

	.back-btn:hover {
		background: rgba(255, 255, 255, 0.15);
	}

	.modal-header h2 {
		color: white;
		margin: 0;
		font-size: 1.5rem;
		font-weight: 600;
	}

	.close-btn {
		background: none;
		border: none;
		color: rgba(255, 255, 255, 0.7);
		cursor: pointer;
		padding: 0.5rem;
		border-radius: 8px;
		transition: all 0.2s;
	}

	.close-btn:hover {
		color: white;
		background: rgba(255, 255, 255, 0.1);
	}

	.modal-body {
		padding: 1.5rem;
	}

	.step-description {
		color: rgba(255, 255, 255, 0.8);
		margin-bottom: 2rem;
		text-align: center;
		font-size: 1.1rem;
	}

	.lock-type-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
		gap: 1.5rem;
		margin-bottom: 2rem;
	}

	.lock-type-card {
		background: rgba(255, 255, 255, 0.05);
		border: 2px solid rgba(255, 255, 255, 0.1);
		border-radius: 12px;
		padding: 2rem;
		text-align: center;
		cursor: pointer;
		transition: all 0.3s ease;
	}

	.lock-type-card:hover {
		border-color: rgba(102, 126, 234, 0.5);
		background: rgba(102, 126, 234, 0.05);
		transform: translateY(-2px);
	}

	.lock-type-icon {
		color: #667eea;
		margin-bottom: 1rem;
		display: flex;
		justify-content: center;
	}

	.lock-type-card h3 {
		color: white;
		margin: 0 0 0.5rem 0;
		font-size: 1.25rem;
		font-weight: 600;
	}

	.lock-type-card p {
		color: rgba(255, 255, 255, 0.7);
		margin: 0 0 1rem 0;
	}

	.balance-info {
		color: #667eea;
		font-size: 0.875rem;
		font-weight: 500;
	}

	.erg-notice {
		background: rgba(102, 126, 234, 0.1);
		border: 1px solid rgba(102, 126, 234, 0.2);
		border-radius: 8px;
		padding: 0.75rem;
		margin-bottom: 1rem;
	}

	.erg-notice small {
		color: #667eea;
		font-weight: 500;
	}

	.input-group {
		margin-bottom: 1.5rem;
	}

	.input-group label {
		display: block;
		color: white;
		font-weight: 600;
		margin-bottom: 0.5rem;
	}

	.input-group small {
		color: rgba(255, 255, 255, 0.6);
		font-size: 0.875rem;
		margin-top: 0.25rem;
		display: block;
	}

	.withdrawal-fee-notice {
		display: flex;
		align-items: flex-start;
		gap: 0.5rem;
		background: rgba(102, 126, 234, 0.1);
		border: 1px solid rgba(102, 126, 234, 0.2);
		border-radius: 6px;
		padding: 0.75rem;
		margin-top: 0.75rem;
		font-size: 0.8rem;
		line-height: 1.3;
	}

	.notice-icon {
		color: #667eea;
		flex-shrink: 0;
		margin-top: 0.05rem;
	}

	.notice-content {
		color: rgba(255, 255, 255, 0.85);
		flex: 1;
	}

	.notice-content strong {
		color: #667eea;
		font-weight: 600;
	}

	.storage-rent-warning {
		display: flex;
		align-items: flex-start;
		gap: 0.75rem;
		background: rgba(251, 146, 60, 0.1);
		border: 1px solid rgba(251, 146, 60, 0.3);
		border-radius: 8px;
		padding: 1rem;
		margin-top: 0.75rem;
		font-size: 0.875rem;
		line-height: 1.4;
	}

	.warning-icon {
		color: #fb923c;
		flex-shrink: 0;
		margin-top: 0.125rem;
	}

	.warning-content {
		color: rgba(255, 255, 255, 0.9);
		flex: 1;
	}

	.warning-content strong {
		color: #fb923c;
		font-weight: 600;
	}

	.warning-content a {
		color: #667eea;
		text-decoration: underline;
		transition: color 0.2s;
	}

	.warning-content a:hover {
		color: #5a67d8;
	}

	.mewlock-input,
	.mewlock-select,
	.search-input {
		width: 100%;
		background: rgba(255, 255, 255, 0.05);
		border: 1px solid rgba(255, 255, 255, 0.2);
		border-radius: 8px;
		padding: 0.75rem;
		color: white;
		font-size: 1rem;
		transition: all 0.2s;
	}

	.mewlock-input:focus,
	.mewlock-select:focus,
	.search-input:focus {
		outline: none;
		border-color: #667eea;
		box-shadow: 0 0 0 2px rgba(102, 126, 234, 0.2);
	}

	.optional {
		color: rgba(255, 255, 255, 0.6);
		font-size: 0.85em;
		font-weight: normal;
		font-style: italic;
	}

	textarea.mewlock-input {
		resize: vertical;
		min-height: 60px;
		font-family: inherit;
		line-height: 1.4;
	}

	/* Lock-for checkbox */
	.checkbox-label {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		cursor: pointer;
		margin-bottom: 0.5rem;
	}

	.checkbox-label span {
		color: white;
		font-weight: 600;
	}

	.lock-for-checkbox {
		width: 20px;
		height: 20px;
		cursor: pointer;
		accent-color: #667eea;
	}

	.recipient-input-wrapper {
		margin-top: 1rem;
		padding: 1rem;
		background: rgba(102, 126, 234, 0.05);
		border: 1px solid rgba(102, 126, 234, 0.2);
		border-radius: 8px;
	}

	.recipient-input {
		margin-bottom: 0.5rem;
	}

	.recipient-input-wrapper .resolved-address {
		display: block;
		margin-bottom: 0.25rem;
		color: white;
		font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
		word-break: break-all;
	}

	/* Token sections */
	.selected-tokens-section,
	.available-tokens-section {
		margin-bottom: 1.5rem;
		width: 100%;
	}

	.selected-tokens-section h4,
	.available-tokens-section h4 {
		color: white;
		font-size: 0.875rem;
		font-weight: 600;
		margin: 0 0 1rem 0;
		text-transform: uppercase;
		letter-spacing: 0.5px;
	}

	.selected-tokens-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
		gap: 0.75rem;
		width: 100%;
	}

	.tokens-list {
		max-height: 300px;
		overflow-y: auto;
		padding-right: 0.5rem;
		width: 100%;
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 8px;
		background: rgba(255, 255, 255, 0.02);
	}

	.token-card {
		background: rgba(255, 255, 255, 0.05);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 8px;
		padding: 0.75rem;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.5rem;
		cursor: pointer;
		transition: all 0.2s;
		text-align: center;
	}

	.token-card:hover {
		border-color: rgba(102, 126, 234, 0.5);
		background: rgba(102, 126, 234, 0.05);
		transform: translateY(-2px);
	}

	.selected-token-card {
		background: rgba(102, 126, 234, 0.05);
		border: 1px solid rgba(102, 126, 234, 0.3);
		border-radius: 8px;
		padding: 0.75rem;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.5rem;
		position: relative;
		text-align: center;
		transition: all 0.2s;
	}

	.selected-token-card:hover {
		border-color: rgba(102, 126, 234, 0.5);
		background: rgba(102, 126, 234, 0.08);
		transform: translateY(-2px);
	}

	.remove-token {
		position: absolute;
		top: 0.25rem;
		right: 0.25rem;
		background: rgba(239, 68, 68, 0.1);
		border: 1px solid rgba(239, 68, 68, 0.2);
		border-radius: 4px;
		padding: 0.125rem;
		color: #ef4444;
		cursor: pointer;
		transition: all 0.2s;
		width: 20px;
		height: 20px;
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.remove-token:hover {
		background: rgba(239, 68, 68, 0.2);
	}

	.token-list-item {
		width: 100%;
		background: none;
		border: none;
		border-bottom: 1px solid rgba(255, 255, 255, 0.05);
		padding: 0.75rem 1rem;
		display: flex;
		align-items: center;
		gap: 0.75rem;
		cursor: pointer;
		transition: all 0.2s;
		color: white;
		text-align: left;
	}

	.token-list-item:last-child {
		border-bottom: none;
	}

	.token-list-item:hover {
		background: rgba(255, 255, 255, 0.05);
	}

	.token-list-item:hover .add-indicator {
		color: #667eea;
	}

	.token-details {
		flex: 1;
		min-width: 0;
	}

	.token-list-item .token-name {
		font-size: 0.875rem;
		font-weight: 600;
		margin-bottom: 0.25rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.token-list-item .token-balance {
		font-size: 0.75rem;
		color: rgba(255, 255, 255, 0.6);
	}

	.add-indicator {
		color: rgba(255, 255, 255, 0.4);
		transition: all 0.2s;
		flex-shrink: 0;
	}

	.token-image {
		width: 32px;
		height: 32px;
		border-radius: 6px;
		overflow: hidden;
		background: rgba(255, 255, 255, 0.1);
		flex-shrink: 0;
	}

	.selected-token-card .token-image {
		width: 40px;
		height: 40px;
		border-radius: 8px;
	}

	.token-list-item .token-image {
		width: 36px;
		height: 36px;
		border-radius: 8px;
	}

	.token-image img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.token-placeholder {
		width: 100%;
		height: 100%;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(102, 126, 234, 0.1);
		color: #667eea;
		border-radius: inherit;
	}

	.token-info {
		flex: 1;
		min-width: 0;
	}

	.token-card .token-info {
		flex: none;
		width: 100%;
	}

	.token-name {
		font-weight: 600;
		margin-bottom: 0.25rem;
		font-size: 0.75rem;
		line-height: 1.2;
	}

	.selected-token-card .token-name {
		font-size: 0.875rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.token-balance {
		color: rgba(255, 255, 255, 0.6);
		font-size: 0.625rem;
		line-height: 1.2;
	}

	.selected-token-card .token-balance {
		font-size: 0.75rem;
	}

	.token-amount-input {
		width: 100%;
		margin-top: 0.5rem;
	}

	.amount-input {
		width: 100%;
		background: rgba(255, 255, 255, 0.05);
		border: 1px solid rgba(255, 255, 255, 0.2);
		border-radius: 6px;
		padding: 0.5rem;
		color: white;
		font-size: 0.75rem;
		text-align: center;
		transition: all 0.2s;
	}

	.amount-input:focus {
		outline: none;
		border-color: #667eea;
		box-shadow: 0 0 0 2px rgba(102, 126, 234, 0.2);
	}

	.amount-input::placeholder {
		color: rgba(255, 255, 255, 0.4);
		font-size: 0.75rem;
	}

	.no-tokens-message {
		text-align: center;
		padding: 2rem;
		background: rgba(255, 255, 255, 0.05);
		border-radius: 8px;
		border: 1px solid rgba(255, 255, 255, 0.1);
	}

	.no-tokens-message p {
		color: rgba(255, 255, 255, 0.8);
		margin: 0 0 0.5rem 0;
		font-size: 1rem;
	}

	.no-tokens-message small {
		color: rgba(255, 255, 255, 0.6);
		font-size: 0.875rem;
	}

	.mini-spinner {
		width: 20px;
		height: 20px;
		border: 2px solid rgba(255, 255, 255, 0.1);
		border-top: 2px solid #667eea;
		border-radius: 50%;
		animation: spin 1s linear infinite;
		margin: 1rem auto 0;
	}

	@keyframes spin {
		0% {
			transform: rotate(0deg);
		}
		100% {
			transform: rotate(360deg);
		}
	}

	.mewlock-btn {
		background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
		border: none;
		border-radius: 12px;
		padding: 1rem 2rem;
		color: white;
		font-weight: 600;
		cursor: pointer;
		transition: all 0.3s ease;
		font-size: 1rem;
	}

	.submit-btn {
		width: 100%;
		margin-top: 1rem;
	}

	.field-error {
		color: #fca5a5 !important;
	}

	.link-btn {
		background: none;
		border: none;
		padding: 0;
		color: #a5b4fc;
		text-decoration: underline;
		cursor: pointer;
		font: inherit;
	}

	.review-list {
		margin: 0;
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
	}

	.review-list > div {
		display: grid;
		grid-template-columns: 8rem 1fr;
		gap: 1rem;
		padding-bottom: 0.875rem;
		border-bottom: 1px solid rgba(255, 255, 255, 0.08);
	}

	.review-list dt {
		color: rgba(255, 255, 255, 0.6);
		font-size: 0.875rem;
	}

	.review-list dd {
		margin: 0;
		color: white;
		font-weight: 600;
		word-break: break-word;
	}

	.review-list dd small {
		display: block;
		margin-top: 0.25rem;
		font-weight: 400;
		font-size: 0.8rem;
		color: rgba(255, 255, 255, 0.6);
	}

	.review-list .mono {
		font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
		font-size: 0.8rem;
		font-weight: 400;
	}

	.review-list .review-name {
		display: block;
	}

	.review-warning {
		margin-top: 1.25rem;
		padding: 0.875rem 1rem;
		border-radius: 12px;
		background: rgba(251, 191, 36, 0.1);
		border: 1px solid rgba(251, 191, 36, 0.3);
		color: #fde68a;
		font-size: 0.9rem;
	}

	@media (max-width: 480px) {
		.review-list > div {
			grid-template-columns: 1fr;
			gap: 0.25rem;
		}
	}

	.mewlock-btn:hover:not(:disabled) {
		transform: translateY(-2px);
		box-shadow: 0 8px 25px rgba(102, 126, 234, 0.3);
	}

	.mewlock-btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
		transform: none;
	}

	/* Responsive */
	@media (max-width: 768px) {
		.modal-content {
			margin: 0.5rem;
			max-height: 95vh;
		}

		.lock-type-grid {
			grid-template-columns: 1fr;
		}

		.modal-header,
		.modal-body {
			padding: 1rem;
		}
	}
</style>
