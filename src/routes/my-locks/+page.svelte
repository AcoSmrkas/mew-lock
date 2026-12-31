<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import {
		connected_wallet_address,
		connected_wallet_addresses,
		selected_wallet_ergo
	} from '$lib/store/store';
	import { nFormatter, showCustomToast } from '$lib/utils/utils.js';
	import { fade, fly } from 'svelte/transition';
	import { ErgoAddress } from '@fleet-sdk/core';
	import { fetchBoxes, getBlockHeight } from '$lib/api-explorer/explorer.ts';
	import { get } from 'svelte/store';
	import TokenSummaryCard from '$lib/components/common/TokenSummaryCard.svelte';
	import Navigation from '$lib/components/common/Navigation.svelte';
	import ErgopayModal from '$lib/components/common/ErgopayModal.svelte';
	import { campaignsOf, networkConfig } from '$lib/lithos/network.ts';
	import { getHeight, getPositions } from '$lib/lithos/api.ts';
	import { fmtAmount, fmtBlocks } from '$lib/lithos/format.ts';
	import type { PositionState } from '$lib/lithos/boxes.ts';
	import { positionsOwnedBy, walletOwnerAddresses } from '$lib/lithos/ownership.ts';
	import {
		dateAfterBlocks,
		describeWalletError,
		durationOfBlocks,
		isUsableHeight,
		settlePendingLocks,
		type PendingLock
	} from '$lib/lock/lockUi';
	import { downloadReminder } from '$lib/lock/reminder';
	import { lockModalOpen, locksChanged } from '$lib/store/lockModal';
	import { exceedsLegacyLimit, withdrawalSplit } from '$lib/contract/mewLockTx';

	// MewLock variables
	let mewLockBoxes = [];
	let loading = true;
	// The lock list failed to load; saying "no locks" then would be wrong.
	let loadError = false;
	// Locks sent from this browser that are not in a block yet.
	let pendingLocks: PendingLock[] = [];
	let withdrawing = false;
	let currentHeight = 0;
	let showErgopayModal = false;
	let isAuth = false;
	let unsignedTx = null;
	let lithosPositions: PositionState[] = [];
	let lithosHeight = 0;
	let lithosLoading = false;
	let lithosError = false;
	const lithosNetwork = networkConfig('mainnet');
	// The current Lithos campaign and any retired one that still holds locks.
	const lithosCampaigns = campaignsOf(lithosNetwork);
	const lithosDeployment = lithosCampaigns[0] ?? null;

	// Stats
	let totalValueLocked = 0;
	let totalUsers = 0;
	let totalLocks = 0;

	// View filters
	let viewFilter = 'mine'; // 'mine', 'ready'
	let sortBy = 'height'; // 'height', 'amount', 'tokens'
	let sortOrder = 'asc'; // 'asc', 'desc'

	// This is a wallet-bound page. onMount fires once, so without the reactive
	// reload below a wallet/account switch would keep showing the previously
	// connected account's locks (and their actionable Withdraw buttons).
	let mounted = false;
	let loadedForAddress = '';
	// boxId -> timestamp for locks the user just withdrew. The contract fetch is
	// confirmed-only, so a withdrawn lock lingers ~2 min; suppress it optimistically
	// with a TTL so a dropped withdrawal reappears.
	let optimisticallySpent = new Map();
	const OPTIMISTIC_SPENT_TTL = 4 * 60 * 1000;

	import { fetchMewLockBoxes } from '$lib/contract/mewLockTx';

	// The height moves on while the page is open; without this a lock never turned
	// "Ready" until a reload.
	let heightTimer: ReturnType<typeof setInterval> | undefined;

	async function refreshHeight() {
		await getCurrentBlockHeight();
		mewLockBoxes = mewLockBoxes.map((box) => ({
			...box,
			currentHeight,
			canWithdraw: isUsableHeight(currentHeight) && currentHeight >= box.unlockHeight,
			blocksRemaining: Math.max(0, box.unlockHeight - currentHeight)
		}));
	}

	onMount(async () => {
		await getCurrentBlockHeight();
		// Mounted before the first loads, so a switch while they run reloads below.
		loadedForAddress = $connected_wallet_address;
		mounted = true;
		loadLithosPositions();
		await loadMewLockBoxes();
		heightTimer = setInterval(refreshHeight, 60_000);
	});

	onDestroy(() => clearInterval(heightTimer));

	// A lock was just sent from the form on this page: show it as pending now.
	let seenLocksChanged = $locksChanged;
	$: if (mounted && $locksChanged !== seenLocksChanged) {
		seenLocksChanged = $locksChanged;
		loadMewLockBoxes();
	}

	function openLockForm() {
		lockModalOpen.set(true);
	}

	// Reload + recompute ownership whenever the connected address changes.
	$: if (mounted && $connected_wallet_address !== loadedForAddress) {
		loadedForAddress = $connected_wallet_address;
		loadMewLockBoxes();
		loadLithosPositions();
	}

	async function loadLithosPositions() {
		if (!lithosCampaigns.length || !$connected_wallet_address) {
			lithosPositions = [];
			lithosError = false;
			return;
		}
		const addressAtStart = $connected_wallet_address;
		lithosLoading = true;
		lithosError = false;
		try {
			const [height, lists] = await Promise.all([
				getHeight(lithosNetwork),
				Promise.all(lithosCampaigns.map((d) => getPositions(lithosNetwork, d)))
			]);
			const positions = lists.flat();
			if ($connected_wallet_address !== addressAtStart) return;
			lithosHeight = height;
			const ownerAddresses = await walletOwnerAddresses([
				addressAtStart,
				...($connected_wallet_addresses ?? [])
			]);
			if ($connected_wallet_address !== addressAtStart) return;
			lithosPositions = positionsOwnedBy(positions, ownerAddresses)
				.sort((a, b) => a.unlockAt - b.unlockAt);
		} catch (error) {
			console.error('Error loading Lithos positions:', error);
			if ($connected_wallet_address !== addressAtStart) return;
			lithosPositions = [];
			lithosError = true;
		} finally {
			if ($connected_wallet_address === addressAtStart) lithosLoading = false;
		}
	}

	// Convert public key to address using ErgoAddress
	function convertPkToAddress(pkRegister) {
		try {
			if (!pkRegister || !pkRegister.renderedValue) {
				return 'Unknown Address';
			}

			// Use the same method as locks page (line 129)
			const address = ErgoAddress.fromPublicKey(pkRegister.renderedValue, 0);
			return address.encode();
		} catch (error) {
			console.error('Address conversion error:', error, pkRegister);
			return 'Invalid Address';
		}
	}

	// Helper function to decode string from register byte array
	function decodeStringFromRegister(register) {
		if (!register || !register.serializedValue) return null;
		try {
			// Remove the first 4 characters (type prefix) and decode hex to string
			const hexString = register.serializedValue.substring(4);
			const bytes = [];
			for (let i = 0; i < hexString.length; i += 2) {
				bytes.push(parseInt(hexString.substr(i, 2), 16));
			}
			return new TextDecoder().decode(new Uint8Array(bytes));
		} catch (error) {
			console.warn('Failed to decode register:', error);
			return null;
		}
	}

	async function getCurrentBlockHeight() {
		try {
			const response = await getBlockHeight();
			currentHeight = response;
		} catch (error) {
			console.error('Error fetching current height:', error);
		}
	}

	async function loadMewLockBoxes() {
		const addrAtStart = $connected_wallet_address;
		loading = mewLockBoxes.length === 0;
		loadError = false;
		try {
			// A lock is owned by whatever address the wallet locked for, which is its
			// change address and need not be the one shown as connected. Matching only
			// that one hid new locks from their owner.
			const [items, ownerList] = await Promise.all([
				fetchMewLockBoxes({ includeRepeatedTokens: true }),
				walletOwnerAddresses([addrAtStart, ...($connected_wallet_addresses ?? [])])
			]);
			const owners = new Set(ownerList);

			// If the user switched address mid-fetch, drop this result; a newer
			// load is already running and owns the loading flag + state.
			if ($connected_wallet_address !== addrAtStart) {
				return;
			}

			// Reconcile optimistic "just withdrawn" entries: drop those gone from the
			// unspent set (confirmed) or aged out (likely a dropped tx).
			const now = Date.now();
			const fetchedIds = new Set(items.map((b) => b.boxId));
			for (const [bid, ts] of optimisticallySpent) {
				if (!fetchedIds.has(bid) || now - ts > OPTIMISTIC_SPENT_TTL) {
					optimisticallySpent.delete(bid);
				}
			}

			mewLockBoxes = items.map((box) => {
				const unlockHeight = parseInt(box.additionalRegisters.R5.renderedValue);
				const canWithdraw = isUsableHeight(currentHeight) && currentHeight >= unlockHeight;
				const depositorAddress = convertPkToAddress(box.additionalRegisters.R4);
				const isOwnBox = owners.has(depositorAddress);

				// Extract lock name and description from R7 and R8 (NEW)
				const lockName = decodeStringFromRegister(box.additionalRegisters.R7);
				const lockDescription = decodeStringFromRegister(box.additionalRegisters.R8);

				return {
					boxId: box.boxId,
					value: parseInt(box.value),
					assets: box.assets || [],
					unlockHeight,
					currentHeight,
					canWithdraw,
					depositorAddress,
					isOwnBox,
					ergoTree: box.ergoTree,
					additionalRegisters: box.additionalRegisters,
					blocksRemaining: Math.max(0, unlockHeight - currentHeight),
					lockName, // NEW: Custom lock name
					lockDescription // NEW: Custom lock description
				};
			});

			// Debug logging for address filtering
			console.log('Connected wallet address:', $connected_wallet_address);
			console.log('Total boxes before filtering:', mewLockBoxes.length);
			console.log(
				'Sample depositor addresses:',
				mewLockBoxes.slice(0, 5).map((box) => box.depositorAddress)
			);

			// Filter to only user's boxes
			mewLockBoxes = mewLockBoxes.filter((box) => box.isOwnBox && !optimisticallySpent.has(box.boxId));

			// A pending lock is done once its transaction has made a lock box.
			pendingLocks = settlePendingLocks(
				new Set(items.map((box) => box.transactionId).filter(Boolean))
			).filter((lock) => owners.has(lock.owner));

			console.log('Boxes after filtering:', mewLockBoxes.length);

			// Calculate stats
			totalValueLocked = mewLockBoxes.reduce((sum, box) => sum + box.value / 1e9, 0);
			totalUsers = new Set(mewLockBoxes.map((box) => box.depositorAddress)).size;
			totalLocks = mewLockBoxes.length;
		} catch (error) {
			console.error('Error loading MewLock boxes:', error);
			if ($connected_wallet_address === addrAtStart) loadError = true;
		} finally {
			// Only clear loading if this load is still the current one.
			if ($connected_wallet_address === addrAtStart) {
				loading = false;
			}
		}
	}

	async function handleWithdrawal(lockBox) {
		if (!lockBox.canWithdraw || !lockBox.isOwnBox || withdrawing) return;

		withdrawing = true;
		try {
			const { connected_wallet_address, selected_wallet_ergo } = await import('$lib/store/store');
			const { fetchBoxes } = await import('$lib/api-explorer/explorer.ts');
			const { getBlockHeight } = await import('$lib/api-explorer/explorer.ts');
			const { createMewLockWithdrawalTx } = await import('$lib/contract/mewLockTx.ts');
			const { get } = await import('svelte/store');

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

			const withdrawalTx = await createMewLockWithdrawalTx(myAddress, utxos, height, lockBox);

			if (get(selected_wallet_ergo) !== 'ergopay') {
				const signed = await ergo.sign_tx(withdrawalTx);
				const transactionId = await ergo.submit_tx(signed);
				showCustomToast(
					`Withdrawn! TX: <a target="_new" href="https://ergexplorer.com/transactions/${transactionId}">${transactionId}</a>`,
					10000,
					'success'
				);
				// Optimistically drop the just-withdrawn lock so it doesn't linger in
				// the confirmed-only contract fetch for ~2 min (kept hidden across the
				// reload below via optimisticallySpent).
				optimisticallySpent.set(lockBox.boxId, Date.now());
				mewLockBoxes = mewLockBoxes.filter((b) => b.boxId !== lockBox.boxId);
				await loadMewLockBoxes();
			} else {
				unsignedTx = withdrawalTx;
				isAuth = false;
				showErgopayModal = true;
			}
		} catch (error) {
			console.error('Withdrawal error:', error);
			const { cancelled, message } = describeWalletError(error);
			showCustomToast(
				cancelled ? message : `Withdrawal failed. ${message}`,
				cancelled ? 4000 : 8000,
				cancelled ? 'default' : 'danger'
			);
		} finally {
			withdrawing = false;
		}
	}

	function toggleSort(newSortBy: string) {
		if (sortBy === newSortBy) {
			sortOrder = sortOrder === 'asc' ? 'desc' : 'asc';
		} else {
			sortBy = newSortBy;
			sortOrder = 'desc';
		}
	}

	function setViewFilter(filter: string) {
		viewFilter = filter;
	}

	// Reactive statements for filtering and sorting
	$: ownLocks = mewLockBoxes.filter((box) => box.isOwnBox);
	$: unlockableBoxes = ownLocks.filter((box) => box.canWithdraw);
	$: personalERGLocked = ownLocks.reduce((sum, box) => sum + box.value / 1e9, 0);
	$: personalLockCount = ownLocks.length;
	$: lithosReadyCount = lithosPositions.filter(
		(position) => lithosHeight >= position.unlockAt
	).length;

	// Calculate personal token summaries
	$: personalTokenSummaries = ownLocks.reduce((summaries, box) => {
		// Add ERG amount
		if (!summaries.ERG) {
			summaries.ERG = { totalAmount: 0, tokenName: 'ERG', decimals: 9, tokenId: null };
		}
		summaries.ERG.totalAmount += box.value;

		// Add token amounts
		if (box.assets && box.assets.length > 0) {
			box.assets.forEach((asset) => {
				if (!summaries[asset.tokenId]) {
					summaries[asset.tokenId] = {
						totalAmount: 0,
						tokenName: asset.name || 'Unknown Token',
						decimals: asset.decimals || 0,
						tokenId: asset.tokenId,
						asset: asset
					};
				}
				summaries[asset.tokenId].totalAmount += asset.amount;
			});
		}

		return summaries;
	}, {});

	$: personalTokenList = Object.values(personalTokenSummaries).filter(
		(summary) => summary.totalAmount > 0
	);

	// Filtering based on view mode
	$: filteredBoxes = viewFilter === 'ready' ? unlockableBoxes : ownLocks;

	/** Saves a calendar event for the estimated unlock time. */
	function remindUnlock(lockBox) {
		downloadReminder(
			{
				uid: `${lockBox.boxId}@lock.mewfinance.com`,
				title: lockBox.lockName ? `Mew Lock unlocks: ${lockBox.lockName}` : 'Your Mew Lock unlocks',
				blocks: lockBox.blocksRemaining,
				description: `Unlocks at block ${lockBox.unlockHeight.toLocaleString('en-US')}. Block times vary, so the time is an estimate.`,
				url: 'https://lock.mewfinance.com/my-locks',
				alertsBefore: [0]
			},
			'mew-lock-unlock.ics'
		);
	}

	/** What withdrawing a lock pays out, as the contract computes it. */
	function payoutOf(lockBox) {
		const split = withdrawalSplit(BigInt(lockBox.value), lockBox.assets ?? []);
		const tokens = split.tokens.map((token, i) => {
			const asset = lockBox.assets[i];
			return `${nFormatter(Number(token.keep) / 10 ** (asset.decimals || 0))} ${asset.name || 'Token'}`;
		});
		const shown = [`${nFormatter(Number(split.ergKeep) / 1e9)} ERG`, ...tokens.slice(0, 2)].join(' + ');
		return tokens.length > 2 ? `${shown} + ${tokens.length - 2} more` : shown;
	}

	// Sorting
	$: sortedFilteredBoxes = [...filteredBoxes].sort((a, b) => {
		let aValue, bValue;

		switch (sortBy) {
			case 'height':
				aValue = a.unlockHeight;
				bValue = b.unlockHeight;
				break;
			case 'amount':
				aValue = a.value;
				bValue = b.value;
				break;
			case 'tokens':
				aValue = a.assets?.length || 0;
				bValue = b.assets?.length || 0;
				break;
			default:
				return 0;
		}

		const result = aValue - bValue;
		return sortOrder === 'asc' ? result : -result;
	});
</script>

<svelte:head>
	<title>Mew Lock - Your Locked Assets</title>
</svelte:head>

<!-- Navigation -->
<Navigation />

<div class="locks-container">
	<main class="locks-main">
		{#if !$connected_wallet_address}
			<div class="connect-wallet-prompt">
				<div class="connect-icon">
					<svg
						width="64"
						height="64"
						viewBox="0 0 24 24"
						fill="none"
						xmlns="http://www.w3.org/2000/svg"
					>
						<path
							d="M20 4H4C2.9 4 2 4.9 2 6V18C2 19.1 2.9 20 4 20H20C21.1 20 22 19.1 22 18V6C22 4.9 21.1 4 20 4M20 18H4V8H20V18M17 12C17 11.4 16.6 11 16 11S15 11.4 15 12S15.4 13 16 13S17 12.6 17 12Z"
							fill="currentColor"
						/>
					</svg>
				</div>
				<h3>Connect Your Wallet</h3>
				<p>
					Connect your wallet using the navigation menu above to view and manage your locked assets.
				</p>
			</div>
		{:else if loading}
			<div class="loading-state">
				<div class="spinner" />
				<p>Loading your locked assets...</p>
			</div>
		{:else if loadError && mewLockBoxes.length === 0}
			<div class="empty-state">
				<h3>Couldn't load your locks</h3>
				<p>Your locks are safe on chain; this page just couldn't read them right now.</p>
				<button class="new-lock-btn" on:click={loadMewLockBoxes}>Try again</button>
			</div>
		{:else}
			<!-- Personal Stats -->
			<section class="personal-stats">
				<h2>Your Lock Summary</h2>
				<div class="stats-grid">
					<div class="stat-card primary">
						<div class="stat-icon">
							<svg
								width="24"
								height="24"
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
						<div class="stat-content">
							<div class="stat-value">{nFormatter(personalERGLocked)}</div>
							<div class="stat-label">ERG Locked</div>
						</div>
					</div>

					<div class="stat-card">
						<div class="stat-icon">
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
						<div class="stat-content">
							<div class="stat-value">{personalLockCount}</div>
							<div class="stat-label">Active Locks</div>
						</div>
					</div>

					<div class="stat-card success">
						<div class="stat-icon">
							<svg
								width="24"
								height="24"
								viewBox="0 0 24 24"
								fill="none"
								xmlns="http://www.w3.org/2000/svg"
							>
								<path
									d="M12,20A8,8 0 0,1 4,12A8,8 0 0,1 12,4A8,8 0 0,1 20,12A8,8 0 0,1 12,20M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2M12.5,7V12.25L17,14.92L16.25,16.15L11,13V7H12.5Z"
									fill="currentColor"
								/>
							</svg>
						</div>
						<div class="stat-content">
							<div class="stat-value">{unlockableBoxes.length}</div>
							<div class="stat-label">Ready to Unlock</div>
						</div>
					</div>

					<div class="stat-card">
						<div class="stat-icon">
							<svg
								width="24"
								height="24"
								viewBox="0 0 24 24"
								fill="none"
								xmlns="http://www.w3.org/2000/svg"
							>
								<path
									d="M5,6H23V18H5V6M14,9A3,3 0 0,1 17,12A3,3 0 0,1 14,15A3,3 0 0,1 11,12A3,3 0 0,1 14,9M9,8A2,2 0 0,1 7,10V14A2,2 0 0,1 9,16H19A2,2 0 0,1 21,14V10A2,2 0 0,1 19,8H9Z"
									fill="currentColor"
								/>
							</svg>
						</div>
						<div class="stat-content">
							<div class="stat-value">{personalTokenList.length}</div>
							<div class="stat-label">Token Types</div>
						</div>
					</div>
				</div>
			</section>

			{#if lithosDeployment}
				<div class="lithos-block">
				<section class="lithos-shortcut" aria-labelledby="lithos-shortcut-title">
					<div>
						<span class="lithos-badge">
							<svg viewBox="0 0 24 24" aria-hidden="true"
								><path
									d="M16,9H19L14,16M10,9H14L12,17M5,9H8L10,16M15,4H17L19,7H16M11,4H13L14,7H10M7,4H9L8,7H5M6,2L2,8L12,22L22,8L18,2H6Z"
								/></svg
							>
							Mew Lock × Lithos
						</span>
						<h2 id="lithos-shortcut-title">Your LIT locks</h2>
						{#if lithosLoading}
							<p>Checking your LIT positions on the chain…</p>
						{:else if lithosError}
							<p>Could not read your LIT positions from the explorer. Reload to try again.</p>
						{:else if lithosPositions.length}
							<p>
								{lithosPositions.length} open lock{lithosPositions.length === 1 ? '' : 's'} · {lithosReadyCount}
								ready to unlock
							</p>
						{:else}
							<p>No LIT positions yet. The event lock is ready when you are.</p>
						{/if}
					</div>
					<a class="lithos-manage" href={lithosPositions.length ? '/lithos-locks' : '/lithos'}
						>{lithosPositions.length ? 'Manage & unlock LIT' : 'Add a LIT lock'}
						<span aria-hidden="true">→</span></a
					>
				</section>

				{#if !lithosLoading && lithosPositions.length}
					<div class="lithos-position-preview">
						{#each lithosPositions.slice(0, 3) as position (position.box.boxId)}
							<div>
								<strong
									>{fmtAmount(position.principal, lithosDeployment.assets.stake.decimals)}
									{lithosDeployment.assets.stake.ticker}</strong
								>
								<span
									>+{fmtAmount(position.reward, lithosDeployment.assets.reward.decimals)}
									{lithosDeployment.assets.reward.ticker} gain</span
								>
								<small
									>{lithosHeight >= position.unlockAt
										? 'Ready to unlock'
										: `${fmtBlocks(
												position.unlockAt - lithosHeight,
												lithosNetwork.blockSeconds
										  )} left`}</small
								>
							</div>
						{/each}
					</div>
				{/if}
				</div>
			{/if}

			<!-- Your Tokens Section -->
			{#if personalTokenList.length > 0}
				<section class="personal-tokens">
					<h2>Your Locked Tokens</h2>
					<div class="tokens-grid">
						{#each personalTokenList as token (token.tokenId || 'ERG')}
							<TokenSummaryCard
								tokenId={token.tokenId}
								tokenName={token.tokenName}
								totalAmount={token.totalAmount}
								decimals={token.decimals}
								asset={token.asset}
								isStatCard={false}
							/>
						{/each}
					</div>
				</section>
			{/if}

			<!-- Locks Management Section -->
			<section class="locks-management">
				<div class="section-header">
					<h2>Manage Your Locks</h2>
					<div class="controls">
						<button class="new-lock-btn" on:click={openLockForm}>+ New lock</button>
						<!-- View Filter -->
						<div class="view-controls">
							<button
								class="filter-btn"
								class:active={viewFilter === 'mine'}
								on:click={() => setViewFilter('mine')}
							>
								Mine ({ownLocks.length})
							</button>
							<button
								class="filter-btn"
								class:active={viewFilter === 'ready'}
								on:click={() => setViewFilter('ready')}
							>
								Ready ({unlockableBoxes.length})
							</button>
						</div>

						<!-- Sort Controls -->
						<div class="sort-controls">
							<button
								class="sort-btn"
								class:active={sortBy === 'height'}
								on:click={() => toggleSort('height')}
							>
								Height
								{#if sortBy === 'height'}
									<svg
										width="14"
										height="14"
										viewBox="0 0 24 24"
										fill="none"
										xmlns="http://www.w3.org/2000/svg"
									>
										{#if sortOrder === 'asc'}
											<path d="M7 14L12 9L17 14H7Z" fill="currentColor" />
										{:else}
											<path d="M7 10L12 15L17 10H7Z" fill="currentColor" />
										{/if}
									</svg>
								{/if}
							</button>
							<button
								class="sort-btn"
								class:active={sortBy === 'amount'}
								on:click={() => toggleSort('amount')}
							>
								Amount
								{#if sortBy === 'amount'}
									<svg
										width="14"
										height="14"
										viewBox="0 0 24 24"
										fill="none"
										xmlns="http://www.w3.org/2000/svg"
									>
										{#if sortOrder === 'asc'}
											<path d="M7 14L12 9L17 14H7Z" fill="currentColor" />
										{:else}
											<path d="M7 10L12 15L17 10H7Z" fill="currentColor" />
										{/if}
									</svg>
								{/if}
							</button>
							<button
								class="sort-btn"
								class:active={sortBy === 'tokens'}
								on:click={() => toggleSort('tokens')}
							>
								Tokens
								{#if sortBy === 'tokens'}
									<svg
										width="14"
										height="14"
										viewBox="0 0 24 24"
										fill="none"
										xmlns="http://www.w3.org/2000/svg"
									>
										{#if sortOrder === 'asc'}
											<path d="M7 14L12 9L17 14H7Z" fill="currentColor" />
										{:else}
											<path d="M7 10L12 15L17 10H7Z" fill="currentColor" />
										{/if}
									</svg>
								{/if}
							</button>
						</div>
					</div>
				</div>

				{#if pendingLocks.length > 0}
					<div class="pending-locks">
						{#each pendingLocks as lock (lock.txId)}
							<div class="pending-lock">
								<div class="spinner small" />
								<div>
									<strong>{lock.summary}</strong>, waiting for its first confirmation
									<small
										>Unlocks at block {lock.unlockHeight.toLocaleString('en-US')} ·
										<a
											href={`https://ergexplorer.com/transactions/${lock.txId}`}
											target="_blank"
											rel="noopener">View transaction</a
										></small
									>
								</div>
							</div>
						{/each}
					</div>
				{/if}

				<!-- Locks Grid -->
				{#if sortedFilteredBoxes.length > 0}
					<div class="locks-grid">
						{#each sortedFilteredBoxes as lockBox (lockBox.boxId)}
							<div
								class="lock-card"
								class:own={lockBox.isOwnBox}
								class:ready={lockBox.canWithdraw}
								transition:fly={{ y: 20, duration: 300 }}
							>
								<div class="lock-header">
									{#if lockBox.lockName}
										<div class="lock-title">
											<h4 class="lock-name">{lockBox.lockName}</h4>
											{#if lockBox.lockDescription}
												<p class="lock-description">{lockBox.lockDescription}</p>
											{/if}
										</div>
									{/if}
									<div class="lock-status">
										<div>
											{#if lockBox.canWithdraw}
												<span class="status-badge ready">Ready to Unlock</span>
											{:else}
												<span class="status-badge locked">Locked</span>
											{/if}
										</div>
										<div class="lock-height">
											Block {nFormatter(lockBox.unlockHeight, false, true)}
										</div>
									</div>
								</div>

								<div class="lock-content">
									<div class="lock-amount">
										<div class="amount-value">{nFormatter(lockBox.value / 1e9)} ERG</div>
										{#if lockBox.assets && lockBox.assets.length > 0}
											<div class="token-count">
												+ {lockBox.assets.length} token{lockBox.assets.length === 1 ? '' : 's'}
											</div>
										{/if}
									</div>

									{#if lockBox.assets && lockBox.assets.length > 0}
										<div class="token-list">
											{#each lockBox.assets.slice(0, 3) as asset}
												<div class="token-item">
													{nFormatter(asset.amount / 10 ** (asset.decimals || 0))}
													{asset.name || 'Token'}
												</div>
											{/each}
											{#if lockBox.assets.length > 3}
												<div class="token-item more">+{lockBox.assets.length - 3} more</div>
											{/if}
										</div>
									{/if}

									<div class="lock-timing">
										{#if !lockBox.canWithdraw && isUsableHeight(currentHeight)}
											<span
												class="timing-text"
												title={`${lockBox.blocksRemaining.toLocaleString('en-US')} blocks to go`}
											>
												{durationOfBlocks(lockBox.blocksRemaining)} left · around {dateAfterBlocks(
													lockBox.blocksRemaining
												)}
											</span>
											{#if lockBox.isOwnBox}
												<button
													class="remind-btn"
													title="Add the unlock time to your calendar"
													on:click={() => remindUnlock(lockBox)}
												>
													Remind me
												</button>
											{/if}
										{/if}
									</div>
								</div>

								{#if lockBox.isOwnBox && lockBox.canWithdraw && exceedsLegacyLimit(lockBox)}
									<div class="lock-actions">
										<p class="payout-note">
											This lock is on an older contract that can't release this many tokens in one
											withdrawal. Ask us on <a href="https://t.me/MewFinance" target="_blank" rel="noopener"
												>Telegram</a
											> and we'll help.
										</p>
									</div>
								{:else if lockBox.isOwnBox && lockBox.canWithdraw}
									<div class="lock-actions">
										<p class="payout-note">You get {payoutOf(lockBox)} after the 3% fee</p>
										<button
											class="withdraw-btn"
											disabled={withdrawing}
											on:click={() => handleWithdrawal(lockBox)}
										>
											{#if withdrawing}
												<svg
													width="16"
													height="16"
													viewBox="0 0 24 24"
													fill="none"
													xmlns="http://www.w3.org/2000/svg"
												>
													<path
														d="M12,4V2A10,10 0 0,0 2,12H4A8,8 0 0,1 12,4Z"
														fill="currentColor"
													/>
												</svg>
												Withdrawing...
											{:else}
												Withdraw
											{/if}
										</button>
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{:else}
					<div class="empty-state">
						<div class="empty-icon">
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
						<h3>No Assets Found</h3>
						<p>
							{#if viewFilter === 'ready'}
								No assets are ready to unlock at the moment.
							{:else}
								You don't have any locked assets yet.
							{/if}
						</p>
						{#if viewFilter !== 'ready'}
							<button class="new-lock-btn" on:click={openLockForm}>Lock assets</button>
						{/if}
					</div>
				{/if}
			</section>
		{/if}
	</main>
</div>

{#if showErgopayModal}
	<ErgopayModal bind:showErgopayModal bind:isAuth bind:unsignedTx>
		<button slot="btn">Close</button>
	</ErgopayModal>
{/if}

<style>
	/* Base Styles */
	.locks-container {
		min-height: 100vh;
		background: linear-gradient(135deg, #0f0f23 0%, #1a1a2e 100%);
		color: white;
		font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
	}

	/* Header */
	.locks-header {
		padding: 2rem;
		border-bottom: 1px solid rgba(255, 255, 255, 0.1);
		background: rgba(255, 255, 255, 0.02);
	}

	.header-content {
		max-width: 1400px;
		margin: 0 auto;
	}

	.header-title-area h1 {
		font-size: 3rem;
		font-weight: 800;
		background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
		-webkit-background-clip: text;
		-webkit-text-fill-color: transparent;
		background-clip: text;
		margin: 0 0 0.5rem 0;
		line-height: 1;
	}

	.header-description {
		color: rgba(255, 255, 255, 0.7);
		font-size: 1.1rem;
		margin: 0;
		max-width: 600px;
	}

	/* Main Content */
	.locks-main {
		padding: 2rem;
		max-width: 1400px;
		margin: 0 auto;
	}

	/* Connect Wallet Prompt */
	.connect-wallet-prompt {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		padding: 4rem 2rem;
		text-align: center;
		background: rgba(255, 255, 255, 0.03);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 16px;
		margin-top: 2rem;
	}

	.connect-icon {
		color: rgba(255, 255, 255, 0.3);
		margin-bottom: 1.5rem;
	}

	.connect-wallet-prompt h3 {
		color: white;
		font-size: 1.5rem;
		font-weight: 600;
		margin: 0 0 1rem 0;
	}

	.connect-wallet-prompt p {
		color: rgba(255, 255, 255, 0.7);
		margin: 0 0 2rem 0;
	}

	/* Loading State */
	.loading-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		padding: 4rem;
		text-align: center;
	}

	.spinner {
		width: 40px;
		height: 40px;
		border: 3px solid rgba(255, 255, 255, 0.1);
		border-top: 3px solid #667eea;
		border-radius: 50%;
		animation: spin 1s linear infinite;
		margin-bottom: 1rem;
	}

	@keyframes spin {
		0% {
			transform: rotate(0deg);
		}
		100% {
			transform: rotate(360deg);
		}
	}

	/* Personal Stats */
	.personal-stats {
		margin-bottom: 3rem;
	}

	.personal-stats h2 {
		font-size: 2rem;
		font-weight: 700;
		color: white;
		margin: 0 0 2rem 0;
	}

	/* Four cards: one row, or two rows of two, never three plus a lone fourth. */
	.stats-grid {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 1.5rem;
	}

	@media (max-width: 1100px) {
		.stats-grid {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}

	@media (max-width: 768px) {
		.stats-grid {
			grid-template-columns: minmax(0, 1fr);
		}
	}

	.stat-card {
		background: rgba(255, 255, 255, 0.05);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 12px;
		padding: 1.5rem;
		display: flex;
		align-items: center;
		gap: 1rem;
		transition: all 0.3s ease;
	}

	.stat-card:hover {
		transform: translateY(-2px);
		border-color: rgba(102, 126, 234, 0.3);
		background: rgba(102, 126, 234, 0.05);
	}

	.stat-card.primary {
		border-color: rgba(102, 126, 234, 0.5);
		background: rgba(102, 126, 234, 0.05);
	}

	.stat-card.success {
		border-color: rgba(34, 197, 94, 0.5);
		background: rgba(34, 197, 94, 0.05);
	}

	.stat-icon {
		background: rgba(102, 126, 234, 0.1);
		border: 1px solid rgba(102, 126, 234, 0.2);
		border-radius: 8px;
		padding: 0.75rem;
		color: #667eea;
		flex-shrink: 0;
	}

	.stat-card.success .stat-icon {
		background: rgba(34, 197, 94, 0.1);
		border-color: rgba(34, 197, 94, 0.2);
		color: #22c55e;
	}

	.stat-content {
		flex: 1;
	}

	.stat-value {
		font-size: 1.75rem;
		font-weight: 700;
		color: white;
		margin-bottom: 0.25rem;
		line-height: 1;
	}

	.stat-label {
		color: rgba(255, 255, 255, 0.7);
		font-size: 0.875rem;
		font-weight: 500;
	}

	/* Personal Tokens */
	.personal-tokens {
		margin-bottom: 3rem;
	}

	.personal-tokens h2 {
		font-size: 2rem;
		font-weight: 700;
		color: white;
		margin: 0 0 2rem 0;
	}

	/* Lithos card: the same card as on the home page. */
	.lithos-block {
		margin: 0 0 3rem;
	}
	.lithos-shortcut {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1.5rem;
		padding: 1.5rem;
		border: 1px solid rgba(102, 126, 234, 0.3);
		border-radius: 16px;
		background: linear-gradient(135deg, rgba(102, 126, 234, 0.12) 0%, rgba(118, 75, 162, 0.08) 100%);
	}
	.lithos-badge {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		padding: 0.3rem 0.7rem;
		border: 1px solid rgba(102, 126, 234, 0.3);
		border-radius: 999px;
		background: rgba(102, 126, 234, 0.1);
		color: #8b9cf7;
		font-size: 0.75rem;
		font-weight: 600;
	}
	.lithos-badge svg {
		width: 13px;
		height: 13px;
		fill: currentColor;
	}
	.lithos-shortcut h2 {
		margin: 0.6rem 0 0;
		color: white;
		font-size: 1.5rem;
		font-weight: 700;
	}
	.lithos-shortcut p {
		margin: 0.4rem 0 0;
		color: rgba(255, 255, 255, 0.7);
	}
	.lithos-manage {
		display: inline-flex;
		flex-shrink: 0;
		align-items: center;
		gap: 0.5rem;
		padding: 0.75rem 1.25rem;
		border-radius: 12px;
		background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
		color: white;
		font-size: 0.9rem;
		font-weight: 600;
		text-decoration: none;
		transition: all 0.3s ease;
	}
	.lithos-manage:hover {
		transform: translateY(-2px);
		box-shadow: 0 4px 12px rgba(102, 126, 234, 0.3);
		color: white;
	}
	.lithos-position-preview {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
		gap: 1rem;
		margin-top: 1rem;
	}
	.lithos-position-preview > div {
		padding: 1rem 1.25rem;
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 12px;
		background: rgba(255, 255, 255, 0.05);
	}
	.lithos-position-preview strong,
	.lithos-position-preview span,
	.lithos-position-preview small {
		display: block;
	}
	.lithos-position-preview strong {
		color: white;
		font-variant-numeric: tabular-nums;
	}
	.lithos-position-preview span {
		margin-top: 0.35rem;
		color: #22c55e;
		font-size: 0.875rem;
		font-weight: 600;
	}
	.lithos-position-preview small {
		margin-top: 0.5rem;
		color: rgba(255, 255, 255, 0.6);
		font-size: 0.8rem;
	}

	.tokens-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
		gap: 1rem;
	}

	/* Locks Management */
	.locks-management {
		margin-bottom: 3rem;
	}

	.section-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		margin-bottom: 2rem;
		flex-wrap: wrap;
		gap: 1rem;
	}

	.section-header h2 {
		font-size: 2rem;
		font-weight: 700;
		color: white;
		margin: 0;
	}

	.controls {
		display: flex;
		gap: 1rem;
		flex-wrap: wrap;
	}

	.view-controls,
	.sort-controls {
		display: flex;
		gap: 0.25rem;
		background: rgba(255, 255, 255, 0.05);
		border-radius: 8px;
		padding: 0.25rem;
	}

	.filter-btn,
	.sort-btn {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.5rem 0.75rem;
		background: transparent;
		border: none;
		border-radius: 6px;
		color: rgba(255, 255, 255, 0.7);
		font-size: 0.875rem;
		cursor: pointer;
		transition: all 0.2s;
	}

	.filter-btn:hover,
	.sort-btn:hover {
		background: rgba(255, 255, 255, 0.1);
		color: white;
	}

	.filter-btn.active,
	.sort-btn.active {
		background: rgba(102, 126, 234, 0.2);
		color: #667eea;
	}

	/* Locks Grid */
	.locks-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
		gap: 1.5rem;
	}

	.lock-card {
		background: rgba(255, 255, 255, 0.05);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 12px;
		padding: 1.5rem;
		transition: all 0.3s ease;
		position: relative;
		display: flex;
		flex-direction: column;
		min-height: 200px;
		height: 100%;
	}

	.lock-card:hover {
		transform: translateY(-2px);
		border-color: rgba(102, 126, 234, 0.3);
		background: rgba(102, 126, 234, 0.05);
	}

	.lock-card.own {
		border-color: rgba(102, 126, 234, 0.3);
		background: rgba(102, 126, 234, 0.03);
	}

	.lock-card.ready {
		border-color: rgba(34, 197, 94, 0.3);
		background: rgba(34, 197, 94, 0.03);
	}

	.lock-header {
		display: flex;
		flex-direction: column;
		margin-bottom: 1rem;
	}

	.lock-title {
		margin-bottom: 0.75rem;
	}

	.lock-name {
		font-size: 1.1rem;
		font-weight: 600;
		color: #667eea;
		margin: 0 0 0.25rem 0;
		line-height: 1.3;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		max-width: 100%;
	}

	.lock-description {
		font-size: 0.875rem;
		color: rgba(255, 255, 255, 0.7);
		margin: 0;
		line-height: 1.4;
		font-style: italic;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		text-overflow: ellipsis;
		max-height: 2.8em;
	}

	.lock-header .lock-status {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		width: 100%;
	}

	.lock-content {
		flex: 1;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
	}

	.lock-status > div {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.status-badge {
		padding: 0.25rem 0.5rem;
		border-radius: 4px;
		font-size: 0.75rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.status-badge.ready {
		background: rgba(34, 197, 94, 0.2);
		color: #22c55e;
		border: 1px solid rgba(34, 197, 94, 0.3);
	}

	.status-badge.locked {
		background: rgba(255, 193, 7, 0.2);
		color: #ffc107;
		border: 1px solid rgba(255, 193, 7, 0.3);
	}

	.ownership-badge {
		padding: 0.25rem 0.5rem;
		border-radius: 4px;
		font-size: 0.75rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		background: rgba(102, 126, 234, 0.2);
		color: #667eea;
		border: 1px solid rgba(102, 126, 234, 0.3);
	}

	.lock-height {
		font-family: 'JetBrains Mono', monospace;
		font-size: 0.875rem;
		color: rgba(255, 255, 255, 0.6);
	}

	.lock-content {
		margin-bottom: 1rem;
	}

	.lock-amount {
		margin-bottom: 1rem;
	}

	.amount-value {
		font-size: 1.5rem;
		font-weight: 700;
		color: white;
		margin-bottom: 0.25rem;
	}

	.token-count {
		color: rgba(255, 255, 255, 0.6);
		font-size: 0.875rem;
	}

	.token-list {
		margin-bottom: 1rem;
	}

	.token-item {
		background: rgba(255, 255, 255, 0.05);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 6px;
		padding: 0.5rem 0.75rem;
		margin-bottom: 0.5rem;
		font-size: 0.875rem;
		color: rgba(255, 255, 255, 0.8);
	}

	.token-item.more {
		color: rgba(255, 255, 255, 0.6);
		font-style: italic;
	}

	.lock-timing {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		padding-top: 1rem;
		border-top: 1px solid rgba(255, 255, 255, 0.1);
	}

	.remind-btn {
		padding: 0.3rem 0.75rem;
		border: 1px solid rgba(255, 255, 255, 0.2);
		border-radius: 999px;
		background: transparent;
		color: rgba(255, 255, 255, 0.85);
		font-size: 0.8rem;
		cursor: pointer;
	}

	.remind-btn:hover {
		border-color: rgba(255, 255, 255, 0.45);
		color: #fff;
	}

	.timing-text {
		font-size: 0.875rem;
		color: rgba(255, 255, 255, 0.7);
	}

	.timing-text.ready {
		color: #22c55e;
		font-weight: 600;
	}

	.lock-actions {
		margin-top: 1rem;
		padding-top: 1rem;
		border-top: 1px solid rgba(255, 255, 255, 0.1);
	}

	.payout-note {
		margin: 0 0 0.75rem;
		font-size: 0.8rem;
		color: rgba(255, 255, 255, 0.7);
	}

	.new-lock-btn {
		padding: 0.5rem 1rem;
		background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
		border: none;
		border-radius: 8px;
		color: white;
		font-weight: 600;
		cursor: pointer;
		white-space: nowrap;
	}

	.empty-state .new-lock-btn {
		margin-top: 1.25rem;
	}

	.pending-locks {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		margin-bottom: 1.5rem;
	}

	.pending-lock {
		display: flex;
		align-items: center;
		gap: 1rem;
		padding: 1rem 1.25rem;
		background: rgba(102, 126, 234, 0.08);
		border: 1px dashed rgba(102, 126, 234, 0.4);
		border-radius: 12px;
		color: rgba(255, 255, 255, 0.85);
	}

	.pending-lock small {
		display: block;
		margin-top: 0.25rem;
		color: rgba(255, 255, 255, 0.6);
	}

	.pending-lock a {
		color: #a5b4fc;
	}

	.spinner.small {
		width: 18px;
		height: 18px;
		border-width: 2px;
		margin-bottom: 0;
		flex-shrink: 0;
	}

	.withdraw-btn {
		width: 100%;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
		padding: 0.75rem 1rem;
		background: linear-gradient(135deg, #22c55e 0%, #16a34a 100%);
		border: none;
		border-radius: 8px;
		color: white;
		font-weight: 600;
		cursor: pointer;
		transition: all 0.3s ease;
	}

	.withdraw-btn:hover:not(:disabled) {
		transform: translateY(-1px);
		box-shadow: 0 4px 12px rgba(34, 197, 94, 0.3);
	}

	.withdraw-btn:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.withdraw-btn svg {
		animation: spin 1s linear infinite;
	}

	.withdraw-btn:not(:disabled) svg {
		animation: none;
	}

	/* Empty State */
	.empty-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		padding: 4rem 2rem;
		text-align: center;
		background: rgba(255, 255, 255, 0.02);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 16px;
	}

	.empty-icon {
		color: rgba(255, 255, 255, 0.3);
		margin-bottom: 1.5rem;
	}

	.empty-state h3 {
		color: white;
		font-size: 1.5rem;
		font-weight: 600;
		margin: 0 0 1rem 0;
	}

	.empty-state p {
		color: rgba(255, 255, 255, 0.6);
		margin: 0 0 2rem 0;
		max-width: 400px;
	}

	.empty-action-btn {
		padding: 0.75rem 1.5rem;
		background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
		border: none;
		border-radius: 8px;
		color: white;
		font-weight: 600;
		cursor: pointer;
		transition: all 0.3s ease;
	}

	.empty-action-btn:hover {
		transform: translateY(-1px);
		box-shadow: 0 4px 12px rgba(102, 126, 234, 0.3);
	}

	/* Responsive */
	@media (max-width: 768px) {
		.lithos-shortcut {
			flex-direction: column;
			align-items: stretch;
		}

		.lithos-manage {
			justify-content: center;
		}

		.locks-header,
		.locks-main {
			padding: 1rem;
		}

		.header-title-area h1 {
			font-size: 2rem;
		}

		.section-header {
			flex-direction: column;
			align-items: flex-start;
		}

		.controls {
			width: 100%;
			justify-content: space-between;
		}

		.stats-grid,
		.locks-grid {
			grid-template-columns: 1fr;
		}

		.tokens-grid {
			grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
		}

		.view-controls,
		.sort-controls {
			flex: 1;
		}
	}
</style>
